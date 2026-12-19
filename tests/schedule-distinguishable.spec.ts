/**
 * 「未填巡检间隔」与「显式 0 停跑」必须可分。
 *
 * 旧读法把两种格子折成同一个 0，于是 21 行「忘了填」和 21 行「明确停跑」在判决里长得一模一样，
 * 人没法知道该去补哪一格。这一组用例钉住三件事：
 *   - 显式 0 仍然是停跑（`schedule-stopped`），语义不变；
 *   - 未填是另一种判决（`schedule-unset`），在判决日志里看得见；
 *   - 正数照旧到期。
 *
 * 「坏样本自证红」：每一条断言都写死了 reason 的名字，谁把两种读法合回去，测试立刻变红。
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/core/engine.ts'
import { DecisionLog } from '../src/core/decision-log.ts'
import { DirectionPolicy, type DirectionFacts } from '../src/core/policy.ts'
import { LogDispatcher } from '../src/dispatch.ts'
import { itemFacts, itemIsDue, itemIsStopped, itemIsUnset, itemScheduleState } from '../src/mapping.ts'
import { PatrolRunner } from '../src/runner.ts'
import { LocalJsonSource } from '../src/source/local-json.ts'
import { normalizeItem, type DirectionItem } from '../src/source/provider.ts'
import type { Thread, Trigger } from '../src/core/model.ts'

const now = new Date('2026-11-10T02:00:00.000Z')

function row(overrides: Record<string, unknown> = {}): DirectionItem {
  return normalizeItem({
    id: 'rec1', title: '示例', nextStep: '做事', priority: 'P1', intervalMin: 60,
    authorization: '自主', collaboration: 'sparse', approval: '已通过', currentStage: '开发',
    lastRun: null, ...overrides,
  })
}

/** A row whose 巡检间隔 cell says nothing usable. */
const unsetRow = row({ id: 'rec-unset', intervalMin: undefined })
/** A row whose 巡检间隔 cell says 0 — somebody parked it on purpose. */
const stoppedRow = row({ id: 'rec-stopped', intervalMin: 0 })
/** A row with a real interval. */
const runningRow = row({ id: 'rec-running', intervalMin: 60 })

describe('巡检间隔：读格子', () => {
  it('reads a missing cell as 未填, not as 停跑', () => {
    expect(unsetRow.scheduleState).toBe('unset')
    expect(unsetRow.intervalMin).toBe(0)
  })

  it('reads a blank cell as 未填', () => {
    expect(row({ intervalMin: '' }).scheduleState).toBe('unset')
    expect(row({ intervalMin: '   ' }).scheduleState).toBe('unset')
    expect(row({ intervalMin: null }).scheduleState).toBe('unset')
  })

  it('reads an explicit 0 as 停跑', () => {
    expect(stoppedRow.scheduleState).toBe('stopped')
    expect(row({ intervalMin: '0' }).scheduleState).toBe('stopped')
  })

  it('reads a positive interval as 在跑', () => {
    expect(runningRow.scheduleState).toBe('set')
    expect(runningRow.intervalMin).toBe(60)
  })

  // 写了但不是能用的间隔：照样是没填好，不能说 somebody 把它停了。
  it('reads an unusable value as 未填 rather than as 停跑', () => {
    expect(row({ intervalMin: -5 }).scheduleState).toBe('unset')
    expect(row({ intervalMin: 'abc' }).scheduleState).toBe('unset')
  })
})

