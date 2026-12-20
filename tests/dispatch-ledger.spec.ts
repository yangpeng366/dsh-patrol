/**
 * The dispatch ledger: which unit of work was already handed to an executor.
 *
 * The Engine de-duplicates in process (`Engine.dispositions` is a Map), and a restart empties it:
 * the same row passes the Gate again and dispatches again — an external side effect, twice. These
 * tests pin the durable half of that, plus the key granularity it rests on.
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/core/engine.ts'
import {
  DEFAULT_DISPATCH_LEDGER_PATH,
  DispatchLedger,
  dispatchEntryKey,
  dispatchLedgerPathFromEnv,
  dispatchTargetKey,
  parseDispatchLedger,
  type DispatchTarget,
} from '../src/core/dispatch-ledger.ts'
import { DirectionPolicy } from '../src/core/policy.ts'
import { WritebackLedger } from '../src/core/writeback-ledger.ts'
import { LogDispatcher, type DispatchResult, type Dispatcher } from '../src/dispatch.ts'
import type { Ticket } from '../src/core/model.ts'
import { itemToTrigger } from '../src/mapping.ts'
import { PatrolRunner } from '../src/runner.ts'
import { normalizeItem, type DirectionItem, type SourceProvider, type WriteBackField } from '../src/source/provider.ts'

const NOW = () => new Date('2026-12-20T02:00:00.000Z')
const SCOPE: DispatchTarget = { kind: 'bitable', baseToken: 'base-a', tableId: 'tbl-1' }

/** Source that counts write-back calls instead of talking to a table. */
class CountingSource implements SourceProvider {
  readonly kind = 'bitable'
  readonly writes: { id: string; fields: Partial<Record<WriteBackField, string>> }[] = []
  fail = false
  constructor(public rows: DirectionItem[]) {}

  async listItems(): Promise<DirectionItem[]> {
    return this.rows
  }

  async writeBack(id: string, fields: Partial<Record<WriteBackField, string>>): Promise<void> {
    this.writes.push({ id, fields: { ...fields } })
    if (this.fail) throw new Error('write-back failed')
  }
}

/** Dispatcher that counts attempts and can be told to fail. */
class CountingDispatcher implements Dispatcher {
  readonly kind = 'log'
  readonly tickets: Ticket[] = []
  ok = true

  async dispatch(ticket: Ticket): Promise<DispatchResult> {
    this.tickets.push(ticket)
    return this.ok
      ? { ok: true, detail: `logged ${ticket.id}` }
      : { ok: false, detail: 'dispatch failed' }
  }
}

async function fixture(repoPath: string, overrides: Record<string, unknown> = {}): Promise<DirectionItem> {
  return normalizeItem({
    id: 'rec-1', title: '到期方向', nextStep: '实现下一步', priority: 'P0', intervalMin: 60,
    authorization: '自主', collaboration: 'sparse', approval: '已通过', currentStage: '开发',
    lastRun: null, repoPath,
    ...overrides,
  })
}

function admittingEngine(): Engine {
  return new Engine({
    policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
    assessor: { assess: async () => ({ kind: 'accept', title: 'x', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }) },
    acceptMode: 'auto',
    now: NOW,
  })
}

/** Each round gets its own write-back ledger, so one test cannot suppress another's write. */
function writebackLedger(dir: string): WritebackLedger {
  return new WritebackLedger({ path: join(dir, 'writeback-ledger.jsonl'), now: NOW })
}

