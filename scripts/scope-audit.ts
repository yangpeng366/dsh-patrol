#!/usr/bin/env node
/**
 * scope-audit — is the row's `仓库路径` the directory its `下一步` actually touches?
 *
 * `rewrite-rehearsal` ends on a fact no other script answers: a row can flip to `repo-code` in the
 * word list and still be dispatched at the wrong place. `reczz28QOfrbeaIn` says its work is the
 * patrol scripts (they live in `D:\_codex-control`) while its `仓库路径` names the Obsidian vault;
 * `reczz28SSxObE9Ec` names `SecurityLayout.jsx`, which is not in the repo its cell points at. The
 * action layer only answers "may an unattended round do this kind of work" — it never answers
 * "is this the repository that work belongs to".
 *
 * This script answers the second question with one bounded reading per row, taken from the row's own
 * cells:
 *
 *   - **roots** — every candidate in `仓库路径` that is a directory on disk (the Gate's own
 *     `inspectRepoPath()`, so a multi-repo or annotated cell contributes what it really resolves to);
 *   - **named** — absolute paths written in `下一步` that exist on disk. A path that does not exist
 *     proves nothing about scope (it is usually prose noise), so it is reported apart and never
 *     counted as drift;
 *   - **relative** — repo-relative paths written in `下一步` (`02_项目推进/x.ps1`) that exist under
 *     one of the row's own roots; they count as in-repo evidence, which is what makes a row that
 *     never spells a drive letter auditable at all;
 *   - **verdict** — `drift` when at least one named directory lies outside every root, `aligned`
 *     when all of them lie inside (absolute or relative), `no-root` when the row names a directory
 *     but has no repo root to contain it, `unnamed` when it names no directory and never names its
 *     own repo either, `silent` when it names no directory at all.
 *
 * `silent` is the honest name for "the row does not say where it acts": on this table it is the
 * majority, and it is why the drift count is a lower bound, not a total. A row whose cell is wrong
 * but whose prose never writes a path (`reczz28QOfrbeaIn`) lands there, and no amount of scanning
 * the cell can find it.
 *
 * One step further, and the cell itself becomes readable as evidence: `unnamed` is a row that names
 * no directory **and** whose `仓库路径` directory name never appears anywhere in the row's own text
 * (title, `简要描述`, `下一步`). `reczz28QOfrbeaIn` is the shape — its cell names the Obsidian vault,
 * its `下一步` talks about patrol scripts and preflight flags, and the word the cell depends on
 * ("当前项目") is written nowhere in the row. That is not proof of drift; it is the cheapest possible
 * reading of "the repo cell is a default, not a claim", and it costs one substring per row.
 *
 * The names compared are directory basenames, case-folded and stripped of punctuation, so
 * `dsh-patrol` matches `DSH Patrol` in prose, plus the identifying parts of a compound name
 * (`articleeditor` in `articleeditor-tmp`), and are skipped when shorter than three characters.
 * A row that names its repo but no path stays plain `silent`: silence plus a name is still a scope
 * claim; silence without one is not.
 *
 *   node scripts/scope-audit.ts                    # newest dump under .artifacts/direction
 *   node scripts/scope-audit.ts --dump <path>      # explicit dump
 *   node scripts/scope-audit.ts --due              # only rows the scheduler polls (interval > 0)
 *   node scripts/scope-audit.ts --json             # machine-readable
 *
 * The reader has a second half, and it exists because the first one is silently blind to how rows are
 * actually written. `PATH_TOKEN` needs a drive letter; a row that says `跑 pwsh -File
 * 02_项目推进/Get-RemoteAccessReadiness.ps1` names a directory *inside* its repo and still lands in
 * `silent`, because no `X:\` appears in the cell. `relativePathsIn()` reads those tokens instead, and
 * `locateRelative()` anchors them to the row's own roots: a token counts only when it resolves to
 * something that exists under a root and does not escape it. That is evidence already on the row —
 * nobody has to edit the table — and it can only ever produce `aligned`, so it sharpens the silence
 * without softening `drift`. Tokens that resolve under no root stay in `unresolvedRelative`, uncounted.
 *
 * Read-only: no table is written, no Ticket is opened, nothing on disk changes except the `statSync`
 * calls this reading is made of.
 *
 * Exit codes: 0 the audit ran (a drift count is an answer, not a failure); 2 usage or unreadable input.
 */
