#!/usr/bin/env node
/**
 * scope-backfill — read-only drill: what would writing the repo into `下一步` actually buy?
 *
 * `scope-audit` ends on a verdict per row, and the cheapest repair anyone proposes is "write the
 * repo name into `下一步` and the row stops being `unnamed`". This script runs that repair as an
 * experiment instead of an assertion: it takes a copy of the row's `下一步`, appends one of two
 * backfill sentences, and re-reads the same cells through the same `readScope()`. Nothing on the
 * table changes; the answer is a before/after verdict per form.
 *
 * The two forms are the two things a person can plausibly write:
 *
 *   - **name** — the folder name alone (`…当前项目…`), which is what "补写仓名" literally means;
 *   - **path** — the cell's own absolute path (`…D:\BaiduSyncdisk\Obsidian Vault\当前项目…`).
 *
 * Both forms are self-certifying by construction: the sentence is written out of the very cell the
 * audit reads, so an `aligned` verdict proves only that the prose now repeats the cell. That is
 * worth knowing before anyone edits 34 rows — `aligned` would stop being evidence of scope and
 * become evidence of copy-editing, and `drift` (the one verdict that carries information) would
 * become unreachable by backfill, since backfill can only ever write what the cell says.
 *
 * The drill measured something sharper on the live table: on the rows it matters for, the **path**
 * form does not even reach `aligned`. Those cells name the Obsidian vault, and `pathsIn()` ends a
 * path token at the first space, so the appended `D:\BaiduSyncdisk\Obsidian Vault\当前项目` is read
 * back as `D:\BaiduSyncdisk\Obsidian` — not on disk, therefore not evidence, therefore `silent`.
 * `readable` records exactly that: whether the appended root survives the reader verbatim. A row
 * whose root does not survive cannot reach `aligned` by any sentence, which is a limit of the
 * reader rather than of the row.
 *
 * The last column is the reading the drill suggests instead of editing rows: `relativeHints` are
 * paths the row *already* writes without a drive letter (`02_项目推进\Get-RemoteAccessReadiness.ps1`),
 * resolved under each root and kept only when they exist there. Those rows are `silent` because the
 * reader only looks for `X:\` tokens, not because they fail to say where they act — evidence that
 * is already on the row and costs nobody a table edit.
 *
 *   node scripts/scope-backfill.ts                     # 3 unnamed rows, newest dump
 *   node scripts/scope-backfill.ts --rows 8            # more rows
 *   node scripts/scope-backfill.ts --ids a,b,c         # named rows
 *   node scripts/scope-backfill.ts --verdict silent    # drill the rows that already name their repo
 *   node scripts/scope-backfill.ts --json              # machine-readable
 *
 * Read-only: no table is written, no Ticket is opened; the only side effects are the `statSync`
 * probes this reading is made of.
 *
 * Exit codes: 0 the drill ran (a `silent` after backfill is an answer, not a failure); 2 usage or
 * unreadable input.
 */
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { normalizeItem } from '../src/source/provider.ts'
import { recordsFromDump } from './local-json-round.ts'
import { newestDump } from './repo-cell-audit.mjs'
import { type ScopeReading, contains, pathsIn, readScope } from './scope-audit.ts'

/**
 * The two sentences a person can append, in the order they are worth trying.
 *
 * `name` first because it is what "补写仓名" says and it is the cheaper edit; `path` second because
 * it is the only form that can carry a directory the audit can check.
 */
export type BackfillForm = 'name' | 'path'

/** One form's outcome: the sentence that was appended, what the cells then read as, and why. */
export interface FormReading {
  form: BackfillForm
  /** The text appended to `下一步` — the folder name, or the root path, verbatim. */
  appended: string
  /** Verdict of the perturbed row, read by the same `readScope()` the audit uses. */
  verdict: ScopeReading['verdict']
  /**
   * Whether `pathsIn()` recovered `appended` verbatim.
   *
   * `false` means the reader cannot see the path it was handed — a mute form: whatever the sentence
   * says, no directory reaches the verdict. Always `true` for the `name` form, which is prose.
   */
  readable: boolean
}

