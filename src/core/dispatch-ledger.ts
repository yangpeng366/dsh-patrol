/**
 * The dispatch ledger: which `(target, trigger)` has already been dispatched, durably.
 *
 * The Engine's de-duplication is an in-process Map (`Engine.dispositions`): a restart clears it, so
 * the same row passes the Gate again and dispatches again — an external side effect, twice. The
 * write-back side already has a durable answer (`src/core/writeback-ledger.ts`); this is the
 * dispatch side of the same question, in the same style. It is a **separate file on purpose**: the
 * write-back ledger answers "has this row's cell already been written?", this one answers "has
 * this unit of work already been handed to an executor?", and mixing the two would make both
 * harder to read.
 *
 * Design, matching `src/core/writeback-ledger.ts`:
 *   - append-only JSONL, one UTF-8 (no BOM) line per successful dispatch;
 *   - a failed dispatch is never recorded — the next round retries it;
 *   - reading is fail-closed: a corrupt line throws instead of silently becoming an empty ledger
 *     (an empty ledger would replay every dispatch that already happened);
 *   - a truncated final line — a crash in the middle of an append — is tolerated and ignored,
 *     because it was never a committed entry.
 *
 * Two keys are deliberately different:
 *   - `targetKey` = hash of `kind|baseToken|tableId|triggerId`: the identity of one unit of work in
 *     one target. This is what de-duplication reads. The target is part of the identity, so a
 *     different table is a different key space (`换表即换键空间`), exactly as on the write-back side.
 *   - `entryKey` = hash of `kind|baseToken|tableId|triggerId|roundId|ticketId`: the unique identity
 *     of one *dispatch attempt*, carried on the line for audit. It is not used for de-duplication —
 *     `roundId` changes every round, and including it in the lookup key would make the ledger
 *     useless after a restart, which is the very gap it exists to close.
 *
 * Why the trigger id and not the row id: the trigger id is content-addressed
 * (`src/mapping.ts::itemToTrigger` hashes the row's own fields into it), so the same row state
 * always yields the same id and any change to the row yields a new one. Persisting trigger ids
 * therefore reproduces exactly what the Engine's in-process Map does — but across restarts. A row
 * whose content changed is new work and is dispatched again; a row that did not change is not.
 *
 * Why the entry carries the result: the write-back used to ride on the dispatch — the round
 * dispatched, then wrote the result back. A restart between the two lost the result, and the only
 * way to get it back was to dispatch again, which is the very repeat this ledger exists to stop.
 * So the line keeps what the dispatch produced, and the write-back is retried from here.
 *
 * Scope: this ledger covers the **automatic rounds only**. A manual write-back
 * (`patrol report`, `src/cli.ts`) does not go through it and does not dispatch anything; how the
 * two relate is a separate question and is not decided here.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

/**
 * Default ledger location.
 *
 * A relative path resolves against the **process working directory**, not against the module
 * directory or the package root — the same rule as `resolveDecisionLogPath`. That makes the path
 * depend on where the process was started, so a production deployment should set
 * `PATROL_DISPATCH_LEDGER` to an absolute path; the default only suits a checkout run from its
 * own root. `.artifacts/` is git-ignored, so the default never dirties the tree.
 */
export const DEFAULT_DISPATCH_LEDGER_PATH = '.artifacts/dispatch-ledger.jsonl'

/** Environment variable that overrides the default ledger path. */
export const DISPATCH_LEDGER_PATH_ENV = 'PATROL_DISPATCH_LEDGER'

/** One target: the table a row comes from. The target is part of the identity, not the round. */
export interface DispatchTarget {
  /** Provider kind, e.g. `bitable` / `local-json`. */
  kind: string
  /** Bitable base token; empty for sources that have none. */
  baseToken: string
  /** Bitable table id; empty for sources that have none. */
  tableId: string
}

/**
 * The row fields one dispatch produced: the result that has to land in the row.
 *
 * It is the same object the write-back sends, kept so a write-back that never landed can be
 * retried without dispatching the work again.
 */
export interface DispatchPayload {
  /** The stage the Ticket started in. */
  currentStage: string
  /** What the dispatch reported, as the row's achievement. */
  achievement: string
}

/** One appended line: a dispatch that actually happened. */
export interface DispatchLedgerEntry {
  /** Unique id of this dispatch attempt, including round and ticket. */
  key: string
  /** De-duplication identity: one unit of work in one target. */
  targetKey: string
  /** The content-addressed Trigger id that was dispatched. */
  triggerId: string
  /** The source row the Trigger came from, for a reader of the file. */
  itemId: string
  kind: string
  baseToken: string
  tableId: string
  /** Round that performed the dispatch. */
  roundId: string
  /** The Ticket the dispatch carried. */
  ticketId: string
  /** What the dispatch produced, for a write-back that has to be retried. */
  payload?: DispatchPayload
  /** ISO timestamp of the append. */
  dispatchedAt: string
  /** Always `true`: failed dispatches are never recorded. */
  ok: true
}

