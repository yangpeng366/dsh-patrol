#!/usr/bin/env node
/**
 * dump-direction — 把「项目方向」表按真时刻拉成一份可验的快照。
 *
 * 为什么要它：仓里所有下游脚本（`local-json-round.ts` / `drift-fix-plan.ts` / `trigger-delta.ts` /
 * `repo-cell-audit.mjs` / `repo-remote-audit.mjs`）都吃 `.artifacts/direction/*.ndjson`，但那份转储
 * 过去是手敲 `lark-cli` 留下的——文件名带日期，内容却可能停在旧的一轮。快照一旦比表旧，漂移行数、
 * observed/ignored 分布、切 auto 的开关数，全都跟着旧；数字仍是「实测的」，只是量的不是今天的表。
 * 这就是本轮把 11-29 那份旧快照换成今天这份的原因。
 *
 * 所以这个脚本只做一件事，但把它做死：
 *
 *   - **真时刻落名**：`<table>_<YYYYMMDD_HHMMSS>_live.ndjson`，一眼看得出是何时拉的；
 *   - **落完就验**：manifest 在不在、行数与 manifest 记的 `records_count` 是否一致、每行是不是合法
 *     JSON 且带 `record_id`、文件头有没有 BOM、`has_more` 是否为 false。分页没拉完 = 快照静默少行，
 *     这种错必须报错，不能写出去冒充全表；
 *   - **只读**：不写表、不开 Ticket、不派工。
 *
 *   node scripts/dump-direction.ts                    # 拉到 .artifacts/direction（最新一份）
 *   node scripts/dump-direction.ts --json             # 同上（摘要就是 JSON，默认即此）
 *   node scripts/dump-direction.ts --prune 3          # 只留最新 3 份快照（ndjson + manifest 一起）
 *   node scripts/dump-direction.ts --as bot           # 换身份（默认 user，与 BitableSource 同路）
 *
 * 退出码：0 快照已落且验过；1 运行期失败（拉取失败、快照不自洽）；2 用法错。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { resolveLarkCli } from '../src/source/bitable.ts'

const run = promisify(execFile)

/** The table this repo watches: the direction table of the patrol system itself. */
export const DEFAULT_BASE_TOKEN = 'Vb6pb5SJ4aWpEpsqPxvcR5Tqnte'
export const DEFAULT_TABLE_ID = 'tbl2XGd8bO10NBY5'
export const DEFAULT_OUT_DIR = '.artifacts/direction'

/** The part of `lark-cli`'s manifest this script reads. */
export interface DumpManifest {
  manifest_version?: string
  base_token?: string
  table_id?: string
  rev?: number
  records_count?: number
  page_count?: number
  has_more?: boolean
  record_file?: string
  manifest_file?: string
  columns?: Record<string, unknown>
}

/** What a verified snapshot says about itself. */
export interface SnapshotFacts {
  /** Absolute path of the ndjson. */
  ndjson: string
  /** Absolute path of the manifest. */
  manifest: string
  /** Rows in the ndjson — counted, not read from the manifest. */
  records: number
  /** The table revision the snapshot was taken at (`null` when the manifest has none). */
  rev: number | null
  /** File size in bytes. */
  bytes: number
  /** How many columns the manifest describes. */
  columns: number
}

/** `20261217_204500` — the stamp inside a snapshot name, in local time. */
export function stampFor(at: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  const day = `${pad(at.getFullYear(), 4)}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
  const clock = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  return `${day}_${clock}`
}

/** The snapshot's file stem: `<table>_<stamp>_live`. */
export function snapshotStem(tableId: string, at: Date): string {
  return `${tableId}_${stampFor(at)}_live`
}

/**
 * Checks a snapshot against its own manifest.
 *
 * Fail-closed: a snapshot that does not add up is an error, not a file to work around. The two
 * checks that matter most are the row count (a truncated file would silently shorten every tally)
 * and `has_more` (a single page of a table is not the table).
 */
export function verifySnapshot(ndjsonPath: string, manifestPath: string): SnapshotFacts {
  if (!existsSync(manifestPath)) throw new Error(`dump-direction: no manifest at ${manifestPath}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DumpManifest
  if (!existsSync(ndjsonPath)) throw new Error(`dump-direction: no ndjson at ${ndjsonPath}`)

  const raw = readFileSync(ndjsonPath)
  if (raw.length === 0) throw new Error(`dump-direction: ${ndjsonPath} is empty`)
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    throw new Error(`dump-direction: ${ndjsonPath} starts with a BOM`)
  }

  const lines = raw.toString('utf8').split('\n').filter((line) => line.trim().length > 0)
  const declared = manifest.records_count
  if (typeof declared === 'number' && declared !== lines.length) {
    throw new Error(`dump-direction: ${lines.length} lines but the manifest says ${declared} records`)
  }
  lines.forEach((line, index) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`dump-direction: line ${index + 1} is not JSON: ${(error as Error).message}`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`dump-direction: line ${index + 1} is not a JSON object`)
    }
    const recordId = (parsed as Record<string, unknown>)['record_id']
    if (typeof recordId !== 'string' || recordId === '') {
      throw new Error(`dump-direction: line ${index + 1} carries no record_id`)
    }
  })
  if (manifest.has_more === true) {
    throw new Error('dump-direction: the manifest says has_more — this is one page, not the table')
  }

  return {
    ndjson: resolve(ndjsonPath),
    manifest: resolve(manifestPath),
    records: lines.length,
    rev: typeof manifest.rev === 'number' ? manifest.rev : null,
    bytes: raw.length,
    columns: Object.keys(manifest.columns ?? {}).length,
  }
}

