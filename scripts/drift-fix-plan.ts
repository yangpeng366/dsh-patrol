#!/usr/bin/env node
/**
 * drift-fix-plan — for every row whose `动作类型` column disagrees with its own cells, say which
 * cell a human has to edit, what to write there, and what that edit does to the round.
 *
 * The drift check (`src/core/action-drift.ts`) names the rows. This one turns the names into edits:
 * it re-reads each drifted row through the same readers the Gate uses, asks the Gate's own action
 * rule what the row looks like before and after each candidate edit, and runs the whole round under
 * each fix policy — so the effect on `observed` / `ignored` is measured, not argued.
 *
 * Read-only by construction: every fix is applied to an in-memory copy of the row, the rounds run on
 * temporary files under the system temp directory, and the table is never written. A person (or an
 * agent a person authorised) edits the column; this script only says what to write.
 *
 *   node scripts/drift-fix-plan.ts --dump
 *   node scripts/drift-fix-plan.ts --dump .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson --any-repo
 *   node scripts/drift-fix-plan.ts --tasks-file .artifacts/local-json/tbl2XGd8bO10NBY5_20261129_live.json --any-repo --json
 *
 * Exit codes: 0 the plan ran, 2 usage or unreadable input.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import {
  analyseDriftFix,
  DRIFT_RISK_LABELS,
  DRIFT_RISK_ORDER,
  driftRisk,
  isStateField,
  stateCellValue,
  type DriftFixAnalysis,
  type DriftRisk,
  type FixClass,
} from '../src/core/drift-fix.ts'
import { itemActionDrift, itemActionInput, itemIsDue, itemIsStopped, itemIsUnset, itemScheduleState, itemWithCell } from '../src/mapping.ts'
import { LocalJsonSource } from '../src/source/local-json.ts'
import type { DirectionItem } from '../src/source/provider.ts'
import { recordsFromDump, runLocalJsonRound, type RoundResult } from './local-json-round.ts'
import { riskIntervalOf } from './schedule-families.ts'
import { newestDump, parseDump } from './repo-cell-audit.mjs'

/** One row's plan, as the report prints it. */
export interface PlanRow {
  id: string
  title: string
  due: boolean
  cls: FixClass
  columnKind: string
  proseKind: string
  proseField: string
  direction: string
  mixed: boolean
  alsoMatched: string[]
  /** The recommended edit. */
  fixField: string
  fixValue: string
  fixWhy: string
  /** The other way out, and what it gives up. */
  alternativeField: string
  alternativeWhy: string
  /** The action layer's outcome before the edit. */
  actionBefore: string
  /** The outcome after the recommended edit; `''` when the edit is a rewrite no reader can simulate. */
  actionAfter: string
  /** Whether the recommended edit's effect could be measured at all. */
  recommendedMeasurable: boolean
  /** Whether the recommended edit removes the disagreement (`undefined` when it is a rewrite). */
  recommendedClears: boolean | undefined
  /** What editing the state cell does, when the row has one. */
  stateFixClears: boolean | undefined
  stateFixProseAfter: string
  /** The other way out, measured: the outcome under the alternative edit. */
  actionAfterAlternative: string
  /** The reason the round still refused this row after the recommended edit (empty when it did not). */
  maskedBy: string
  /** The row's own action line, as it stands — the thing a person rewrites by hand. */
  nextStep: string
  /** Which group this row belongs to, by the harm the disagreement can do. */
  risk: DriftRisk
  /** The command that applies the recommended edit; empty when the recommendation is a rewrite. */
  command: string
  /** The command for the other way out; empty when that one is a rewrite. */
  alternativeCommand: string
}

/** One fix policy's round, measured. */
export interface PolicyOutcome {
  policy: string
  label: string
  evaluated: number
  observed: number
  ignored: number
  admitted: number
  unavailable: number
  stopped: number
  /** Rows still drifting after the policy. */
  drift: number
}

/**
 * One row of the review sheet: would an unattended round start it, and should it?
 *
 * The question the repo cannot answer is the last one — only a person can say whether a row may
 * run unattended. What the repo can do is make the question small: name the rows that would start,
 * say what starts them, and leave one blank for the verdict.
 */
export interface ReviewRow {
  id: string
  title: string
  /** Whether auto would start this row as the table stands. */
  inAsIs: boolean
  /** Whether auto would start it after the recommended fixes. */
  inAfterFix: boolean
  /** The drift facts, when the row drifted. */
  columnKind?: string
  proseKind?: string
  /** The recommended edit, as `cell := value`. */
  fix?: string
  /** The action layer's outcome now, and after the recommended fix. */
  actionBefore?: string
  actionAfter?: string
  /** Which group this row belongs to, by the harm the disagreement can do. */
  risk?: DriftRisk
  /** The row's own action line: the evidence a human judges on. */
  nextStep: string
  /** The human's verdict: `对` / `错` / `待定`; `null` until they fill it in. */
  verdict: string | null
}

