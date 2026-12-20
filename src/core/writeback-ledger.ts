/**
 * The write-back ledger: which `(target, item, payload)` has already been written back, durably.
 *
 * The Engine's de-duplication is an in-process Map (`Engine.dispositions`): a restart clears it, so
 * the same row can pass the Gate again, dispatch again (an external side effect), and upsert the
 * same record again. `patrol-scaffold` solves this with an idempotency key plus a ledger file;
 * this module is that ledger for `dsh-patrol`.
 *
 * Design, matching `src/core/decision-log.ts`:
 *   - append-only JSONL, one UTF-8 (no BOM) line per successful write;
 *   - a failed write is never recorded — the next round retries it;
 *   - reading is fail-closed: a corrupt line throws instead of silently becoming an empty ledger
 *     (the discipline of `patrol-writeback.ps1::Read-WritebackLedger` in the main repo);
 *   - a truncated final line — a crash in the middle of an append — is tolerated and ignored,
 *     because it was never a committed entry.
 *
 * Two keys are deliberately different:
 *   - `targetKey` = hash of `kind|baseToken|tableId|itemId`: the identity of one row in one target.
 *     This is what de-duplication reads. Including the target means a different table is a
 *     different key space (`换表即换键空间`).
 *   - `entryKey` = hash of `kind|baseToken|tableId|itemId|roundId|payloadJson`: the unique identity
 *     of one *write attempt*, carried on the line for audit. It is not used for de-duplication —
 *     `roundId` changes every round, and including it in the lookup key would make the ledger
 *     useless after a restart, which is the very gap it exists to close.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

/** Default ledger location; relative paths resolve against the process working directory. */
export const DEFAULT_WRITEBACK_LEDGER_PATH = '.artifacts/writeback-ledger.jsonl'

/** Environment variable that overrides the default ledger path. */
export const WRITEBACK_LEDGER_PATH_ENV = 'PATROL_WRITEBACK_LEDGER'

/** One row in one target. The target is part of the identity, not the round. */
export interface WritebackTarget {
  /** Provider kind, e.g. `bitable` / `local-json`. */
  kind: string
  /** Bitable base token; empty for sources that have none. */
  baseToken: string
  /** Bitable table id; empty for sources that have none. */
  tableId: string
  /** The source row's own id. */
  itemId: string
}

/** One appended line: a write that actually succeeded. */
export interface WritebackLedgerEntry {
  /** Unique id of this write attempt, including round and payload. */
  key: string
  /** De-duplication identity: one row in one target. */
  targetKey: string
  itemId: string
  kind: string
  baseToken: string
  tableId: string
  /** Round that performed the write. */
  roundId: string
  /** Hash of the payload, so a changed payload can be told from an unchanged one. */
  payloadHash: string
  /** ISO timestamp of the append. */
  appliedAt: string
  /** Always `true`: failed writes are never recorded. */
  ok: true
}

/** Outcome of one append. A failure is a value, not an exception (as in `DecisionLog`). */
export type LedgerAppendResult =
  | { ok: true; path: string; bytes: number }
  | { ok: false; path: string; error: Error }

export interface WritebackLedgerOptions {
  /** File to append to / read from; defaults to `DEFAULT_WRITEBACK_LEDGER_PATH`. */
  path?: string
  /** Base for a relative `path`; defaults to `process.cwd()`. */
  cwd?: string
  /** Clock, injectable for tests. */
  now?: () => Date
}

/** Resolves a configured ledger path the same way `resolveDecisionLogPath` does. */
export function resolveWritebackLedgerPath(
  path: string = DEFAULT_WRITEBACK_LEDGER_PATH,
  cwd: string = process.cwd(),
): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** Payload path from the environment, or the default. */
export function writebackLedgerPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env[WRITEBACK_LEDGER_PATH_ENV] || DEFAULT_WRITEBACK_LEDGER_PATH
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Sort object keys recursively so field order never changes a hash. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) out[key] = stable(source[key])
    return out
  }
  return value
}

/** Canonical JSON for a payload; the single input to both hashes below. */
export function serializeWritebackPayload(payload: unknown): string {
  return JSON.stringify(stable(payload))
}

/** Hash of the payload's content, independent of round and target. */
export function writebackPayloadHash(payload: unknown): string {
  return sha256(serializeWritebackPayload(payload))
}

