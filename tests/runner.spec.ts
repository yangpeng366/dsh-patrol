import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/core/engine.ts'
import { DecisionLog } from '../src/core/decision-log.ts'
import { DispatchLedger } from '../src/core/dispatch-ledger.ts'
import { DirectionPolicy } from '../src/core/policy.ts'
import { WritebackLedger } from '../src/core/writeback-ledger.ts'
import { LogDispatcher } from '../src/dispatch.ts'
import { Config, createEngine } from '../src/index.ts'
import { PatrolRunner } from '../src/runner.ts'
import { LocalJsonFileSource, LocalJsonSource } from '../src/source/local-json.ts'

/** Each test gets its own ledger so a previous run cannot suppress its write-back. */
function isolatedLedger(dir: string): WritebackLedger {
  return new WritebackLedger({ path: join(dir, 'writeback-ledger.jsonl') })
}

async function fixture(): Promise<{ file: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-patrol-test-'))
  const file = join(dir, 'tasks.json')
  await writeFile(file, JSON.stringify([
    {
    // 巡检间隔: an interval is now a fact the Gate reads (Policy v4), so the "due" row carries a
    // real one; `lastRun: null` is what makes it due on the first round.
      id: 'rec-due', title: '到期方向', nextStep: '实现到期方向的下一步', priority: 'P0', intervalMin: 60,
      authorization: '自主', collaboration: 'sparse', approval: '已通过', currentStage: '开发',
      // Policy v4 also reads the repo cell: a row pointing at a directory that is not there is
      // refused as `repo-missing`, so the fixture points at the temp directory it just created.
      lastRun: null, repoPath: dir,
    },
    {
      id: 'rec-fresh', title: '刚跑过', nextStep: '再看看', priority: 'P2', intervalMin: 1440,
      authorization: '自主', collaboration: 'sparse', approval: '已通过', currentStage: '维护',
      lastRun: '2026-11-10T00:30:00.000Z', repoPath: join(dir, 'sibling'),
    },
  ]), 'utf8')
  return { file, dir }
}

