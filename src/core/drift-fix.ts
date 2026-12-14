/**
 * Drift fixes: which cell a human has to edit, and what that edit does to the row.
 *
 * `src/core/action-drift.ts` says *that* a row's `动作类型` column disagrees with the row's own
 * cells. It does not say which side is stale: a column and a sentence can disagree without either
 * of them having changed last. This module adds what the readings *can* decide, and says plainly
 * what they cannot.
 *
 * The two readings answer two different questions, and that is the whole trick:
 *
 *   - the column says what kind of work the row **is** — a closed set, written by a person;
 *   - the word list says what kind of work the row's own **cells** ask for right now.
 *
 * So a disagreement is one of three things, and each one is fixed in a different cell:
 *
 *   1. **plan** — the word list read `下一步`: one step's wording against the row's standing
 *      nature. A step may say 「现场导入…」 in a sentence about repo work, and the word list takes
 *      the strictest reading there is. The column is the nature; the step is the plan.
 *   2. **state** — the word list read `用户批注` / `审批状态` / `授权边界`: where the row **stands**
 *      against what it is. A pending 「等用户拍板」 says the row waits for a person; it does not
 *      say the work is of another kind.
 *   3. **placeholder** — the column says `unclear`, which is a placeholder rather than a judgement.
 *
 * The recommendation follows from one principle: **the column is the row's nature, and the nature
 * is what the column is for.** A plan or a state that disagrees with the nature does not become the
 * nature by being read — the human decides which of the two is out of date. The plan says which
 * cell to touch for each case, and spells out what the other choice gives up.
 *
 * Every effect here is *measured*, not asserted: the action layer's refusal code before and after an
 * edit comes from the Gate's own rule (`refuseActionFact()` in `src/core/policy.ts`), so this
 * module cannot drift away from what the Gate would actually do.
 *
 * Pure: no IO, no clock, no table. The rehearsal that measures a whole round under each fix is
 * `scripts/drift-fix-plan.ts`; nothing here writes anything back.
 */
import { inspectAction, type ActionFacts, type ActionField, type ActionInput } from './action-facts.ts'
import { detectActionDrift, type ActionDrift } from './action-drift.ts'
import { refuseActionFact } from './policy.ts'
import type { ActionKind } from './action-vocabulary.ts'

/** Which cell an edit touches. */
export type FixTarget = 'column' | 'prose'

/**
 * What the two readings are disagreeing about.
 *
 * - `plan` — the word list read `下一步`: one step's wording against the row's nature.
 * - `state` — the word list read a state cell: where the row stands against what it is.
 * - `placeholder` — the column says `unclear`: nobody wrote a kind down.
 */
export type FixClass = 'plan' | 'state' | 'placeholder'

/** One edit, as a person would make it. */
export interface FixStep {
  target: FixTarget
  /** The cell to edit: `动作类型` for a column edit, the cell the word list read for a prose edit. */
  field: ActionField | ''
  /** What to write there. A kind for a column edit; the row's situation for a state cell. */
  value: string
  /** One line for a human: why this cell, and what it costs. */
  why: string
}

/** What an edit does to the row, measured through the Gate's own action rule. */
export interface FixEffect {
  /** Whether the edit removes the disagreement. */
  clears: boolean
  /** The action layer's outcome before the edit (`'admit'` when the layer lets the row through). */
  before: string
  /** The action layer's outcome after the edit. */
  after: string
  /** The kind the word list reads after the edit. */
  proseAfter: ActionKind
  /** The kind the column holds after the edit. */
  columnAfter: ActionKind

}

/** The plan for one drifted row. */
export interface DriftFixPlan {
  /** What the disagreement is about. */
  cls: FixClass
  /** The recommended edit. */
  step: FixStep
  /** The other edit, and what it gives up. */
  alternative: FixStep
  /** Whether the action line matched a repo kind as well (a mixed line). */
  mixed: boolean
  /** The repo kinds the action line also matched. */
  alsoMatched: string[]
}

/**
 * How much harm the disagreement can do, and hence who to fix first.
 *
 * The order is the order of harm, not the order of the table:
 *
 *   - `looser-running` — the column lets through repo work while the row's own cells say the work
 *     needs a person (现场 / 发布 / 密钥 / 配置 / 拍板), and the row is running: an unattended round
 *     may act on it right now. Fix first.
 *   - `tighter-running` — the column blocks repo work the row asks for, and the row is running: the
 *     direction is stalled. Fix next — and note that fixing it grants unattended work, so it is a
 *     decision, not a chore.
 *   - `looser-stopped` — the column is too loose but the row is stopped: latent, and it bites the
 *     moment the row resumes.
 *   - `tighter-stopped` — the column is too tight and the row is stopped: least urgent.
 *   - `harmless` — the two readings agree on whether the work is in-repo, so the disagreement
 *     itself neither lets anything through nor blocks anything. Sync it when convenient.
 */
export type DriftRisk = 'looser-running' | 'tighter-running' | 'looser-stopped' | 'tighter-stopped' | 'harmless'

