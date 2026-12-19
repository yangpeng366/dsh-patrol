#!/usr/bin/env node
/**
 * trigger-delta — "a row that did not change re-triggers nothing": measured between two dumps.
 *
 * The claim is the third rule in the README, and every round depends on it: `Engine.receive()`
 * dedupes by Trigger id, and the id is a hash of the row's state (`src/mapping.ts`
 * `itemFingerprint()`). What has never been measured is the other half of the sentence — *which*
 * rows do change between two dumps, and *what* changed in them. Without that, "the id is
 * content-addressed" is a property of the code, not an observation of the table.
 *
 * This script reads two direction-table dumps and answers, per row:
 *
 *   - `unchanged` — every hashed field agrees, so the round would produce the same Trigger id and
 *     start nothing (the row is quiet);
 *   - `retrigger` — at least one hashed field differs, with the fields named. The difference is
 *     then classified: **schedule** (`lastRun` / `intervalMin` — the row's own bookkeeping),
 *     **authority** (who may act: `authorization` / `collaboration` / `approval` / `priority` /
 *     `pendingAction` / `actionType`), **work** (`nextStep` / `currentStage` — the instruction
 *     itself) or **place** (`repoPath` / `repoState` / `title` / `id`);
 *   - `added` / `removed` — the row appeared or vanished between the dumps;
 *   - `silent` — cells that differ but are *not* hashed, so the change cannot produce a new Trigger.
 *
 * `silent` is reported apart on purpose, and split again: `description`, `userNote` and
 * `contribution` are read by `inspectAction()` — a rewrite of `简要描述` can move a row from
 * `repo-code` to `release` and the Gate would never re-judge it, because the id did not move.
 * `achievement` / `threadId` / `category` / `fake` are not read by the Gate at all, so their
 * silence costs nothing.
 *
 *   node scripts/trigger-delta.ts                      # newest two dumps under .artifacts/direction
 *   node scripts/trigger-delta.ts --from a.ndjson --to b.ndjson
 *   node scripts/trigger-delta.ts --due                # only rows due on the `to` side
 *   node scripts/trigger-delta.ts --json
 *
 * Read-only: it reads dumps and `statSync`s each row's repo to place `repoState`. It writes no
 * table, opens no Ticket, and never dispatches. The dumps are compared as the source reads them
 * (`recordsFromDump()` + `normalizeItem()`), so a multi-paragraph cell is its first paragraph here
 * exactly as it would be in a round.
 *
 * Exit codes: 0 the comparison ran (a churn count is an answer, not a failure); 2 usage or
 * unreadable input.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  FINGERPRINT_FIELDS,
  fingerprintParts,
  itemFingerprint,
  itemRepoFact,
  type FingerprintField,
} from '../src/mapping.ts'
import { normalizeItem, type DirectionItem } from '../src/source/provider.ts'
import { recordsFromDump } from './local-json-round.ts'

/** What the repo cell denotes on disk — the one non-cell input of the hash. */
type RepoState = 'exists' | 'missing'

/** Cells that can differ without moving the Trigger id. */
export const SILENT_FIELDS = [
  'description',
  'userNote',
  'contribution',
  'achievement',
  'threadId',
  'category',
  'fake',
] as const

export type SilentField = (typeof SILENT_FIELDS)[number]

/**
 * The silent cells the Gate *does* read: `inspectAction()` falls back to `简要描述`, `用户批注` and
 * `贡献类型` when `动作类型` is blank. A change there can flip the action layer's verdict with no new
 * Trigger — the one shape of silence that costs correctness rather than budget.
 */
export const SILENT_FIELDS_THE_GATE_READS: readonly SilentField[] = ['description', 'userNote', 'contribution']

/** Which family a changed hashed field belongs to. */
export type ChangeCause = 'schedule' | 'authority' | 'work' | 'place'

/** Hashed field → the family a human reads it as. Total by construction: every field is placed. */
export const FIELD_CAUSE: Readonly<Record<FingerprintField, ChangeCause>> = {
  id: 'place',
  title: 'place',
  repoPath: 'place',
  repoState: 'place',
  nextStep: 'work',
  currentStage: 'work',
  authorization: 'authority',
  collaboration: 'authority',
  approval: 'authority',
  priority: 'authority',
  pendingAction: 'authority',
  actionType: 'authority',
  intervalMin: 'schedule',
  lastRun: 'schedule',
}