export interface DumpOptions {
  baseToken?: string
  tableId?: string
  /** Which identity reads the table; `user` is the path `BitableSource` uses. */
  identity?: 'user' | 'bot'
  /** Page size — `lark-cli` allows up to 2000 rows per request. */
  limit?: number
  /** Where the snapshot lands; relative paths resolve against the cwd. */
  outDir?: string
  /** File stem override — for a reproducible name in a test. */
  stem?: string
  /** The moment the name is stamped with; defaults to now. */
  now?: Date
  /** Command runner; injectable so a test needs no CLI. */
  exec?: (file: string, args: string[]) => Promise<{ stdout: string }>
}

/** Pulls the table and lands a verified snapshot. */
export async function dumpDirection(options: DumpOptions = {}): Promise<SnapshotFacts> {
  const tableId = options.tableId ?? DEFAULT_TABLE_ID
  const baseToken = options.baseToken ?? DEFAULT_BASE_TOKEN
  const identity = options.identity ?? 'user'
  const limit = options.limit ?? 2000
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR)
  const stem = options.stem ?? snapshotStem(tableId, options.now ?? new Date())
  const ndjsonPath = join(outDir, `${stem}.ndjson`)
  const manifestPath = join(outDir, `${stem}.manifest.json`)

  mkdirSync(outDir, { recursive: true })
  const command = resolveLarkCli()
  const exec = options.exec ?? ((file: string, args: string[]) => run(file, args, { maxBuffer: 64 * 1024 * 1024 }))
  await exec(command.file, [
    ...command.prefix,
    'base', '+record-list',
    '--as', identity,
    '--base-token', baseToken,
    '--table-id', tableId,
    '--limit', String(limit),
    '--format', 'ndjson',
    '--output', ndjsonPath,
    '--overwrite',
  ])

  return verifySnapshot(ndjsonPath, manifestPath)
}

/** Keeps the newest `keep` snapshots; a snapshot is the ndjson plus its manifest. */
export function pruneSnapshots(dir: string, keep: number): string[] {
  if (!existsSync(dir)) return []
  const stems = new Set<string>()
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.ndjson')) stems.add(name.slice(0, -'.ndjson'.length))
    else if (name.endsWith('.manifest.json')) stems.add(name.slice(0, -'.manifest.json'.length))
  }
  const ranked = [...stems].sort((a, b) => {
    const left = statSync(join(dir, `${a}.ndjson`), { throwIfNoEntry: false })?.mtimeMs ?? 0
    const right = statSync(join(dir, `${b}.ndjson`), { throwIfNoEntry: false })?.mtimeMs ?? 0
    return right - left
  })
  const removed: string[] = []
  for (const stem of ranked.slice(keep)) {
    for (const suffix of ['.ndjson', '.manifest.json']) {
      const path = join(dir, `${stem}${suffix}`)
      if (existsSync(path)) {
        rmSync(path, { force: true })
        removed.push(path)
      }
    }
  }
  return removed
}

interface CliOptions extends DumpOptions {
  prune?: number
}

/** Parses the command line; throws on a flag it does not know. */
export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = (): string => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`dump-direction: ${arg} needs a value`)
      index += 1
      return value
    }
    switch (arg) {
      case '--base-token': options.baseToken = next(); break
      case '--table-id': options.tableId = next(); break
      case '--as': {
        const value = next()
        if (value !== 'user' && value !== 'bot') throw new Error(`dump-direction: --as must be user or bot, got ${value}`)
        options.identity = value
        break
      }
      case '--limit': options.limit = Number(next()); break
      case '--out-dir': options.outDir = next(); break
      case '--name': options.stem = next(); break
      case '--prune': options.prune = Number(next()); break
      case '--json': break // the summary is JSON either way
      case '--help':
      case '-h': throw new Error('dump-direction: usage: node scripts/dump-direction.ts [--as user|bot] [--limit N] [--out-dir DIR] [--name STEM] [--prune N]')
      default: throw new Error(`dump-direction: unknown option ${arg}`)
    }
  }
  if (options.limit !== undefined && (!Number.isFinite(options.limit) || options.limit <= 0)) {
    throw new Error('dump-direction: --limit must be a positive number')
  }
  if (options.prune !== undefined && (!Number.isFinite(options.prune) || options.prune < 0)) {
    throw new Error('dump-direction: --prune must be zero or more')
  }
  return options
}

const USAGE = `usage: node scripts/dump-direction.ts [options]

  --as user|bot     which identity reads the table (default: user, the BitableSource path)
  --limit N         rows per request (default: 2000, lark-cli's maximum)
  --out-dir DIR     where the snapshot lands (default: ${DEFAULT_OUT_DIR})
  --name STEM       file stem override (default: <table>_<YYYYMMDD_HHMMSS>_live)
  --prune N         keep only the newest N snapshots (ndjson + manifest); 0 removes them all
  --json            print the summary as JSON (the default)
`

/** The CLI entry point; returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error((error as Error).message)
    console.error(USAGE)
    return 2
  }
  try {
    const facts = await dumpDirection(options)
    const removed = options.prune === undefined ? [] : pruneSnapshots(resolve(options.outDir ?? DEFAULT_OUT_DIR), options.prune)
    console.log(JSON.stringify({ ok: true, ...facts, pruned: removed }, null, 2))
    return 0
  } catch (error) {
    console.error(`dump-direction: ${(error as Error).message}`)
    return 1
  }
}

// `pathToFileURL` keeps the comparison honest on Windows: `import.meta.url` reads
// `file:///D:/...`, while a hand-built `file://D:/...` never matches — which would make the
// script exit 0 without doing anything at all.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)))
}
