/**
 * `scripts/` 里的日程读法：三态只有一处判据。
 *
 * 本仓把「显式 0 = 停跑」与「没填 = 忘了填」拆成两族之后，`src/core/schedule.ts` 是唯一
 * 的事实源（`scheduleStateOf()`），两个 reason 住在 `SCHEDULE_REASONS`。但 `scripts/` 下
 * 曾有四处仍在用旧折叠（`intervalMin <= 0` 一律当停跑），于是「21 行忘了填」在测量与
 * 审计里彻底消失——它们被算成了「有人停掉的」。
 *
 * 本文件把那四处的读法钉住，每处各钉三态（`set` / `stopped` / `unset`），外加空集合
 * 标记一例（没有未填行时也要写一条 count=0 的快照，否则重启后旧行一直挂着）。
 *
 * 钉法：`.ts` 脚本直接 import（与 `tests/local-json-round.spec.ts` 同一路子）；两个
 * `.mjs` 脚本走子进程（`tests/policy-audit.spec.ts` 的老路子）——它们的顶层有动态
 * import，交给子进程最省事，也不用在测试里复刻它们的加载环境。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  SCHEDULE_FAMILIES,
  emptyScheduleSetMarker,
  riskIntervalOf,
  scheduleSetFingerprint,
  scheduleStateOfCell,
} from '../scripts/schedule-families.ts'
import { runLocalJsonRound } from '../scripts/local-json-round.ts'
import { runDriftFixPlan } from '../scripts/drift-fix-plan.ts'
import { itemIsStopped, itemIsUnset, itemScheduleState } from '../src/mapping.ts'
import { normalizeItem } from '../src/source/provider.ts'

const auditScript = fileURLToPath(new URL('../scripts/policy-audit.mjs', import.meta.url))
const triageScript = fileURLToPath(new URL('../scripts/policy-triage-check.mjs', import.meta.url))

/** sha256 of the empty string: the digest of an empty set, on both sides. */
const EMPTY_FINGERPRINT = createHash('sha256').update('').digest('hex')