describe('dispatch-ledger keys and parsing', () => {
  it('isolates the key space by kind / baseToken / tableId', () => {
    const base = dispatchTargetKey(SCOPE, 'trg_rec-1_abc')
    expect(dispatchTargetKey({ ...SCOPE, kind: 'local-json' }, 'trg_rec-1_abc')).not.toBe(base)
    expect(dispatchTargetKey({ ...SCOPE, baseToken: 'base-b' }, 'trg_rec-1_abc')).not.toBe(base)
    expect(dispatchTargetKey({ ...SCOPE, tableId: 'tbl-2' }, 'trg_rec-1_abc')).not.toBe(base)
    expect(dispatchTargetKey(SCOPE, 'trg_rec-1_abc')).toBe(base)
  })

  it('folds round and ticket into the entry key, not into the lookup key', () => {
    const lookup = dispatchTargetKey(SCOPE, 'trg_rec-1_abc')
    expect(dispatchEntryKey(SCOPE, 'trg_rec-1_abc', 'rnd-1', 'tkt_a')).not.toBe(dispatchEntryKey(SCOPE, 'trg_rec-1_abc', 'rnd-2', 'tkt_a'))
    expect(dispatchEntryKey(SCOPE, 'trg_rec-1_abc', 'rnd-1', 'tkt_a')).not.toBe(dispatchEntryKey(SCOPE, 'trg_rec-1_abc', 'rnd-1', 'tkt_b'))
    // The round changes every round, so it must stay out of the key de-duplication reads.
    expect(dispatchTargetKey(SCOPE, 'trg_rec-1_abc')).toBe(lookup)
  })

  it('keys on a content-addressed trigger id: an unchanged row keeps its key, a changed row does not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-key-'))
    const item = await fixture(dir)
    const before = itemToTrigger(item, NOW().toISOString())
    const again = itemToTrigger(item, NOW().toISOString())
    // The same row state always yields the same trigger id, so the persisted key is stable.
    expect(again.id).toBe(before.id)
    // A changed row is new work, and must not be swallowed as "already dispatched".
    const changed = await fixture(dir, { nextStep: '实现下一步（改过）' })
    expect(itemToTrigger(changed, NOW().toISOString()).id).not.toBe(before.id)
  })

  it('tolerates a truncated trailing line but fails closed on a corrupt committed line', () => {
    const good = JSON.stringify({
      key: 'k', targetKey: 't', triggerId: 'trg_rec-1_abc', itemId: 'rec-1', kind: 'bitable',
      baseToken: '', tableId: '', roundId: 'r', ticketId: 'tkt_a', dispatchedAt: NOW().toISOString(), ok: true,
    })
    expect(parseDispatchLedger(`${good}\n{"key":"half"`)).toHaveLength(1)
    expect(() => parseDispatchLedger(`${good}\n{not json}\n`)).toThrow(/corrupt line 2/)
    expect(parseDispatchLedger(good)).toHaveLength(1) // valid line without trailing newline
  })

  it('reads a missing file as empty and resolves the default path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-default-'))
    const ledger = new DispatchLedger({ path: join(dir, 'missing.jsonl') })
    expect(ledger.read()).toEqual([])
    expect(DEFAULT_DISPATCH_LEDGER_PATH).toBe('.artifacts/dispatch-ledger.jsonl')
    expect(dispatchLedgerPathFromEnv({ PATROL_DISPATCH_LEDGER: '/tmp/custom.jsonl' })).toBe('/tmp/custom.jsonl')
    expect(dispatchLedgerPathFromEnv({})).toBe(DEFAULT_DISPATCH_LEDGER_PATH)
  })

  it('appends one line per dispatch, UTF-8 without BOM', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-append-'))
    const ledger = new DispatchLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    ledger.record(SCOPE, 'trg_rec-1_abc', 'rnd-1', 'tkt_a', 'rec-1', { currentStage: '开发', achievement: 'logged tkt_a' })
    const raw = await readFile(ledger.path)
    expect(raw.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))).toBe(false)
    expect(ledger.read()).toHaveLength(1)
    expect(ledger.isDispatched(SCOPE, 'trg_rec-1_abc')).toBe(true)
    expect(ledger.isDispatched(SCOPE, 'trg_rec-1_other')).toBe(false)
    expect(ledger.read()[0]!.payload).toEqual({ currentStage: '开发', achievement: 'logged tkt_a' })
    expect([...ledger.dispatchedEntries(SCOPE).keys()]).toEqual(['trg_rec-1_abc'])
  })
})

