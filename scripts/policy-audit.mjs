#!/usr/bin/env node
/**
 * policy-audit — read the decision log written by `decisionLogPath` and summarise it.
 *
 * The question this answers is the one `observe` mode raises: *which rows would have been
 * accepted, and why was every other row refused?* It reads the JSONL file only; it never talks
 * to the source, the Engine or the network.
 *
 *   node scripts/policy-audit.mjs --file .artifacts/decisions.jsonl
 *   node scripts/policy-audit.mjs --file .artifacts/decisions.jsonl --json
 *
 * A damaged line is reported with its line number and skipped; it never aborts the audit.
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The schedule families are loaded from source, not from `lib/`: this script has to work on a
// fresh clone without a build, and the family table (verdict + set id + reason) must not become
// a second vocabulary. The reasons themselves come from `src/core/schedule.ts` — the one fact
// source. Node >= 22.19 strips the types on import, which is the floor `package.json` states.
const familiesModule = await import(new URL('./schedule-families.ts', import.meta.url).href).catch((error) => {
  throw new Error(`cannot load scripts/schedule-families.ts (needs Node >= 22.19 type stripping): ${messageOf(error)}`)
})
const SCHEDULE_FAMILIES = familiesModule.SCHEDULE_FAMILIES

/** Verdict order used for the summary, so two runs on the same file print the same thing. */
const VERDICT_ORDER = ['admitted', 'observed', 'stopped', 'unset', 'drift', 'ignored', 'unavailable']

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function preview(raw) {
  const text = raw.trim()
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

const STOPPED_EVENTS = new Set(['snapshot', 'added', 'removed', 'heartbeat'])

function stoppedEventOf(record) {
  return typeof record.stoppedEvent === 'string' && STOPPED_EVENTS.has(record.stoppedEvent) ? record.stoppedEvent : null
}

/** New lines carry `recordId`; legacy rows and synthetic rows fall back to the thread key. */
function stoppedRowKey(record) {
  if (typeof record.recordId === 'string' && record.recordId !== '') return record.recordId
  if (typeof record.threadKey === 'string' && record.threadKey !== '') return record.threadKey
  return null
}

const DRIFT_EVENTS = new Set(['snapshot', 'added', 'removed', 'updated', 'heartbeat'])

/**
 * The order to fix in: harm first, tidiness last.
 *
 * Mirrors `DRIFT_RISK_ORDER` in `src/core/drift-fix.ts`; the two are pinned against each other by
 * `tests/action-drift.spec.ts`, so the audit cannot rank rows differently from the engine.
 */
const DRIFT_RISK_ORDER = ['looser-running', 'tighter-running', 'looser-stopped', 'tighter-stopped', 'harmless']

/** Where a row sits in that order; rows without a tier go last. */
function driftRiskRank(risk) {
  const index = DRIFT_RISK_ORDER.indexOf(risk)
  return index === -1 ? DRIFT_RISK_ORDER.length : index
}

function driftEventOf(record) {
  return typeof record.driftEvent === 'string' && DRIFT_EVENTS.has(record.driftEvent) ? record.driftEvent : null
}

/** The row key of a drift line: the record id, or the thread key when there is none. */
function driftRowKey(record) {
  if (typeof record.recordId === 'string' && record.recordId !== '') return record.recordId
  if (typeof record.threadKey === 'string' && record.threadKey !== '') return record.threadKey
  return null
}

/**
 * The digest the engine writes for the drift set: rows sorted, each
 * `key\0columnKind\0proseKind\0proseField`, joined by newlines.
 *
 * The same rule as `driftFingerprintOf()` in `src/core/action-drift.ts`; the two are pinned
 * against each other by `tests/action-drift.spec.ts`, so the audit cannot digest a set the engine
 * would digest differently.
 */
function driftFingerprintOf(rows) {
  const material = [...rows.entries()]
    .map(([key, entry]) => `${key}\u0000${entry.columnKind ?? ''}\u0000${entry.proseKind ?? ''}\u0000${entry.proseField ?? ''}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join('\n')
  return createHash('sha256').update(material).digest('hex')
}

function stoppedFingerprintOf(rows) {
  const material = [...rows.entries()]
    .map(([key, entry]) => `${key}\u0000${entry.intervalMin ?? ''}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join('\n')
  return createHash('sha256').update(material).digest('hex')
}

/**
 * Replays one schedule family as a small state machine.
 *
 * Two families run through this one function — the parked rows (`stopped`) and the rows whose
 * interval nobody filled in (`unset`) — because they are the same kind of fact (rows the schedule
 * keeps out of the round) with different reasons. The family decides the verdict, the set id and
 * the reason; the state machine below is shared, so the two families cannot drift apart.
 *
 * The set is replayed, not every historical line: `snapshot` resets the set, `added` / `removed`
 * apply one row, and `heartbeat` proves the unchanged set is still fresh. Lines written before
 * `stoppedEvent` existed are replayed per round, so the latest round wins.
 */
function replayScheduleFamily(records, family) {
  const rows = new Map()
  // `stoppedSince` is an upper bound on the true start of a stop: a row may have been parked long
  // before this process first saw it. A restart rebases it to the later snapshot clock, so keep
  // the earliest value seen for each row within this same log. This map survives the per-round
  // clear of `rows`; only a real `removed` or a fresh `added` ends one stop interval.
  const earliestSince = new Map()
  let snapshotRound = null
  let legacyRound = null
  let lastEvent = null
  let lastLine = null
  let lastHeartbeat = null
  let orphanRemovals = 0

  for (const { line, record } of records) {
    if (record.verdict !== family.verdict) continue
    const event = stoppedEventOf(record)
    const key = stoppedRowKey(record)
    const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : '(none)'
    // A set-level line (triggerId=<set id>) carries the aggregate, not a row. Its `snapshot`
    // still opens a new snapshot round (so an empty restart clears stale rows), but neither a
    // snapshot nor a heartbeat marker is ever counted as a row of the family.
    const setLevel = record.triggerId === family.setId
    const entry = {
      line,
      ts: record.ts ?? null,
      roundId: record.roundId ?? null,
      threadKey: record.threadKey ?? null,
      recordId: record.recordId ?? null,
      intervalMin: typeof record.intervalMin === 'number' ? record.intervalMin : null,
      stoppedSince: typeof record.stoppedSince === 'string' ? record.stoppedSince : null,
      reason,
      event,
    }
    if (event === 'snapshot') {
      if (snapshotRound !== (record.roundId ?? null)) {
        // A new snapshot round: rows not re-listed are gone. `earliestSince` deliberately stays
        // so a row that is still in the family keeps its earlier first-seen time across the restart.
        rows.clear()
        snapshotRound = record.roundId ?? null
      }
      if (key && !setLevel) {
        const previous = earliestSince.get(key)
        if (previous && entry.stoppedSince && previous < entry.stoppedSince) {
          entry.stoppedSince = previous
        }
        if (entry.stoppedSince) {
          const current = earliestSince.get(key)
          if (!current || entry.stoppedSince < current) earliestSince.set(key, entry.stoppedSince)
        }
        rows.set(key, entry)
      }
    } else if (event === 'removed') {
      // A removal for a row the replay never saw means the log was rotated or truncated.
      if (key && !rows.has(key)) orphanRemovals += 1
      if (key) {
        rows.delete(key)
        // The interval ended; a later `added` must start a new one, not inherit this value.
        earliestSince.delete(key)
      }
    } else if (event === 'added') {
      if (key && !setLevel) {
        // A fresh entry resets the interval instead of inheriting a stale first-seen time.
        if (entry.stoppedSince) earliestSince.set(key, entry.stoppedSince)
        else earliestSince.delete(key)
        rows.set(key, entry)
      }
    } else if (event === null && key && !setLevel) {
      // Legacy logs had no event marker and wrote the whole set every round. Keep the latest
      // round as the current set instead of unioning every historical row.
      const legacy = record.roundId ?? null
      if (legacyRound !== null && legacy !== null && legacy !== legacyRound) {
        rows.clear()
      }
      legacyRound = legacy
      rows.set(key, entry)
    }
    if (event !== null) legacyRound = null
    lastEvent = event ?? 'legacy'
    lastLine = line
    if (event === 'heartbeat') lastHeartbeat = { line, ts: entry.ts, roundId: entry.roundId, count: record.stoppedCount ?? null, fingerprint: record.stoppedFingerprint ?? null }
  }

  const list = [...rows.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({ key, ...entry }))
  const fingerprint = stoppedFingerprintOf(rows)
  return {
    rows: list,
    state: {
      count: list.length,
      fingerprint,
      // Only meaningful while the heartbeat is the newest event of the family: a later delta moves
      // the set.
      heartbeatMatches: lastEvent === 'heartbeat' && lastHeartbeat?.fingerprint
        ? fingerprint === lastHeartbeat.fingerprint
        : null,
      orphanRemovals,
      lastEvent,
      lastLine,
      lastHeartbeat,
    },
  }
}

/**
 * Summarises JSONL text.
 *
 * @param {string} text - File contents, with or without a leading UTF-8 BOM.
 * @returns {{total:number, blankLines:number, badLines:{line:number,error:string,text:string}[], verdicts:Record<string,number>, reasons:Record<string,number>, wouldAccept:object[], stopped:object[], stoppedState:object, unset:object[], unsetState:object, drift:object[], driftState:object}}
 */
export function auditText(text) {
  // A BOM is what a Windows editor adds; strip it instead of reporting line 1 as corrupt.
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const records = []
  const badLines = []
  let blankLines = 0

  lines.forEach((raw, index) => {
    const line = index + 1
    if (raw.trim() === '') { blankLines += 1; return }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      badLines.push({ line, error: `invalid JSON: ${messageOf(error)}`, text: preview(raw) })
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      badLines.push({ line, error: 'not a JSON object', text: preview(raw) })
      return
    }
    if (typeof parsed.verdict !== 'string' || parsed.verdict === '') {
      badLines.push({ line, error: 'missing string field `verdict`', text: preview(raw) })
      return
    }
    records.push({ line, record: parsed })
  })

  const verdicts = {}
  for (const verdict of VERDICT_ORDER) verdicts[verdict] = 0
  const reasons = {}
  const wouldAccept = []
  // The drift set is replayed the same way as the schedule families: `snapshot` opens a new round
  // (and clears the rows that are no longer listed), `added` / `removed` apply one row, `heartbeat`
  // proves the unchanged set is still fresh.
  const driftRows = new Map()
  let driftSnapshotRound = null
  let lastDriftEvent = null
  let lastDriftLine = null
  let lastDriftHeartbeat = null

  for (const { line, record } of records) {
    verdicts[record.verdict] = (verdicts[record.verdict] ?? 0) + 1
    const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : '(none)'
    reasons[reason] = (reasons[reason] ?? 0) + 1
    if (record.verdict === 'drift') {
      const event = driftEventOf(record)
      const key = driftRowKey(record)
      // A set-level line (triggerId=drift-set) carries the aggregate, not a row: its `snapshot`
      // still opens a new snapshot round (so an empty restart clears stale rows), but it is never
      // counted as a drifted row.
      const setLevel = record.triggerId === 'drift-set'
      const detail = record.actionDrift && typeof record.actionDrift === 'object' ? record.actionDrift : null
      // The recommended edit travels on the same line as the disagreement: the log is read by people
      // who do not have the table in front of them, so the line has to say what to change.
      const fixDetail = record.actionFix && typeof record.actionFix === 'object' ? record.actionFix : null
      const entry = {
        line,
        ts: record.ts ?? null,
        roundId: record.roundId ?? null,
        threadKey: record.threadKey ?? null,
        recordId: record.recordId ?? null,
        columnKind: detail?.columnKind ?? null,
        proseKind: detail?.proseKind ?? null,
        proseField: detail?.proseField ?? null,
        direction: detail?.direction ?? null,
        risk: typeof record.actionRisk === 'string' ? record.actionRisk : null,
        fix: fixDetail
          ? {
              cls: fixDetail.cls ?? null,
              target: fixDetail.target ?? null,
              field: fixDetail.field ?? null,
              value: fixDetail.value ?? null,
            }
          : null,
        reason,
        event,
      }
      if (event === 'snapshot') {
        if (driftSnapshotRound !== (record.roundId ?? null)) {
          driftRows.clear()
          driftSnapshotRound = record.roundId ?? null
        }
        if (key && !setLevel) driftRows.set(key, entry)
      } else if (event === 'removed') {
        if (key) driftRows.delete(key)
      } else if (event === 'added') {
        if (key && !setLevel) driftRows.set(key, entry)
      } else if (event === 'updated') {
        // The row stayed drifted and changed its mind: the latest line is the current answer.
        if (key && !setLevel) driftRows.set(key, entry)
      } else if (event === null && key && !setLevel) {
        // A line without an event marker still names a drifted row.
        driftRows.set(key, entry)
      }
      lastDriftEvent = event ?? 'legacy'
      lastDriftLine = line
      if (event === 'heartbeat') {
        lastDriftHeartbeat = { line, ts: entry.ts, roundId: entry.roundId, count: record.driftCount ?? null, fingerprint: record.driftFingerprint ?? null }
      }
    }
    // `wouldAccept` is the object the Engine puts on a held-back accept. A bare `true` is
    // tolerated so a hand-written line still shows up in the list.
    const held = record.wouldAccept
    if (held && held !== true && typeof held === 'object') {
      wouldAccept.push({
        line,
        ts: record.ts ?? null,
        roundId: record.roundId ?? null,
        threadKey: record.threadKey ?? null,
        verdict: record.verdict,
        reason,
        title: held.title ?? null,
        scope: held.scope ?? null,
        rules: Array.isArray(held.rules) ? held.rules : [],
      })
    } else if (held === true) {
      wouldAccept.push({
        line,
        ts: record.ts ?? null,
        roundId: record.roundId ?? null,
        threadKey: record.threadKey ?? null,
        verdict: record.verdict,
        reason,
        title: null,
        scope: null,
        rules: [],
      })
    }
  }

  // The two schedule families: parked on purpose (`stopped`) and never filled in (`unset`).
  const stopped = replayScheduleFamily(records, SCHEDULE_FAMILIES.stopped)
  const unset = replayScheduleFamily(records, SCHEDULE_FAMILIES.unset)
  // Ordered by the harm the disagreement can do, then by row identity: the reader's first question
  // is "which of these do I fix now", and the answer should not be "the one with the smallest id".
  const drift = [...driftRows.entries()]
    .sort(([a, left], [b, right]) => (driftRiskRank(left.risk) - driftRiskRank(right.risk)) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({ key, ...entry }))
  const driftFingerprint = driftFingerprintOf(driftRows)
  const driftState = {
    count: drift.length,
    fingerprint: driftFingerprint,
    // Only meaningful while the heartbeat is the newest drift event: a later delta moves the set.
    heartbeatMatches: lastDriftEvent === 'heartbeat' && lastDriftHeartbeat?.fingerprint
      ? driftFingerprint === lastDriftHeartbeat.fingerprint
      : null,
    lastEvent: lastDriftEvent,
    lastLine: lastDriftLine,
    lastHeartbeat: lastDriftHeartbeat,
  }
  return {
    total: records.length,
    blankLines,
    badLines,
    verdicts,
    reasons,
    wouldAccept,
    stopped: stopped.rows,
    stoppedState: stopped.state,
    unset: unset.rows,
    unsetState: unset.state,
    drift,
    driftState,
  }
}

function orderedReasons(reasons) {
  return Object.entries(reasons).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

function formatHuman(file, summary) {
  const out = []
  out.push(`decision log: ${file}`)
  out.push(`records: ${summary.total}${summary.badLines.length > 0 ? `  (bad lines: ${summary.badLines.length})` : ''}`)
  out.push('')
  out.push('by verdict:')
  for (const [verdict, count] of Object.entries(summary.verdicts)) out.push(`  ${verdict.padEnd(12)} ${count}`)
  out.push('')
  out.push('by reason:')
  if (Object.keys(summary.reasons).length === 0) out.push('  (none)')
  for (const [reason, count] of orderedReasons(summary.reasons)) out.push(`  ${String(count).padStart(5)}  ${reason}`)
  out.push('')
  out.push(`would-accept (held for review): ${summary.wouldAccept.length}`)
  for (const entry of summary.wouldAccept) {
    out.push(`  #${entry.line} ${entry.ts ?? '(no ts)'} ${entry.threadKey ?? '(no threadKey)'} verdict=${entry.verdict} reason=${entry.reason}`)
    out.push(`      title: ${entry.title ?? '(none)'}`)
    out.push(`      scope: ${entry.scope ?? '(none)'}`)
    if (entry.rules.length > 0) out.push(`      rules: ${entry.rules.join(', ')}`)
  }
  out.push('')
  out.push(`stopped rows (recorded, not dispatched): ${summary.stopped.length}`)
  for (const entry of summary.stopped) {
    out.push(`  #${entry.line} ${entry.ts ?? '(no ts)'} ${entry.recordId ?? '(no recordId)'} 巡检间隔=${entry.intervalMin === null ? '(absent)' : entry.intervalMin} 停跑自=${entry.stoppedSince ?? '(unknown)'} reason=${entry.reason}`)
  }
  out.push(`stopped set: count=${summary.stoppedState.count} fingerprint=${summary.stoppedState.fingerprint} lastEvent=${summary.stoppedState.lastEvent ?? '(none)'} heartbeatMatches=${summary.stoppedState.heartbeatMatches ?? '(n/a)'} orphanRemovals=${summary.stoppedState.orphanRemovals}`)
  out.push('')
  // The unset family: rows nobody filled the interval in. They are not parked — they are a
  // forgotten setting, and they are the rows a person has to go fill in. Before the three-state
  // split these lines were folded into the stopped family and this section could not exist.
  out.push(`unset rows (interval never filled in, recorded not dispatched): ${summary.unset.length}`)
  for (const entry of summary.unset) {
    out.push(`  #${entry.line} ${entry.ts ?? '(no ts)'} ${entry.recordId ?? '(no recordId)'} 巡检间隔=${entry.intervalMin === null ? '(absent)' : entry.intervalMin} 未填自=${entry.stoppedSince ?? '(unknown)'} reason=${entry.reason}`)
  }
  out.push(`unset set: count=${summary.unsetState.count} fingerprint=${summary.unsetState.fingerprint} lastEvent=${summary.unsetState.lastEvent ?? '(none)'} heartbeatMatches=${summary.unsetState.heartbeatMatches ?? '(n/a)'} orphanRemovals=${summary.unsetState.orphanRemovals}`)
  out.push('')
  out.push(`drift rows (the column disagrees with the row's own cells): ${summary.drift.length}`)
  for (const entry of summary.drift) {
    const fix = entry.fix ? `  → 改 ${entry.fix.field ?? '?'} := ${entry.fix.value ?? '?'}（${entry.fix.cls ?? '?'}）` : ''
    const risk = entry.risk ? `[${entry.risk}] ` : ''
    out.push(`  #${entry.line} ${entry.ts ?? '(no ts)'} ${entry.recordId ?? '(no recordId)'}  ${risk}column=${entry.columnKind ?? '?'}  prose=${entry.proseKind ?? '?'}  from=${entry.proseField ?? '?'}  ${entry.direction ?? ''}${fix}`)
  }
  out.push(`drift set: count=${summary.driftState.count} fingerprint=${summary.driftState.fingerprint} lastEvent=${summary.driftState.lastEvent ?? '(none)'} heartbeatMatches=${summary.driftState.heartbeatMatches ?? '(n/a)'}`)
  if (summary.badLines.length > 0) {
    out.push('')
    out.push('bad lines (skipped, audit continued):')
    for (const bad of summary.badLines) out.push(`  line ${bad.line}: ${bad.error} — ${bad.text}`)
  }
  return `${out.join('\n')}\n`
}

const USAGE = `usage: node scripts/policy-audit.mjs --file <decisions.jsonl> [--json]

  --file, -f  JSONL written by the plugin (decisionLogPath). Relative to the current directory.
  --json      print the summary as one JSON object instead of text.
  --help, -h  show this message.
`

function parseArgs(argv) {
  const options = { file: '', json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--file' || arg === '-f') {
      const value = argv[i + 1]
      if (!value) throw new Error(`${arg} needs a path`)
      options.file = value
      i += 1
    } else if (arg.startsWith('--file=')) options.file = arg.slice('--file='.length)
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`)
    else if (!options.file) options.file = arg
    else throw new Error(`unexpected argument ${arg}`)
  }
  return options
}

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`policy-audit: ${messageOf(error)}\n\n${USAGE}`)
    return 2
  }
  if (options.help) { process.stdout.write(USAGE); return 0 }
  if (!options.file) { process.stderr.write(`policy-audit: --file is required\n\n${USAGE}`); return 2 }

  const file = resolve(process.cwd(), options.file)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    process.stderr.write(`policy-audit: cannot read ${file}: ${messageOf(error)}\n`)
    return 1
  }

  const summary = auditText(text)
  if (options.json) process.stdout.write(`${JSON.stringify({ file, ...summary }, null, 2)}\n`)
  else process.stdout.write(formatHuman(file, summary))
  return 0
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (entry && entry === import.meta.url) process.exitCode = main(process.argv.slice(2))