/** A local-json direction file with the three schedule states, one row each. */
function localJsonFile(rows: Record<string, unknown>[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-schedule-scripts-')), 'items.json')
  writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
  return file
}

/** One row per schedule state. `intervalMin` absent = the cell nobody filled in. */
function threeStateRows(): Record<string, unknown>[] {
  return [
    { id: 'rec-set', title: '在跑', nextStep: '做点事', priority: 'P1', intervalMin: 60, authorization: '自主', repoPath: '' },
    { id: 'rec-stopped', title: '停跑', nextStep: '做点事', priority: 'P1', intervalMin: 0, authorization: '自主', repoPath: '' },
    { id: 'rec-unset', title: '没填', nextStep: '做点事', priority: 'P1', authorization: '自主', repoPath: '' },
  ]
}

describe('共享读法：三态只有一处判据', () => {
  it('空单元格 = 未填（unset），不是停跑', () => {
    expect(scheduleStateOfCell('')).toBe('unset')
    expect(scheduleStateOfCell('   ')).toBe('unset')
    expect(scheduleStateOfCell('abc')).toBe('unset')
  })

  it('显式 0 = 停跑（stopped）', () => {
    expect(scheduleStateOfCell('0')).toBe('stopped')
  })

  it('正数 = 在跑（set）', () => {
    expect(scheduleStateOfCell('180')).toBe('set')
  })

  it('行的读法与单元格读法同源（itemScheduleState → src/core/schedule.ts）', () => {
    expect(itemScheduleState(normalizeItem({ id: 'a', intervalMin: 60 }))).toBe('set')
    expect(itemScheduleState(normalizeItem({ id: 'b', intervalMin: 0 }))).toBe('stopped')
    expect(itemScheduleState(normalizeItem({ id: 'c', intervalMin: undefined }))).toBe('unset')
    expect(itemIsStopped(normalizeItem({ id: 'b', intervalMin: 0 }))).toBe(true)
    expect(itemIsStopped(normalizeItem({ id: 'c', intervalMin: undefined }))).toBe(false)
    expect(itemIsUnset(normalizeItem({ id: 'c', intervalMin: undefined }))).toBe(true)
  })

  it('漂移风险只认「在不在跑」：未填与停跑都不在跑（riskIntervalOf）', () => {
    expect(riskIntervalOf('set', 60)).toBe(60)
    expect(riskIntervalOf('stopped', 0)).toBe(0)
    expect(riskIntervalOf('unset', 0)).toBe(0)
  })
})

describe('空集合标记：没有未填行时也要写一条 count=0 的快照', () => {
  it('形状与引擎写的那条完全一致', () => {
    const marker = emptyScheduleSetMarker(SCHEDULE_FAMILIES.unset, 'rnd_test_1')
    expect(marker.triggerId).toBe('unset-set')
    expect(marker.verdict).toBe('unset')
    expect(marker.reason).toBe('schedule-unset')
    expect(marker.stoppedEvent).toBe('snapshot')
    expect(marker.stoppedCount).toBe(0)
    // 空集合的指纹：两侧都得是 sha256('')，否则审计的心跳比对永远说不匹配。
    expect(marker.stoppedFingerprint).toBe(EMPTY_FINGERPRINT)
    expect(scheduleSetFingerprint([])).toBe(EMPTY_FINGERPRINT)
  })

  it('两族的 reason 来自事实源，不是脚本自己拼的字符串', () => {
    expect(SCHEDULE_FAMILIES.stopped.reason).toBe('schedule-stopped')
    expect(SCHEDULE_FAMILIES.unset.reason).toBe('schedule-unset')
    expect(SCHEDULE_FAMILIES.stopped.setId).toBe('stopped-set')
    expect(SCHEDULE_FAMILIES.unset.setId).toBe('unset-set')
  })
})

describe('local-json-round：未填族进日志，空集合也写标记', () => {
  it('未填的行各写一条 verdict=unset / reason=schedule-unset', async () => {
    const file = localJsonFile(threeStateRows())
    const result = await runLocalJsonRound({ file, anyRepo: true })
    const unsetLines = result.decisions.filter((decision) => decision.verdict === 'unset')
    const stoppedLines = result.decisions.filter((decision) => decision.verdict === 'stopped')
    expect(unsetLines.map((line) => line.recordId)).toContain('rec-unset')
    expect(unsetLines.every((line) => line.reason === 'schedule-unset')).toBe(true)
    expect(stoppedLines.map((line) => line.recordId)).toContain('rec-stopped')
    expect(stoppedLines.every((line) => line.reason === 'schedule-stopped')).toBe(true)
    // 未填的行不进 Gate：它们一个 observed / ignored 都没有。
    expect(result.decisions.some((decision) => decision.recordId === 'rec-unset' && decision.verdict !== 'unset')).toBe(false)
    expect(result.counts.stopped).toBe(1)
    expect(result.counts.unset).toBe(1)
  })

  it('没有未填行时，空集合标记仍然写一条（否则重启后旧行一直挂着）', async () => {
    const file = localJsonFile(threeStateRows().filter((row) => row.id !== 'rec-unset'))
    const result = await runLocalJsonRound({ file, anyRepo: true })
    const marker = result.decisions.find((decision) => decision.triggerId === 'unset-set')
    expect(marker).toBeDefined()
    expect(marker?.verdict).toBe('unset')
    expect(marker?.stoppedCount).toBe(0)
    expect(marker?.stoppedFingerprint).toBe(EMPTY_FINGERPRINT)
    expect(result.counts.unset).toBe(0)
  })
})

describe('drift-fix-plan：停跑与未填分开数', () => {
  it('旧折叠（intervalMin <= 0）会把没填的行算成停跑', async () => {
    const file = localJsonFile(threeStateRows())
    const result = await runDriftFixPlan({ file, anyRepo: true })
    expect(result.stopped).toBe(1)
    expect(result.unset).toBe(1)
    // 三行里只有一行在跑。
    expect(result.due).toBe(1)
  })
})

describe('policy-audit（子进程）：回放未填族', () => {
  const jsonl = (lines: object[]): string => lines.map((line) => JSON.stringify(line)).join('\n')

  it('unset 行与 stopped 行分列两节', () => {
    const content = jsonl([
      { ts: '2026-12-19T01:00:00.000Z', roundId: 'r1', triggerId: 'trg-stop', recordId: 'rec-stop', verdict: 'stopped', reason: 'schedule-stopped', intervalMin: 0, stoppedEvent: 'snapshot', stoppedCount: 1, stoppedFingerprint: 'x' },
      { ts: '2026-12-19T01:00:00.000Z', roundId: 'r1', triggerId: 'trg-unset', recordId: 'rec-unset', verdict: 'unset', reason: 'schedule-unset', intervalMin: 0, stoppedEvent: 'snapshot', stoppedCount: 1, stoppedFingerprint: 'x' },
    ])
    const dir = mkdtempSync(join(tmpdir(), 'dsh-schedule-audit-'))
    const file = join(dir, 'decisions.jsonl')
    writeFileSync(file, content, 'utf8')
    const result = spawnSync(process.execPath, [auditScript, '--file', file, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as {
      verdicts: Record<string, number>
      reasons: Record<string, number>
      stopped: { recordId: string | null }[]
      unset: { recordId: string | null }[]
    }
    expect(audit.verdicts.unset).toBe(1)
    expect(audit.reasons['schedule-unset']).toBe(1)
    expect(audit.stopped.map((row) => row.recordId)).toEqual(['rec-stop'])
    expect(audit.unset.map((row) => row.recordId)).toEqual(['rec-unset'])
  })

  it('空集合标记把上一轮的未填行清掉', () => {
    const content = jsonl([
      { ts: '2026-12-19T01:00:00.000Z', roundId: 'r1', triggerId: 'trg-unset', recordId: 'rec-unset', verdict: 'unset', reason: 'schedule-unset', intervalMin: 0, stoppedEvent: 'snapshot', stoppedCount: 1, stoppedFingerprint: 'x' },
      { ts: '2026-12-19T02:00:00.000Z', roundId: 'r2', triggerId: 'unset-set', verdict: 'unset', reason: 'schedule-unset', stoppedEvent: 'snapshot', stoppedCount: 0, stoppedFingerprint: EMPTY_FINGERPRINT },
    ])
    const dir = mkdtempSync(join(tmpdir(), 'dsh-schedule-audit-'))
    const file = join(dir, 'decisions.jsonl')
    writeFileSync(file, content, 'utf8')
    const result = spawnSync(process.execPath, [auditScript, '--file', file, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as { unset: unknown[]; unsetState: { count: number } }
    expect(audit.unset).toEqual([])
    expect(audit.unsetState.count).toBe(0)
  })
})

describe('policy-triage-check（子进程）：三态读法', () => {
  /** Runs the script's exported readers in a child process: its top-level dynamic imports are its own business. */
  function readVerdicts(intervalMin: string): { structured: string | null; replay: string } {
    const source = [
      `const m = await import(${JSON.stringify(pathToFileURL(triageScript).href)})`,
      'const facts = { intervalMin: process.argv[1], nextStep: "做点事", authorization: "自主", approval: "已通过", repoPath: "D:/tmp/x" }',
      'process.stdout.write(JSON.stringify({ structured: m.structuredVerdict(facts), replay: m.replayVerdict(facts) }))',
    ].join('\n')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, intervalMin], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    return JSON.parse(result.stdout) as { structured: string | null; replay: string }
  }

  it('显式 0 = schedule-stopped，空单元格 = schedule-unset，正数 = would-accept', () => {
    expect(readVerdicts('0').replay).toBe('schedule-stopped')
    expect(readVerdicts('').replay).toBe('schedule-unset')
    expect(readVerdicts('abc').replay).toBe('schedule-unset')
    expect(readVerdicts('180').replay).toBe('would-accept')
  })

  it('结构化口径：两族都不进这一轮，但都算 excluded', () => {
    expect(readVerdicts('0').structured).toBe('excluded')
    expect(readVerdicts('').structured).toBe('excluded')
    expect(readVerdicts('180').structured).toBeNull()
  })
})
