/**
 * The Engine: Trigger in, Ticket out.
 *
 * It owns the parts the prototype calls the domain: threads, dispositions, tickets, assignments.
 * It does not own IO — sources feed it, an executor receives its assignments, and the model
 * only ever sees bounded facts through the Assessor.
 */
import type { AcceptMode, Assessor, Candidate } from './eval.ts'
import type { ActionSource } from './action-facts.ts'
import { driftFingerprintOf, type ActionDrift } from './action-drift.ts'
import type { ActionFix, DriftRisk } from './drift-fix.ts'
import type { Assignment, Mandate, Strength, Thread, Ticket, TicketEndBy, Trigger, TriggerDisposition } from './model.ts'
import type { Policy } from './policy.ts'
import { SCHEDULE_REASONS, type ScheduleReason, type ScheduleState } from './schedule.ts'
import { itemScope } from '../mapping.ts'
import { createHash } from 'node:crypto'

/** Why a `stopped` log line exists. Row identity fields stay the same for every event. */
export type StoppedEvent = 'snapshot' | 'added' | 'removed' | 'heartbeat'

/**
 * Why a `drift` log line exists. The same shape as the stopped set: the first round writes the
 * whole set, later rounds write only what entered or left it.
 *
 * `updated` is the one the stopped set does not need: a drifted row's content can change while it
 * stays drifted — the row's own cells are rewritten every round — and a log that keeps the first
 * round's answer would be answering a question nobody asked any more.
 */
export type DriftEvent = 'snapshot' | 'added' | 'removed' | 'updated' | 'heartbeat'

/** Twelve hours: stable wall-clock freshness even when `roundIntervalMs` changes. */
const DEFAULT_STOPPED_HEARTBEAT_MS = 12 * 60 * 60 * 1000

/** The same period for the drift set: a stale column is a fact, but not one worth a line a minute. */
const DEFAULT_DRIFT_HEARTBEAT_MS = 12 * 60 * 60 * 1000

interface StoppedRowState {
  /** `recordId` when supplied; the thread key is the stable fallback. */
  key: string
  trigger: Trigger
  recordId?: string
  intervalMin?: number
  /** When this process first saw the row stopped; a restart rebases it to the snapshot time. */
  stoppedSince: string
}

/**
 * One family of rows the schedule keeps out of a round.
 *
 * `stopped` is somebody's explicit `0`; `unset` is a cell nobody filled in. They are the same
 * kind of fact with different reasons, and each family keeps its own set, its own marker id and
 * its own verdict.
 */
interface ScheduleFamily {
  /** The set-level marker's trigger id: the audit's family key. */
  setId: string
  /** The verdict every line of the family carries. */
  verdict: 'stopped' | 'unset'
  /** The reason every line of the family carries. */
  reason: ScheduleReason
}

/** The stopped family: the table wrote `0`, so the row is parked on purpose. */
const STOPPED_FAMILY: ScheduleFamily = { setId: 'stopped-set', verdict: 'stopped', reason: SCHEDULE_REASONS.stopped }

/** The unset family: nobody filled the interval in, so the row was never parked. */
const UNSET_FAMILY: ScheduleFamily = { setId: 'unset-set', verdict: 'unset', reason: SCHEDULE_REASONS.unset }

/** The state of one schedule family: which rows are in it, and when it was last refreshed. */
class ScheduleSetState {
  rows = new Map<string, StoppedRowState>()
  snapshotDone = false
  heartbeatAt = 0
}

/** One drifted row: its identity, its Trigger, and the disagreement between the two readings. */
interface DriftRowState {
  /** `recordId` when supplied; the thread key is the stable fallback. */
  key: string
  trigger: Trigger
  recordId?: string
  intervalMin?: number
  drift: ActionDrift
  /** Which cell to edit, when the caller worked the plan out. */
  fix?: ActionFix
  /** Which group this row belongs to, by the harm the disagreement can do. */
  risk?: DriftRisk
  /** Digest of what this row's line says: the disagreement plus the recommended fix. */
  digest: string
}

/** Where a started Assignment goes. */
export interface AssignmentSink {
  start(ticket: Ticket, assignment: Assignment): void | Promise<void>
}