describe('巡检间隔：判定', () => {
  it('stops only an explicit 0', () => {
    expect(itemIsStopped(stoppedRow)).toBe(true)
    expect(itemIsStopped(unsetRow)).toBe(false)
    expect(itemIsStopped(runningRow)).toBe(false)
  })

  it('marks the 未填 rows as unset', () => {
    expect(itemIsUnset(unsetRow)).toBe(true)
    expect(itemIsUnset(stoppedRow)).toBe(false)
    expect(itemIsUnset(runningRow)).toBe(false)
  })

  it('keeps the three states apart in the schedule state itself', () => {
    expect(itemScheduleState(stoppedRow)).toBe('stopped')
    expect(itemScheduleState(unsetRow)).toBe('unset')
    expect(itemScheduleState(runningRow)).toBe('set')
  })

  it('makes neither a stopped nor an unset row due', () => {
    expect(itemIsDue(stoppedRow, now)).toBe(false)
    expect(itemIsDue(unsetRow, now)).toBe(false)
  })

  it('makes a positive interval due on its own clock', () => {
    expect(itemIsDue(runningRow, now)).toBe(true)
    expect(itemIsDue(row({ intervalMin: 60, lastRun: '2026-11-10T01:30:00.000Z' }), now)).toBe(false)
    expect(itemIsDue(row({ intervalMin: 60, lastRun: '2026-11-10T00:00:00.000Z' }), now)).toBe(true)
  })

  // 一行没有 state 的老行 / 手搓行，沿用旧读法：非正数 = 停跑。
  it('reads a row that states no schedule at all as stopped', () => {
    const hand = { ...stoppedRow, scheduleState: undefined }
    expect(itemScheduleState(hand)).toBe('stopped')
    expect(itemIsStopped(hand)).toBe(true)
  })
})

describe('巡检间隔：过闸', () => {
  const thread: Thread = { key: 'patrol:rec1', source: 'direction-table', triggerIds: ['trg1'] }

  function facts(overrides: Partial<DirectionFacts> = {}): DirectionFacts {
    return {
      authorization: '自主', collaboration: 'sparse', approval: '已通过', priority: 'P1',
      fake: false, nextStepPresent: true, intervalMin: 60,
      // The repo layer and the action layer are separate refusals; this test is about the schedule.
      repoExists: {
        raw: 'D:\\gitAll\\dsh-patrol', exists: true, kind: 'directory',
        normalizedPath: 'D:\\gitAll\\dsh-patrol', reason: 'repo-exists-ok', candidates: [],
      },
      actionFacts: {
        kind: 'repo-code', source: 'text', matched: ['实现'], evidence: '把下一步做完',
        field: '下一步', reason: '「下一步」里是仓内可做的动作', alternatives: [],
      },
      ...overrides,
    }
  }

  function triggerOf(fact: DirectionFacts): Trigger {
    return {
      id: 'trg1', source: 'direction-table', threadKey: thread.key, at: '2026-11-10T00:00:00.000Z',
      strength: 'explicit', meta: { origin: 'row:rec1', facts: fact },
    }
  }

  const policy = new DirectionPolicy({ version: 'v1', allowAnyRepo: true })

  it('refuses an explicit 0 with schedule-stopped, as before', () => {
    const result = policy.gate(triggerOf(facts({ intervalMin: 0 })), thread, [])
    expect(result.admissible).toBe(false)
    if (!result.admissible) expect(result.reason).toBe('schedule-stopped')
  })

  it('refuses an unset schedule with schedule-unset, not with schedule-stopped', () => {
    const result = policy.gate(triggerOf(facts({ intervalMin: 0, scheduleState: 'unset' })), thread, [])
    expect(result.admissible).toBe(false)
    if (!result.admissible) {
      expect(result.reason).toBe('schedule-unset')
      // 坏样本自证红：两种读法一旦合回去，这条断言立刻变红。
      expect(result.reason).not.toBe('schedule-stopped')
    }
  })

  // 事实里根本没有这一格（手搓 facts）＝没填好，不是被停掉。
  it('refuses a missing schedule fact with schedule-unset', () => {
    const withoutInterval = facts()
    delete (withoutInterval as { intervalMin?: number }).intervalMin
    const result = policy.gate(triggerOf(withoutInterval), thread, [])
    expect(result.admissible).toBe(false)
    if (!result.admissible) expect(result.reason).toBe('schedule-unset')
  })

  it('admits a row with a positive interval', () => {
    const result = policy.gate(triggerOf(facts({ intervalMin: 60, scheduleState: 'set' })), thread, [])
    expect(result.admissible).toBe(true)
  })

  // 这一格的状态要一路走到 facts 里，Gate 才知道自己读的是哪一种。
  it('carries the schedule state into the facts', () => {
    expect(itemFacts(unsetRow)).toMatchObject({ intervalMin: 0, scheduleState: 'unset' })
    expect(itemFacts(stoppedRow)).toMatchObject({ intervalMin: 0, scheduleState: 'stopped' })
    expect(itemFacts(runningRow)).toMatchObject({ intervalMin: 60, scheduleState: 'set' })
  })
})

