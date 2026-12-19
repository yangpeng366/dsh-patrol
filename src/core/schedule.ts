/**
 * The schedule vocabulary: the one fact that says whether a row runs at all.
 *
 * One place, because two readers ask about it: the source layer reads the `巡检间隔` cell into a
 * state, and the Gate and the decision log name that state in a reason. A second copy of this
 * list would be a second vocabulary — the mistake the action layer already had to undo once.
 *
 * The three states:
 *   - `set`     — a positive interval: the row runs on its own clock.
 *   - `stopped` — an explicit `0`: somebody wrote "do not poll this row". The table's own
 *                 `巡检占用` column spells the convention out (`0=禁用巡检`).
 *   - `unset`   — the cell states no usable interval (missing, blank, or not a number): nobody
 *                 said either way, so the row is neither running nor deliberately stopped.
 *
 * `unset` is not `stopped`. A row whose interval nobody filled in is a forgotten setting, and
 * reading the two as one hides the very thing a person has to fix: with one verdict for both,
 * "21 rows forgot the interval" and "21 rows were deliberately parked" look the same in the log.
 */
export type ScheduleState = 'set' | 'stopped' | 'unset'

/** The reason a schedule state carries in the decision log and in the Gate's refusal. */
export type ScheduleReason = 'schedule-stopped' | 'schedule-unset'

/**
 * The reason each held-out state carries, in one table.
 *
 * One table, because the reason string travels: the Gate refuses with it, the decision log
 * writes it, and the audit groups by it. A second copy of the strings would be a second
 * vocabulary — and a log where `schedule-unset` is spelled two ways is a log nobody can query.
 */
export const SCHEDULE_REASONS = {
  stopped: 'schedule-stopped',
  unset: 'schedule-unset',
} as const satisfies Record<'stopped' | 'unset', ScheduleReason>

/**
 * The schedule state of a row, read from its interval and the state the source stated.
 *
 * One rule, so the due filter, the stopped set and the Gate cannot disagree: **the number
 * decides whether the row runs; the stated state only tells the two kinds of "not running" apart.**
 *
 * The order matters. A stated `set` does not survive a changed interval — `{ ...row, intervalMin: 0 }`
 * is a stopped row, not a running one with a stale label — and a stated `unset` does not survive a
 * real interval either. The cell is the truth; the state is a label on it.
 *
 * A missing interval is `unset`, not `stopped`: nobody wrote anything down, and "nobody wrote it"
 * is not "somebody parked it".
 */
export function scheduleStateOf(intervalMin: number | undefined, stated?: ScheduleState): ScheduleState {
  if (typeof intervalMin === 'number' && Number.isFinite(intervalMin) && intervalMin > 0) return 'set'
  if (stated === 'unset') return 'unset'
  if (typeof intervalMin !== 'number' || !Number.isFinite(intervalMin)) return 'unset'
  return 'stopped'
}