/** What the Engine decided about one Evaluation. */
export interface DecisionRecord {
  /** Round this decision belongs to; stable across every decision of one `runRound`. */
  roundId: string
  evalId: string
  threadKey: string
  triggerId: string
  /**
   * `stopped` is the one verdict the Engine reaches without judging the row: its schedule is
   * stopped (巡检间隔 0), so it never enters the Gate's assessment path. The record exists so
   * "which rows are stopped, and why did nothing run" stays answerable from the log.
   *
   * `unset` is its sibling: the row states no usable interval at all (巡检间隔 未填), so it does
   * not run either — but it was never parked on purpose, and a person has to go and fill it in.
   */
  verdict: 'ignored' | 'unavailable' | 'admitted' | 'observed' | 'stopped' | 'unset' | 'drift'
  reason: string
  /**
   * Where the action verdict came from: the `动作类型` column or the word list. Present whenever the
   * Trigger carries an action fact, so the log answers "written down or inferred" per row.
   */
  actionSource?: ActionSource
  /**
   * The source row's own id (`patrol:<recordId>` is the thread key). Carried so a log reader does
   * not have to parse `triggerId` to answer "which row was this".
   */
  recordId?: string
  /**
   * The row's `巡检间隔(分钟)` as the source wrote it, with `0` meaning 停跑. The value, not a
   * reading of it: a `stopped` record says `0` here, a running row says its real interval.
   */
  intervalMin?: number
  /**
   * Which schedule state the row is in: `set` / `stopped` / `unset`.
   *
   * `stopped` and `unset` both carry `0` as the interval, so the number alone cannot say which
   * one this row is — that is what this field is for.
   */
  scheduleState?: ScheduleState
  /**
   * A `stopped` line is either a row-state event or the periodic set heartbeat. `removed`
   * means the row left the stopped set; the verdict still names the state family the line is
   * about, while `recordId` names the row that resumed.
   */
  stoppedEvent?: StoppedEvent
  /** Number of rows in the stopped set after this event. */
  stoppedCount?: number
  /** Stable digest of the sorted `recordId + intervalMin` set, never of the clock. */
  stoppedFingerprint?: string
  /**
   * When this process first saw the row stopped, ISO. The true stop is no later than this, so the
   * field is an upper bound on the start instant and `now - stoppedSince` is a lower bound on how
   * long it has been parked. A restart rebases it to the snapshot clock, so the audit keeps the
   * earlier value found for the same row in the same log.
   */
  stoppedSince?: string
  /**
   * A `drift` line is either a row-state event or the periodic set heartbeat, exactly like a
   * `stopped` line. The verdict stays `drift`: a drifted column is not a verdict on the row, and
   * the Gate's judgement of that row is a line of its own.
   */
  driftEvent?: DriftEvent
  /** Number of rows in the drift set after this event. */
  driftCount?: number
  /** Stable digest of the sorted `recordId + columnKind + proseKind + proseField` set. */
  driftFingerprint?: string
  /** The disagreement itself, on a row-level line. */
  actionDrift?: ActionDrift
  /**
   * Which cell to edit, on a row-level line.
   *
   * The log is read by people who do not have the table in front of them, so a line that names a
   * drifted row but not the edit leaves the reader to work it out again by hand.
   */
  actionFix?: ActionFix
  /** Which group this row belongs to, by the harm the disagreement can do. */
  actionRisk?: DriftRisk
  /** Present when the verdict was an accept that was held back for review. */
  wouldAccept?: { title: string; scope: string; rules: string[] }
  ticketId?: string
}

/** What one `runRound` was told about the rows it will not judge. */
/** One row's drift, with the Trigger that carries the row's identity. */
export interface DriftRow {
  trigger: Trigger
  drift: ActionDrift
  /**
   * Which cell to edit, when the caller worked the plan out.
   *
   * The caller that has the row's cells is the one that can work it out (`src/runner.ts`), so the
   * plan travels with the row: the log then carries the answer, not only the disagreement.
   */
  fix?: ActionFix
  /**
   * Which group this row belongs to, by the harm the disagreement can do.
   *
   * The log is read by people deciding what to fix first, so the line says how urgent it is, not
   * only what to change.
   */
  risk?: DriftRisk
}

