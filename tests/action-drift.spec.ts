/**
 * The action-column drift self-check: the column says one kind, the row's own cells say another.
 *
 * Three things are pinned here, because each of them can rot silently:
 *
 *   1. the reading — a legal column that disagrees with the word list is drift; an unwritten
 *      column, an illegal value and an unreadable row are not (the four-state tally owns those);
 *   2. the set — drift is a set state machine, exactly like the stopped set: a snapshot on the
 *      first round, `added` / `removed` afterwards, a heartbeat when the set stands still;
 *   3. the audit — `scripts/policy-audit.mjs` digests the set with its own copy of the rule, and
 *      the two must agree, or the audit would report a set the engine never wrote.
 *
 * The third point is why the audit script is run as a CLI here: the same file, the same flags,
 * the same output a human runs.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { detectActionDrift, driftDirection, driftFingerprintOf, type ActionDrift } from '../src/core/action-drift.ts'
import { DRIFT_RISK_ORDER, type ActionFix } from '../src/core/drift-fix.ts'
import { DecisionLog } from '../src/core/decision-log.ts'
import { Engine, type DecisionRecord } from '../src/core/engine.ts'
import type { ActionField, ActionKind } from '../src/core/action-facts.ts'
import type { Trigger } from '../src/core/model.ts'
import { DirectionPolicy } from '../src/core/policy.ts'

const auditScript = fileURLToPath(new URL('../scripts/policy-audit.mjs', import.meta.url))

/** One drift fact, built by hand the way the detector builds one. */
function drift(columnKind: ActionKind, proseKind: ActionKind, proseField: ActionField = '下一步'): ActionDrift {
  return {
    columnKind,
    proseKind,
    proseField,
    proseEvidence: '示例证据',
    direction: driftDirection(columnKind, proseKind),
  }
}

/** A row as the engine sees it: the column was read, so the action source is `column`. */
function rowTrigger(recordId: string, columnKind: ActionKind, intervalMin = 60): Trigger {
  return {
    id: `trg_${recordId}_${columnKind}`,
    source: 'direction-table',
    threadKey: `patrol:${recordId}`,
    at: '2026-12-06T00:00:00.000Z',
    strength: 'explicit',
    meta: {
      itemId: recordId,
      title: recordId,
      facts: { intervalMin, actionFacts: { kind: columnKind, source: 'column' } },
    },
  }
}

/** The recommended edit, built by hand the way a plan carries it. */
function fix(value: string, overrides: Partial<ActionFix> = {}): ActionFix {
  return {
    cls: 'plan',
    target: 'column',
    field: '动作类型',
    value,
    why: '示例理由',
    alternative: { target: 'prose', field: '下一步', value: '', why: '示例另一条路' },
    ...overrides,
  }
}

function driftEngine(driftHeartbeatMs = 12 * 60 * 60 * 1000): { engine: Engine; records: DecisionRecord[] } {
  const records: DecisionRecord[] = []
  const engine = new Engine({
    policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
    assessor: {
      assess: async () => {
        throw new Error('this test judges no row')
      },
    },
    driftHeartbeatMs,
    onDecision: (record) => { records.push(record) },
  })
  return { engine, records }
}

/** The set-level marker (`triggerId=drift-set`) is never counted as a row. */
const setLevel = (records: DecisionRecord[]): DecisionRecord[] => records.filter((record) => record.triggerId === 'drift-set')
// The stopped set and the unset set have a set-level marker of their own; no family's marker is a
// row of another.
const rowLevel = (records: DecisionRecord[]): DecisionRecord[] =>
  records.filter((record) => record.triggerId !== 'drift-set' && record.triggerId !== 'stopped-set' && record.triggerId !== 'unset-set')

const T0 = new Date('2026-12-06T01:00:00.000Z')