import { readFileSync, statSync } from 'node:fs'
import { posix, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'

import { inspectRepoPath } from '../src/core/repo-facts.ts'
import { normalizeItem } from '../src/source/provider.ts'
import { recordsFromDump } from './local-json-round.ts'
import { newestDump } from './repo-cell-audit.mjs'

/**
 * A path token as `下一步` writes it: a drive letter, a separator, then anything that is not a
 * separator-looking punctuation character.
 *
 * The second alternative reads the posix absolute form (no drive letter) — the shape a CI runner's
 * temp paths take, and the shape a cell written on Linux would use. The lookbehind stops the `/x`
 * tail of a relative token or a URL from being read as an absolute path.
 *
 * Deliberately greedy about Chinese and spaces-free tails; the `statSync` that follows is the filter
 * that matters, so a false positive here costs one failed look-up rather than a wrong count.
 */
const PATH_TOKEN = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s;；,，、。：:!！?？"'`<>|*（）()[\]{}]*|(?<![\p{L}\p{N}_:/.#-])\/[^\s;；,，、。：:!！?？"'`<>|*（）()[\]{}]*/gu

/** A directory the row's `下一步` names, and what was found there. */
export interface NamedDir {
  /** The token as it appears in the cell, after the trailing punctuation was trimmed. */
  raw: string
  /** Absolute path the token denotes: the directory itself, or the parent of a named file. */
  path: string
  kind: 'directory' | 'parent-of-file'
}

/** One row's answer: where it claims to act, where it actually acts, and whether they agree. */
export interface ScopeReading {
  id: string
  title: string
  /** Candidates of `仓库路径` that exist as directories. */
  roots: string[]
  /** The Gate's own reason for the cell, e.g. `repo-exists-ok` / `repo-path-ambiguous`. */
  rootReason: string
  /** Directories named absolutely in `下一步` that exist on disk. */
  named: NamedDir[]
  /** Named directories outside every root; empty unless the verdict is `drift` / `no-root`. */
  outside: string[]
  /** Path tokens that are not on disk — prose noise or a typo, never counted as drift. */
  unreadable: string[]
  /**
   * Repo-relative paths in `下一步` (no drive letter) that exist under a root, e.g.
   * `02_项目推进/Get-RemoteAccessReadiness.ps1`. Always inside — that is how they were anchored.
   */
  relative: NamedDir[]
  /** Repo-relative tokens that exist under no root; prose noise, never counted. */
  unresolvedRelative: string[]
  /** Basenames of the roots, normalised, that the text was actually searched for. */
  repoNames: string[]
  /** Whether any of `repoNames` occurs in the row's own text; true when there is nothing to search. */
  mentioned: boolean
  verdict: 'aligned' | 'drift' | 'no-root' | 'unnamed' | 'silent'
}

/**
 * The path semantics a token asks for: a drive letter or UNC path is win32 on any host; anything
 * else is posix. `node:path`'s bare functions follow the host OS — a Windows-shaped token read on
 * a Linux runner (CI) resolves to `<cwd>/D:\...` and `relative()` then calls it outside.
 */
function pathApi(text: string): typeof posix {
  return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') ? win32 : posix
}

/** Whether `child` is `root` itself or lies below it. Case-folded: this is a Windows table. */
export function contains(root: string, child: string): boolean {
  const api = pathApi(root)
  const r = api.resolve(root).toLowerCase()
  const c = api.resolve(child).toLowerCase()
  if (c === r) return true
  const rel = api.relative(r, c)
  return rel !== '' && !rel.startsWith('..') && !api.isAbsolute(rel)
}

/** Absolute path tokens in one cell, in reading order, deduplicated, punctuation trimmed. */
export function pathsIn(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(PATH_TOKEN)) {
    let raw = match[0]
    // A trailing sentence mark (`。`), a list separator, or a `:line` reference is not part of a path.
    raw = raw.replace(/[.。:：!！?？,，;；、]+$/u, '')
    raw = raw.replace(/:\d+(?::\d+)?$/u, '')
    raw = raw.replace(/[.。:：!！?？,，;；、]+$/u, '')
    if (raw.length < 4) continue
    seen.add(raw)
  }
  return [...seen]
}

