/**
 * The runner: one round of the patrol.
 *
 * Read the rows, keep the due ones, turn each into a Trigger, let the Engine admit what the
 * Policy allows, dispatch what became a Ticket, and write the result back to the row.
 */
import { Engine, type DriftRow, type RoundSummary } from './core/engine.ts'
import type { Dispatcher } from './dispatch.ts'
import type { Trigger } from './core/model.ts'
import { analyseDriftFix, driftRisk, loggableFix } from './core/drift-fix.ts'
import { itemActionDrift, itemActionInput, itemIsDue, itemIsStopped, itemIsUnset, itemToTrigger } from './mapping.ts'
import type { DirectionItem, SourceProvider } from './source/provider.ts'

export interface RunnerOptions {
  source: SourceProvider
  engine: Engine
  dispatcher: Dispatcher
  now?: () => Date
  /** Called with each round's summary, for logging or a digest. */
  onSummary?: (summary: RoundSummary, items: DirectionItem[]) => void
  /** Called when a row could not be written back. */
  onWriteBackError?: (itemId: string, error: unknown) => void
}

/** Drives rounds against a source. */
export class PatrolRunner {
  private readonly options: RunnerOptions

  constructor(options: RunnerOptions) {
    this.options = options
  }

  /** Runs one round and returns its summary. */
  async runOnce(): Promise<RoundSummary> {
    const now = this.options.now ? this.options.now() : new Date()
    const items = await this.options.source.listItems()
    const due = items.filter((item) => itemIsDue(item, now))
    // Stopped rows are not due, but they must not vanish from the log either: the round records
    // each one as `stopped` (with its record id and the interval the table wrote) instead of
    // sending it through the Gate to be refused once an hour.
    const stopped = items.filter((item) => itemIsStopped(item))
    // The rows whose interval nobody filled in are not due either, but they are not stopped
    // either: they get their own verdict (`schedule-unset`), so "forgotten" and "parked on
    // purpose" stay two questions instead of one.
    const unset = items.filter((item) => itemIsUnset(item))

    // One Trigger per row, built once: the due rows are judged, the stopped ones are recorded,
    // and the drifted ones are reported. The drift check reads every row of the table — a
    // stopped row's column drifts just as much as a running one's.
    const triggers = new Map<string, Trigger>()
    const triggerOf = (item: DirectionItem): Trigger => {
      const existing = triggers.get(item.id)
      if (existing) return existing
      const trigger = itemToTrigger(item, now.toISOString())
      triggers.set(item.id, trigger)
      return trigger
    }

    for (const item of due) {
      this.options.engine.receive(triggerOf(item))
    }

    // The plan is worked out here, where the row's cells are: the caller that has the cells is the
    // one that can say which cell to edit. The log then carries the answer, not only the
    // disagreement that started the question.
    const drift: DriftRow[] = items
      .map((item): DriftRow | undefined => {
        const fact = itemActionDrift(item)
        if (!fact) return undefined
        const analysis = analyseDriftFix(itemActionInput(item), fact)
        return {
          trigger: triggerOf(item),
          drift: fact,
          fix: loggableFix(analysis.plan),
          // The urgency is the row's own: a stopped row cannot be acted on today, however wrong
          // its column is.
          risk: driftRisk(fact.direction, item.intervalMin),
        }
      })
      .filter((row): row is DriftRow => row !== undefined)

    const summary = await this.options.engine.runRound(now, {
      stopped: stopped.map((item) => triggerOf(item)),
      unset: unset.map((item) => triggerOf(item)),
      drift,
    })

    for (const ticketId of summary.tickets) {
      const ticket = this.options.engine.ticket(ticketId)
      if (!ticket) continue
      const item = items.find((entry) => entry.id === ticket.sourceItemId)
      const result = await this.options.dispatcher.dispatch(ticket, {
        threadId: item?.threadId ?? null,
        fake: item?.fake ?? false,
        cwd: item?.repoPath || undefined,
      })
      if (!result.ok) continue
      try {
        await this.options.source.writeBack(ticket.sourceItemId, {
          currentStage: ticket.stage,
          // `下一步` is the row's own next action, and the round does not know it: writing the
          // Ticket's scope here replaced a real next step (`跑一轮 dry-run`) with the repo path.
          achievement: result.detail.slice(0, 2000),
        })
      } catch (error) {
        // A failed write-back must not lose the work that was already done; the next round retries it.
        this.options.onWriteBackError?.(ticket.sourceItemId, error)
      }
    }

    this.options.onSummary?.(summary, items)
    return summary
  }
}