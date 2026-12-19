/**
 * 集合级标记：停跑族与未填族同构。
 *
 * 日程拆成三态之后，引擎每轮记两族：停跑（有人写了 `0`）与未填（没人填这一格）。两族各有一套
 * 集合状态机，各有自己的集合级标记——`stopped-set` 与 `unset-set`。
 *
 * 这里钉的是同构的那一条：**两族都在集合为空时写一条 count=0 的快照**。
 *
 * 为什么空集合也要写：审计是拿决策日志回放集合的。进程重启后，新进程的第一轮就是一次全量
 * 快照；若空集合的那一轮不写标记，回放就没有新的快照轮次，上一轮的行会永远挂在审计里——
 * 「早就把间隔补好了」的行，看上去还停在「没填」。
 *
 * 钉法三条：
 *   - 空集合各写一条 count=0 的快照，字段与族名都对；
 *   - 两族各数各的，一边空一边不空时各是各的数；
 *   - 端到端：引擎写日志 → 审计回放 → 重启后旧的未填行不再残留。
 *
 * 坏样本自证红：把「空集合不写标记」那一行改回去（只给停跑族写），下面每一条都会立刻变红。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DecisionLog } from '../src/core/decision-log.ts'
import { Engine, type DecisionRecord } from '../src/core/engine.ts'
import type { Trigger } from '../src/core/model.ts'
import { DirectionPolicy } from '../src/core/policy.ts'

/** 审计脚本：顶层有动态 import，交给子进程跑最省事（与 `tests/scripts-schedule-vocabulary.spec.ts` 同一路子）。 */
const auditScript = fileURLToPath(new URL('../scripts/policy-audit.mjs', import.meta.url))

/** sha256 of the empty string: 空集合的指纹，两侧都得是它，否则审计的心跳比对永远说不匹配。 */
const EMPTY_FINGERPRINT = createHash('sha256').update('').digest('hex')

const T0 = new Date('2026-12-19T01:00:00.000Z')
const T1 = new Date('2026-12-19T02:00:00.000Z')

/** 一行被日程挡在外面的行：显式 0 与未填在引擎这里长得一样，族由传进哪一族决定。 */
function heldOutTrigger(recordId: string): Trigger {
  return {
    id: `trg_${recordId}`,
    source: 'direction-table',
    threadKey: `patrol:${recordId}`,
    at: '2026-12-19T00:00:00.000Z',
    strength: 'explicit',
    meta: { itemId: recordId, title: recordId, facts: { intervalMin: 0 } },
  }
}

/** 一台只记日志、不派活的引擎：被日程挡住的行永远不该走到 Assessor。 */
function engineWriting(log: DecisionLog | null, records: DecisionRecord[] = []): Engine {
  return new Engine({
    policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
    assessor: {
      assess: async () => {
        throw new Error('a held-out row must never reach the Assessor')
      },
    },
    onDecision: (record) => {
      records.push(record)
      log?.append(record)
    },
  })
}

/** 某族的集合级标记：它不是族里的任何一行。 */
const markersOf = (records: DecisionRecord[], setId: string): DecisionRecord[] =>
  records.filter((record) => record.triggerId === setId)

/** 跑一遍审计，拿到它回放出来的未填族。 */
function auditUnset(logPath: string): { unset: { recordId: string | null }[]; unsetState: { count: number; lastEvent: string | null } } {
  const result = spawnSync(process.execPath, [auditScript, '--file', logPath, '--json'], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout) as {
    unset: { recordId: string | null }[]
    unsetState: { count: number; lastEvent: string | null }
  }
}