/** What is on disk at `candidate`. One helper, because both readers ask the same question. */
function probePath(candidate: string): 'directory' | 'file' | 'missing' {
  try {
    const stat = statSync(candidate, { throwIfNoEntry: false })
    if (stat === undefined) return 'missing'
    return stat.isDirectory() ? 'directory' : 'file'
  } catch {
    return 'missing'
  }
}

/** One token → the directory it touches, when that directory exists. */
function locate(raw: string): { named?: NamedDir; unreadable?: string } {
  const api = pathApi(raw)
  const kind = probePath(raw)
  if (kind === 'directory') return { named: { raw, path: api.resolve(raw), kind: 'directory' } }
  if (kind === 'file') {
    const parent = api.resolve(raw, '..')
    if (probePath(parent) === 'directory') return { named: { raw, path: parent, kind: 'parent-of-file' } }
  }
  return { unreadable: raw }
}

/**
 * A path token as prose writes one when it does not spell the drive: at least one separator, no drive
 * letter, no scheme.
 *
 * `https://…` cannot match: `:` is outside the character class, so the token that follows a scheme is
 * preceded by `/` and the lookbehind rejects it. The same lookbehind keeps a token from starting in
 * the middle of an absolute path (`mpd\src\a.ts` is never read as the relative `mpd\src\a.ts`).
 */
const RELATIVE_TOKEN = /(?<![\w\\/:.-])(?:[\p{L}\p{N}_.@()-]+[\\/])+[\p{L}\p{N}_.@()-]+/gu

/**
 * Repo-relative path tokens in one cell, in reading order, deduplicated, punctuation trimmed.
 *
 * This is the reading `pathsIn()` cannot do: it deliberately requires a drive letter, so the sibling
 * reader is where "`02_项目推进/x.ps1`" becomes a token. Whether it is *evidence* is not decided here —
 * `locateRelative()` has to find it under the row's own root first.
 */
export function relativePathsIn(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(RELATIVE_TOKEN)) {
    let raw = match[0]
    // Same trimming as `pathsIn()`: a sentence mark, a list separator, a `:line` reference.
    raw = raw.replace(/[.。:：!！?？,，;；、]+$/u, '')
    raw = raw.replace(/:\d+(?::\d+)?$/u, '')
    raw = raw.replace(/[.。:：!！?？,，;；、]+$/u, '')
    if (raw.length < 3) continue
    seen.add(raw)
  }
  return [...seen]
}

/**
 * A relative token, anchored to a root: the directory it touches, when that directory exists.
 *
 * Existence under a root is the whole filter, and the containment check is the other half: `..\..\x`
 * is not a claim about this repo, so an escape is dropped rather than read as drift. A token that
 * resolves under no root returns `undefined` — the caller keeps it as `unresolvedRelative`, a fact
 * about the prose, never a count.
 */
export function locateRelative(raw: string, roots: readonly string[]): NamedDir | undefined {
  for (const root of roots) {
    const api = pathApi(root)
    const candidate = api.resolve(root, raw)
    if (!contains(root, candidate)) continue
    const kind = probePath(candidate)
    if (kind === 'directory') return { raw, path: api.resolve(candidate), kind: 'directory' }
    if (kind === 'file') {
      const parent = api.resolve(candidate, '..')
      if (probePath(parent) === 'directory') return { raw, path: parent, kind: 'parent-of-file' }
    }
  }
  return undefined
}