/** One row's place in the comparison. */
export interface DeltaRow {
  id: string
  title: string
  /** `unchanged` carries no new Trigger; `retrigger` names the hashed fields that moved. */
  status: 'unchanged' | 'retrigger' | 'added' | 'removed'
  /** Hashed fields whose value differs, in `FINGERPRINT_FIELDS` order. */
  changed: FingerprintField[]
  /** The families those fields belong to, deduplicated — `schedule` alone means bookkeeping only. */
  causes: ChangeCause[]
  /** Cells that differ but are not hashed, in `SILENT_FIELDS` order. */
  silent: SilentField[]
  /** Whether the row is due on the `to` side (`巡检间隔` > 0). */
  due: boolean
  /** The Trigger id each side would produce, so a report can be checked against a round's log. */
  fromTriggerId?: string
  toTriggerId?: string
}

/** Both sides' hashed material for one row, aligned by field. */
function compareHashed(from: DirectionItem, to: DirectionItem, fromState: RepoState, toState: RepoState): FingerprintField[] {
  const a = fingerprintParts(from, fromState)
  const b = fingerprintParts(to, toState)
  const changed: FingerprintField[] = []
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    if (!left) continue
    const right = b[i]
    // Both sides come from `fingerprintParts()`, so they always have the same length and `right`
    // is never missing. The guard is there for the day that stops being true: a field absent on
    // the `to` side *is* a change (the row lost that material), so it is reported rather than
    // skipped — and never dereferenced while `undefined`.
    if (!right || left.value !== right.value) changed.push(left.field)
  }
  return changed
}

/**
 * The id each side would produce, built by the same function the round uses.
 *
 * `itemToTrigger()` is not called here because it probes the repo through `statSync` on every
 * call; the probe is already an explicit input of this comparison (`probe`).
 */
function triggerIdOf(item: DirectionItem, repoState: RepoState): string {
  return `trg_${item.id}_${itemFingerprint(item, repoState)}`
}

/**
 * Two item lists → one row per id, with what moved between them.
 *
 * `probe` is the repo reading, injectable so a test does not need a filesystem: by default it is the
 * Gate's own `itemRepoFact()`, which is the fact the round would have hashed.
 */
export function deltaItems(
  from: readonly DirectionItem[],
  to: readonly DirectionItem[],
  probe: (item: DirectionItem) => RepoState = (item) => (itemRepoFact(item).exists ? 'exists' : 'missing'),
): DeltaRow[] {
  const fromById = new Map(from.map((item) => [item.id, item]))
  const toById = new Map(to.map((item) => [item.id, item]))
  const ids = [...new Set([...fromById.keys(), ...toById.keys()])]
  const rows: DeltaRow[] = []
  for (const id of ids) {
    const before = fromById.get(id)
    const after = toById.get(id)
    if (before === undefined && after !== undefined) {
      const state = probe(after)
      rows.push({
        id,
        title: after.title,
        status: 'added',
        changed: [],
        causes: [],
        silent: [],
        due: after.scheduleState === 'set',
        toTriggerId: triggerIdOf(after, state),
      })
      continue
    }
    if (before !== undefined && after === undefined) {
      const state = probe(before)
      rows.push({
        id,
        title: before.title,
        status: 'removed',
        changed: [],
        causes: [],
        silent: [],
        due: false,
        fromTriggerId: triggerIdOf(before, state),
      })
      continue
    }
    if (before === undefined || after === undefined) continue
    const fromState = probe(before)
    const toState = probe(after)
    const changed = compareHashed(before, after, fromState, toState)
    const silent = silentChanges(before, after)
    const causes = [...new Set(changed.map((field) => FIELD_CAUSE[field]))]
    rows.push({
      id,
      title: after.title || before.title,
      status: changed.length > 0 ? 'retrigger' : 'unchanged',
      changed,
      causes,
      silent,
      due: after.scheduleState === 'set',
      fromTriggerId: triggerIdOf(before, fromState),
      toTriggerId: triggerIdOf(after, toState),
    })
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id))
}

/** Cells that differ but are not hashed, in a fixed order so reports compare across runs. */
export function silentChanges(before: DirectionItem, after: DirectionItem): SilentField[] {
  const value = (item: DirectionItem, field: SilentField): string =>
    field === 'fake' ? String(item.fake) : String(item[field] ?? '')
  return SILENT_FIELDS.filter((field) => value(before, field) !== value(after, field))
}