export interface RoundInput {
  /**
   * Rows whose schedule is stopped (巡检间隔 0). Deliberately *not* received as pending
   * Triggers: they get a `stopped` record and a count, and never touch the Assessor.
   */
  stopped?: readonly Trigger[]
  /**
   * Rows that state no usable interval at all (巡检间隔 未填).
   *
   * The same shape as the stopped rows and for the same reason — no work this round, no Assessor
   * — but a different verdict and a different reason, so "parked on purpose" and "forgotten"
   * stay apart in the log.
   */
  unset?: readonly Trigger[]
  /**
   * Rows whose `动作类型` column disagrees with the row's own cells.
   *
   * Reported, never acted on: the Gate still judges the row by the column, and these lines only
   * name the rows a person has to look at. Every row of the table may appear here — a stopped
   * row's column drifts just as much as a running one's.
   */
  drift?: readonly DriftRow[]
}

/** The result of one round. */
export interface RoundSummary {
  /** Identifies the round; the same id is on every `DecisionRecord` the round produced. */
  roundId: string
  /** Triggers the Gate and the Assessor actually judged. `stopped` rows are not counted here. */
  evaluated: number
  admitted: number
  observed: number
  ignored: number
  unavailable: number
  /** Rows whose schedule is stopped this round: visible, never assessed, never dispatched. */
  stopped: number
  /** Rows that state no usable interval this round: visible, never assessed, never dispatched. */
  unset: number
  /** Rows whose `动作类型` column disagrees with their own cells. Reported, never acted on. */
  drift: number
  tickets: string[]
}

export interface EngineOptions {
  policy: Policy
  assessor: Assessor
  /** How accepted verdicts are acted on. */
  acceptMode?: AcceptMode
  /** Clock, injectable for tests. */
  now?: () => Date
  /** How often an unchanged stopped set gets one heartbeat line. Defaults to 12 hours. */
  stoppedHeartbeatMs?: number
  /** How often an unchanged drift set gets one heartbeat line. Defaults to 12 hours. */
  driftHeartbeatMs?: number
  sink?: AssignmentSink
  onDecision?: (decision: DecisionRecord) => void
}

export class Engine {
  private readonly triggers = new Map<string, Trigger>()
  private readonly dispositions = new Map<string, TriggerDisposition>()
  private readonly threads = new Map<string, Thread>()
  private readonly ticketStore = new Map<string, Ticket>()
  private readonly policy: Policy
  private readonly assessor: Assessor
  private readonly acceptMode: AcceptMode
  private readonly now: () => Date
  private readonly stoppedHeartbeatMs: number
  private readonly driftHeartbeatMs: number
  private readonly sink: AssignmentSink | undefined
  private readonly stoppedSet = new ScheduleSetState()
  private readonly unsetSet = new ScheduleSetState()
  private driftRows = new Map<string, DriftRowState>()
  private driftSnapshotDone = false
  private driftHeartbeatAt = 0
  private readonly onDecision: ((decision: DecisionRecord) => void) | undefined
  /** Counts rounds, so two rounds inside the same millisecond still get distinct ids. */
  private rounds = 0

  constructor(options: EngineOptions) {
    this.policy = options.policy
    this.assessor = options.assessor
    this.acceptMode = options.acceptMode ?? 'auto'
    this.now = options.now ?? (() => new Date())
    this.stoppedHeartbeatMs = options.stoppedHeartbeatMs ?? DEFAULT_STOPPED_HEARTBEAT_MS
    this.driftHeartbeatMs = options.driftHeartbeatMs ?? DEFAULT_DRIFT_HEARTBEAT_MS
    this.sink = options.sink
    this.onDecision = options.onDecision
  }

  /** Accepts a Trigger. A Trigger already seen is a duplicate and changes nothing. */
  receive(trigger: Trigger): boolean {
    if (this.dispositions.has(trigger.id)) return false
    this.triggers.set(trigger.id, trigger)
    const thread = this.threads.get(trigger.threadKey) ?? { key: trigger.threadKey, source: trigger.source, triggerIds: [] }
    if (!thread.triggerIds.includes(trigger.id)) thread.triggerIds.push(trigger.id)
    this.threads.set(trigger.threadKey, thread)
    this.dispositions.set(trigger.id, { state: 'pending' })
    return true
  }