/** The whole plan. */
export interface DriftFixPlanResult {
  rows: number
  due: number
  stopped: number
  /** Rows whose interval nobody filled in: not parked, just forgotten. */
  unset: number
  drifted: number
  classes: Record<string, number>
  planRows: PlanRow[]
  rounds: PolicyOutcome[]
  /** Rows whose eligibility flips under the recommended edit (admitted → refused, or the reverse). */
  changesVerdict: number
  /** Rows whose refusal code changes but whose eligibility does not. */
  changesReason: number
  /** Rows where the recommended edit changes nothing at all (harmless drift). */
  harmless: number
  /** Rows whose recommended edit is a rewrite no reader can simulate. */
  needsWords: number
  /** Rows the fix would let through the action layer, but which the round still refuses. */
  masked: number
  /** The rows an unattended round would start, and the blank each one needs a verdict in. */
  review: ReviewRow[]
}

/** The policies the plan measures, in the order they are reported. */
const POLICIES = ['baseline', 'column', 'state', 'recommended'] as const
type Policy = (typeof POLICIES)[number]
/** The policy labels, in the report's words. */
const POLICY_LABELS: Record<Policy, string> = {
  baseline: '现状（不动）',
  column: '只改列（每行写上词表读出的 kind）',
  state: '只改状态格（销掉待决 / 改审批授权）',
  recommended: '按推荐（每行照推荐改）',
}

/** One policy's round, as the report prints it. */
function outcomeOf(policy: Policy, label: string, summary: RoundResult['summary']): PolicyOutcome {
  return {
    policy,
    label,
    evaluated: summary.evaluated,
    observed: summary.observed,
    ignored: summary.ignored,
    admitted: summary.admitted,
    unavailable: summary.unavailable,
    stopped: summary.stopped,
    drift: summary.drift,
  }
}

/** Where the table is, for the commands the sheet prints. */
export interface SheetTarget {
  kind: 'bitable' | 'local-json'
  baseToken?: string
  tableId?: string
  tasksFile?: string
}

/**
 * The command a person (or an agent a person authorised) runs to apply one row's fix.
 *
 * Only the column edit has a command: it goes through `patrol report --action-type`, the one write
 * path with the vocabulary's gate in front of it. Rewriting the action line is a person's edit of
 * the table, so it gets no command — the sheet says so instead of pretending.
 */
export function fixCommand(id: string, value: string, target: SheetTarget): string {
  if (target.kind === 'local-json') {
    return `node src/cli.ts report ${id} --action-type ${value} --source local-json --tasks-file ${target.tasksFile ?? '<tasks-file>'}`
  }
  return `node src/cli.ts report ${id} --action-type ${value} --source bitable --base-token ${target.baseToken ?? '<base-token>'} --table-id ${target.tableId ?? '<table-id>'}`
}

/**
 * The table a dump came from.
 *
 * The dump knows its own base and table, so the sheet's commands need not be handed a table id by
 * hand — and a command naming the wrong table would write the wrong row.
 */
export function manifestFor(dumpPath: string): { baseToken?: string; tableId?: string } {
  const manifest = dumpPath.replace(/\.ndjson$/, '.manifest.json')
  if (!existsSync(manifest)) return {}
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { base_token?: string; table_id?: string }
    return { baseToken: parsed.base_token, tableId: parsed.table_id }
  } catch {
    return {}
  }
}

/**
 * The plan, measured against real rounds.
 *
 * Every policy runs the real `Engine` under the real `DirectionPolicy` over the same rows, so the
 * `observed` / `ignored` columns are what a round would do — not what a rule would imply.
 */