export interface DeltaTally {
  from: number
  to: number
  unchanged: number
  retrigger: number
  added: number
  removed: number
  /** Retriggered rows whose only cause is `schedule` — the row's bookkeeping, not its work. */
  scheduleOnly: number
  /** Retriggered rows due on the `to` side. */
  retriggerDue: number
  unchangedDue: number
  /** Rows the Gate would not re-judge although a cell it reads changed. */
  silentGateReads: number
  /** Rows whose only difference is a silent cell the Gate does not read — silence with no cost. */
  silentInert: number
}

export function tallyDelta(rows: readonly DeltaRow[], from: number, to: number): DeltaTally {
  const retrigger = rows.filter((row) => row.status === 'retrigger')
  const unchanged = rows.filter((row) => row.status === 'unchanged')
  return {
    from,
    to,
    unchanged: unchanged.length,
    retrigger: retrigger.length,
    added: rows.filter((row) => row.status === 'added').length,
    removed: rows.filter((row) => row.status === 'removed').length,
    scheduleOnly: retrigger.filter((row) => row.causes.length === 1 && row.causes[0] === 'schedule').length,
    retriggerDue: retrigger.filter((row) => row.due).length,
    unchangedDue: unchanged.filter((row) => row.due).length,
    silentGateReads: rows.filter((row) =>
      row.status === 'unchanged' && row.silent.some((field) => SILENT_FIELDS_THE_GATE_READS.includes(field)),
    ).length,
    silentInert: rows.filter(
      (row) =>
        row.status === 'unchanged' &&
        row.silent.length > 0 &&
        !row.silent.some((field) => SILENT_FIELDS_THE_GATE_READS.includes(field)),
    ).length,
  }
}

/** Field → how many retriggered rows moved it, most frequent first. */
export function fieldFrequency(rows: readonly DeltaRow[]): { field: FingerprintField; count: number }[] {
  const counts = new Map<FingerprintField, number>()
  for (const row of rows) {
    for (const field of row.changed) counts.set(field, (counts.get(field) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || FINGERPRINT_FIELDS.indexOf(a[0]) - FINGERPRINT_FIELDS.indexOf(b[0]))
    .map(([field, count]) => ({ field, count }))
}

export function renderDelta(fromPath: string, toPath: string, rows: readonly DeltaRow[], tally: DeltaTally): string {
  const lines: string[] = []
  lines.push('trigger-delta — does an unchanged row really re-trigger nothing?')
  lines.push(`from: ${fromPath}`)
  lines.push(`to:   ${toPath}`)
  lines.push('')
  lines.push(
    `rows ${tally.from} -> ${tally.to} · unchanged ${tally.unchanged} · retrigger ${tally.retrigger} · added ${tally.added} · removed ${tally.removed}`,
  )
  lines.push(
    `due on to-side among them: unchanged ${tally.unchangedDue} · retrigger ${tally.retriggerDue} · schedule-only retrigger ${tally.scheduleOnly}`,
  )
  lines.push(
    `silent changes the Gate would not re-judge: ${tally.silentGateReads} (a cell it reads moved, the id did not) · silent with no cost ${tally.silentInert}`,
  )
  const frequency = fieldFrequency(rows)
  lines.push('')
  lines.push(`--- which hashed field moved (${frequency.length} fields seen) ---`)
  if (frequency.length === 0) lines.push('  (none)')
  for (const entry of frequency) lines.push(`  ${String(entry.count).padStart(3)}  ${entry.field} [${FIELD_CAUSE[entry.field]}]`)
  const retrigger = rows.filter((row) => row.status === 'retrigger')
  lines.push('')
  lines.push(`--- retrigger (${retrigger.length}) ---`)
  if (retrigger.length === 0) lines.push('  (none)')
  for (const row of retrigger) {
    const mark = row.due ? 'due' : 'off'
    lines.push(`  ${row.id} [${mark}] ${row.title}`)
    lines.push(`    changed ${row.changed.join(' | ')}  (${row.causes.join(', ')})`)
    if (row.silent.length > 0) lines.push(`    also changed (not hashed) ${row.silent.join(' | ')}`)
  }
  const silent = rows.filter((row) => row.status === 'unchanged' && row.silent.length > 0)
  lines.push('')
  lines.push(`--- unchanged, but a cell moved (${silent.length}) — same Trigger id, no new work ---`)
  if (silent.length === 0) lines.push('  (none)')
  for (const row of silent) {
    const gate = row.silent.filter((field) => SILENT_FIELDS_THE_GATE_READS.includes(field))
    const note = gate.length > 0 ? `  <- the Gate reads ${gate.join(' | ')}` : ''
    lines.push(`  ${row.id} [${row.due ? 'due' : 'off'}] ${row.silent.join(' | ')}${note}`)
  }
  const edges = rows.filter((row) => row.status === 'added' || row.status === 'removed')
  if (edges.length > 0) {
    lines.push('')
    lines.push(`--- added / removed (${edges.length}) ---`)
    for (const row of edges) lines.push(`  ${row.id} ${row.status} ${row.title}`)
  }
  return lines.join('\n')
}

/** Dumps under `.artifacts/direction`, newest first. */
export function dumpsNewestFirst(directory = '.artifacts/direction'): string[] {
  let names: string[]
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.ndjson'))
  } catch {
    return []
  }
  return names
    .map((name) => {
      const path = join(directory, name)
      return { path, at: statSync(path).mtimeMs }
    })
    .sort((a, b) => b.at - a.at)
    .map((entry) => resolve(entry.path))
}

/**
 * A dump has to carry at least this many rows before it can stand in for the table.
 *
 * The artifacts directory holds two kinds of file: full table snapshots and one-record probes (a
 * `--filter` run, a single row read back after an edit). Comparing a probe to a snapshot reports
 * every other row as `added` and measures nothing — so the default pair skips probes instead of
 * dressing that up as churn.
 */
export const MIN_TABLE_ROWS = 10

export interface DeltaArgs {
  from?: string
  to?: string
  due: boolean
  json: boolean
  help: boolean
}

export function parseDeltaArgs(argv: readonly string[]): DeltaArgs {
  const options: DeltaArgs = { due: false, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--due') options.due = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--from' || arg === '--to') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`${arg} needs a path`)
      if (arg === '--from') options.from = value
      else options.to = value
      i += 1
    } else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