  /** Triggers that no Evaluation has judged yet. */
  pending(): Trigger[] {
    return [...this.triggers.values()].filter((trigger) => this.dispositions.get(trigger.id)?.state === 'pending')
  }

  /** Every Ticket, open or ended. */
  tickets(): Ticket[] {
    return [...this.ticketStore.values()]
  }

  ticket(id: string): Ticket | undefined {
    return this.ticketStore.get(id)
  }

  /** Ends a Ticket; an ended Ticket keeps its record but takes no new work. */
  endTicket(id: string, by: TicketEndBy, outcome: TicketEndBy = by): Ticket | undefined {
    const ticket = this.ticketStore.get(id)
    if (!ticket || ticket.status === 'ended') return ticket
    ticket.status = 'ended'
    ticket.endedAt = this.now().toISOString()
    ticket.outcome = outcome
    for (const assignment of ticket.assignments) {
      if (assignment.status !== 'ended') { assignment.status = 'ended'; assignment.endedAt = ticket.endedAt }
    }
    return ticket
  }

  /**
   * Runs one Evaluation round over every pending Trigger, grouped by thread.
   *
   * `input.stopped` carries the rows the caller deliberately kept out of the due set because their
   * schedule is stopped. They are recorded first — "why did nothing run" is the round's first
   * answer — and then never judged: no Gate, no Assessment, no Ticket.
   */
  async runRound(now: Date = this.now(), input: RoundInput = {}): Promise<RoundSummary> {
    const roundId = this.nextRoundId(now)
    const summary: RoundSummary = { roundId, evaluated: 0, admitted: 0, observed: 0, ignored: 0, unavailable: 0, stopped: 0, unset: 0, drift: 0, tickets: [] }
    this.recordScheduleSet(this.stoppedSet, STOPPED_FAMILY, now, roundId, input.stopped ?? [], summary)
    this.recordScheduleSet(this.unsetSet, UNSET_FAMILY, now, roundId, input.unset ?? [], summary)
    // The drift set is recorded next and changes nothing: the Gate below still judges every row by
    // its `动作类型` column. The drift lines exist so the disagreement is visible in the log.
    this.recordDriftSet(now, roundId, input.drift ?? [], summary)
    for (const trigger of this.pending()) {
      // Another round may have judged this Trigger while this one awaited the Assessor. Its
      // disposition is the record then; judging it again would open a second line of work.
      if (this.dispositions.get(trigger.id)?.state !== 'pending') continue
      const thread = this.threads.get(trigger.threadKey)!
      // The Thread's whole Trigger set is the Assessment's context; every pending Trigger is judged.
      const threadTriggers = thread.triggerIds.map((id) => this.triggers.get(id)).filter((t): t is Trigger => t !== undefined)
      const evalId = evalIdOf(trigger.id)

      const gate = this.policy.gate(trigger, thread, this.tickets())
      if (!gate.admissible) {
        this.decide(trigger, roundId, evalId, 'ignored', gate.reason, summary)
        continue
      }

      const candidate: Candidate = {
        evalId,
        thread,
        triggers: threadTriggers,
        strength: gate.strength,
        policyVersion: this.policy.version,
        tickets: this.tickets().filter((ticket) => ticket.threadKey === trigger.threadKey),
      }

      const outcome = await this.assessor.assess(candidate)
      if (outcome.kind === 'ignore') { this.decide(trigger, roundId, evalId, 'ignored', outcome.reason, summary); continue }
      if (outcome.kind === 'unavailable') { this.decide(trigger, roundId, evalId, 'unavailable', outcome.reason, summary); continue }
      if (outcome.kind === 'stop') {
        this.endTicket(outcome.ticketId, 'person', 'dropped')
        this.decide(trigger, roundId, evalId, 'ignored', outcome.reason, summary)
        continue
      }

      const rules = outcome.rules ?? []
      const held = this.holds(gate.strength, rules)
      if (held) {
        this.decide(trigger, roundId, evalId, 'observed', `held-by-mode:${this.acceptMode}`, summary, {
          wouldAccept: { title: outcome.title, scope: outcome.scope, rules },
        })
        continue
      }

      // The Assessor was awaited: the ticket set may have changed since the Gate ran. Re-run the
      // Gate against the tickets as they are *now*, with no await before the open below, so two
      // rounds racing on the same repo cannot both open a Ticket for it.
      const commit = this.policy.gate(trigger, thread, this.tickets())
      if (!commit.admissible) {
        this.decide(trigger, roundId, evalId, 'ignored', commit.reason, summary)
        continue
      }

      const ticket = this.openTicket(trigger, commit.strength, commit.basis, outcome.title, outcome.scope)
      this.decide(trigger, roundId, evalId, 'admitted', outcome.reason, summary, undefined, ticket.id)
      summary.tickets.push(ticket.id)
    }
    return summary
  }