/** The order to fix in: harm first, tidiness last. */
export const DRIFT_RISK_ORDER: readonly DriftRisk[] = [
  'looser-running',
  'tighter-running',
  'looser-stopped',
  'tighter-stopped',
  'harmless',
]

/** One line for a human: what this group means. */
export const DRIFT_RISK_LABELS: Readonly<Record<DriftRisk, string>> = {
  'looser-running': '危险：列放行了词表说不能无人值守做的事，而这一行在跑',
  'tighter-running': '挡住：列压住了本可推进的活，而这一行在跑（改列＝放行，需人点头）',
  'looser-stopped': '潜伏：列放行着，但这一行停跑——一恢复就撞上',
  'tighter-stopped': '停跑且被压住：最不急',
  'harmless': '不改判决：两读对「是不是仓内活」没分歧，顺手同步即可',
}

/**
 * Which group a drifted row belongs to.
 *
 * The direction comes from the disagreement itself (which side is looser) and the schedule from
 * the row: a stopped row cannot be acted on today, however wrong its column is.
 */
export function driftRisk(direction: ActionDrift['direction'], intervalMin: number): DriftRisk {
  const running = intervalMin > 0
  if (direction === 'column-looser') return running ? 'looser-running' : 'looser-stopped'
  if (direction === 'column-tighter') return running ? 'tighter-running' : 'tighter-stopped'
  return 'harmless'
}

/**
 * The plan in the shape the decision log carries.
 *
 * The log is the trail a human reads when the table is not in front of them, so it has to carry
 * the *answer* — which cell, what to write, and what the other way out is — not only the
 * disagreement that started the question.
 */
export interface ActionFix {
  /** What the disagreement is about (`plan` / `state` / `placeholder`). */
  cls: FixClass
  /** Which kind of cell to edit. */
  target: FixTarget
  /** The cell to edit, by the table's own name. */
  field: ActionField | ''
  /** What to write there. */
  value: string
  /** Why this cell, and what it costs. */
  why: string
  /** The other way out. */
  alternative: {
    target: FixTarget
    field: ActionField | ''
    value: string
    why: string
  }
}

/** The plan as the decision log carries it: the recommended edit, flattened. */
export function loggableFix(plan: DriftFixPlan): ActionFix {
  return {
    cls: plan.cls,
    target: plan.step.target,
    field: plan.step.field,
    value: plan.step.value,
    why: plan.step.why,
    alternative: {
      target: plan.alternative.target,
      field: plan.alternative.field,
      value: plan.alternative.value,
      why: plan.alternative.why,
    },
  }
}

/** One row's plan plus the measured effects of both candidate edits. */
export interface DriftFixAnalysis {
  drift: ActionDrift
  plan: DriftFixPlan
  /** Writing the word list's kind into the column. */
  columnFix: FixEffect
  /** Editing the state cell the word list read; absent for the other classes. */
  stateFix?: FixEffect
  /**
   * Whether the recommended edit removes the disagreement.
   *
   * `undefined` when the recommendation is a rewrite no reader can simulate (writing the action
   * line in clearer words): the effect is then known only to the person who writes it.
   */
  recommendedClears?: boolean
}
/** The cells that say where the row stands, not what it is. */
export type StateField = '用户批注' | '审批状态' | '授权边界'

const STATE_FIELDS: readonly StateField[] = ['用户批注', '审批状态', '授权边界']

/** Whether a cell says where the row stands rather than what it is. */
export function isStateField(field: ActionField | ''): field is StateField {
  return field !== '' && (STATE_FIELDS as readonly ActionField[]).includes(field)
}

/** The action layer's outcome as the Gate reports it: a refusal code, or `admit`. */
export function actionOutcome(fact: ActionFacts | undefined): string {
  return refuseActionFact(fact) ?? 'admit'
}

/**
 * The state cell's mechanical stand-in: what "the row's situation has changed" looks like in it.
 *
 * `用户批注` is free text, so the stand-in is to clear it. `审批状态` and `授权边界` are structured,
 * so the row moves to the state that lets it run (or be ignored) — but that move is the row
 * owner's word, not a text edit, and the plan says so.
 */
export function stateCellValue(field: StateField): string {
  if (field === '审批状态') return '已通过'
  if (field === '授权边界') return '自主'
  return ''
}

/** The row with one cell changed. */
function withCell(input: ActionInput, field: ActionField, value: string): ActionInput {
  switch (field) {
    case '动作类型': return { ...input, actionType: value }
    case '下一步': return { ...input, nextStep: value }
    case '简要描述': return { ...input, description: value }
    case '用户批注': return { ...input, userNote: value }
    case '授权边界': return { ...input, authorization: value }
    case '贡献类型': return { ...input, contribution: value }
    case '审批状态': return { ...input, approval: value }
    default: return input
  }
}

/** The measured effect of writing `kind` into the column. */
function columnEffect(input: ActionInput, kind: ActionKind, before: string): FixEffect {
  const next: ActionInput = { ...input, actionType: kind }
  const facts = inspectAction(next)
  return {
    clears: detectActionDrift(next) === undefined,
    before,
    after: actionOutcome(facts),
    proseAfter: inspectAction({ ...next, actionType: undefined }).kind,
    columnAfter: facts.kind,

  }
}