describe('the drift reading', () => {
  it('says nothing when the column was never written', () => {
    expect(detectActionDrift({ actionType: undefined, nextStep: '实现新功能' })).toBeUndefined()
    expect(detectActionDrift({ actionType: '', nextStep: '实现新功能' })).toBeUndefined()
  })

  it('says nothing when the column holds a value that is not a kind', () => {
    // `auto` is `invalid`, not a kind: the four-state tally owns it, and a typo must not be
    // reported as "the column disagrees with the row".
    expect(detectActionDrift({ actionType: 'auto', nextStep: '现场导入候选包' })).toBeUndefined()
    expect(detectActionDrift({ actionType: '待定', nextStep: '现场导入候选包' })).toBeUndefined()
  })

  it('says nothing when the column and the row agree', () => {
    expect(detectActionDrift({ actionType: 'repo-code', nextStep: '实现新的解析逻辑' })).toBeUndefined()
  })

  it('says nothing when the word list cannot read the row', () => {
    expect(detectActionDrift({ actionType: 'repo-code', nextStep: '复核完成，无漂移' })).toBeUndefined()
  })

  it('names a column that lets through what the row forbids', () => {
    const found = detectActionDrift({ actionType: 'repo-code', nextStep: '现场导入同音候选包，试用一段时间' })
    expect(found).toMatchObject({
      columnKind: 'repo-code',
      proseKind: 'field-ops',
      proseField: '下一步',
      direction: 'column-looser',
    })
  })

  it('names a column that blocks what the row allows', () => {
    const found = detectActionDrift({ actionType: 'field-ops', nextStep: '实现新的解析逻辑' })
    expect(found).toMatchObject({
      columnKind: 'field-ops',
      proseKind: 'repo-code',
      direction: 'column-tighter',
    })
  })

  it('names a column that is simply off', () => {
    const found = detectActionDrift({ actionType: 'repo-code', nextStep: '补一份说明文档' })
    expect(found).toMatchObject({ columnKind: 'repo-code', proseKind: 'repo-doc', direction: 'column-other' })
  })

  it('reads the whole row, not only 下一步', () => {
    // A pending decision still written in 用户批注 is the row saying "not yet" — the column that
    // says `repo-code` is the one that has to change.
    const found = detectActionDrift({
      actionType: 'repo-code',
      nextStep: '实现接口解析',
      userNote: '等用户拍板后再发',
    })
    expect(found).toMatchObject({ proseKind: 'decision', proseField: '用户批注', direction: 'column-looser' })
  })

  it('normalises a rescued cell before comparing it', () => {
    // ` Repo-Code ` reads as `repo-code` (trim + case fold), so it is compared as that kind.
    expect(detectActionDrift({ actionType: ' Repo-Code ', nextStep: '现场导入候选包' })).toMatchObject({
      columnKind: 'repo-code',
      proseKind: 'field-ops',
    })
  })
})

