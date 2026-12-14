/**
 * The drift fix plan: which cell a human has to edit, and what that edit does to the row.
 *
 * The drift check names the rows whose `动作类型` column disagrees with the row's own cells. The
 * plan turns those names into edits, and three things are pinned here because each can rot
 * silently:
 *
 *   1. the classes — the two readings answer different questions, so a disagreement is about the
 *      row's *plan* (下一步), about where the row *stands* (用户批注 / 审批状态 / 授权边界), or about
 *      a column nobody wrote (unclear). Each class has its own cell to edit;
 *   2. the measurement — the action layer's outcome before and after an edit comes from the Gate's
 *      own rule, so "this fix changes what the row does" is read off the production code;
 *   3. the honesty — a recommendation that rewrites the action line has no measurable effect, and
 *      the plan says so instead of borrowing the other edit's numbers.
 */
import { describe, expect, it } from 'vitest'

import { detectActionDrift } from '../src/core/action-drift.ts'
import {
  analyseDriftFix,
  DRIFT_RISK_ORDER,
  driftRisk,
  isStateField,
  loggableFix,
  stateCellValue,
  type DriftFixAnalysis,
} from '../src/core/drift-fix.ts'
import type { ActionFacts, ActionInput } from '../src/core/action-facts.ts'
import { refuseActionFact } from '../src/core/policy.ts'

/** The plan for a row, built the way the runner builds it: read the drift, then plan the fix. */
function plan(input: ActionInput): DriftFixAnalysis {
  const drift = detectActionDrift(input)
  if (!drift) throw new Error('this row does not drift')
  return analyseDriftFix(input, drift)
}

/** An action fact, built by hand. */
function fact(overrides: Partial<ActionFacts>): ActionFacts {
  return {
    kind: 'repo-code',
    source: 'column',
    matched: [],
    evidence: 'repo-code',
    field: '动作类型',
    reason: '',
    alternatives: [],
    ...overrides,
  }
}

describe('the plan classes', () => {
  it('names the column when the action line says only non-repo work', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '① 现场导入候选包，试用一段时间再决定' })
    expect(analysis.plan.cls).toBe('plan')
    expect(analysis.plan.mixed).toBe(false)
    // The column is the row's nature, and the action line says the work is not in-repo.
    expect(analysis.plan.step.target).toBe('column')
    expect(analysis.plan.step.field).toBe('动作类型')
    expect(analysis.plan.step.value).toBe('field-ops')
    expect(analysis.plan.alternative.field).toBe('下一步')
  })

  it('asks for the action line when it says repo work too', () => {
    const analysis = plan({ actionType: 'decision', nextStep: '现场导入候选包，再补单测' })
    expect(analysis.plan.cls).toBe('plan')
    // A line that says 现场 *and* 单测 is mixed: the word list took the strictest reading, and
    // pinning the column to it would freeze a repo row as 现场 work.
    expect(analysis.plan.mixed).toBe(true)
    expect(analysis.plan.alsoMatched).toContain('repo-test')
    expect(analysis.plan.step.target).toBe('prose')
    expect(analysis.plan.step.field).toBe('下一步')
    expect(analysis.plan.alternative.target).toBe('column')
  })

  it('names the state cell when the word list read one', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '实现新功能', userNote: '等用户拍板后再定' })
    expect(analysis.plan.cls).toBe('state')
    // 「等用户拍板」 says where the row stands, not what it is: the nature is still the column's.
    expect(analysis.plan.step.target).toBe('column')
    expect(analysis.plan.step.value).toBe('decision')
    expect(analysis.plan.alternative.field).toBe('用户批注')
    // Clearing the note lets 下一步 speak again, and then the two readings agree.
    expect(analysis.stateFix?.clears).toBe(true)
    expect(analysis.stateFix?.proseAfter).toBe('repo-code')
  })

  it('reports that clearing a note can reveal another kind', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '补单测', userNote: '待确认' })
    expect(analysis.plan.cls).toBe('state')
    // The note goes, and the action line says repo-test while the column says repo-code: the
    // disagreement does not disappear, it moves.
    expect(analysis.stateFix?.clears).toBe(false)
    expect(analysis.stateFix?.proseAfter).toBe('repo-test')
  })

  it('fills the placeholder when the column says unclear', () => {
    const analysis = plan({ actionType: 'unclear', nextStep: '现场导入候选包' })
    expect(analysis.plan.cls).toBe('placeholder')
    expect(analysis.plan.step.target).toBe('column')
    expect(analysis.plan.step.value).toBe('field-ops')
    // unclear is a placeholder, not a judgement: the row is refused, not read.
    expect(analysis.columnFix.before).toBe('action-unclear')
    expect(analysis.columnFix.after).toBe('action-field-ops')
  })
})