  /**
   * Whether an accept verdict is held back for review.
   *
   * `off` and `observe` start nothing at all: `observe` records what would have been accepted and
   * why, so a human can read the decision history before opening the gate. `auto` starts explicit
   * work and starts inferred work only on the rules the Policy admits.
   */
  private holds(strength: Strength, rules: string[]): boolean {
    if (this.acceptMode !== 'auto') return true
    if (strength === 'inferred') return !this.policy.admitsInferred(rules)
    return false
  }

  /** `rnd_<ISO basic>Z_<n>`: readable, sortable, and unique within the process. */
  private nextRoundId(now: Date): string {
    this.rounds += 1
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
    return `rnd_${stamp}_${this.rounds}`
  }

  private decide(
    trigger: Trigger,
    roundId: string,
    evalId: string,
    // `drift` is not a judgement of the row: the two set state machines emit it, so a Trigger's
    // disposition never carries one.
    verdict: Exclude<DecisionRecord['verdict'], 'drift'>,
    reason: string,
    summary: RoundSummary,
    extra?: { wouldAccept?: DecisionRecord['wouldAccept'] },
    ticketId?: string,
  ): void {
    this.dispositions.set(trigger.id, { state: 'evaluated', decision: verdict })
    summary.evaluated += 1
    if (verdict === 'admitted') summary.admitted += 1
    else if (verdict === 'observed') summary.observed += 1
    else if (verdict === 'unavailable') summary.unavailable += 1
    else if (verdict === 'ignored') summary.ignored += 1
    // `stopped` and `drift` never reach here: they are state events, not judgements, and the two
    // set state machines emit them.
    this.onDecision?.({
      roundId, evalId, threadKey: trigger.threadKey, triggerId: trigger.id, verdict, reason,
      // The source marker is a property of the row, not of the verdict: a refused and an accepted
      // row both say whether their kind was written in the table or inferred from prose.
      actionSource: actionSourceOf(trigger),
      ...this.rowOf(trigger),
      ...extra, ticketId,
    })
  }