/** One row's drill: its baseline verdict, both forms, and the evidence the row already carries. */
export interface BackfillReading {
  id: string
  title: string
  /** Whether the scheduler polls this row — the drilled rows the finding actually applies to. */
  due: boolean
  /** Directories the row's `仓库路径` resolves to, as the Gate saw them. */
  roots: string[]
  /** Baseline verdict — the row as it stands today. */
  baseline: ScopeReading['verdict']
  /** True when no root survives `pathsIn()` — the row cannot reach `aligned` by any sentence. */
  rootUnreadable: boolean
  /** Repo-relative paths in `下一步` that exist under a root, e.g. `02_项目推进\Get-….ps1`. */
  relativeHints: string[]
  /** One entry per form, empty when the cell proved no directory to write. */
  forms: FormReading[]
}

/**
 * A path written the way prose writes one when it does not want to spell the drive: at least one
 * separator, no drive letter, no scheme.
 *
 * `https://…` cannot match: `:` is outside the character class, so the token that follows a scheme
 * is preceded by `/` and the lookbehind rejects it.
 */
const RELATIVE_TOKEN = /(?<![\w\\/:.-])(?:[\p{L}\p{N}_.@()-]+[\\/])+[\p{L}\p{N}_.@()-]+/gu

/** Whether `candidate` exists as a file or a directory. */
function exists(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}

/** The last segment of a directory path — the name a person would write in prose. */
export function folderOf(root: string): string {
  return root.split(/[\\/]+/).filter((part) => part !== '').pop() ?? ''
}

/**
 * Paths the row already writes relatively, that exist under one of its roots.
 *
 * This is the drill's alternative to editing the row: the sentence `跑 pwsh -File 02_项目推进\Get-….ps1`
 * does say where the work lands, and the audit cannot see it only because the token has no drive
 * letter. Existence under a root is the filter — prose noise costs a failed `statSync`, never a
 * count.
 */
export function relativeHints(nextStep: string, roots: readonly string[]): string[] {
  const found: string[] = []
  for (const match of nextStep.matchAll(RELATIVE_TOKEN)) {
    const token = match[0].replace(/[.。:：!！?？,，;；、]+$/u, '')
    if (token.length < 3) continue
    if (found.includes(token)) continue
    for (const root of roots) {
      const candidate = resolve(root, token)
      // `..\..\elsewhere` is not a claim about this repo, and an escape is not a hint.
      if (!contains(root, candidate)) continue
      if (exists(candidate)) {
        found.push(token)
        break
      }
    }
  }
  return found
}

/** The sentence appended for one form, on its own line so the row's own text stays readable. */
export function backfillSentence(root: string, form: BackfillForm): string {
  const written = form === 'name' ? folderOf(root) : root
  return `（本行在本仓推进：${written}）`
}

/**
 * One row, drilled.
 *
 * Only the first root is written out: a multi-root cell (`D:\a + D:\b`) has no single name to
 * backfill with, and picking one arbitrarily is exactly the ambiguity `repo-path-ambiguous` already
 * reports. `roots` keeps the whole list so the report can show what was skipped.
 */
export function readBackfill(
  nextStep: string,
  repoPath: string,
  title: string,
  description = '',
): Omit<BackfillReading, 'id' | 'title' | 'due'> {
  const context = `${title}\n${description}`
  const scope = readScope(nextStep, repoPath, context)
  const root = scope.roots[0]
  const forms: FormReading[] = []
  if (root !== undefined) {
    for (const form of ['name', 'path'] as const) {
      const perturbed = `${nextStep}\n${backfillSentence(root, form)}`
      forms.push({
        form,
        appended: form === 'name' ? folderOf(root) : root,
        verdict: readScope(perturbed, repoPath, context).verdict,
        readable: form === 'name' || pathsIn(perturbed).includes(root),
      })
    }
  }
  return {
    roots: scope.roots,
    baseline: scope.verdict,
    rootUnreadable: root !== undefined && !pathsIn(root).includes(root),
    relativeHints: relativeHints(nextStep, scope.roots),
    forms,
  }
}

/** Every row of a dump, drilled, in table order. */
export function backfillRecords(records: readonly Record<string, unknown>[]): BackfillReading[] {
  return records.map((record) => {
    const item = normalizeItem(record)
    return {
      id: item.id,
      title: item.title,
      due: item.intervalMin > 0,
      ...readBackfill(item.nextStep, item.repoPath, item.title, item.description),
    }
  })
}

/**
 * Which rows the drill runs on: the named ids, or the first `rows` rows with `verdict`.
 *
 * Due rows come first, because a row the scheduler never polls cannot be dispatched out of scope;
 * drilling `off` rows would answer a question nobody is about to act on.
 */