describe('the measured effects', () => {
  it('reads the action layer through the Gate\'s own rule', () => {
    expect(refuseActionFact(undefined)).toBe('action-facts-unknown')
    // A hand-built fact claiming a repo kind without a matched word is refused: the column is the
    // only exception, and it has to prove itself by quoting a cell that names a kind.
    expect(refuseActionFact(fact({ source: 'text', matched: [], field: '下一步' }))).toBe('action-unclear')
    expect(refuseActionFact(fact({ source: 'column', evidence: 'repo-code' }))).toBeUndefined()
    expect(refuseActionFact(fact({ kind: 'secret', evidence: 'secret' }))).toBe('action-needs-secret')
    expect(refuseActionFact(fact({ kind: 'unclear', evidence: 'unclear' }))).toBe('action-unclear')
  })

  it('shows what the column fix does to the row', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '现场导入候选包' })
    expect(analysis.columnFix.clears).toBe(true)
    // The column let the row through; writing the word list's kind stops it.
    expect(analysis.columnFix.before).toBe('admit')
    expect(analysis.columnFix.after).toBe('action-field-ops')
    expect(analysis.recommendedClears).toBe(true)
  })

  it('shows that editing the state cell does not move the verdict', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '实现新功能', userNote: '等用户拍板后再定' })
    // The column is what the Gate reads, so clearing a note changes the drift and nothing else.
    expect(analysis.stateFix?.before).toBe('admit')
    expect(analysis.stateFix?.after).toBe('admit')
  })

  it('leaves a rewrite recommendation unmeasured', () => {
    const analysis = plan({ actionType: 'decision', nextStep: '现场导入候选包，再补单测' })
    // Only the person who writes the new words knows what the word list will read then.
    expect(analysis.recommendedClears).toBeUndefined()
    expect(analysis.plan.step.target).toBe('prose')
  })
})

describe('the loggable plan', () => {
  it('flattens the recommended edit and keeps the other way out', () => {
    const analysis = plan({ actionType: 'repo-code', nextStep: '现场导入候选包' })
    const fix = loggableFix(analysis.plan)
    expect(fix).toMatchObject({ cls: 'plan', target: 'column', field: '动作类型', value: 'field-ops' })
    // The reason travels with the edit: a log line that says what to change but not why is half
    // an answer.
    expect(fix.why).not.toBe('')
    expect(fix.alternative).toMatchObject({ target: 'prose', field: '下一步' })
    expect(fix.alternative.why).not.toBe('')
  })
})

describe('the risk tiers', () => {
  it('puts harm first and tidiness last', () => {
    expect(DRIFT_RISK_ORDER).toEqual([
      'looser-running',
      'tighter-running',
      'looser-stopped',
      'tighter-stopped',
      'harmless',
    ])
  })

  it('reads the direction of the disagreement and the row\'s schedule', () => {
    // The column lets through what the row forbids, and the row is running: an unattended round
    // may act on it right now.
    expect(driftRisk('column-looser', 60)).toBe('looser-running')
    // The same disagreement on a stopped row is latent, not live.
    expect(driftRisk('column-looser', 0)).toBe('looser-stopped')
    // The column blocks work the row asks for: the direction is stalled.
    expect(driftRisk('column-tighter', 60)).toBe('tighter-running')
    expect(driftRisk('column-tighter', 0)).toBe('tighter-stopped')
    // Both readings agree on whether the work is in-repo: nothing is let through or blocked.
    expect(driftRisk('column-other', 60)).toBe('harmless')
  })
})

describe('the state cells', () => {
  it('knows which cells say where the row stands', () => {
    expect(isStateField('用户批注')).toBe(true)
    expect(isStateField('审批状态')).toBe(true)
    expect(isStateField('授权边界')).toBe(true)
    expect(isStateField('下一步')).toBe(false)
    expect(isStateField('')).toBe(false)
  })

  it('stands in for the row owner\'s word, not a text edit', () => {
    expect(stateCellValue('用户批注')).toBe('')
    expect(stateCellValue('审批状态')).toBe('已通过')
    expect(stateCellValue('授权边界')).toBe('自主')
  })
})