  /**
   * Records one schedule family as a small state machine: a full snapshot on the first round, then
   * one line per added/removed row, and one heartbeat while the set is unchanged.
   *
   * Two families run through this one method — the stopped rows and the unset rows — because they
   * are the same kind of fact (rows the schedule keeps out of the round) with different reasons.
   * Every line carries the family's own reason, so a reader can tell "parked on purpose" from
   * "forgotten" without joining anything.
   */
  private recordScheduleSet(
    set: ScheduleSetState,
    family: ScheduleFamily,
    now: Date,
    roundId: string,
    triggers: readonly Trigger[],
    summary: RoundSummary,
  ): void {
    const current = new Map<string, StoppedRowState>()
    for (const trigger of triggers) {
      const row = this.scheduleStateOf(set, trigger, now)
      current.set(row.key, row)
    }
    const count = current.size
    const fingerprint = stoppedFingerprintOf(current.values())
    if (family.verdict === 'stopped') summary.stopped = count
    else summary.unset = count
    for (const row of current.values()) {
      this.dispositions.set(row.trigger.id, { state: 'evaluated', decision: family.verdict })
    }

    if (!set.snapshotDone) {
      set.snapshotDone = true
      // The set-level marker is written even when the set is empty: after a restart with nothing
      // stopped, the audit must still learn that the old rows are gone.
      //
      // The unset family is the exception: the audit does not replay it (it answers "which rows
      // are stopped"), so an empty marker would be a line nobody reads — one extra line in every
      // round of every table. Its rows are still logged, one by one, with their own reason.
      if (family.verdict === 'stopped' || count > 0) {
        this.emitScheduleHeartbeat(family, roundId, count, fingerprint, 'snapshot')
      }
      const rows = sortedStoppedRows(current.values())
      for (const row of rows) this.emitScheduleRow(row, family, 'snapshot', roundId, count, fingerprint)
      set.rows = current
      set.heartbeatAt = now.getTime()
      return
    }

    const added = sortedStoppedRows([...current.values()].filter((row) => !set.rows.has(row.key)))
    const removed = sortedStoppedRows([...set.rows.values()].filter((row) => !current.has(row.key)))
    set.rows = current
    if (added.length > 0 || removed.length > 0) {
      for (const row of added) this.emitScheduleRow(row, family, 'added', roundId, count, fingerprint)
      for (const row of removed) this.emitScheduleRow(row, family, 'removed', roundId, count, fingerprint)
      set.heartbeatAt = now.getTime()
      return
    }

    if (count > 0 && now.getTime() - set.heartbeatAt >= this.stoppedHeartbeatMs) {
      this.emitScheduleHeartbeat(family, roundId, count, fingerprint)
      set.heartbeatAt = now.getTime()
    }
  }

  /** A row already in the set keeps its first-seen time; a new one starts at this round. */
  private scheduleStateOf(set: ScheduleSetState, trigger: Trigger, now: Date): StoppedRowState {
    const row = this.rowOf(trigger)
    const key = row.recordId ?? trigger.threadKey
    const stoppedSince = set.rows.get(key)?.stoppedSince ?? now.toISOString()
    return { key, trigger, ...row, stoppedSince }
  }

  private emitScheduleRow(
    row: StoppedRowState,
    family: ScheduleFamily,
    event: Exclude<StoppedEvent, 'heartbeat'>,
    roundId: string,
    count: number,
    fingerprint: string,
  ): void {
    this.onDecision?.({
      roundId,
      evalId: evalIdOf(row.trigger.id),
      threadKey: row.trigger.threadKey,
      triggerId: row.trigger.id,
      verdict: family.verdict,
      reason: family.reason,
      actionSource: actionSourceOf(row.trigger),
      ...this.rowOf(row.trigger),
      stoppedEvent: event,
      stoppedCount: count,
      stoppedFingerprint: fingerprint,
      stoppedSince: row.stoppedSince,
    })
  }

  private emitScheduleHeartbeat(
    family: ScheduleFamily,
    roundId: string,
    count: number,
    fingerprint: string,
    event: 'heartbeat' | 'snapshot' = 'heartbeat',
  ): void {
    this.onDecision?.({
      roundId,
      evalId: `eval_${family.setId.replace(/-/g, '_')}`,
      threadKey: family.setId,
      triggerId: family.setId,
      verdict: family.verdict,
      reason: family.reason,
      stoppedEvent: event,
      stoppedCount: count,
      stoppedFingerprint: fingerprint,
    })
  }