describe('the drift set in the decision log', () => {
  it('writes the full set on the first round: one set-level marker plus one line per row', async () => {
    const { engine, records } = driftEngine()
    const summary = await engine.runRound(T0, {
      drift: [
        { trigger: rowTrigger('rec-b', 'repo-code'), drift: drift('repo-code', 'field-ops') },
        { trigger: rowTrigger('rec-a', 'release'), drift: drift('release', 'repo-code') },
      ],
    })

    expect(summary.drift).toBe(2)
    // The drift set is not a verdict: no row was judged.
    expect(summary.evaluated).toBe(0)
    expect(summary.ignored).toBe(0)
    expect(setLevel(records)).toHaveLength(1)
    expect(setLevel(records)[0]).toMatchObject({
      triggerId: 'drift-set',
      verdict: 'drift',
      reason: 'action-column-drift',
      driftEvent: 'snapshot',
      driftCount: 2,
    })
    const rows = rowLevel(records)
    expect(rows.map((record) => record.recordId)).toEqual(['rec-a', 'rec-b'])
    expect(rows[0]).toMatchObject({
      verdict: 'drift',
      reason: 'action-column-drift',
      driftEvent: 'snapshot',
      driftCount: 2,
      actionDrift: { columnKind: 'release', proseKind: 'repo-code', direction: 'column-tighter' },
      // The column was read, so the source marker says so.
      actionSource: 'column',
    })
    expect(rows[0]!.driftFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[0]!.driftFingerprint).toBe(rows[1]!.driftFingerprint)
    expect(setLevel(records)[0]!.driftFingerprint).toBe(rows[0]!.driftFingerprint)
  })

  it('writes a count=0 marker when a fresh process has an empty drift set', async () => {
    const { engine, records } = driftEngine()
    const summary = await engine.runRound(T0, { drift: [] })

    expect(summary.drift).toBe(0)
    expect(rowLevel(records)).toHaveLength(0)
    expect(setLevel(records)).toHaveLength(1)
    expect(setLevel(records)[0]).toMatchObject({ triggerId: 'drift-set', driftEvent: 'snapshot', driftCount: 0 })
  })

  it('stays silent on the next round when the set did not change', async () => {
    const { engine, records } = driftEngine()
    const rows = [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') }]
    await engine.runRound(T0, { drift: rows })
    await engine.runRound(new Date(T0.getTime() + 60 * 60 * 1000), { drift: rows })

    expect(setLevel(records)).toHaveLength(1)
    expect(rowLevel(records)).toHaveLength(1)
  })

  it('writes one `added` line when a row starts drifting', async () => {
    const { engine, records } = driftEngine()
    await engine.runRound(T0, { drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') }] })
    await engine.runRound(new Date(T0.getTime() + 60 * 60 * 1000), {
      drift: [
        { trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') },
        { trigger: rowTrigger('rec-b', 'repo-code'), drift: drift('repo-code', 'secret') },
      ],
    })

    const rows = rowLevel(records)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ recordId: 'rec-b', driftEvent: 'added', driftCount: 2 })
    // Only the snapshot round writes a set-level marker.
    expect(setLevel(records)).toHaveLength(1)
  })

  it('writes one `removed` line when a row stops drifting', async () => {
    const { engine, records } = driftEngine()
    await engine.runRound(T0, {
      drift: [
        { trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') },
        { trigger: rowTrigger('rec-b', 'repo-code'), drift: drift('repo-code', 'secret') },
      ],
    })
    const summary = await engine.runRound(new Date(T0.getTime() + 60 * 60 * 1000), {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') }],
    })

    expect(summary.drift).toBe(1)
    const rows = rowLevel(records)
    expect(rows).toHaveLength(3)
    expect(rows[2]).toMatchObject({ recordId: 'rec-b', driftEvent: 'removed', driftCount: 1 })
  })

  it('carries the recommended edit on the line', async () => {
    const { engine, records } = driftEngine()
    await engine.runRound(T0, {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('field-ops') }],
    })

    // The log is read by people who do not have the table in front of them: the line has to say
    // which cell to edit, not only that the row drifted.
    expect(rowLevel(records)[0]!.actionFix).toMatchObject({
      cls: 'plan',
      target: 'column',
      field: '动作类型',
      value: 'field-ops',
    })
  })

  it('carries the risk tier, so the log says which row to fix first', async () => {
    const { engine, records } = driftEngine()
    await engine.runRound(T0, {
      drift: [{
        trigger: rowTrigger('rec-a', 'repo-code'),
        drift: drift('repo-code', 'field-ops'),
        fix: fix('field-ops'),
        risk: 'looser-running',
      }],
    })

    expect(rowLevel(records)[0]!.actionRisk).toBe('looser-running')
  })

  it('writes one `updated` line when a drifted row changes its mind', async () => {
    const { engine, records } = driftEngine()
    await engine.runRound(T0, {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('field-ops') }],
    })
    // The row stays drifted, but the answer moved: the row's own cells were rewritten, so the
    // disagreement is the same and the edit is not. A log that kept the first answer would be
    // answering a question nobody asked any more.
    await engine.runRound(new Date(T0.getTime() + 60 * 60 * 1000), {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('下一步', { target: 'prose', field: '下一步' }) }],
    })

    const rows = rowLevel(records)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ recordId: 'rec-a', driftEvent: 'updated', driftCount: 1 })
    expect(rows[1]!.actionFix).toMatchObject({ target: 'prose', field: '下一步' })
    // The set itself did not change, so no set-level marker was written.
    expect(setLevel(records)).toHaveLength(1)
  })

  it('writes one heartbeat when the unchanged set reaches the period', async () => {
    const { engine, records } = driftEngine(60 * 60 * 1000)
    const rows = [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') }]
    await engine.runRound(T0, { drift: rows })
    await engine.runRound(new Date(T0.getTime() + 30 * 60 * 1000), { drift: rows })
    expect(setLevel(records)).toHaveLength(1)
    expect(rowLevel(records)).toHaveLength(1)

    await engine.runRound(new Date(T0.getTime() + 61 * 60 * 1000), { drift: rows })
    expect(setLevel(records)).toHaveLength(2)
    expect(setLevel(records)[1]).toMatchObject({ triggerId: 'drift-set', driftEvent: 'heartbeat', driftCount: 1 })
    expect(setLevel(records)[1]!.driftFingerprint).toBe(setLevel(records)[0]!.driftFingerprint)
  })

  it('does not change the verdict of the row it names', async () => {
    const records: DecisionRecord[] = []
    const engine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'ignore' as const, reason: 'held-for-test' }) },
      onDecision: (record) => { records.push(record) },
    })
    const trigger: Trigger = {
      id: 'trg_rec-a_hash',
      source: 'direction-table',
      threadKey: 'patrol:rec-a',
      at: '2026-12-06T00:00:00.000Z',
      strength: 'explicit',
      meta: {
        itemId: 'rec-a',
        title: '示例',
        nextStep: '实现新的解析逻辑',
        repoPath: '',
        facts: {
          intervalMin: 60,
          nextStepPresent: true,
          authorization: '自主',
          collaboration: 'sparse',
          approval: '已通过',
          actionFacts: { kind: 'repo-code', source: 'column', matched: [], evidence: 'repo-code', field: '动作类型', reason: '', alternatives: [] },
        },
      },
    }
    engine.receive(trigger)
    const summary = await engine.runRound(T0, {
      drift: [{ trigger, drift: drift('repo-code', 'field-ops') }],
    })

    // The row is judged as usual — the drift line is additive and changes no verdict.
    expect(summary.ignored).toBe(1)
    expect(summary.evaluated).toBe(1)
    expect(summary.drift).toBe(1)
    const verdicts = records.map((record) => record.verdict)
    expect(verdicts).toContain('ignored')
    expect(verdicts).toContain('drift')
  })
})