describe('巡检间隔：一轮巡检', () => {
  async function fixture(): Promise<{ file: string; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-patrol-schedule-'))
    const file = join(dir, 'tasks.json')
    await writeFile(file, JSON.stringify([
      // 显式 0： somebody 写明了「这行停跑」。
      { id: 'rec-stopped', title: '停跑', nextStep: '实现这个方向的下一步', priority: 'P1', intervalMin: 0, authorization: '自主', approval: '已通过', lastRun: null, repoPath: dir },
      // 未填： 没人写过这一格。
      { id: 'rec-unset', title: '忘填', nextStep: '实现这个方向的下一步', priority: 'P1', authorization: '自主', approval: '已通过', lastRun: null, repoPath: dir },
      // 正数： 照旧到期。
      { id: 'rec-running', title: '在跑', nextStep: '实现这个方向的下一步', priority: 'P1', intervalMin: 60, authorization: '自主', approval: '已通过', lastRun: null, repoPath: dir },
    ]), 'utf8')
    return { file, dir }
  }

  it('writes two different verdicts for the two kinds of empty interval', async () => {
    const { file } = await fixture()
    const logPath = join(file, '..', 'decisions.jsonl')
    const log = new DecisionLog({ path: logPath })
    let assessed = 0
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
      assessor: {
        assess: async () => {
          assessed += 1
          return { kind: 'accept', title: '在跑', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }
        },
      },
      acceptMode: 'auto',
      now: () => now,
      onDecision: (decision) => { log.append(decision) },
    })
    const runner = new PatrolRunner({
      source: new LocalJsonSource({ path: file }),
      engine,
      dispatcher: new LogDispatcher(),
      now: () => now,
    })

    const summary = await runner.runOnce()

    // 两族各自一行，reason 不重样。
    expect(summary.stopped).toBe(1)
    expect(summary.unset).toBe(1)
    // 只有在跑的那行进了评估。
    expect(assessed).toBe(1)

    const lines = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    const stopped = lines.find((entry) => entry['recordId'] === 'rec-stopped')
    const unset = lines.find((entry) => entry['recordId'] === 'rec-unset')

    expect(stopped).toMatchObject({ verdict: 'stopped', reason: 'schedule-stopped', intervalMin: 0, scheduleState: 'stopped' })
    expect(unset).toMatchObject({ verdict: 'unset', reason: 'schedule-unset', intervalMin: 0, scheduleState: 'unset' })
    // 坏样本自证红：未填的行不得再被记成停跑。
    expect(unset!['reason']).not.toBe('schedule-stopped')
    expect(unset!['verdict']).not.toBe('stopped')

    // 集合标记也分族：审计靠它们分清「哪些行停跑」「哪些行忘填」。
    expect(lines.some((entry) => entry['triggerId'] === 'stopped-set' && entry['stoppedCount'] === 1)).toBe(true)
    expect(lines.some((entry) => entry['triggerId'] === 'unset-set' && entry['stoppedCount'] === 1)).toBe(true)
  })

  it('does not re-log an unchanged unset set every round', async () => {
    const { file } = await fixture()
    const logPath = join(file, '..', 'decisions.jsonl')
    const log = new DecisionLog({ path: logPath })
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v1', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'accept', title: '在跑', scope: 'D:\\gitAll\\demo', reason: 'ok', rules: ['next-step-present'] }) },
      acceptMode: 'auto',
      now: () => now,
      onDecision: (decision) => { log.append(decision) },
    })
    const runner = new PatrolRunner({ source: new LocalJsonSource({ path: file }), engine, dispatcher: new LogDispatcher(), now: () => now })

    await runner.runOnce()
    await runner.runOnce()

    const lines = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    // 未填行只在第一轮记了一行：集合状态机，不是一轮一行。
    expect(lines.filter((entry) => entry['recordId'] === 'rec-unset')).toHaveLength(1)
  })
})