describe('PatrolRunner dispatch idempotency', () => {
  it('dispatches a repeated trigger only once inside one process (regression guard)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-once-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const ledger = new DispatchLedger({ path: join(dir, 'dispatch-ledger.jsonl'), now: NOW })
    const runner = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir), dispatchLedger: ledger, scope: SCOPE,
    })

    const first = await runner.runOnce()
    const second = await runner.runOnce()

    expect(first.admitted).toBe(1)
    expect(second.admitted).toBe(0)
    expect(dispatcher.tickets).toHaveLength(1)
    expect(dispatcher.tickets[0]!.sourceItemId).toBe('rec-1')
    // One dispatch, one ledger line: the ledger records what actually went out.
    expect(ledger.read()).toHaveLength(1)
  })

  it('does not dispatch again after a restart: the second process sees the first one\'s ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-restart-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const writebackPath = join(dir, 'writeback-ledger.jsonl')

    // Process A: its own Engine (an empty in-process Map) and its own ledger instance.
    const processA = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: new WritebackLedger({ path: writebackPath, now: NOW }),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    })
    const first = await processA.runOnce()
    expect(first.admitted).toBe(1)
    expect(dispatcher.tickets).toHaveLength(1)

    // Process B: a brand new Engine (the in-process Map is empty again) and a brand new ledger
    // instance pointing at the same file. That is what a restart looks like from here.
    const processB = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: new WritebackLedger({ path: writebackPath, now: NOW }),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    })
    const second = await processB.runOnce()

    // The row is unchanged, so its trigger id is unchanged: the second process must not dispatch it.
    expect(second.admitted).toBe(0)
    expect(second.evaluated).toBe(0)
    expect(second.tickets).toEqual([])
    expect(dispatcher.tickets).toHaveLength(1)
    // And the ledger says why: exactly one dispatch, one line.
    const ledger = new DispatchLedger({ path: ledgerPath, now: NOW })
    expect(ledger.read()).toHaveLength(1)
    expect(ledger.read()[0]).toMatchObject({ itemId: 'rec-1', ok: true })
  })

  it('dispatches again when the row changed: a changed row is new work', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-changed-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    }).runOnce()

    await run()
    // The row's own cells changed: a new trigger id, so the ledger no longer covers it.
    source.rows = [await fixture(dir, { nextStep: '实现下一步（改过）' })]
    const second = await run()

    expect(second.admitted).toBe(1)
    expect(dispatcher.tickets).toHaveLength(2)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toHaveLength(2)
  })

  it('retries a write-back that never landed, without dispatching the work again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-retry-'))
    const source = new CountingSource([await fixture(dir)])
    source.fail = true
    const dispatcher = new CountingDispatcher()
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const writebackPath = join(dir, 'writeback-ledger.jsonl')
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: new WritebackLedger({ path: writebackPath, now: NOW }),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    }).runOnce()

    await run()
    // The work went out and was recorded; the write-back did not land.
    expect(dispatcher.tickets).toHaveLength(1)
    expect(source.writes).toHaveLength(1)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toHaveLength(1)

    source.fail = false
    await run()
    // The work is not dispatched a second time...
    expect(dispatcher.tickets).toHaveLength(1)
    // ...but the result it produced is written back.
    expect(source.writes).toHaveLength(2)
    expect(source.writes[1]!.fields.achievement).toContain('logged tkt_')
    expect(new WritebackLedger({ path: writebackPath, now: NOW }).read()).toHaveLength(1)
  })

  it('does not record a failed dispatch, so the next process retries it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-fail-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    dispatcher.ok = false
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    }).runOnce()

    await run()
    expect(dispatcher.tickets).toHaveLength(1)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toEqual([])

    dispatcher.ok = true
    await run()
    expect(dispatcher.tickets).toHaveLength(2)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toHaveLength(1)
  })

  it('treats another table as another key space for the same row', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-table-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const run = (tableId: string) => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: { kind: 'bitable', baseToken: 'base-a', tableId },
    }).runOnce()

    await run('tbl-1')
    await run('tbl-2')
    expect(dispatcher.tickets).toHaveLength(2)
    const entries = new DispatchLedger({ path: ledgerPath, now: NOW }).read()
    expect(entries).toHaveLength(2)
    expect(new Set(entries.map((entry) => entry.targetKey)).size).toBe(2)
  })

  it('does not let a dry run claim the row: the real run afterwards still goes out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-fake-'))
    const source = new CountingSource([await fixture(dir, { fake: true })])
    const dispatcher = new CountingDispatcher()
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    }).runOnce()

    await run()
    // A dry run has no external side effect, so it must not occupy the row's key.
    expect(dispatcher.tickets).toHaveLength(1)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toEqual([])

    source.rows = [await fixture(dir)]
    await run()
    expect(dispatcher.tickets).toHaveLength(2)
    expect(new DispatchLedger({ path: ledgerPath, now: NOW }).read()).toHaveLength(1)
  })

  it('fails closed when the ledger is corrupt: the round rejects, nothing is dispatched', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-corrupt-'))
    const ledgerPath = join(dir, 'dispatch-ledger.jsonl')
    await writeFile(ledgerPath, '{corrupt}\n', 'utf8')
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const runner = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: ledgerPath, now: NOW }),
      scope: SCOPE,
    })
    await expect(runner.runOnce()).rejects.toThrow(/DispatchLedger: corrupt line/)
    expect(dispatcher.tickets).toHaveLength(0)
  })

  it('reports a failed ledger append instead of breaking the round', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-append-fail-'))
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new CountingDispatcher()
    const errors: string[] = []
    // A path that cannot be written to: the directory exists as a file.
    const blocked = join(dir, 'not-a-dir')
    await writeFile(blocked, 'x', 'utf8')
    const runner = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: writebackLedger(dir),
      dispatchLedger: new DispatchLedger({ path: join(blocked, 'ledger.jsonl'), now: NOW }),
      scope: SCOPE,
      onDispatchLedgerError: (_error, path) => errors.push(path),
    })
    const summary = await runner.runOnce()
    expect(summary.admitted).toBe(1)
    expect(dispatcher.tickets).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })
})