export function selectRows(
  readings: readonly BackfillReading[],
  options: { ids?: readonly string[]; verdict?: ScopeReading['verdict']; rows: number },
): BackfillReading[] {
  if (options.ids !== undefined && options.ids.length > 0) {
    const wanted = new Set(options.ids)
    return readings.filter((reading) => wanted.has(reading.id))
  }
  const pool = options.verdict === undefined ? readings : readings.filter((reading) => reading.baseline === options.verdict)
  const ordered = [...pool.filter((reading) => reading.due), ...pool.filter((reading) => !reading.due)]
  return ordered.slice(0, Math.max(1, options.rows))
}

/** How a set of drilled rows lands, per form, plus the two reasons a form can be mute. */
export interface BackfillTally {
  rows: number
  /** Baseline verdicts of the drilled rows. */
  baseline: Record<ScopeReading['verdict'], number>
  /** Verdict after the `name` sentence. */
  name: Record<ScopeReading['verdict'], number>
  /** Verdict after the `path` sentence. */
  path: Record<ScopeReading['verdict'], number>
  /** Rows whose cell proved no directory — nothing to write, the cell has to be fixed first. */
  noRoot: number
  /** Rows whose own root the reader cannot see, so no sentence can reach `aligned`. */
  rootUnreadable: number
  /** Drilled rows that already name a directory in-repo, without a drive letter. */
  withRelativeHints: number
}

const EMPTY_VERDICTS = (): Record<ScopeReading['verdict'], number> => ({
  aligned: 0,
  drift: 0,
  'no-root': 0,
  unnamed: 0,
  silent: 0,
})

export function tallyBackfill(readings: readonly BackfillReading[]): BackfillTally {
  const tally: BackfillTally = {
    rows: readings.length,
    baseline: EMPTY_VERDICTS(),
    name: EMPTY_VERDICTS(),
    path: EMPTY_VERDICTS(),
    noRoot: 0,
    rootUnreadable: 0,
    withRelativeHints: 0,
  }
  for (const reading of readings) {
    tally.baseline[reading.baseline] += 1
    if (reading.roots.length === 0) tally.noRoot += 1
    if (reading.rootUnreadable) tally.rootUnreadable += 1
    if (reading.relativeHints.length > 0) tally.withRelativeHints += 1
    for (const form of reading.forms) tally[form.form][form.verdict] += 1
  }
  return tally
}

/** Table-wide context: how many rows the reader can even hand a verdict to. */
export interface TableReading {
  rows: number
  /** Rows whose `仓库路径` proved at least one directory. */
  rooted: number
  /** Rooted rows whose own root `pathsIn()` cannot recover — `aligned` is structurally out of reach. */
  rootUnreadable: number
  /** Rows that are `silent` / `unnamed` today but write an in-repo relative path. */
  silentWithHints: number
}

export function readTable(readings: readonly BackfillReading[]): TableReading {
  return {
    rows: readings.length,
    rooted: readings.filter((reading) => reading.roots.length > 0).length,
    rootUnreadable: readings.filter((reading) => reading.rootUnreadable).length,
    silentWithHints: readings.filter(
      (reading) => (reading.baseline === 'silent' || reading.baseline === 'unnamed') && reading.relativeHints.length > 0,
    ).length,
  }
}

const VERDICTS = 'aligned · drift · no-root · unnamed · silent' as const

function verdictLine(label: string, counts: Record<ScopeReading['verdict'], number>): string {
  return `  ${label} ${VERDICTS.split(' · ')
    .map((verdict) => `${verdict} ${counts[verdict as ScopeReading['verdict']]}`)
    .join(' · ')}`
}