describe('the audit of the drift set', () => {
  it('lists the drifted rows and digests the set the way the engine does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-drift-'))
    const file = join(dir, 'decisions.jsonl')
    const { engine } = driftEngine()
    const log = new DecisionLog({ path: file })
    const records: DecisionRecord[] = []
    const loggingEngine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'ignore' as const, reason: 'held-for-test' }) },
      onDecision: (record) => { records.push(record); log.append(record) },
    })
    void engine
    await loggingEngine.runRound(T0, {
      drift: [
        { trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops') },
        { trigger: rowTrigger('rec-b', 'release'), drift: drift('release', 'repo-code') },
      ],
    })

    const result = spawnSync(process.execPath, [auditScript, '--file', file, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as {
      drift: { key: string; columnKind: string; proseKind: string; proseField: string; direction: string }[]
      driftState: { count: number; fingerprint: string; lastEvent: string | null }
    }

    expect(audit.drift.map((entry) => entry.key)).toEqual(['rec-a', 'rec-b'])
    expect(audit.drift[0]).toMatchObject({ columnKind: 'repo-code', proseKind: 'field-ops', proseField: '下一步' })
    expect(audit.driftState.count).toBe(2)
    expect(audit.driftState.lastEvent).toBe('snapshot')
    // The audit's own digest must be the engine's digest: two copies of one rule.
    const expected = driftFingerprintOf([
      { key: 'rec-a', drift: drift('repo-code', 'field-ops') },
      { key: 'rec-b', drift: drift('release', 'repo-code') },
    ])
    expect(expected).toMatch(/^[0-9a-f]{64}$/)
    expect(audit.driftState.fingerprint).toBe(expected)
    expect(records.filter((record) => record.verdict === 'drift')).toHaveLength(3)
  })

  it('replays an `updated` line: the latest answer is the current one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-drift-'))
    const file = join(dir, 'decisions.jsonl')
    const log = new DecisionLog({ path: file })
    const loggingEngine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'ignore' as const, reason: 'held-for-test' }) },
      onDecision: (record) => { log.append(record) },
    })
    await loggingEngine.runRound(T0, {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('field-ops') }],
    })
    await loggingEngine.runRound(new Date(T0.getTime() + 60 * 60 * 1000), {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('repo-doc') }],
    })

    const result = spawnSync(process.execPath, [auditScript, '--file', file, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as {
      drift: { key: string; fix: { cls: string; field: string; value: string } | null }[]
      driftState: { count: number; lastEvent: string | null }
    }

    expect(audit.drift).toHaveLength(1)
    expect(audit.drift[0]!.fix).toMatchObject({ cls: 'plan', field: '动作类型', value: 'repo-doc' })
    expect(audit.driftState.lastEvent).toBe('updated')
  })

  it('prints the recommended edit, so the log answers without the table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-drift-'))
    const file = join(dir, 'decisions.jsonl')
    const log = new DecisionLog({ path: file })
    const loggingEngine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'ignore' as const, reason: 'held-for-test' }) },
      onDecision: (record) => { log.append(record) },
    })
    await loggingEngine.runRound(T0, {
      drift: [{ trigger: rowTrigger('rec-a', 'repo-code'), drift: drift('repo-code', 'field-ops'), fix: fix('field-ops') }],
    })

    const result = spawnSync(process.execPath, [auditScript, '--file', file], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('动作类型 := field-ops')
  })

  it('orders the drifted rows by the harm the disagreement can do', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-drift-'))
    const file = join(dir, 'decisions.jsonl')
    const log = new DecisionLog({ path: file })
    const loggingEngine = new Engine({
      policy: new DirectionPolicy({ version: 'v4', allowAnyRepo: true }),
      assessor: { assess: async () => ({ kind: 'ignore' as const, reason: 'held-for-test' }) },
      onDecision: (record) => { log.append(record) },
    })
    // One row per tier: the audit has its own copy of the order, and this is what pins the two.
    const tiers = [...DRIFT_RISK_ORDER]
    await loggingEngine.runRound(T0, {
      drift: tiers.map((tier, index) => ({
        trigger: rowTrigger(`rec-${index}`, 'repo-code'),
        drift: drift('repo-code', 'field-ops'),
        fix: fix('field-ops'),
        risk: tier,
      })),
    })

    const result = spawnSync(process.execPath, [auditScript, '--file', file, '--json'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout) as { drift: { key: string; risk: string | null }[] }

    expect(audit.drift.map((entry) => entry.risk)).toEqual(tiers)
    expect(audit.drift.map((entry) => entry.key)).toEqual(tiers.map((_, index) => `rec-${index}`))
  })

  it('digests a set the same way when the row order changes', () => {
    const a = { key: 'rec-a', drift: drift('repo-code', 'field-ops') }
    const b = { key: 'rec-b', drift: drift('release', 'repo-code') }
    const material = [a, b]
      .map((row) => `${row.key}\u0000${row.drift.columnKind}\u0000${row.drift.proseKind}\u0000${row.drift.proseField}`)
      .sort()
      .join('\n')
    expect(driftFingerprintOf([a, b])).toBe(driftFingerprintOf([b, a]))
    expect(driftFingerprintOf([a, b])).toBe(createHash('sha256').update(material).digest('hex'))
  })
})