const USAGE = `用法：
  node scripts/trigger-delta.ts [--from <ndjson>] [--to <ndjson>] [--due] [--json]

  --from <path>  较早的一份 direction dump；省略时取 .artifacts/direction 里第二新的
  --to <path>    较新的一份；省略时取最新的一份
  --due          只比较在 to 侧到期（巡检间隔 > 0）的行
  --json         一个 JSON 对象，而不是报告

只读：不写表、不开 Ticket、不发派工。退出码 0 = 比完了（churn 数是答案，不是失败）；2 = 参数或输入读不了。`

function loadItems(path: string): DirectionItem[] {
  const { records } = recordsFromDump(readFileSync(path, 'utf8'))
  return records.map((record) => normalizeItem(record)).filter((item) => item.id !== '')
}

async function main(argv: string[]): Promise<number> {
  let options: DeltaArgs
  try {
    options = parseDeltaArgs(argv)
  } catch (error) {
    console.error(`trigger-delta: ${(error as Error).message}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const newest = dumpsNewestFirst()
  const candidates: { path: string; items: DirectionItem[] }[] = []
  for (const path of options.from === undefined || options.to === undefined ? newest : []) {
    try {
      const items = loadItems(path)
      if (items.length >= MIN_TABLE_ROWS) candidates.push({ path, items })
    } catch {
      // An unreadable dump is not a snapshot; the pair is chosen from the ones that parse.
    }
  }
  const pick = (path: string | undefined): { path: string; items: DirectionItem[] } | undefined => {
    if (path === undefined) return undefined
    const known = candidates.find((entry) => entry.path === resolve(path))
    if (known !== undefined) return known
    try {
      return { path: resolve(path), items: loadItems(resolve(path)) }
    } catch (error) {
      throw new Error(`cannot read ${path}: ${(error as Error).message}`)
    }
  }
  let to: { path: string; items: DirectionItem[] } | undefined
  let from: { path: string; items: DirectionItem[] } | undefined
  try {
    to = pick(options.to) ?? candidates[0]
    from = pick(options.from) ?? candidates.find((entry) => entry.path !== to?.path)
  } catch (error) {
    console.error(`trigger-delta: ${(error as Error).message}`)
    return 2
  }
  if (to === undefined || from === undefined) {
    console.error(
      `trigger-delta: need two table-shaped dumps (>= ${MIN_TABLE_ROWS} rows) under .artifacts/direction, or --from/--to`,
    )
    return 2
  }
  let rows = deltaItems(from.items, to.items)
  if (options.due) rows = rows.filter((row) => row.due)
  const tally = tallyDelta(rows, from.items.length, to.items.length)
  if (options.json) {
    console.log(JSON.stringify({ from: from.path, to: to.path, tally, fields: fieldFrequency(rows), rows }, null, 2))
    return 0
  }
  console.log(renderDelta(from.path, to.path, rows, tally))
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