  /**
   * Records the drift set as a small state machine, the same shape as the stopped set.
   *
   * The first round writes the whole set, later rounds write only the rows that entered or left
   * it, and an unchanged set gets one heartbeat per period. Twenty drifted rows rewritten every
   * round would be exactly the log noise this shape exists to avoid.
   *
   * Nothing here changes a verdict: a drifted column is still what the Gate reads, and the drift
   * lines only say which rows a person has to look at.
   */
  private recordDriftSet(now: Date, roundId: string, rows: readonly DriftRow[], summary: RoundSummary): void {
    const current = new Map<string, DriftRowState>()
    for (const row of rows) {
      const identity = this.rowOf(row.trigger)
      const key = identity.recordId ?? row.trigger.threadKey
      current.set(key, {
        key,
        trigger: row.trigger,
        drift: row.drift,
        fix: row.fix,
        risk: row.risk,
        digest: driftRowDigest(key, row.drift, row.fix, row.risk),
        ...identity,
      })
    }
    const count = current.size
    const fingerprint = driftFingerprintOf(current.values())
    summary.drift = count

    if (!this.driftSnapshotDone) {
      this.driftSnapshotDone = true
      // Even an empty set writes its marker: after a restart with no drift, the audit must still
      // learn that the old rows are gone.
      this.emitDriftHeartbeat(roundId, count, fingerprint, 'snapshot')
      for (const row of sortedDriftRows(current.values())) this.emitDriftRow(row, 'snapshot', roundId, count, fingerprint)
      this.driftRows = current
      this.driftHeartbeatAt = now.getTime()
      return
    }

    const added = sortedDriftRows([...current.values()].filter((row) => !this.driftRows.has(row.key)))
    const removed = sortedDriftRows([...this.driftRows.values()].filter((row) => !current.has(row.key)))
    // A row can stay drifted and change its mind: the row's own cells are rewritten every round,
    // so the disagreement — and the edit it asks for — can change while the row stays in the set.
    // Those rows get one `updated` line, or the log keeps answering a question nobody asked any
    // more (the row's cells moved on; the log did not).
    const updated = sortedDriftRows(
      [...current.values()].filter((row) => {
        const previous = this.driftRows.get(row.key)
        return previous !== undefined && previous.digest !== row.digest
      }),
    )
    this.driftRows = current
    if (added.length > 0 || removed.length > 0 || updated.length > 0) {
      for (const row of added) this.emitDriftRow(row, 'added', roundId, count, fingerprint)
      for (const row of removed) this.emitDriftRow(row, 'removed', roundId, count, fingerprint)
      for (const row of updated) this.emitDriftRow(row, 'updated', roundId, count, fingerprint)
      this.driftHeartbeatAt = now.getTime()
      return
    }

    if (count > 0 && now.getTime() - this.driftHeartbeatAt >= this.driftHeartbeatMs) {
      this.emitDriftHeartbeat(roundId, count, fingerprint)
      this.driftHeartbeatAt = now.getTime()
    }
  }

  /** One drifted row's line: the row, the disagreement, and the set's digest. */
  private emitDriftRow(
    row: DriftRowState,
    event: Exclude<DriftEvent, 'heartbeat'>,
    roundId: string,
    count: number,
    fingerprint: string,
  ): void {
    this.onDecision?.({
      roundId,
      evalId: evalIdOf(row.trigger.id),
      threadKey: row.trigger.threadKey,
      triggerId: row.trigger.id,
      verdict: 'drift',
      reason: 'action-column-drift',
      // A drifted row is one whose column was read: the word list is the other half of the fact.
      actionSource: actionSourceOf(row.trigger),
      ...this.rowOf(row.trigger),
      actionDrift: row.drift,
      actionFix: row.fix,
      actionRisk: row.risk,
      driftEvent: event,
      driftCount: count,
      driftFingerprint: fingerprint,
    })
  }

  /** The set-level marker: the whole drift set in one line, never counted as a row. */
  private emitDriftHeartbeat(
    roundId: string,
    count: number,
    fingerprint: string,
    event: 'heartbeat' | 'snapshot' = 'heartbeat',
  ): void {
    this.onDecision?.({
      roundId,
      evalId: 'eval_drift_set',
      threadKey: 'drift-set',
      triggerId: 'drift-set',
      verdict: 'drift',
      reason: 'action-column-drift',
      driftEvent: event,
      driftCount: count,
      driftFingerprint: fingerprint,
    })
  }

  /** The row identity a decision carries: record id and the interval exactly as the source wrote it. */
  private rowOf(trigger: Trigger): { recordId?: string; intervalMin?: number; scheduleState?: ScheduleState } {
    const itemId = trigger.meta['itemId']
    const facts = trigger.meta['facts'] as { intervalMin?: unknown; scheduleState?: unknown } | undefined
    const interval = facts?.intervalMin
    const state = facts?.scheduleState
    const row: { recordId?: string; intervalMin?: number; scheduleState?: ScheduleState } = {}
    if (typeof itemId === 'string' && itemId !== '') row.recordId = itemId
    if (typeof interval === 'number' && Number.isFinite(interval)) row.intervalMin = interval
    if (state === 'set' || state === 'stopped' || state === 'unset') row.scheduleState = state
    return row
  }