export async function runDriftFixPlan(options: {
  file: string
  target?: SheetTarget
  repos?: readonly string[]
  anyRepo?: boolean
  acceptMode?: 'off' | 'observe' | 'auto'
  policyVersion?: string
  now?: Date
}): Promise<DriftFixPlanResult> {
  const now = options.now ?? new Date()
  const target: SheetTarget = options.target ?? { kind: 'bitable' }
  const items = await new LocalJsonSource({ path: options.file }).listItems()

  const drifted: { item: DirectionItem; analysis: DriftFixAnalysis }[] = []
  for (const item of items) {
    const drift = itemActionDrift(item)
    if (!drift) continue
    drifted.push({ item, analysis: analyseDriftFix(itemActionInput(item), drift) })
  }
  const byId = new Map(drifted.map((entry) => [entry.item.id, entry]))

  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-drift-fix-'))
  try {
    let seq = 0
    const roundOf = async (rows: DirectionItem[], acceptMode = options.acceptMode): Promise<RoundResult> => {
      seq += 1
      const path = join(tempDir, `round-${seq}.json`)
      writeFileSync(path, `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
      return runLocalJsonRound({
        file: path,
        repos: options.repos,
        anyRepo: options.anyRepo,
        acceptMode,
        policyVersion: options.policyVersion,
        now,
      })
    }

    // Policy A: every drifted row takes the word list's kind in its column.
    const columnRows = items.map((item) => {
      const entry = byId.get(item.id)
      return entry ? { ...item, actionType: entry.analysis.drift.proseKind } : item
    })
    // Policy B: only the state-class rows have their state cell edited.
    const stateRows = items.map((item) => {
      const entry = byId.get(item.id)
      if (!entry || entry.analysis.plan.cls !== 'state') return item
      const field = entry.analysis.drift.proseField
      if (!isStateField(field)) return item
      return itemWithCell(item, field, stateCellValue(field))
    })
    // Policy R: each row follows its own recommendation. A recommendation that rewrites the action
    // line cannot be simulated, so those rows take the measured other way out — the report says so.
    const recommendedRows = items.map((item) => {
      const entry = byId.get(item.id)
      if (!entry) return item
      const plan = entry.analysis.plan
      const value = plan.step.target === 'column' ? plan.step.value : plan.alternative.value
      return { ...item, actionType: value }
    })

    const baselineRound = await roundOf(items)
    const columnRound = await roundOf(columnRows)
    const stateRound = await roundOf(stateRows)
    const recommendedRound = await roundOf(recommendedRows)
    const rounds: PolicyOutcome[] = [
      outcomeOf('baseline', POLICY_LABELS.baseline, baselineRound.summary),
      outcomeOf('column', POLICY_LABELS.column, columnRound.summary),
      outcomeOf('state', POLICY_LABELS.state, stateRound.summary),
      outcomeOf('recommended', POLICY_LABELS.recommended, recommendedRound.summary),
    ]

    const planRows: PlanRow[] = drifted.map(({ item, analysis }) => {
      const plan = analysis.plan
      const effect = analysis.columnFix
      // A recommendation that rewrites the action line has no measurable effect: only the person
      // who writes the new words knows what the word list will read then.
      const recommendedMeasurable = analysis.recommendedClears !== undefined
      return {
        id: item.id,
        title: item.title,
        due: itemIsDue(item, now),
        cls: plan.cls,
        columnKind: analysis.drift.columnKind,
        proseKind: analysis.drift.proseKind,
        proseField: analysis.drift.proseField,
        direction: analysis.drift.direction,
        mixed: plan.mixed,
        alsoMatched: plan.alsoMatched,
        fixField: plan.step.field,
        fixValue: plan.step.value,
        fixWhy: plan.step.why,
        alternativeField: plan.alternative.field,
        alternativeWhy: plan.alternative.why,
        actionBefore: effect.before,
        actionAfter: recommendedMeasurable ? effect.after : '',
        recommendedMeasurable,
        recommendedClears: analysis.recommendedClears,
        stateFixClears: analysis.stateFix?.clears,
        stateFixProseAfter: analysis.stateFix?.proseAfter ?? '',
        actionAfterAlternative: effect.after,
        maskedBy: '',
        nextStep: item.nextStep,
        // The urgency is the row's own: a row that does not run cannot be acted on today, however
        // wrong its column is. Whether it runs is the schedule fact source's answer
        // (`itemScheduleState()` → `src/core/schedule.ts`), not the interval's — an unfilled
        // interval is `unset`, not `stopped`, and both are "not running" for the risk buckets.
        risk: driftRisk(analysis.drift.direction, riskIntervalOf(itemScheduleState(item), item.intervalMin)),
        command: plan.step.target === 'column' ? fixCommand(item.id, plan.step.value, target) : '',
        alternativeCommand: plan.alternative.target === 'column' ? fixCommand(item.id, plan.alternative.value, target) : '',
      }
    })

    const classes: Record<string, number> = {}
    for (const { analysis } of drifted) classes[analysis.plan.cls] = (classes[analysis.plan.cls] ?? 0) + 1

    // The action layer is one layer of the Gate: a fix that lets a row through there can still be
    // refused further down (an earlier rule, a repo outside the allowlist). The rows it masks are
    // named, because "the fix would have opened this row" and "the round still refuses it" are
    // different facts and the plan has to say which one happened.
    const recommendedVerdicts = new Map(
      recommendedRound.decisions
        .filter((decision) => decision.recordId !== undefined && decision.triggerId !== 'stopped-set' && decision.triggerId !== 'drift-set')
        .map((decision) => [decision.recordId as string, decision]),
    )
    for (const row of planRows) {
      if (row.actionBefore === 'admit' || row.actionAfter !== 'admit') continue
      const decision = recommendedVerdicts.get(row.id)
      if (decision && decision.verdict !== 'observed' && decision.verdict !== 'admitted') {
        row.maskedBy = decision.reason
      }
    }

    const measurable = planRows.filter((row) => row.recommendedMeasurable)

    // The review set: the rows an unattended round would actually start — as the table stands, and
    // after the recommended fixes. Whether those *should* start is the one question the repo cannot
    // answer; what it can do is make the question small: name the rows, say what starts them, and
    // leave one blank for the verdict.
    const admitted = (result: RoundResult): Set<string> =>
      new Set(
        result.decisions
          .filter((decision) => decision.verdict === 'admitted')
          .map((decision) => decision.recordId ?? '')
          .filter((id) => id !== ''),
      )
    const inAsIs = admitted(await roundOf(items, 'auto'))
    const inAfterFix = admitted(await roundOf(recommendedRows, 'auto'))
    const review: ReviewRow[] = [...new Set([...inAsIs, ...inAfterFix])].sort().map((id) => {
      const item = items.find((entry) => entry.id === id)
      const planRow = planRows.find((row) => row.id === id)
      return {
        id,
        title: item?.title ?? '',
        inAsIs: inAsIs.has(id),
        inAfterFix: inAfterFix.has(id),
        columnKind: planRow?.columnKind,
        proseKind: planRow?.proseKind,
        fix: planRow ? `${planRow.fixField} := ${planRow.fixValue}` : undefined,
        actionBefore: planRow?.actionBefore,
        actionAfter: planRow?.actionAfter,
        risk: planRow?.risk,
        nextStep: item?.nextStep ?? '',
        verdict: null,
      }
    })

    return {
      rows: items.length,
      due: items.filter((item) => itemIsDue(item, now)).length,
      // 三态读法：`itemIsStopped()` / `itemIsUnset()` 都走 `src/core/schedule.ts` 的
      // `scheduleStateOf()`。显式 `0` 是停跑，空 / 非数是没填——以前这里写的是
      // `intervalMin <= 0`，把 21 行「忘了填」算成了「停跑」（90 vs 69）。
      stopped: items.filter((item) => itemIsStopped(item)).length,
      unset: items.filter((item) => itemIsUnset(item)).length,
      drifted: drifted.length,
      classes,
      planRows,
      rounds,
      changesVerdict: measurable.filter((row) => (row.actionBefore === 'admit') !== (row.actionAfter === 'admit')).length,
      changesReason: measurable.filter((row) => row.actionBefore !== row.actionAfter && (row.actionBefore === 'admit') === (row.actionAfter === 'admit')).length,
      harmless: measurable.filter((row) => row.actionBefore === row.actionAfter).length,
      needsWords: planRows.length - measurable.length,
      masked: planRows.filter((row) => row.maskedBy !== '').length,
      review,
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/** Display width, so a table of Chinese and ASCII lines up. */
function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd)
    width += wide ? 2 : 1
  }
  return width
}

/** Shortens a long cell for printing: the first characters and an ellipsis. */
function truncate(text: string, width: number): string {
  if (text.length <= width) return text
  return `${text.slice(0, width - 1)}…`
}

/** Pads to a display width, so a Chinese cell does not push the table out of line. */
function pad(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? text + ' '.repeat(gap) : text
}

/** One CSV field, quoted when it carries a comma, a quote or a newline. */
function csvField(value: string): string {
  if (!/[",\n\r]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

/** The review sheet as a CSV: one row per line, the last column empty for the verdict. */
export function writeReviewCsv(rows: ReviewRow[]): string {
  const header = ['id', 'title', 'in_as_is', 'in_after_fix', 'risk', 'column', 'prose', 'fix', 'action_before', 'action_after', 'next_step', 'verdict']
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push([
      row.id,
      row.title,
      row.inAsIs ? 'yes' : 'no',
      row.inAfterFix ? 'yes' : 'no',
      row.risk ?? '',
      row.columnKind ?? '',
      row.proseKind ?? '',
      row.fix ?? '',
      row.actionBefore ?? '',
      row.actionAfter ?? '',
      row.nextStep,
      row.verdict ?? '',
    ].map(csvField).join(','))
  }
  return `${lines.join('\n')}\n`
}

/** One CSV line, with quoted fields. */
function splitCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? ''
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') { current += '"'; index += 1 } else { quoted = false }
      } else current += char
      continue
    }
    if (char === '"') { quoted = true; continue }
    if (char === ',') { fields.push(current); current = ''; continue }
    current += char
  }
  fields.push(current)
  return fields
}

/** The verdicts a filled review sheet carries, one per row. */
export function parseReviewCsv(text: string): { id: string; verdict: string }[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length === 0) throw new Error('复核单是空的')
  const header = splitCsvLine(lines[0] ?? '')
  const idIndex = header.indexOf('id')
  const verdictIndex = header.indexOf('verdict')
  if (idIndex === -1 || verdictIndex === -1) throw new Error('复核单要有 id 列与 verdict 列')
  return lines.slice(1).map((line) => {
    const fields = splitCsvLine(line)
    return { id: (fields[idIndex] ?? '').trim(), verdict: (fields[verdictIndex] ?? '').trim() }
  })
}

/** The verdicts a human may write. */
const VERDICTS: readonly string[] = ['对', '错', '待定']

/**
 * The agreement rate: of the rows a human judged, how many should start as the repo says.
 *
 * `待定` (and an empty cell) are not judgements: they stay out of the denominator, because
 * counting an undecided row as a disagreement would quietly punish the reviewer for not finishing.
 *
 * An unrecognised verdict is an error, not a pending row: a typo must not become a silent verdict.
 */
export function reviewRate(verdicts: { id: string; verdict: string }[]): {
  judged: number
  agree: number
  disagree: number
  pending: number
  rate: number | null
  disagreements: { id: string; verdict: string }[]
} {
  let agree = 0
  let disagree = 0
  let pending = 0
  const disagreements: { id: string; verdict: string }[] = []
  for (const row of verdicts) {
    const verdict = row.verdict.trim()
    if (verdict === '') { pending += 1; continue }
    if (!VERDICTS.includes(verdict)) {
      throw new Error(`未知的复核结论「${verdict}」（行 ${row.id}）：只认 对 / 错 / 待定`)
    }
    if (verdict === '待定') { pending += 1; continue }
    if (verdict === '对') { agree += 1; continue }
    disagree += 1
    disagreements.push({ id: row.id, verdict })
  }
  const judged = agree + disagree
  return { judged, agree, disagree, pending, rate: judged === 0 ? null : agree / judged, disagreements }
}

/** The review sheet: the rows an unattended round would start, and one blank for the verdict. */
export function renderReview(input: { result: DriftFixPlanResult }): string {
  const rows = input.result.review
  const lines: string[] = []
  const asIs = rows.filter((row) => row.inAsIs).length
  const afterFix = rows.filter((row) => row.inAfterFix).length
  lines.push(`--- 复核单：切 auto 会起活的 ${rows.length} 行（现表 ${asIs} · 改列后 ${afterFix}）---`)
  lines.push('复核口径：这一行该不该让无人值守的轮次起活。结论写「对」／「错」；拿不准写「待定」（不计入分母）。')
  lines.push('')
  for (const row of rows) {
    lines.push(`${row.id}  ${row.title}`)
    lines.push(`  现在会起活: ${row.inAsIs ? '是' : '否'}    改列后会起活: ${row.inAfterFix ? '是' : '否'}${row.risk ? `    [${row.risk}]` : ''}`)
    if (row.fix) {
      lines.push(`  漂移与改法: 列 ${row.columnKind} → 词表 ${row.proseKind}；改 ${row.fix}（${row.actionBefore} → ${row.actionAfter}）`)
    }
    lines.push(`  下一步：${truncate(row.nextStep, 220) || '（空）'}`)
    lines.push('  复核：____')
    lines.push('')
  }
  lines.push(`复核 ${rows.length} 行；判完把结论写进 CSV 末列，再用 --review-rate 算一致率。`)
  return lines.join('\n')
}

/**
 * The handoff: one ready-to-run command per row, ordered by the harm the disagreement can do.
 *
 * The sheet prints commands and does not run them. Changing the column is a person's edit (or an
 * agent a person's), and the one thing this repo never does is write that column on its own.
 */
export function renderSheet(input: { result: DriftFixPlanResult }): string {
  const result = input.result
  const lines: string[] = []
  lines.push(`--- 交接单：${result.drifted} 行漂移，按危害排序（只印命令，不执行）---`)
  lines.push('改列是人的动作（或人授权的 agent 的动作）：本仓任何路径都不代劳，下面每条命令请人自己跑。')
  lines.push('')
  for (const tier of DRIFT_RISK_ORDER) {
    const rows = result.planRows.filter((row) => row.risk === tier)
    if (rows.length === 0) continue
    lines.push(`[${tier}] ${DRIFT_RISK_LABELS[tier]}  —— ${rows.length} 行`)
    for (const row of rows) {
      const edit = `${row.fixField} := ${row.fixValue}`
      const change = row.actionAfter === '' ? `${row.actionBefore} → ?` : `${row.actionBefore} → ${row.actionAfter}`
      lines.push(`  ${pad(row.id, 17)} ${pad(edit, 24)} ${pad(change, 30)}`)
      if (row.command) {
        lines.push(`      ${row.command}`)
      } else {
        lines.push(`      推荐改法是人改写「${row.fixField}」（本仓不代劳）：${truncate(row.nextStep, 160) || '（空）'}`)
        if (row.alternativeCommand) lines.push(`      另一条路：${row.alternativeCommand}`)
      }
    }
    lines.push('')
  }
  const mechanical = result.planRows.filter((row) => row.command !== '').length
  lines.push('--- 汇总 ---')
  for (const tier of DRIFT_RISK_ORDER) {
    const count = result.planRows.filter((row) => row.risk === tier).length
    if (count > 0) lines.push(`${tier}: ${count}`)
  }
  lines.push(`机械改法（一条命令一行）: ${mechanical}；需人改写「下一步」: ${result.planRows.length - mechanical}`)
  return lines.join('\n')
}

/** The human report: which cell to edit, and what each fix does to the round. */
export function renderPlan(input: {
  source: string
  policy: string
  acceptMode: string
  allowlist: string
  result: DriftFixPlanResult
}): string {
  const result = input.result
  const lines: string[] = []
  lines.push(`source: local-json  ${input.source}`)
  lines.push(`policy: ${input.policy}  acceptMode: ${input.acceptMode}  allowlist: ${input.allowlist}`)
  lines.push(`rows=${result.rows}  due=${result.due}  stopped=${result.stopped}  unset=${result.unset}  drifted=${result.drifted}`)
  lines.push('')
  lines.push('--- per row: which cell to edit (the action layer, before → after) ---')
  lines.push(
    `${pad('id', 17)} ${pad('column', 11)} ${pad('prose', 11)} ${pad('from', 7)} ${pad('class', 12)} ` +
      `${pad('recommended edit', 26)} ${pad('effect on the action layer', 40)}`,
  )
  for (const row of result.planRows) {
    const edit = row.recommendedMeasurable ? `${row.fixField} := ${row.fixValue}` : `${row.fixField}（人改写）`
    const change = row.recommendedMeasurable
      ? `${row.actionBefore} → ${row.actionAfter}`
      : `${row.actionBefore} → ?（改写后才知；另一条路 ${row.actionAfterAlternative}）`
    lines.push(
      `${pad(row.id, 17)} ${pad(row.columnKind, 11)} ${pad(row.proseKind, 11)} ${pad(row.proseField, 7)} ` +
        `${pad(row.cls, 12)} ${pad(edit, 26)} ${pad(change, 40)}`,
    )
  }
  const masked = result.planRows.filter((row) => row.maskedBy !== '')
  if (masked.length > 0) {
    lines.push('')
    lines.push('--- rows the fix would let through the action layer, but the round still refuses ---')
    for (const row of masked) lines.push(`  ${pad(row.id, 17)} ${row.maskedBy}`)
  }
  lines.push('')
  lines.push('--- what each fix does to the round ---')
  lines.push(`${pad('policy', 34)} ${pad('evaluated', 10)} ${pad('observed', 9)} ${pad('ignored', 8)} ${pad('admitted', 9)} ${pad('stopped', 8)} ${pad('drift', 6)}`)
  for (const round of result.rounds) {
    lines.push(
      `${pad(round.label, 34)} ${pad(String(round.evaluated), 10)} ${pad(String(round.observed), 9)} ` +
        `${pad(String(round.ignored), 8)} ${pad(String(round.admitted), 9)} ${pad(String(round.stopped), 8)} ${pad(String(round.drift), 6)}`,
    )
  }
  lines.push('')
  lines.push('--- summary ---')
  const classes = Object.entries(result.classes).map(([cls, count]) => `${cls} ${count}`).join(' · ')
  lines.push(`classes: ${classes}`)
  lines.push(`rows whose eligibility flips under the recommended edit: ${result.changesVerdict}`)
  lines.push(`rows whose refusal code changes but eligibility does not: ${result.changesReason}`)
  lines.push(`rows where it changes nothing (harmless drift): ${result.harmless}`)
  lines.push(`rows whose recommended edit is a rewrite no reader can simulate: ${result.needsWords}`)
  lines.push(`rows the fix would let through, but the round still refuses: ${result.masked}`)
  lines.push('note: 改列与改下一步都在指纹材料里（FINGERPRINT_FIELDS），故任一改法都会让这行重新触发。')
  return lines.join('\n')
}

interface DriftFixPlanArgs {
  help: boolean
  dump?: string
  tasksFile?: string
  repos: string[]
  anyRepo: boolean
  policyVersion: string
  acceptMode: 'off' | 'observe' | 'auto'
  json: boolean
  /** Print the handoff: one ready-to-run command per row, ordered by the harm the disagreement does. */
  sheet: boolean
  baseToken?: string
  tableId?: string
  /** Print the review sheet: the rows auto would start, with one blank for the verdict. */
  review: boolean
  /** Where to write the review sheet as a CSV, for a human to fill in. */
  reviewCsv?: string
  /** A filled review CSV to read the agreement rate from. */
  reviewRate?: string
}

const USAGE = `usage: node scripts/drift-fix-plan.ts (--tasks-file <items.json> | --dump [<path>])

  --tasks-file <path>  a local-json file of direction rows
  --dump [<path>]       a direction-table ndjson dump; omitted path means the newest under
                        .artifacts/direction
  --repos <a;b>         the allowlist the rounds run under (default: none, which refuses every row)
  --any-repo            diagnostic opt-in: turn the allowlist layer off, measure the repo fact alone
  --policy <version>    policy version to stamp on decisions (default v5-shadow)
  --accept-mode <m>     off | observe | auto (default observe)
  --json                print the plan as one JSON object
  --sheet               print the handoff: one ready-to-run command per row, ordered by the harm
                        the disagreement can do (prints commands, never runs them)
  --review               print the review sheet: the rows auto would start, with one blank for the
                        verdict (对 / 错 / 待定)
  --review-csv <path>    also write the review sheet as a CSV, for a human to fill in and hand back
  --review-rate <path>   read a filled review CSV and print the agreement rate (needs no table)
  --base-token <token>  the Bitable base token for the commands (default: the dump's own manifest)
  --table-id <id>       the Bitable table id for the commands (default: the dump's own manifest)

Read-only: every fix is applied to an in-memory copy of the row and the rounds run on temporary
files under the system temp directory; the table is never written.`

/** The value after a flag, or an error naming the flag. */
function flagValue(argv: string[], index: number, arg: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`)
  return value
}

export function parseArgs(argv: string[]): DriftFixPlanArgs {
  const options: DriftFixPlanArgs = {
    help: false,
    repos: [],
    anyRepo: false,
    policyVersion: 'v5-shadow',
    acceptMode: 'observe',
    json: false,
    sheet: false,
    review: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true
        break
      case '--tasks-file':
        options.tasksFile = flagValue(argv, index, arg)
        index += 1
        break
      case '--dump':
        // The path is optional: `--dump` alone means "the newest dump".
        if (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('--')) {
          options.dump = argv[index + 1]
          index += 1
        } else {
          options.dump = ''
        }
        break
      case '--repos':
        options.repos = flagValue(argv, index, arg).split(/[;,]/).map((repo) => repo.trim()).filter(Boolean)
        index += 1
        break
      case '--any-repo':
        options.anyRepo = true
        break
      case '--policy':
        options.policyVersion = flagValue(argv, index, arg)
        index += 1
        break
      case '--accept-mode': {
        const value = flagValue(argv, index, arg)
        if (value !== 'off' && value !== 'observe' && value !== 'auto') {
          throw new Error(`--accept-mode must be off | observe | auto, got ${value}`)
        }
        options.acceptMode = value
        index += 1
        break
      }
      case '--json':
        options.json = true
        break
      case '--sheet':
        options.sheet = true
        break
      case '--review':
        options.review = true
        break
      case '--review-csv':
        options.reviewCsv = flagValue(argv, index, arg)
        options.review = true
        index += 1
        break
      case '--review-rate':
        options.reviewRate = flagValue(argv, index, arg)
        index += 1
        break
      case '--base-token':
        options.baseToken = flagValue(argv, index, arg)
        index += 1
        break
      case '--table-id':
        options.tableId = flagValue(argv, index, arg)
        index += 1
        break
      default:
        throw new Error(`unknown argument ${arg}`)
    }
  }
  // `--review-rate` reads a filled sheet and needs no table: it is a question about a file.
  if (!options.tasksFile && options.dump === undefined && options.reviewRate === undefined) {
    throw new Error('need --tasks-file or --dump')
  }
  return options
}

/** The agreement rate, in one block. */
export function renderRate(rate: ReturnType<typeof reviewRate>): string {
  const lines: string[] = []
  lines.push(`复核 ${rate.judged + rate.pending} 行：判了 ${rate.judged} 行（对 ${rate.agree} · 错 ${rate.disagree}），待定 ${rate.pending} 行`)
  lines.push(rate.rate === null ? '一致率：无从算起（还没有判过的行）' : `一致率：${(rate.rate * 100).toFixed(0)}%（${rate.agree}/${rate.judged}）`)
  if (rate.disagreements.length > 0) {
    lines.push('不一致的行：')
    for (const row of rate.disagreements) lines.push(`  ${row.id}`)
  }
  return lines.join('\n')
}

async function main(argv: string[]): Promise<number> {
  let options: DriftFixPlanArgs
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`drift-fix-plan: ${(error as Error).message}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  // The rate is read from a filled sheet and needs no table: answer it before the source is
  // resolved, so a reviewer can ask the question on a machine with no table configured.
  if (options.reviewRate !== undefined) {
    try {
      const verdicts = parseReviewCsv(readFileSync(resolve(options.reviewRate), 'utf8'))
      console.log(renderRate(reviewRate(verdicts)))
      return 0
    } catch (error) {
      console.error(`drift-fix-plan: ${(error as Error).message}`)
      return 2
    }
  }

  // The dump is converted to the same local-json shape the source reads, so the rows the plan sees
  // are the rows a round would see. The conversion lands in a temp directory: the plan reads, it
  // does not write, and it leaves nothing of its own in the repository.
  let file = ''
  let dump: string | undefined
  let tempDir: string | undefined
  try {
    if (options.dump !== undefined) {
      const dumpPath = options.dump === '' ? newestDump() : options.dump
      if (!dumpPath) throw new Error('no ndjson dump under .artifacts/direction; pass --dump <path>')
      dump = resolve(dumpPath)
      const converted = recordsFromDump(readFileSync(dump, 'utf8'))
      tempDir = mkdtempSync(join(tmpdir(), 'dsh-drift-dump-'))
      file = join(tempDir, 'items.json')
      writeFileSync(file, `${JSON.stringify(converted.records, null, 2)}\n`, 'utf8')
    } else {
      file = resolve(options.tasksFile ?? '')
    }
  } catch (error) {
    console.error(`drift-fix-plan: cannot read the input: ${(error as Error).message}`)
    return 2
  }

  try {
    // The commands name the table the rows came from: a dump knows its own base and table, and a
    // command naming the wrong table would write the wrong row.
    const fromManifest = dump ? manifestFor(dump) : {}
    const target: SheetTarget = options.tasksFile
      ? { kind: 'local-json', tasksFile: resolve(options.tasksFile) }
      : {
          kind: 'bitable',
          baseToken: options.baseToken ?? fromManifest.baseToken ?? process.env['PATROL_BASE_TOKEN'],
          tableId: options.tableId ?? fromManifest.tableId ?? process.env['PATROL_TABLE_ID'],
        }
    const result = await runDriftFixPlan({
      file,
      target,
      repos: options.repos,
      anyRepo: options.anyRepo,
      acceptMode: options.acceptMode,
      policyVersion: options.policyVersion,
    })
    const allowlist = options.anyRepo
      ? '(any repo: diagnostic opt-in, the allowlist layer is off)'
      : options.repos.length > 0
        ? options.repos.join('; ')
        : '(none: every row is refused as repo-allowlist-unset)'
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            source: 'local-json',
            file,
            dump,
            policy: options.policyVersion,
            acceptMode: options.acceptMode,
            repos: options.repos,
            anyRepo: options.anyRepo,
            rows: result.rows,
            due: result.due,
            stopped: result.stopped,
            unset: result.unset,
            drifted: result.drifted,
            classes: result.classes,
            changesVerdict: result.changesVerdict,
            changesReason: result.changesReason,
            harmless: result.harmless,
            needsWords: result.needsWords,
            masked: result.masked,
            rounds: result.rounds,
            plan: result.planRows,
          },
          null,
          2,
        ),
      )
      return 0
    }
    if (options.reviewCsv !== undefined) {
      const csvPath = resolve(options.reviewCsv)
      writeFileSync(csvPath, writeReviewCsv(result.review), 'utf8')
      console.log(`review sheet: ${csvPath}`)
    }
    console.log(
      options.review
        ? renderReview({ result })
        : options.sheet
        ? renderSheet({ result })
        : renderPlan({
            source: file,
            policy: options.policyVersion,
            acceptMode: options.acceptMode,
            allowlist,
            result,
          }),
    )
    return 0
  } catch (error) {
    console.error(`drift-fix-plan: the plan failed: ${(error as Error).message}`)
    return 2
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code })
}
