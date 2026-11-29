#!/usr/bin/env node
/**
 * repo-remote-audit — which direction-table repos would survive a disk failure?
 *
 * The Gate's repo fact answers "is the directory there". It said
 * `repo-exists-ok` for a repository that existed only on one machine's drive,
 * and the drive went: the work was gone, because no remote had ever been
 * configured. This script measures the half the Gate does not look at - does a
 * remote exist, and is the branch actually pushed to it.
 *
 * It is read-only: it reads a direction-table dump, the filesystem and git's
 * own answers, and writes nothing. It never pushes, never fetches and never
 * touches the network (the pushed state is read from the local tracking refs,
 * so "pushed" means "the remote ref matches", not "the remote is reachable").
 *
 *   node scripts/repo-remote-audit.mjs                     # newest dump under .artifacts/direction
 *   node scripts/repo-remote-audit.mjs --file <dump.ndjson>
 *   node scripts/repo-remote-audit.mjs --file <dump.ndjson> --json
 *   node scripts/repo-remote-audit.mjs --file <dump.ndjson> --strict   # exit 1 if any repo has no remote
 *
 * Exit codes: 0 the audit ran (and, with `--strict`, every repo has a remote),
 * 1 `--strict` found at least one repo without a remote, 2 usage or unreadable input.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_DIR = '.artifacts/direction'

/** Load the patrol's own modules, with a named failure instead of a stack trace. */
async function loadModules() {
  const repoFacts = await import(new URL('../src/core/repo-facts.ts', import.meta.url).href).catch((error) => {
    throw new Error(`cannot load src/core/repo-facts.ts (needs Node >= 22.19 type stripping): ${error instanceof Error ? error.message : String(error)}`)
  })
  const remoteFacts = await import(new URL('../src/core/remote-facts.ts', import.meta.url).href).catch((error) => {
    throw new Error(`cannot load src/core/remote-facts.ts (needs Node >= 22.19 type stripping): ${error instanceof Error ? error.message : String(error)}`)
  })
  return { ...repoFacts, ...remoteFacts }
}

/**
 * A Bitable cell as text.
 *
 * Same reading as the provider and as repo-cell-audit: an array is joined
 * without a separator, a null/blank cell is `''`, a null entry inside an array
 * is nothing rather than the text `null`.
 */
export function cellText(value) {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) {
    return value
      .filter((entry) => entry !== null && entry !== undefined)
      .map((entry) => (entry && typeof entry === 'object' ? JSON.stringify(entry) : String(entry)))
      .join('')
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value).trim()
}

/** Newest `*.ndjson` in `dir`, or `undefined` when there is none. */
export function newestDump(dir = DEFAULT_DIR) {
  let names
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.ndjson'))
  } catch {
    return undefined
  }
  if (names.length === 0) return undefined
  names.sort()
  return join(dir, names[names.length - 1])
}

/** Dump lines as objects, BOM and blank lines tolerated. */
export function parseDump(text) {
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/^﻿/, '').trim()
    if (trimmed === '') continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      // A malformed line is a hole in the dump, not a reason to stop reading it.
    }
  }
  return rows
}

/**
 * One row's remote verdict.
 *
 * The repo cell goes through the Gate's own `inspectRepoPath()` first, so this
 * audit never resolves a path the Gate would refuse to resolve - the two
 * reports then agree by construction instead of by luck.
 */
export function remoteOf(row, modules) {
  const cell = cellText(row['仓库路径'])
  const fact = modules.inspectRepoPath(cell)
  if (fact.reason !== 'repo-exists-ok') {
    return {
      recordId: row.record_id ?? '',
      title: cellText(row['项目名'] ?? row['title']),
      cell,
      state: 'repo-unusable',
      reason: fact.reason,
      detail: `the repo cell does not resolve to one directory (${fact.reason}), so no remote can be asked`,
    }
  }
  const remote = modules.inspectRemote(fact.normalizedPath)
  return {
    recordId: row.record_id ?? '',
    title: cellText(row['项目名'] ?? row['title']),
    cell,
    path: fact.normalizedPath,
    ...remote,
  }
}

/** The rows whose work would not survive the disk, and why. */
export function offendersOf(rows) {
  return rows.filter((row) => row.state === 'remote-missing' || row.state === 'remote-unpushed')
}

async function main(argv) {
  const fileIndex = argv.indexOf('--file')
  const file = fileIndex >= 0 ? argv[fileIndex + 1] : undefined
  const asJson = argv.includes('--json')
  const strict = argv.includes('--strict')

  let dumpPath = file
  if (!dumpPath) {
    dumpPath = newestDump()
    if (!dumpPath) {
      console.error('repo-remote-audit: no direction-table dump found; pass --file <dump.ndjson>')
      return 2
    }
  }

  let rows
  try {
    rows = parseDump(readFileSync(dumpPath, 'utf8'))
  } catch (error) {
    console.error(`repo-remote-audit: cannot read ${dumpPath}: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const modules = await loadModules()
  const report = rows.map((row) => remoteOf(row, modules))
  const offenders = offendersOf(report)
  const counts = report.reduce((acc, row) => {
    acc[row.state] = (acc[row.state] ?? 0) + 1
    return acc
  }, {})

  if (asJson) {
    console.log(JSON.stringify({ dump: dumpPath, counts, offenders: offenders.length, rows: report }, null, 2))
  } else {
    console.log(`repo-remote-audit: ${dumpPath}`)
    console.log(`  ${report.length} rows · ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
    console.log('')
    for (const row of report) {
      const mark = offenders.includes(row) ? '!' : ' '
      console.log(`${mark} ${(row.recordId || '(no id)').padEnd(20)} ${row.state.padEnd(16)} ${row.detail ?? ''}`)
      if (row.url) console.log(`    ${row.url}${row.branch ? `  [${row.branch}]` : ''}`)
    }
    console.log('')
    console.log(`  ${offenders.length} row(s) would not survive the disk: ${offenders.length === 0 ? 'none' : ''}`)
    for (const row of offenders) console.log(`    ${row.recordId} ${row.state} ${row.cell}`)
  }

  if (strict && offenders.length > 0) return 1
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)))
}
