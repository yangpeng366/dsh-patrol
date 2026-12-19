#!/usr/bin/env node
/**
 * table-hygiene — 方向表的「表体体检」：哪些行根本没有内容、哪些行指着自己。
 *
 * 漂移自检（`src/core/action-drift.ts`）看的是「列与行自己的话对不对得上」。本脚本看的是更下面
 * 一层：这一行还是不是一行东西。它只读，不写表，不改任何判定逻辑——它数行、指出行、把原文摆出来，
 * 删不删由人决定。
 *
 * 两种病：
 *   - 空行：一行里没有内容。两个口径合起来算「全空行」——
 *       · blank           一格都没填（`null` / `''` / `[]` / 未勾选的 `false` 都算空）；
 *       · placeholder     只填了「动作类型 = unclear」。本仓把 `unclear` 当占位不当判断
 *                        （`src/core/drift-fix.ts` 的 placeholder 类），所以它同样不算内容。
 *   - 自指行：一行指着自己。分两层看，因为病法不同——
 *       · 链接层：父记录指向自己、父记录指向不在表内的 id、父记录成环；
 *       · 文本层：某一格正文里写着本行的 record_id（写回留痕时容易写成自己）。
 *
 *   node scripts/table-hygiene.ts --dump
 *   node scripts/table-hygiene.ts --dump .artifacts/direction/tbl2XGd8bO10NBY5_20261219_202138_live.ndjson
 *   node scripts/table-hygiene.ts --dump --log .artifacts/patrol-decisions-20261219.jsonl --json
 *
 * 退出码：0 体检跑完；2 用法错或输入读不了。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { newestDump, parseDump } from './repo-cell-audit.mjs'

/** 一格的空：空串、空数组、null、未勾选的 checkbox 都算没有内容。 */
export function cellIsEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (value === false) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

/** 「动作类型」列上的占位值——它是占位，不是判断。 */
export const PLACEHOLDER_ACTION = 'unclear'

/** 父记录列的名字，以及里面装 link id 的那层。 */
const PARENT_FIELD = '父记录'

/** 一行读完的样子。 */
export interface HygieneRow {
  id: string
  /** 除 record_id 外，非空的格子有哪些。 */
  filled: string[]
  /** 除 record_id 外，一共几格。 */
  cells: number
  /** 空行档位：blank（没填）/ placeholder（只剩占位）/ content（有内容）。 */
  emptiness: 'blank' | 'placeholder' | 'content'
  /** 文本层自指：哪些格子里写着本行的 record_id。 */
  selfMentionedIn: string[]
  /** 链接层自指：父记录里有没有自己。 */
  parentSelf: boolean
  /** 父记录指向了不在表内的 id。 */
  parentDangling: string[]
  /** 本行在表内的父记录 id。 */
  parents: string[]
  /** 该行的原文（体检报告里原样摆出来）。 */
  raw: Record<string, unknown>
}

/** 链接层与文本层的自指，一行一起读完。 */
export function readHygiene(row: Record<string, unknown>, allIds: Set<string>): HygieneRow {
  const id = String(row['record_id'] ?? '')
  const cells = Object.keys(row).filter((key) => key !== 'record_id')
  const filled = cells.filter((key) => !cellIsEmpty(row[key]))
  const parents = (Array.isArray(row[PARENT_FIELD]) ? (row[PARENT_FIELD] as unknown[]) : []).map(
    (entry) =>
      String(
        entry && typeof entry === 'object' && 'id' in (entry as Record<string, unknown>)
          ? (entry as Record<string, unknown>)['id']
          : entry,
      ),
  )
  const selfMentionedIn = cells.filter(
    (key) => typeof row[key] === 'string' && (row[key] as string).includes(id),
  )
  let emptiness: HygieneRow['emptiness'] = 'content'
  if (filled.length === 0) emptiness = 'blank'
  else if (
    filled.length === 1 &&
    filled[0] === '动作类型' &&
    cellIsEmpty(row['动作类型']) === false &&
    String((row['动作类型'] as unknown[])[0] ?? '').trim().toLowerCase() === PLACEHOLDER_ACTION
  ) {
    emptiness = 'placeholder'
  }
  return {
    id,
    filled,
    cells: cells.length,
    emptiness,
    selfMentionedIn,
    parentSelf: parents.includes(id),
    parentDangling: parents.filter((parent) => !allIds.has(parent)),
    parents,
    raw: row,
  }
}

