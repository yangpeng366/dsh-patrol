import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/core/engine.ts'
import { DirectionPolicy } from '../src/core/policy.ts'
import {
  DEFAULT_WRITEBACK_LEDGER_PATH,
  WritebackLedger,
  parseWritebackLedger,
  writebackEntryKey,
  writebackPayloadHash,
  writebackTargetKey,
  writebackLedgerPathFromEnv,
  type WritebackTarget,
} from '../src/core/writeback-ledger.ts'
import { LogDispatcher } from '../src/dispatch.ts'
import { PatrolRunner } from '../src/runner.ts'
import { normalizeItem, type DirectionItem, type SourceProvider, type WriteBackField } from '../src/source/provider.ts'

const NOW = () => new Date('2026-12-20T02:00:00.000Z')
const SCOPE: WritebackTarget = { kind: 'bitable', baseToken: 'base-a', tableId: 'tbl-1', itemId: 'rec-1' }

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

class DetailDispatcher extends LogDispatcher {
  detail = 'logged'
  async dispatch(ticket: Parameters<LogDispatcher['dispatch']>[0]) {
    await super.dispatch(ticket)
    return { ok: true, detail: this.detail }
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

describe('writeback-ledger keys and parsing', () => {
  it('isolates the key space by kind / baseToken / tableId', () => {
    const base = writebackTargetKey(SCOPE)
    expect(writebackTargetKey({ ...SCOPE, kind: 'local-json' })).not.toBe(base)
    expect(writebackTargetKey({ ...SCOPE, baseToken: 'base-b' })).not.toBe(base)
    expect(writebackTargetKey({ ...SCOPE, tableId: 'tbl-2' })).not.toBe(base)
    expect(writebackTargetKey(SCOPE)).toBe(base)
  })

  it('folds round and payload into the unique entry key, not into the target key', () => {
    const payload = { currentStage: '开发' }
    const target = writebackTargetKey(SCOPE)
    expect(writebackEntryKey(SCOPE, 'rnd-1', payload)).not.toBe(writebackEntryKey(SCOPE, 'rnd-2', payload))
    expect(writebackEntryKey(SCOPE, 'rnd-1', payload)).not.toBe(writebackEntryKey(SCOPE, 'rnd-1', { currentStage: '测试' }))
    // Same row in another table: the target key differs even though the payload is identical.
    expect(writebackTargetKey({ ...SCOPE, tableId: 'tbl-2' })).not.toBe(target)
    expect(writebackPayloadHash({ a: 1, b: 2 })).toBe(writebackPayloadHash({ b: 2, a: 1 }))
  })

  it('tolerates a truncated trailing line but fails closed on a corrupt committed line', () => {
    const good = JSON.stringify({
      key: 'k', targetKey: 't', itemId: 'rec-1', kind: 'bitable', baseToken: '', tableId: '',
      roundId: 'r', payloadHash: 'h', appliedAt: NOW().toISOString(), ok: true,
    })
    expect(parseWritebackLedger(`${good}\n{"key":"half"`)).toHaveLength(1)
    expect(() => parseWritebackLedger(`${good}\n{not json}\n`)).toThrow(/corrupt line 2/)
    expect(parseWritebackLedger(good)).toHaveLength(1) // valid line without trailing newline
  })

  it('reads a missing file as empty and resolves the default path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-default-'))
    const ledger = new WritebackLedger({ path: join(dir, 'missing.jsonl') })
    expect(ledger.read()).toEqual([])
    expect(DEFAULT_WRITEBACK_LEDGER_PATH).toBe('.artifacts/writeback-ledger.jsonl')
    expect(writebackLedgerPathFromEnv({ PATROL_WRITEBACK_LEDGER: '/tmp/custom.jsonl' })).toBe('/tmp/custom.jsonl')
    expect(writebackLedgerPathFromEnv({})).toBe(DEFAULT_WRITEBACK_LEDGER_PATH)
  })