/** The outcome of one append. A failure is a value, not an exception (as in `DecisionLog`). */
export type LedgerAppendResult =
  | { ok: true; path: string; bytes: number }
  | { ok: false; path: string; error: Error }

export interface DispatchLedgerOptions {
  /** File to append to / read from; defaults to `DEFAULT_DISPATCH_LEDGER_PATH`. */
  path?: string
  /** Base for a relative `path`; defaults to `process.cwd()`. */
  cwd?: string
  /** Clock, injectable for tests. */
  now?: () => Date
}

/** Resolves a configured ledger path the same way `resolveWritebackLedgerPath` does. */
export function resolveDispatchLedgerPath(
  path: string = DEFAULT_DISPATCH_LEDGER_PATH,
  cwd: string = process.cwd(),
): string {
  return isAbsolute(path) ? path : resolve(cwd, path)
}

/** Ledger path from the environment, or the default. */
export function dispatchLedgerPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env[DISPATCH_LEDGER_PATH_ENV] || DEFAULT_DISPATCH_LEDGER_PATH
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** De-duplication identity: one unit of work in one target. */
export function dispatchTargetKey(target: DispatchTarget, triggerId: string): string {
  return sha256(`${target.kind}|${target.baseToken}|${target.tableId}|${triggerId}`)
}

/** Unique identity of one dispatch attempt, including round and ticket. */
export function dispatchEntryKey(
  target: DispatchTarget,
  triggerId: string,
  roundId: string,
  ticketId: string,
): string {
  return sha256(`${target.kind}|${target.baseToken}|${target.tableId}|${triggerId}|${roundId}|${ticketId}`)
}

function isPayload(value: unknown): value is DispatchPayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  return typeof payload['currentStage'] === 'string' && typeof payload['achievement'] === 'string'
}

function isEntry(value: unknown): value is DispatchLedgerEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry['key'] === 'string' && entry['key'] !== '' &&
    typeof entry['targetKey'] === 'string' && entry['targetKey'] !== '' &&
    typeof entry['triggerId'] === 'string' && entry['triggerId'] !== '' &&
    typeof entry['itemId'] === 'string' &&
    typeof entry['kind'] === 'string' &&
    typeof entry['baseToken'] === 'string' &&
    typeof entry['tableId'] === 'string' &&
    typeof entry['roundId'] === 'string' &&
    typeof entry['ticketId'] === 'string' &&
    (entry['payload'] === undefined || isPayload(entry['payload'])) &&
    typeof entry['dispatchedAt'] === 'string' &&
    entry['ok'] === true
  )
}

/**
 * Parses JSONL text. Blank lines are ignored; a truncated final line is ignored; any other bad
 * line throws. The strictness is intentional: an empty ledger must never be inferred from a
 * damaged file, or the caller would replay dispatches that already happened.
 */
export function parseDispatchLedger(text: string): DispatchLedgerEntry[] {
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
  const entries: DispatchLedgerEntry[] = []
  segments.forEach((raw, index) => {
    if (raw.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`DispatchLedger: corrupt line ${index + 1}: ${message}`)
    }
    if (!isEntry(parsed)) throw new Error(`DispatchLedger: corrupt line ${index + 1}: not a ledger entry`)
    entries.push(parsed)
  })
  return entries
}


/**
 * Whether the ledger path is broken because the path above it is a file, not a directory.
 *
 * `statSync` is the discriminator the platforms agree on: it throws `ENOENT` when the parent
 * does not exist (the ledger has simply not been created yet) and succeeds when the parent
 * exists — a directory (fine) or a file (the shape is broken).
 */
function ledgerParentPathIsBroken(ledgerPath: string): boolean {
  try {
    return !statSync(dirname(ledgerPath)).isDirectory()
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    // The parent does not exist: the ledger has not appeared yet. Not a fault.
    if (code === 'ENOENT') return false
    // ENOTDIR (a file stands where a directory has to be): the shape is broken.
    return true
  }
}

/**
 * The error for a ledger path whose shape is broken.
 *
 * It is wrapped rather than rethrown so that the two platforms say the same thing about the
 * same state (Windows reports `ENOENT`, Linux `ENOTDIR`) and so the message names the real
 * fault instead of "no such file". The original error is kept as `cause`. The wrapper carries
 * **no** `code` on purpose: a caller that treats `ENOENT` as "no ledger yet" must not be able
 * to mistake this for one.
 */