/** Case-folded, punctuation-free form of text, so a name is searched for the way people write it. */
export function foldText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Segments of a repo folder name that are too generic to identify it (`tmp` in `articleeditor-tmp`).
 *
 * Only used for the partial reading: the full basename is always searched for, generic or not.
 */
const GENERIC_SEGMENTS = new Set([
  'tmp',
  'temp',
  'repos',
  'repo',
  'gitall',
  'src',
  'lib',
  'app',
  'apps',
  'docs',
  'doc',
  'test',
  'tests',
  'dev',
  'main',
  'master',
  'new',
  'old',
  'work',
  'home',
  'users',
  'code',
  'data',
  'local',
  'bin',
  'build',
  'dist',
  'tools',
  'script',
  'scripts',
  'plugin',
  'plugins',
  'skill',
  'skills',
])

/**
 * Directory names a row can use to say which repo it means, as written.
 *
 * A basename shorter than three characters (`C:\`, `D:\a`) cannot distinguish anything, so it is
 * dropped rather than allowed to match every sentence.
 */
export function repoNames(roots: readonly string[]): string[] {
  const names: string[] = []
  for (const root of roots) {
    const folder = root.split(/[\\/]+/).filter((part) => part !== '').pop() ?? ''
    if (foldText(folder).length < 3) continue
    if (!names.includes(folder)) names.push(folder)
  }
  return names
}

/**
 * Whether the row's text names its repo at all.
 *
 * Two readings, because prose uses both: the whole folder name (`articleeditor-tmp` written out),
 * or the part that identifies it (`articleeditor`, `Jev` in `awesome-jev`). Only when neither
 * occurs does the row fail to name the place it acts — the `reczz28QOfrbeaIn` shape, whose cell
 * says `…\当前项目` and whose prose says neither "当前项目" nor any other part of it.
 *
 * An empty name list is "nothing to search": the cell proved no directory, so no claim is made.
 */
export function namesRepo(names: readonly string[], text: string): boolean {
  if (names.length === 0) return true
  const folded = foldText(text)
  for (const name of names) {
    if (folded.includes(foldText(name))) return true
    const parts = name.split(/[\s._-]+/).map(foldText).filter((part) => part.length >= 3 && !GENERIC_SEGMENTS.has(part))
    if (parts.some((part) => folded.includes(part))) return true
  }
  return false
}

/**
 * One row's scope reading, from the cells that decide it.
 *
 * `context` is the row's own prose (title, `简要描述`) — searched only for the repo's name, never for
 * paths, because a title is a label rather than a statement of where the work lands.
 *
 * Exported because `rewrite-rehearsal` reads its split proposals through the same function: a
 * proposed in-repo half is only useful if its own `下一步` sits inside its own `仓库路径`.
 */
export function readScope(nextStep: string, repoPath: string, context = ''): Omit<ScopeReading, 'id' | 'title'> {
  const fact = inspectRepoPath(repoPath)
  const roots = fact.candidates.filter((candidate) => candidate.kind === 'directory').map((candidate) => candidate.path)
  const named: NamedDir[] = []
  const unreadable: string[] = []
  for (const raw of pathsIn(nextStep)) {
    const located = locate(raw)
    if (located.named !== undefined) named.push(located.named)
    else if (located.unreadable !== undefined) unreadable.push(located.unreadable)
  }
  const outside = named.filter((entry) => !roots.some((root) => contains(root, entry.path))).map((entry) => entry.path)
  // The second reading, only for tokens the first one could not see. It can add evidence, never
  // remove it: a relative token only exists because a root contained it.
  const relative: NamedDir[] = []
  const unresolvedRelative: string[] = []
  for (const raw of relativePathsIn(nextStep)) {
    const located = locateRelative(raw, roots)
    if (located !== undefined) relative.push(located)
    else unresolvedRelative.push(raw)
  }
  const names = repoNames(roots)
  const mentioned = namesRepo(names, `${context}\n${nextStep}`)
  const proves = named.length > 0 || relative.length > 0
  const verdict: ScopeReading['verdict'] =
    proves
      ? roots.length === 0
        ? 'no-root'
        : outside.length === 0
          ? 'aligned'
          : 'drift'
      : roots.length > 0 && !mentioned
        ? 'unnamed'
        : 'silent'
  return {
    roots,
    rootReason: fact.reason,
    named,
    outside,
    unreadable,
    relative,
    unresolvedRelative,
    repoNames: names,
    mentioned,
    verdict,
  }
}