/** 父记录成环：从某行往上走，若走回自己，则这一串成环。 */
export function parentCycles(rows: HygieneRow[]): string[][] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const cycles: string[][] = []
  for (const row of rows) {
    const seen = new Set<string>([row.id])
    const path: string[] = [row.id]
    let current = row
    while (current.parents.length > 0) {
      const parent = byId.get(current.parents[0]!)
      if (!parent) break
      if (seen.has(parent.id)) {
        cycles.push([...path, parent.id])
        break
      }
      seen.add(parent.id)
      path.push(parent.id)
      current = parent
    }
  }
  return cycles
}

/** 决策日志里每行最近一次判决。 */
export function readLogVerdicts(path: string): Map<string, { verdict: string; reason: string }> {
  const latest = new Map<string, { verdict: string; reason: string }>()
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '')
  for (const line of lines) {
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const id = typeof entry['recordId'] === 'string' ? (entry['recordId'] as string) : undefined
    if (!id) continue
    latest.set(id, {
      verdict: String(entry['verdict'] ?? ''),
      reason: String(entry['reason'] ?? ''),
    })
  }
  return latest
}

const USAGE = `usage: node scripts/table-hygiene.ts (--dump [<path>] | --tasks-file <path>) [options]

  --dump [<path>]       a direction-table ndjson dump; omitted path means the newest under
                        .artifacts/direction
  --tasks-file <path>   a local-json file of direction rows
  --log <path>          a decision log to read the last verdict of each flagged row from
  --json                print the report as one JSON object

Read-only: the table is never written; the report only counts and quotes.`

export function parseArgs(argv: string[]): {
  dump?: string
  tasksFile?: string
  log?: string
  json: boolean
} {
  const options: { dump?: string; tasksFile?: string; log?: string; json: boolean } = { json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    switch (arg) {
      case '--dump':
        if (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('--')) {
          options.dump = argv[index + 1]
          index += 1
        } else {
          options.dump = ''
        }
        break
      case '--tasks-file':
        options.tasksFile = argv[index + 1] ?? ''
        index += 1
        break
      case '--log':
        options.log = argv[index + 1] ?? ''
        index += 1
        break
      case '--json':
        options.json = true
        break
      default:
        throw new Error(`unknown argument ${arg}`)
    }
  }
  if (options.tasksFile === '' || options.log === '') throw new Error('a flag needs a value')
  if (!options.tasksFile && options.dump === undefined) throw new Error('need --tasks-file or --dump')
  return options
}

/** 报告的正文。 */
export function renderReport(report: {
  rows: number
  blank: HygieneRow[]
  placeholder: HygieneRow[]
  textSelf: HygieneRow[]
  linkSelf: HygieneRow[]
  dangling: HygieneRow[]
  cycles: string[][]
  verdicts: Map<string, { verdict: string; reason: string }>
}): string {
  const lines: string[] = []
  // 长文本只引头一段：体检报告是给人看的，一格 29K 字会把其余的行挤出视线。
  const clip = (value: unknown, limit = 120): string => {
    const text = JSON.stringify(value) ?? 'undefined'
    return text.length > limit ? `${text.slice(0, limit)}…（共 ${text.length} 字）` : text
  }
  const quote = (row: HygieneRow): string => {
    const cells = Object.keys(row.raw)
      .filter((key) => key !== 'record_id')
      .map((key) => `${key}=${clip(row.raw[key])}`)
    return `  ${row.id}  非空格 ${row.filled.length}/${row.cells}: ${cells.join('  ')}`
  }
  lines.push(`--- 表体体检：${report.rows} 行 ---`)
  lines.push(`全空行 ${report.blank.length + report.placeholder.length}（没填 ${report.blank.length} + 只剩占位 ${report.placeholder.length}）`)
  for (const row of [...report.blank, ...report.placeholder]) {
    const kind = row.emptiness === 'blank' ? '没填' : '只剩占位'
    const verdict = report.verdicts.get(row.id)
    lines.push(`  [${kind}] ${row.id}${verdict ? `  判决=${verdict.verdict}/${verdict.reason}` : ''}`)
    lines.push(quote(row))
  }
  const selfRows = [...report.textSelf, ...report.linkSelf]
  lines.push(`自指行 ${report.textSelf.length + report.linkSelf.length}（文本层 ${report.textSelf.length} + 链接层 ${report.linkSelf.length}）`)
  for (const row of selfRows) {
    const verdict = report.verdicts.get(row.id)
    const where = [
      ...row.selfMentionedIn.map((key) => `文本：${key}`),
      ...(row.parentSelf ? ['链接：父记录指向自己'] : []),
    ]
    lines.push(`  ${row.id}${verdict ? `  判决=${verdict.verdict}/${verdict.reason}` : ''}  ${where.join('  ')}`)
    lines.push(quote(row))
  }
  lines.push(`父记录悬空 ${report.dangling.length}；父链成环 ${report.cycles.length}`)
  for (const row of report.dangling) lines.push(`  ${row.id} 父记录=${JSON.stringify(row.parents)}（不在表内）`)
  for (const cycle of report.cycles) lines.push(`  ${cycle.join(' -> ')}`)
  lines.push('只提不删：以上行由人决定是补内容、合并还是清掉，本脚本不写表。')
  return lines.join('\n')
}

