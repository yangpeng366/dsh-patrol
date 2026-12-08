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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { analyseDriftFix, isStateField, stateCellValue, type DriftFixAnalysis, type FixClass } from '../src/core/drift-fix.ts'
import { itemActionDrift, itemActionInput, itemIsDue, itemWithCell } from '../src/mapping.ts'
import { LocalJsonSource } from '../src/source/local-json.ts'
import type { DirectionItem } from '../src/source/provider.ts'
import { recordsFromDump, runLocalJsonRound, type RoundResult } from './local-json-round.ts'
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

/** The whole plan. */
export interface DriftFixPlanResult {
  rows: number
  due: number
  stopped: number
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

/**
 * The plan, measured against real rounds.
 *
 * Every policy runs the real `Engine` under the real `DirectionPolicy` over the same rows, so the
 * `observed` / `ignored` columns are what a round would do — not what a rule would imply.
 */
export async function runDriftFixPlan(options: {
  file: string
  repos?: readonly string[]
  anyRepo?: boolean
  acceptMode?: 'off' | 'observe' | 'auto'
  policyVersion?: string
  now?: Date
}): Promise<DriftFixPlanResult> {
  const now = options.now ?? new Date()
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
    const roundOf = async (rows: DirectionItem[]): Promise<RoundResult> => {
      seq += 1
      const path = join(tempDir, `round-${seq}.json`)
      writeFileSync(path, `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
      return runLocalJsonRound({
        file: path,
        repos: options.repos,
        anyRepo: options.anyRepo,
        acceptMode: options.acceptMode,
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
    return {
      rows: items.length,
      due: items.filter((item) => itemIsDue(item, now)).length,
      stopped: items.filter((item) => item.intervalMin <= 0).length,
      drifted: drifted.length,
      classes,
      planRows,
      rounds,
      changesVerdict: measurable.filter((row) => (row.actionBefore === 'admit') !== (row.actionAfter === 'admit')).length,
      changesReason: measurable.filter((row) => row.actionBefore !== row.actionAfter && (row.actionBefore === 'admit') === (row.actionAfter === 'admit')).length,
      harmless: measurable.filter((row) => row.actionBefore === row.actionAfter).length,
      needsWords: planRows.length - measurable.length,
      masked: planRows.filter((row) => row.maskedBy !== '').length,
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

/** Pads to a display width, so a Chinese cell does not push the table out of line. */
function pad(text: string, width: number): string {
  const gap = width - displayWidth(text)
  return gap > 0 ? text + ' '.repeat(gap) : text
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
  lines.push(`rows=${result.rows}  due=${result.due}  stopped=${result.stopped}  drifted=${result.drifted}`)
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
      default:
        throw new Error(`unknown argument ${arg}`)
    }
  }
  if (!options.tasksFile && options.dump === undefined) throw new Error('need --tasks-file or --dump')
  return options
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
    const result = await runDriftFixPlan({
      file,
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
    console.log(
      renderPlan({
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