export function renderReport(dump: string, drilled: readonly BackfillReading[], table: TableReading): string {
  const lines: string[] = []
  const counts = tallyBackfill(drilled)
  lines.push('scope-backfill — what would writing the repo into 下一步 buy? (no table is written)')
  lines.push(`dump: ${dump}`)
  lines.push('')
  lines.push(`drilled ${counts.rows} rows`)
  lines.push(verdictLine('baseline', counts.baseline))
  lines.push(verdictLine('+ 仓名  ', counts.name))
  lines.push(verdictLine('+ 仓路径', counts.path))
  lines.push(
    `mute: ${counts.noRoot} rows with no directory in 仓库路径 · ${counts.rootUnreadable} rows whose own root the reader cannot see`,
  )
  lines.push(`already says it relatively: ${counts.withRelativeHints} of ${counts.rows} drilled rows`)
  lines.push('')
  for (const reading of drilled) {
    const roots = reading.roots.length === 0 ? '(no directory)' : reading.roots.join(' | ')
    lines.push(`--- ${reading.id}${reading.due ? ' [due]' : ''} ${reading.title}`)
    lines.push(`  仓库路径 ${roots} · baseline ${reading.baseline}`)
    for (const form of reading.forms) {
      const note =
        form.form === 'name'
          ? '仓名只进正文，正文里仍然没有目录'
          : form.readable
            ? '路径可读 —— 但它就是被检查的那个 cell（自证）'
            : `路径读不进来：token 断在第一个空格，读到 ${pathsIn(form.appended)[0] ?? '(nothing)'}`
      lines.push(`  + ${form.form === 'name' ? '仓名  ' : '仓路径'} ${form.verdict} — ${note}`)
    }
    if (reading.forms.length === 0) lines.push('  (nothing to write: 仓库路径 proved no directory)')
    if (reading.relativeHints.length > 0) lines.push(`  行内相对路径已经指到仓里: ${reading.relativeHints.join(' | ')}`)
  }
  lines.push('')
  lines.push('--- table ---')
  lines.push(`rows ${table.rows} · rooted ${table.rooted} · root unreadable ${table.rootUnreadable} · silent-but-relative ${table.silentWithHints}`)
  lines.push('backfill can only write what the cell already says: aligned after backfill is copy-editing, not scope')
  lines.push('drift never appears in either form — a form that cannot produce drift cannot correct a wrong cell')
  return lines.join('\n')
}

const USAGE = `用法：
  node scripts/scope-backfill.ts [--dump <ndjson>] [--rows N] [--ids a,b,c] [--verdict unnamed|silent|aligned|drift|no-root] [--json]

  --dump <path>  direction-table dump; 默认 .artifacts/direction 下最新
  --rows <N>     演练几行，默认 3
  --ids a,b,c    指定行号（覆盖 --rows / --verdict）
  --verdict <v>  只演练当前判决为 v 的行，默认 unnamed
  --json         一个 JSON 对象，而不是报告

只读：不写表、不开 Ticket、不改文件，只在内存里把「补写仓名 / 仓路径」拼进 下一步 再读一遍。退出码 0 = 演练跑完；2 = 参数或输入读不了。`

export interface Options {
  dump?: string
  rows: number
  ids?: string[]
  verdict?: ScopeReading['verdict']
  json: boolean
  help: boolean
}

const VERDICT_SET = new Set<string>(['aligned', 'drift', 'no-root', 'unnamed', 'silent'])

export function parseArgs(argv: string[]): Options {
  const options: Options = { rows: 3, verdict: 'unnamed', json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dump') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--dump needs a path')
      options.dump = value
      i += 1
    } else if (arg === '--rows') {
      const value = Number(argv[i + 1])
      if (!Number.isFinite(value) || value < 1) throw new Error('--rows needs a positive number')
      options.rows = Math.floor(value)
      i += 1
    } else if (arg === '--ids') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--ids needs a comma-separated list')
      options.ids = value
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id !== '')
      i += 1
    } else if (arg === '--verdict') {
      const value = argv[i + 1]
      if (value === undefined || !VERDICT_SET.has(value)) throw new Error(`--verdict needs one of ${[...VERDICT_SET].join('|')}`)
      options.verdict = value as ScopeReading['verdict']
      i += 1
    } else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

async function main(argv: string[]): Promise<number> {
  let options: Options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`scope-backfill: ${(error as Error).message}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const dump = resolve(options.dump ?? newestDump() ?? '')
  let readings: BackfillReading[]
  try {
    readings = backfillRecords(recordsFromDump(readFileSync(dump, 'utf8')).records)
  } catch (error) {
    console.error(`scope-backfill: cannot drill ${dump || '(no dump found)'}: ${(error as Error).message}`)
    return 2
  }
  const drilled = selectRows(readings, options)
  const table = readTable(readings)
  if (options.json) {
    console.log(JSON.stringify({ dump, tally: tallyBackfill(drilled), table, readings: drilled }, null, 2))
    return 0
  }
  console.log(renderReport(dump, drilled, table))
  return 0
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
  main(process.argv.slice(2)).then((code) => process.exit(code))
}