  it('fails closed on a broken ledger path: reading throws instead of returning an empty ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-broken-path-'))
    // The parent path is a file: the ledger can never be a file. That is a broken environment,
    // not an empty ledger — taking it for one would replay every write-back that happened.
    // Windows reports `ENOENT` for it and Linux `ENOTDIR`: the read has to throw on both.
    const blocked = join(dir, 'not-a-dir')
    await writeFile(blocked, 'x', 'utf8')
    const ledger = new WritebackLedger({ path: join(blocked, 'ledger.jsonl'), now: NOW })

    expect(() => ledger.read()).toThrow(/ledger path is broken/)
  })

  it('appends only successful entries, UTF-8 without BOM', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-append-'))
    const ledger = new WritebackLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    const payload = { currentStage: '开发' }
    ledger.record(SCOPE, 'rnd-1', payload)
    ledger.record(SCOPE, 'rnd-2', { currentStage: '测试' })
    const raw = await readFile(ledger.path)
    expect(raw.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))).toBe(false)
    const entries = ledger.read()
    expect(entries).toHaveLength(2)
    expect(entries.every((entry) => entry.ok === true)).toBe(true)
    expect(entries.map((entry) => entry.payloadHash)).toEqual([
      writebackPayloadHash(payload), writebackPayloadHash({ currentStage: '测试' }),
    ])
    expect(ledger.isApplied(SCOPE, { currentStage: '测试' })).toBe(true)
    expect(ledger.isApplied(SCOPE, { currentStage: '验证' })).toBe(false)
  })
})

describe('PatrolRunner write-back idempotency', () => {
  it('does not write the same payload twice, even after a process restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-idem-'))
    const ledger = new WritebackLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new DetailDispatcher()

    for (let round = 0; round < 2; round += 1) {
      // A fresh Engine each round models a restart: the in-process dedup Map is empty again.
      const runner = new PatrolRunner({
        source, engine: admittingEngine(), dispatcher, now: NOW,
        writebackLedger: ledger, scope: SCOPE,
      })
      await runner.runOnce()
    }
    expect(source.writes).toHaveLength(1)
    expect(ledger.read()).toHaveLength(1)
  })

  it('writes again when the payload changed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-change-'))
    const ledger = new WritebackLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    const source = new CountingSource([await fixture(dir)])
    const dispatcher = new DetailDispatcher()
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher, now: NOW,
      writebackLedger: ledger, scope: SCOPE,
    }).runOnce()

    await run()
    // 行变了 = 新活：新的 trigger id → 重新派活 → 结果（payload）也变了 → 写回账本认得出，
    // 于是再写一次。（行没变就不再重派：那正是派活账本要掐掉的重复，见
    // tests/dispatch-ledger.spec.ts。）
    source.rows = [await fixture(dir, { nextStep: '实现下一步（改过）' })]
    dispatcher.detail = 'logged with new evidence'
    await run()
    expect(source.writes).toHaveLength(2)
    expect(source.writes[1]!.fields.achievement).toContain('new evidence')
    expect(ledger.read()).toHaveLength(2)
  })

  it('does not record a failed write, so the next round retries it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-fail-'))
    const ledger = new WritebackLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    const source = new CountingSource([await fixture(dir)])
    source.fail = true
    const errors: string[] = []
    const run = () => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher: new DetailDispatcher(), now: NOW,
      writebackLedger: ledger, scope: SCOPE,
      onWriteBackError: (id) => errors.push(id),
    }).runOnce()

    await run()
    expect(errors).toEqual(['rec-1'])
    expect(ledger.read()).toEqual([])
    source.fail = false
    await run()
    expect(source.writes).toHaveLength(2)
    expect(ledger.read()).toHaveLength(1)
  })

  it('treats another table as another key space for the same item id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-table-'))
    const ledger = new WritebackLedger({ path: join(dir, 'ledger.jsonl'), now: NOW })
    const source = new CountingSource([await fixture(dir)])
    const run = (tableId: string) => new PatrolRunner({
      source, engine: admittingEngine(), dispatcher: new DetailDispatcher(), now: NOW,
      writebackLedger: ledger,
      scope: { kind: 'bitable', baseToken: 'base-a', tableId },
    }).runOnce()

    await run('tbl-1')
    await run('tbl-2')
    expect(source.writes).toHaveLength(2)
    const entries = ledger.read()
    expect(entries).toHaveLength(2)
    expect(new Set(entries.map((entry) => entry.targetKey)).size).toBe(2)
  })

  it('fails closed when the ledger is corrupt: runOnce rejects, no write happens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-corrupt-'))
    const ledgerPath = join(dir, 'ledger.jsonl')
    await writeFile(ledgerPath, '{corrupt}\n', 'utf8')
    const source = new CountingSource([await fixture(dir)])
    const runner = new PatrolRunner({
      source, engine: admittingEngine(), dispatcher: new DetailDispatcher(), now: NOW,
      writebackLedger: new WritebackLedger({ path: ledgerPath }), scope: SCOPE,
    })
    await expect(runner.runOnce()).rejects.toThrow(/WritebackLedger: corrupt line/)
    expect(source.writes).toHaveLength(0)
  })
})