  private openTicket(
    trigger: Trigger,
    strength: Strength,
    basis: Mandate['basis'],
    title: string,
    scope: string,
  ): Ticket {
    // `ticketStore` keeps ended Tickets, so a row that opens again after its Ticket ended must
    // not overwrite the record of the previous generation: a second line of work gets `-r2`.
    const baseId = `tkt_${createHash('sha1').update(trigger.threadKey).digest('hex').slice(0, 12)}`
    let id = baseId
    for (let generation = 2; this.ticketStore.has(id); generation += 1) id = `${baseId}-r${generation}`
    const mandate: Mandate = { scope, strength, basis }
    const assignment: Assignment = { id: `asg_${createHash('sha1').update(`${id}:${trigger.id}`).digest('hex').slice(0, 12)}`, ticketId: id, status: 'pending' }
    const repoPath = trigger.meta['repoPath']
    const ticket: Ticket = {
      id,
      threadKey: trigger.threadKey,
      title,
      scope,
      repoPath: typeof repoPath === 'string' ? repoPath : undefined,
      status: 'open',
      mandate,
      assignments: [assignment],
      subscription: { threadKey: trigger.threadKey, dropped: false },
      stage: String(trigger.meta['stage'] ?? '探索'),
      createdAt: this.now().toISOString(),
      sourceItemId: String(trigger.meta['itemId'] ?? trigger.threadKey.replace(/^patrol:/, '')),
    }
    this.ticketStore.set(id, ticket)
    assignment.status = 'running'
    assignment.startedAt = this.now().toISOString()
    ticket.status = 'running'
    void this.sink?.start(ticket, assignment)
    return ticket
  }
}

/**
 * The action-kind source a Trigger carries, if any.
 *
 * `itemToTrigger()` writes the fact in two places (`meta.facts.actionFacts` for the Gate and
 * `meta.actionFacts` for readers); a Trigger built by hand in a test may carry only one of them.
 * Neither present means the caller never classified the row, and the log says nothing.
 */
function actionSourceOf(trigger: Trigger): ActionSource | undefined {
  const facts = trigger.meta['facts'] as { actionFacts?: { source?: ActionSource } } | undefined
  const direct = trigger.meta['actionFacts'] as { source?: ActionSource } | undefined
  return facts?.actionFacts?.source ?? direct?.source
}

/** Stable order for log lines and the digest: row identity, never input order or wall-clock time. */
function sortedStoppedRows(rows: Iterable<StoppedRowState>): StoppedRowState[] {
  return [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/**
 * Digest of what one drifted row's line says: the disagreement plus the recommended fix.
 *
 * The fix is part of it because the line's whole point is the answer. A row that stays drifted
 * while its edit changes is a row whose answer changed, and the log has to say so.
 *
 * The `why` texts are deliberately left out: rewording an explanation is not a change of answer,
 * and a digest that moved on every reword would make the set look changed when nothing did.
 */
function driftRowDigest(key: string, drift: ActionDrift, fix?: ActionFix, risk?: DriftRisk): string {
  const material = [
    key,
    drift.columnKind,
    drift.proseKind,
    drift.proseField,
    fix ? `${fix.cls}\u0000${fix.target}\u0000${fix.field}\u0000${fix.value}` : '',
    risk ?? '',
  ].join('\u0000')
  return createHash('sha256').update(material).digest('hex')
}

/** Stable order for log lines and the digest: row identity, never input order or the clock. */
function sortedDriftRows(rows: Iterable<DriftRowState>): DriftRowState[] {
  return [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

function stoppedFingerprintOf(rows: Iterable<StoppedRowState>): string {
  const material = sortedStoppedRows(rows)
    .map((row) => `${row.key}\u0000${row.intervalMin ?? ''}`)
    .join('\n')
  return createHash('sha256').update(material).digest('hex')
}

/** One row's Evaluation id: derived from the Trigger id, so a re-judged row keeps its name. */
function evalIdOf(triggerId: string): string {
  return `eval_${createHash('sha1').update(triggerId).digest('hex').slice(0, 12)}`
}

/** Scope helper re-exported for callers that only import the Engine. */
export { itemScope }