describe('集合级标记：两族同构', () => {
  it('两族都在空集合时写一条 count=0 的快照', async () => {
    const records: DecisionRecord[] = []
    const engine = engineWriting(null, records)
    const summary = await engine.runRound(T0, { stopped: [], unset: [] })

    expect(summary.stopped).toBe(0)
    expect(summary.unset).toBe(0)

    const stopped = markersOf(records, 'stopped-set')
    const unset = markersOf(records, 'unset-set')
    // 各一条：空集合也留痕。
    expect(stopped).toHaveLength(1)
    expect(unset).toHaveLength(1)

    // 形状相同，只有族名（verdict / reason / triggerId）不同。
    expect(unset[0]).toMatchObject({
      triggerId: 'unset-set',
      verdict: 'unset',
      reason: 'schedule-unset',
      stoppedEvent: 'snapshot',
      stoppedCount: 0,
    })
    expect(stopped[0]).toMatchObject({
      triggerId: 'stopped-set',
      verdict: 'stopped',
      reason: 'schedule-stopped',
      stoppedEvent: 'snapshot',
      stoppedCount: 0,
    })
    // 空集合的指纹：两侧都得是 sha256('')。
    expect(unset[0]!.stoppedFingerprint).toBe(EMPTY_FINGERPRINT)
    expect(stopped[0]!.stoppedFingerprint).toBe(EMPTY_FINGERPRINT)
    // evalId 沿用本仓既有约定：<族名>_set。
    expect(unset[0]!.evalId).toBe('eval_unset_set')
    expect(stopped[0]!.evalId).toBe('eval_stopped_set')
  })

  it('两族的标记字段完全一致（同一套写法，不是一族一套）', async () => {
    const records: DecisionRecord[] = []
    const engine = engineWriting(null, records)
    await engine.runRound(T0, { stopped: [], unset: [] })

    const stopped = markersOf(records, 'stopped-set')[0]!
    const unset = markersOf(records, 'unset-set')[0]!
    expect(Object.keys(unset).sort()).toEqual(Object.keys(stopped).sort())
  })

  it('两族各数各的：一边空一边不空，各是各的数', async () => {
    const stoppedSide: DecisionRecord[] = []
    const stoppedSummary = await engineWriting(null, stoppedSide).runRound(T0, {
      stopped: [heldOutTrigger('rec-s1'), heldOutTrigger('rec-s2')],
      unset: [],
    })
    expect(stoppedSummary.stopped).toBe(2)
    expect(stoppedSummary.unset).toBe(0)
    expect(markersOf(stoppedSide, 'stopped-set')[0]).toMatchObject({ stoppedCount: 2 })
    expect(markersOf(stoppedSide, 'unset-set')[0]).toMatchObject({ stoppedCount: 0 })

    // 反过来：未填族有三行、停跑族空的。
    const unsetSide: DecisionRecord[] = []
    const unsetSummary = await engineWriting(null, unsetSide).runRound(T0, {
      stopped: [],
      unset: [heldOutTrigger('rec-u1'), heldOutTrigger('rec-u2'), heldOutTrigger('rec-u3')],
    })
    expect(unsetSummary.stopped).toBe(0)
    expect(unsetSummary.unset).toBe(3)
    expect(markersOf(unsetSide, 'stopped-set')[0]).toMatchObject({ stoppedCount: 0 })
    expect(markersOf(unsetSide, 'unset-set')[0]).toMatchObject({ stoppedCount: 3 })
  })

  it('未填族有行时，标记与那些行分列：标记不是行', async () => {
    const records: DecisionRecord[] = []
    await engineWriting(null, records).runRound(T0, { unset: [heldOutTrigger('rec-u1')] })

    const markers = markersOf(records, 'unset-set')
    expect(markers).toHaveLength(1)
    expect(markers[0]!.recordId).toBeUndefined()
    // 行级的那一条仍带自己的身份与自己的 reason。
    const row = records.find((record) => record.recordId === 'rec-u1')!
    expect(row).toMatchObject({ verdict: 'unset', reason: 'schedule-unset', stoppedEvent: 'snapshot', stoppedCount: 1 })
  })
})

describe('集合级标记：重启后不留旧行', () => {
  it('重启后未填族空了：审计不再挂着旧的未填行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-schedule-marker-'))
    const logPath = join(dir, 'decisions.jsonl')
    const log = new DecisionLog({ path: logPath })

    // 进程 A：两行没填。
    await engineWriting(log).runRound(T0, { unset: [heldOutTrigger('rec-u1'), heldOutTrigger('rec-u2')] })

    // 只有进程 A 的日志时，审计列着这两行——它们确实还没填。
    const before = auditUnset(logPath)
    expect(before.unset.map((row) => row.recordId)).toEqual(['rec-u1', 'rec-u2'])
    expect(before.unsetState.count).toBe(2)

    // 进程 B（重启）：两行都补好了，未填族空了。
    await engineWriting(log).runRound(T1, { unset: [] })

    // 审计靠那条 count=0 的快照清场：旧的未填行不再残留。
    const after = auditUnset(logPath)
    expect(after.unset).toEqual([])
    expect(after.unsetState.count).toBe(0)
  })

  it('重启后停跑族空了也一样：旧的停跑行不再残留', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-schedule-marker-'))
    const logPath = join(dir, 'decisions.jsonl')
    const log = new DecisionLog({ path: logPath })

    await engineWriting(log).runRound(T0, { stopped: [heldOutTrigger('rec-s1')] })
    await engineWriting(log).runRound(T1, { stopped: [] })

    const result = spawnSync(process.execPath, [auditScript, '--file', logPath, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as { stopped: { recordId: string | null }[]; stoppedState: { count: number } }
    expect(audit.stopped).toEqual([])
    expect(audit.stoppedState.count).toBe(0)
  })
})