/** Every row of a dump, in table order. */
export function auditRecords(records: readonly Record<string, unknown>[]): ScopeReading[] {
  return records.map((record) => {
    const item = normalizeItem(record)
    return {
      id: item.id,
      title: item.title,
      ...readScope(item.nextStep, item.repoPath, `${item.title}\n${item.description}`),
    }
  })
}

/** Every row of a dump that the scheduler would poll. */
export function dueIds(records: readonly Record<string, unknown>[]): string[] {
  return records.filter((record) => normalizeItem(record).scheduleState === 'set').map((record) => normalizeItem(record).id)
}

export function tally(readings: readonly ScopeReading[]): Record<ScopeReading['verdict'], number> {
  const counts: Record<ScopeReading['verdict'], number> = { aligned: 0, drift: 0, 'no-root': 0, unnamed: 0, silent: 0 }
  for (const reading of readings) counts[reading.verdict] += 1
  return counts
}

export function renderReport(dump: string, readings: readonly ScopeReading[], due: ReadonlySet<string>): string {
  const lines: string[] = []
  const counts = tally(readings)
  const dueReadings = readings.filter((reading) => due.has(reading.id))
  const dueCounts = tally(dueReadings)
  lines.push('scope-audit — is 仓库路径 the directory that 下一步 touches?')
  lines.push(`dump: ${dump}`)
  lines.push('')
  const line = (label: string, total: number, counts: Record<ScopeReading['verdict'], number>): string =>
    `${label} ${total} · aligned ${counts.aligned} · drift ${counts.drift} · no-root ${counts['no-root']} · unnamed ${counts.unnamed} · silent ${counts.silent}`
  lines.push(line('rows', readings.length, counts))
  lines.push(line('due ', dueReadings.length, dueCounts))
  const relativeRows = readings.filter((reading) => reading.relative.length > 0)
  lines.push('silent = no directory on disk, but the row does name its repo; the drift count is a floor, not a total')
  lines.push('unnamed = no directory on disk and the repo name never appears in the row text (reczz28QOfrbeaIn shape)')
  lines.push(
    `relative = ${relativeRows.length} rows name a repo-relative path that exists under their own root (02_项目推进/x.ps1) — evidence already in the row`,
  )
  for (const verdict of ['drift', 'no-root'] as const) {
    const group = readings.filter((reading) => reading.verdict === verdict)
    lines.push('')
    lines.push(`--- ${verdict} (${group.length}) ---`)
    if (group.length === 0) lines.push('  (none)')
    for (const reading of group) {
      const mark = due.has(reading.id) ? 'due' : 'off'
      lines.push(`  ${reading.id} [${mark}] ${reading.title}`)
      lines.push(`    仓库路径 ${reading.roots.length > 0 ? reading.roots.join(' | ') : '(no directory)'} [${reading.rootReason}]`)
      for (const path of reading.outside) lines.push(`    下一步 names ${path} — outside every root`)
    }
  }
  // One line per row: this tier is a count first, and a 34-row block of three lines each buries it.
  const unnamed = readings.filter((reading) => reading.verdict === 'unnamed')
  lines.push('')
  lines.push(`--- unnamed (${unnamed.length}) — cell names a directory, row text never does ---`)
  if (unnamed.length === 0) lines.push('  (none)')
  for (const reading of unnamed) {
    const mark = due.has(reading.id) ? 'due' : 'off'
    lines.push(`  ${reading.id} [${mark}] ${reading.title} → ${reading.roots.join(' | ')} · never says ${reading.repoNames.join(' | ')}`)
  }
  // The new tier, kept visible: a row that reaches `aligned` on a relative token is answering with
  // text someone already wrote, and the report should say which text rather than just count it.
  lines.push('')
  lines.push(`--- in-repo relative evidence (${relativeRows.length}) ---`)
  if (relativeRows.length === 0) lines.push('  (none)')
  for (const reading of relativeRows) {
    const mark = due.has(reading.id) ? 'due' : 'off'
    lines.push(`  ${reading.id} [${mark}] ${reading.title} → ${reading.relative.map((entry) => entry.raw).join(' | ')}`)
    if (reading.named.length === 0) lines.push('    only evidence: no absolute path in the row')
  }
  const noisy = readings.filter((reading) => reading.unreadable.length + reading.unresolvedRelative.length > 0)
  const absoluteNoise = readings.reduce((sum, reading) => sum + reading.unreadable.length, 0)
  const relativeNoise = readings.reduce((sum, reading) => sum + reading.unresolvedRelative.length, 0)
  lines.push('')
  lines.push(
    `--- path tokens that are not on disk (${absoluteNoise} absolute · ${relativeNoise} relative, never counted) ---`,
  )
  if (noisy.length === 0) lines.push('  (none)')
  for (const reading of noisy) {
    // Relative candidates are prose until one resolves (`评估/立项` is a slash, not a path), so a
    // bounded sample keeps the section readable while `--json` still carries the whole list.
    const sample = reading.unresolvedRelative.slice(0, 3)
    const tokens = [...reading.unreadable, ...sample.map((token) => `${token} (relative)`)]
    const more = reading.unresolvedRelative.length - sample.length
    if (more > 0) tokens.push(`+${more} more relative`)
    lines.push(`  ${reading.id}: ${tokens.join(' | ')}`)
  }
  return lines.join('\n')
}