describe('PatrolRunner', () => {
  it('dispatches only the due row and survives a failing write-back', async () => {
    const { file, dir } = await fixture()
    const source = new LocalJsonSource({ path: file })
    const dispatcher = new LogDispatcher()
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'accept', title: '到期方向', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }) },
      acceptMode: 'auto',
      now: () => new Date('2026-11-10T02:00:00.000Z'),
    })
    const writeBackErrors: string[] = []
    const runner = new PatrolRunner({
      source,
      engine,
      dispatcher,
      now: () => new Date('2026-11-10T02:00:00.000Z'),
      writebackLedger: isolatedLedger(dir),
      onWriteBackError: (itemId) => writeBackErrors.push(itemId),
    })

    const summary = await runner.runOnce()
    expect(summary.admitted).toBe(1)
    expect(dispatcher.seen).toHaveLength(1)
    expect(dispatcher.seen[0]!.sourceItemId).toBe('rec-due')
    // LocalJsonSource has no durable backend, so the write-back fails without losing the work.
    expect(writeBackErrors).toEqual(['rec-due'])
  })

  it('does nothing on a second round when the row did not change', async () => {
    const { file, dir } = await fixture()
    const source = new LocalJsonSource({ path: file })
    const dispatcher = new LogDispatcher()
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'accept', title: '到期方向', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }) },
      acceptMode: 'auto',
      now: () => new Date('2026-11-10T02:00:00.000Z'),
    })
    const runner = new PatrolRunner({
      source, engine, dispatcher, now: () => new Date('2026-11-10T02:00:00.000Z'),
      writebackLedger: isolatedLedger(dir),
    })
    await runner.runOnce()
    const second = await runner.runOnce()
    expect(second.admitted).toBe(0)
    expect(dispatcher.seen).toHaveLength(1)
  })

  it('dispatches a ticket once when createEngine and PatrolRunner share a dispatcher', async () => {
    const { file, dir } = await fixture()
    const dispatcher = new LogDispatcher()
    const config = Config.parse({ allowAnyRepo: true, acceptMode: 'auto', policyVersion: 'v1' })
    const engine = createEngine(config, { dispatcher })
    const runner = new PatrolRunner({
      source: new LocalJsonSource({ path: file }),
      engine,
      dispatcher,
      now: () => new Date('2026-11-10T02:00:00.000Z'),
      writebackLedger: isolatedLedger(dir),
      dispatchLedger: new DispatchLedger({ path: join(dir, 'dispatch-ledger.jsonl') }),
    })

    const summary = await runner.runOnce()

    expect(summary.admitted).toBe(1)
    expect(summary.tickets).toHaveLength(1)
    expect(dispatcher.seen).toHaveLength(1)
    expect(dispatcher.seen[0]!.sourceItemId).toBe('rec-due')
  })

  it('writes the stage and the achievement back without touching the row\'s own next step', async () => {
    const { file, dir } = await fixture()
    const source = new LocalJsonFileSource({ path: file })
    const writeBackErrors: string[] = []
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'accept', title: '到期方向', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }) },
      acceptMode: 'auto',
      now: () => new Date('2026-11-10T02:00:00.000Z'),
    })
    const runner = new PatrolRunner({
      source,
      engine,
      dispatcher: new LogDispatcher(),
      now: () => new Date('2026-11-10T02:00:00.000Z'),
      writebackLedger: isolatedLedger(dir),
      onWriteBackError: (itemId) => writeBackErrors.push(itemId),
    })
    await runner.runOnce()
    const rows = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[]
    const row = rows.find((entry) => entry['id'] === 'rec-due')!
    expect(writeBackErrors).toEqual([])
    // The scope is not the row's next action: it must survive a round untouched.
    expect(row['nextStep']).toBe('实现到期方向的下一步')
    expect(String(row['achievement'])).toMatch(/^logged tkt_/)
  })

  it('records every held-out row and assesses none of them, telling 停跑 apart from 未填', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-patrol-stopped-'))
    const file = join(dir, 'tasks.json')
    // A table of nothing but held-out rows: two write `0`（ somebody 明确停跑），one leaves 巡检间隔
    // blank（没人填过）。旧读法把两者折成同一个 0，于是「忘了填」与「明确停跑」在判决里长得一样；
    // 现在两族各自一条：显式 0 记 `schedule-stopped`，未填记 `schedule-unset`。每行都得进判决日志，
    // 且 Assessor 一次都不能被叫到。
    await writeFile(file, JSON.stringify([
      { id: 'rec-stop-1', title: '停跑一', nextStep: '补一个单测', priority: 'P1', intervalMin: 0, authorization: '自主', approval: '已通过', currentStage: '开发', lastRun: null, repoPath: dir },
      { id: 'rec-stop-2', title: '停跑二', nextStep: '整理文档', priority: 'P2', intervalMin: 0, authorization: '自主', approval: '已通过', currentStage: '维护', lastRun: '2026-11-10T01:00:00.000Z', repoPath: dir },
      { id: 'rec-stop-3', title: '停跑三（巡检间隔为空）', nextStep: '再看看', priority: 'P2', authorization: '自主', approval: '已通过', currentStage: '验证', lastRun: null, repoPath: dir },
    ]), 'utf8')

    let assessments = 0
    const log = new DecisionLog({ path: join(dir, 'decisions.jsonl'), now: () => new Date('2026-11-10T02:00:00.000Z') })
    const dispatcher = new LogDispatcher()
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: {
        assess: async () => {
          assessments += 1
          return { kind: 'accept', title: 'x', scope: dir, reason: 'ok', rules: ['next-step-present'] }
        },
      },
      acceptMode: 'auto',
      now: () => new Date('2026-11-10T02:00:00.000Z'),
      onDecision: (decision) => { log.append(decision) },
    })
    const runner = new PatrolRunner({
      source: new LocalJsonSource({ path: file }),
      engine,
      dispatcher,
      now: () => new Date('2026-11-10T02:00:00.000Z'),
      writebackLedger: isolatedLedger(dir),
    })

    const summary = await runner.runOnce()

    // No Gate verdict, no Assessment, no dispatch, no money.
    expect(assessments).toBe(0)
    expect(summary.evaluated).toBe(0)
    // 两族各自计数：两行明确停跑，一行没填。
    expect(summary.stopped).toBe(2)
    expect(summary.unset).toBe(1)
    expect(summary.tickets).toEqual([])
    expect(dispatcher.seen).toEqual([])

    const all = (await readFile(log.path, 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
    // The first round writes one set-level snapshot marker per family in addition to the per-row
    // lines; keep row-level and set-level assertions separate.
    const setLevel = all.filter((record) => record['triggerId'] === 'stopped-set')
    const unsetLevel = all.filter((record) => record['triggerId'] === 'unset-set')
    const records = all.filter((record) => record['triggerId'] !== 'stopped-set' && record['triggerId'] !== 'unset-set' && record['triggerId'] !== 'drift-set')
    expect(setLevel).toHaveLength(1)
    expect(setLevel[0]).toMatchObject({ verdict: 'stopped', reason: 'schedule-stopped', stoppedEvent: 'snapshot', stoppedCount: 2 })
    expect(unsetLevel).toHaveLength(1)
    expect(unsetLevel[0]).toMatchObject({ verdict: 'unset', reason: 'schedule-unset', stoppedEvent: 'snapshot', stoppedCount: 1 })
    // Visibility first: every held-out row has its own record, none was filtered out of the log.
    expect(records).toHaveLength(3)
    expect(records.map((record) => record['recordId'])).toEqual(['rec-stop-1', 'rec-stop-2', 'rec-stop-3'])
    for (const record of records) {
      // 明确写 0 的两行是停跑；没填的那行是「未填」，不得再被记成停跑。
      const unset = record['recordId'] === 'rec-stop-3'
      expect(record['verdict']).toBe(unset ? 'unset' : 'stopped')
      expect(record['reason']).toBe(unset ? 'schedule-unset' : 'schedule-stopped')
      expect(record['intervalMin']).toBe(0)
      expect(record['scheduleState']).toBe(unset ? 'unset' : 'stopped')
      expect(record['roundId']).toBe(summary.roundId)
      expect(record['threadKey']).toBe(`patrol:${String(record['recordId'])}`)
      expect(record).not.toHaveProperty('wouldAccept')
      expect(record['ticketId']).toBeUndefined()
    }

    // The first round wrote the full snapshot; the next unchanged round writes nothing.
    await runner.runOnce()
    const again = (await readFile(log.path, 'utf8')).split('\n').filter((line) => line !== '')
    // The first round's markers stay in the file — the stopped set's, the unset set's and the drift
    // set's — and an unchanged second round adds nothing.
    expect(again).toHaveLength(6)
    expect(assessments).toBe(0)
  })
})