/** 入口。 */
export async function main(argv: string[]): Promise<number> {
  let options: ReturnType<typeof parseArgs>
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`table-hygiene: ${(error as Error).message}`)
    console.error(USAGE)
    return 2
  }
  let raw: Record<string, unknown>[]
  let source = ''
  try {
    if (options.tasksFile) {
      const parsed = JSON.parse(readFileSync(resolve(options.tasksFile), 'utf8')) as unknown
      const items = Array.isArray(parsed)
        ? parsed
        : ((parsed as Record<string, unknown>)['items'] as unknown[]) ?? []
      raw = items.map((item) => ({ ...(item as Record<string, unknown>), record_id: (item as Record<string, unknown>)['id'] }))
      source = resolve(options.tasksFile)
    } else {
      const path = options.dump ? resolve(options.dump) : newestDump()
      if (!path) throw new Error('no ndjson dump under .artifacts/direction; pass --dump <path>')
      raw = parseDump(readFileSync(path, 'utf8')) as Record<string, unknown>[]
      source = path
    }
  } catch (error) {
    console.error(`table-hygiene: ${(error as Error).message}`)
    return 2
  }
  const allIds = new Set(raw.map((row) => String(row['record_id'] ?? '')))
  const rows = raw.map((row) => readHygiene(row, allIds))
  const verdicts = options.log && existsSync(resolve(options.log))
    ? readLogVerdicts(resolve(options.log))
    : new Map<string, { verdict: string; reason: string }>()
  const report = {
    source,
    rows: rows.length,
    blank: rows.filter((row) => row.emptiness === 'blank'),
    placeholder: rows.filter((row) => row.emptiness === 'placeholder'),
    textSelf: rows.filter((row) => row.selfMentionedIn.length > 0),
    linkSelf: rows.filter((row) => row.parentSelf),
    dangling: rows.filter((row) => row.parentDangling.length > 0),
    cycles: parentCycles(rows),
    verdicts,
  }
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          source: report.source,
          rows: report.rows,
          blank: report.blank.map((row) => ({ id: row.id, raw: row.raw })),
          placeholder: report.placeholder.map((row) => ({ id: row.id, raw: row.raw })),
          textSelf: report.textSelf.map((row) => ({
            id: row.id,
            in: row.selfMentionedIn,
            verdict: verdicts.get(row.id),
            raw: row.raw,
          })),
          linkSelf: report.linkSelf.map((row) => ({ id: row.id, parents: row.parents })),
          dangling: report.dangling.map((row) => ({ id: row.id, parents: row.parents })),
          cycles: report.cycles,
        },
        null,
        2,
      ),
    )
    return 0
  }
  console.log(renderReport(report))
  return 0
}

// `import.meta.url` on Windows is `file:///D:/...`; a hand-built `file://D:/...` never matches.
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