const USAGE = `用法：
  node scripts/scope-audit.ts [--dump <ndjson>] [--due] [--json]

  --dump <path>  direction-table dump; default: newest under .artifacts/direction
  --due          只算调度器会轮询的行（巡检间隔 > 0）
  --json         一个 JSON 对象，而不是报告

只读：不写表、不开 Ticket、不改文件。退出码 0 = 审计跑完（drift 数是答案，不是失败）；2 = 参数或输入读不了。`

export function parseArgs(argv: string[]): { dump?: string; due: boolean; json: boolean; help: boolean } {
  const options: { dump?: string; due: boolean; json: boolean; help: boolean } = { due: false, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--due') options.due = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dump') {
      const value = argv[i + 1]
      if (value === undefined) throw new Error('--dump needs a path')
      options.dump = value
      i += 1
    } else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

async function main(argv: string[]): Promise<number> {
  let options: { dump?: string; due: boolean; json: boolean; help: boolean }
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`scope-audit: ${(error as Error).message}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const dump = resolve(options.dump ?? newestDump() ?? '')
  let readings: ScopeReading[]
  let records: Record<string, unknown>[]
  try {
    records = recordsFromDump(readFileSync(dump, 'utf8')).records
    readings = auditRecords(records)
  } catch (error) {
    console.error(`scope-audit: cannot audit ${dump || '(no dump found)'}: ${(error as Error).message}`)
    return 2
  }
  const due = new Set(dueIds(records))
  const shown = options.due ? readings.filter((reading) => due.has(reading.id)) : readings
  if (options.json) {
    console.log(JSON.stringify({ dump, rows: shown.length, tally: tally(shown), due: [...due], readings: shown }, null, 2))
    return 0
  }
  console.log(renderReport(dump, shown, due))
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