function brokenLedgerPathError(ledgerPath: string, cause: unknown): Error {
  return new Error(
    `DispatchLedger: ledger path is broken (the path above it is a file, not a directory): ${ledgerPath}`,
    { cause },
  )
}
/** Append-only JSONL ledger of successful dispatches. */
export class DispatchLedger {
  readonly path: string
  private readonly now: () => Date

  constructor(options: DispatchLedgerOptions = {}) {
    this.path = resolveDispatchLedgerPath(options.path, options.cwd)
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Reads all committed entries.
   *
   * A missing file is an empty ledger; a corrupt file throws (fail-closed). So does a ledger
   * whose *path* is broken — the parent path is a file, not a directory, so the ledger can
   * never be a file. That is a broken environment, not an empty ledger: taking it for an empty
   * one would replay every dispatch that already happened.

   * The two have to be told apart, and the platforms disagree on the error code: Linux reports
   * `ENOTDIR` for a path whose parent is a file, Windows reports `ENOENT` — the very same code a
   * genuinely absent file produces. So `ENOENT` is resolved once more, and the parent decides.
   */
  read(): DispatchLedgerEntry[] {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException
      if (error.code === 'ENOENT') {
        // The file is not there — but Windows says the same when a path *above* it is a file,
        // so the parent decides which of the two this is.
        if (!ledgerParentPathIsBroken(this.path)) return []
        throw brokenLedgerPathError(this.path, error)
      }
      // ENOTDIR: Linux reports the broken shape straight away — the same fault, said differently.
      if (error.code === 'ENOTDIR') throw brokenLedgerPathError(this.path, error)
      throw error
    }
    return parseDispatchLedger(text)
  }

  /** The most recent entry for one unit of work, or `undefined` if it was never dispatched. */
  lookup(target: DispatchTarget, triggerId: string): DispatchLedgerEntry | undefined {
    const wanted = dispatchTargetKey(target, triggerId)
    return this.read().filter((entry) => entry.targetKey === wanted).at(-1)
  }

  /** Whether this unit of work was already dispatched in this target. */
  isDispatched(target: DispatchTarget, triggerId: string): boolean {
    return this.lookup(target, triggerId) !== undefined
  }

  /**
   * The units of work already dispatched in one target, by trigger id — one read for a whole round.
   *
   * A round asks this once ("what did I already hand to an executor?") and then filters its rows
   * against the answer, instead of re-reading the file per row. The newest entry per trigger id
   * wins: a row dispatched twice keeps the result of the later dispatch.
   */
  dispatchedEntries(target: DispatchTarget): Map<string, DispatchLedgerEntry> {
    const entries = new Map<string, DispatchLedgerEntry>()
    for (const entry of this.read()) {
      if (entry.kind !== target.kind) continue
      if (entry.baseToken !== target.baseToken) continue
      if (entry.tableId !== target.tableId) continue
      entries.set(entry.triggerId, entry)
    }
    return entries
  }

  /** Appends one successful dispatch. Only call this after the dispatch actually happened. */
  record(
    target: DispatchTarget,
    triggerId: string,
    roundId: string,
    ticketId: string,
    itemId: string,
    payload?: DispatchPayload,
  ): LedgerAppendResult {
    const entry: DispatchLedgerEntry = {
      key: dispatchEntryKey(target, triggerId, roundId, ticketId),
      targetKey: dispatchTargetKey(target, triggerId),
      triggerId,
      itemId,
      kind: target.kind,
      baseToken: target.baseToken,
      tableId: target.tableId,
      roundId,
      ticketId,
      dispatchedAt: this.now().toISOString(),
      ok: true,
    }
    if (payload !== undefined) entry.payload = payload
    const line = `${JSON.stringify(entry)}\n`
    try {
      // The parent directory is created when it is missing — that is the normal "the ledger
      // shows up for the first time" path, and it is left alone. When the parent path is a
      // *file*, mkdir fails (`EEXIST` / `ENOTDIR`): the append is recorded as a failure, the
      // runner reports it through `onDispatchLedgerError`, and the next round dispatches that
      // row again — the trade-off already recorded in `docs/dispatch-ledger.md` (§6). (A path whose
      // shape is broken is refused one step earlier, at read time: the round stops instead of
      // taking the ledger for an empty one.)
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, line, { encoding: 'utf8' })
      return { ok: true, path: this.path, bytes: Buffer.byteLength(line, 'utf8') }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      return { ok: false, path: this.path, error }
    }
  }
}