/** De-duplication identity: one row in one target. */
export function writebackTargetKey(target: WritebackTarget): string {
  return sha256(`${target.kind}|${target.baseToken}|${target.tableId}|${target.itemId}`)
}

/** Unique identity of one write attempt, including round and payload. */
export function writebackEntryKey(target: WritebackTarget, roundId: string, payload: unknown): string {
  return sha256(
    `${target.kind}|${target.baseToken}|${target.tableId}|${target.itemId}|${roundId}|${serializeWritebackPayload(payload)}`,
  )
}

function isEntry(value: unknown): value is WritebackLedgerEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry['key'] === 'string' && entry['key'] !== '' &&
    typeof entry['targetKey'] === 'string' && entry['targetKey'] !== '' &&
    typeof entry['itemId'] === 'string' &&
    typeof entry['kind'] === 'string' &&
    typeof entry['baseToken'] === 'string' &&
    typeof entry['tableId'] === 'string' &&
    typeof entry['roundId'] === 'string' &&
    typeof entry['payloadHash'] === 'string' && entry['payloadHash'] !== '' &&
    typeof entry['appliedAt'] === 'string' &&
    entry['ok'] === true
  )
}

/**
 * Parses JSONL text. Blank lines are ignored; a truncated final line is ignored; any other bad
 * line throws. The strictness is intentional: an empty ledger must never be inferred from a
 * damaged file, or the caller would replay writes that already happened.
 */
export function parseWritebackLedger(text: string): WritebackLedgerEntry[] {
  const normalised = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (normalised === '') return []
  const segments = normalised.split('\n')
  const newlineTerminated = normalised.endsWith('\n')
  // A crash mid-append leaves a final fragment with no closing brace and no trailing newline.
  // It was never a committed entry, so dropping it is safe. A fragment that *does* end with '}'
  // is parsed normally and a JSON error on it is a hard failure.
  if (!newlineTerminated) {
    const last = segments[segments.length - 1]!
    if (last.trim() !== '' && !last.trim().endsWith('}')) segments.pop()
  }
  const entries: WritebackLedgerEntry[] = []
  segments.forEach((raw, index) => {
    if (raw.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`WritebackLedger: corrupt line ${index + 1}: ${message}`)
    }
    if (!isEntry(parsed)) throw new Error(`WritebackLedger: corrupt line ${index + 1}: not a ledger entry`)
    entries.push(parsed)
  })
  return entries
}

/** Append-only JSONL ledger of successful write-backs. */
export class WritebackLedger {
  readonly path: string
  private readonly now: () => Date

  constructor(options: WritebackLedgerOptions = {}) {
    this.path = resolveWritebackLedgerPath(options.path, options.cwd)
    this.now = options.now ?? (() => new Date())
  }

  /** Reads all committed entries. Missing file = empty; corrupt file throws (fail-closed). */
  read(): WritebackLedgerEntry[] {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException
      if (error.code === 'ENOENT') return []
      throw error
    }
    return parseWritebackLedger(text)
  }

  /** The most recent entry for a target, or `undefined` if none was ever written. */
  lookup(target: WritebackTarget): WritebackLedgerEntry | undefined {
    const wanted = writebackTargetKey(target)
    return this.read().filter((entry) => entry.targetKey === wanted).at(-1)
  }

  /**
   * Whether this exact payload was already written back to this target.
   *
   * `roundId` is intentionally not part of the lookup: it changes every round, so including it
   * would let a restarted process replay the same write forever.
   */
  isApplied(target: WritebackTarget, payload: unknown): boolean {
    const entry = this.lookup(target)
    return entry !== undefined && entry.payloadHash === writebackPayloadHash(payload)
  }

  /** Appends one successful write-back. Only call this after the write actually succeeded. */
  record(target: WritebackTarget, roundId: string, payload: unknown): LedgerAppendResult {
    const entry: WritebackLedgerEntry = {
      key: writebackEntryKey(target, roundId, payload),
      targetKey: writebackTargetKey(target),
      itemId: target.itemId,
      kind: target.kind,
      baseToken: target.baseToken,
      tableId: target.tableId,
      roundId,
      payloadHash: writebackPayloadHash(payload),
      appliedAt: this.now().toISOString(),
      ok: true,
    }
    const line = `${JSON.stringify(entry)}\n`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, line, { encoding: 'utf8' })
      return { ok: true, path: this.path, bytes: Buffer.byteLength(line, 'utf8') }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      return { ok: false, path: this.path, error }
    }
  }
}