/**
 * The measured effect of editing the state cell the word list read.
 *
 * The column is untouched, so the two readings agree again only when the word list now reads the
 * column's kind — which is not guaranteed: clearing a pending note lets `下一步` speak again, and
 * it may say something else entirely. That is the point of measuring it.
 */
function stateEffect(input: ActionInput, field: StateField, before: string): FixEffect {
  const next = withCell(input, field, stateCellValue(field))
  const facts = inspectAction(next)
  const prose = inspectAction({ ...next, actionType: undefined })
  return {
    clears: prose.kind === facts.kind,
    before,
    after: actionOutcome(facts),
    proseAfter: prose.kind,
    columnAfter: facts.kind,

  }
}

/**
 * The plan for one drifted row: the class, the recommended cell, and the other way out.
 *
 * Every `why` names the cost of the choice it recommends, because the drift evidence alone does
 * not say which side is out of date — and a plan that pretends otherwise would be a guess dressed
 * as a rule.
 */
function planFor(
  drift: ActionDrift,
  alsoMatched: string[],
  mixed: boolean,
  stateFix?: FixEffect,
): DriftFixPlan {
  if (drift.columnKind === 'unclear') {
    return {
      cls: 'placeholder',
      step: {
        target: 'column',
        field: '动作类型',
        value: drift.proseKind,
        why: '列写的是 unclear——那是占位，不是判断。先把它填成词表读出的 kind，这行的性质才算有人写过。',
      },
      alternative: {
        target: 'prose',
        field: drift.proseField,
        value: '',
        why: '若词表读错了（这一步本就不是它说的那种活），该改的是那一步，列照旧空着。',
      },
      mixed,
      alsoMatched,
    }
  }
  if (isStateField(drift.proseField)) {
    return {
      cls: 'state',
      step: {
        target: 'column',
        field: '动作类型',
        value: drift.proseKind,
        why: `词表读的是「${drift.proseField}」——那是「现在卡在哪」，不是「这活是什么」。在不确定那条待办是否已销掉之前，先让这行不再有无人值守的资格。`,
      },
      alternative: {
        target: 'prose',
        field: drift.proseField,
        value: '',
        why: `若人确认「${drift.proseField}」已经过时（人早拍过板，只是没人销），该销的是那一格；销完之后词表读出的是 ${stateFix?.proseAfter ?? drift.proseKind}，与列仍不同的话，列还得跟着改。`,
      },
      mixed,
      alsoMatched,
    }
  }
  if (mixed) {
    return {
      cls: 'plan',
      step: {
        target: 'prose',
        field: '下一步',
        value: '',
        why: `这一步同时说了仓内与非仓内的事（还命中 ${alsoMatched.join('、')}），词表按最严读。把列钉死在这一步的措辞上，等于替这行定性质；先把这一步写清楚，再把列同步。`,
      },
      alternative: {
        target: 'column',
        field: '动作类型',
        value: drift.proseKind,
        why: '若这一步确实就是非仓内的活（措辞没骗人），那该改的是列：把性质改对，这行就不再有无人值守的资格。',
      },
      mixed,
      alsoMatched,
    }
  }
  return {
    cls: 'plan',
    step: {
      target: 'column',
      field: '动作类型',
      value: drift.proseKind,
      why: '「下一步」通篇只说非仓内的事，列却写着仓内——列是过时的那一份，把它改成词表读出的 kind。',
    },
    alternative: {
      target: 'prose',
      field: '下一步',
      value: '',
      why: '若这行本就是仓内活、只是措辞用了「现场」这类词，那该改的是「下一步」，列不必动。',
    },
    mixed,
    alsoMatched,
  }
}

/**
 * One drifted row: what to edit, and what each candidate edit does to the row.
 *
 * The effects are measured through the Gate's own action rule, so "the fix changes the verdict"
 * is a fact read off the production code rather than a claim about it.
 */
export function analyseDriftFix(input: ActionInput, drift: ActionDrift): DriftFixAnalysis {
  const prose = inspectAction({ ...input, actionType: undefined })
  const before = actionOutcome(inspectAction(input))
  // The action line's other matches: a step that says 现场 *and* 代码 is mixed, and the word
  // list's strictest reading is not the only thing in it.
  const alsoMatched = prose.alternatives
    .filter((match) => match.kind.startsWith('repo-') && match.decisive)
    .map((match) => match.kind)
  const mixed = drift.proseField === '下一步' && alsoMatched.length > 0

  const columnFix = columnEffect(input, drift.proseKind, before)
  // The state effect is measured first: the plan's wording about the other way out depends on
  // what the word list says once the note is gone.
  const stateFix = isStateField(drift.proseField) ? stateEffect(input, drift.proseField, before) : undefined
  const plan = planFor(drift, alsoMatched, mixed, stateFix)
  const recommendedClears = plan.step.target === 'column' ? columnFix.clears : undefined

  return { drift, plan, columnFix, stateFix, recommendedClears }
}
