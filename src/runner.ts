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
import {
  DispatchLedger,
  dispatchLedgerPathFromEnv,
  type DispatchLedgerEntry,
  type DispatchPayload,
  type DispatchTarget,
} from './core/dispatch-ledger.ts'
import {
  WritebackLedger,
  writebackLedgerPathFromEnv,
  type WritebackTarget,
} from './core/writeback-ledger.ts'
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
  /**
   * Durable write-back ledger. Defaults to `.artifacts/writeback-ledger.jsonl` (overridable with
   * `PATROL_WRITEBACK_LEDGER`). Inject one in tests so rounds stay isolated.
   */
  writebackLedger?: WritebackLedger
  /**
   * Target identity for both ledgers, so a different table is a different key space. `kind`
   * defaults to `source.kind`; `baseToken` / `tableId` default to empty (sources without them).
   *
   * It names the table the rows come from - the same table the write-back goes to. Both
   * ledgers key on it, so switching tables switches the key space of both at once.
   */
  scope?: Partial<DispatchTarget>
  /** Called when a successful write could not be appended to the ledger. */
  onLedgerError?: (error: Error, path: string) => void
  /**
   * Durable dispatch ledger: which units of work were already handed to an executor. Defaults to
   * `.artifacts/dispatch-ledger.jsonl` (overridable with `PATROL_DISPATCH_LEDGER`). Inject one in
   * tests so rounds stay isolated.
   *
   * This is the cross-restart half of the de-duplication: the Engine's own `dispositions` Map
   * only knows what this process saw, and a restart empties it.
   */
  dispatchLedger?: DispatchLedger
  /** Called when a successful dispatch could not be appended to the dispatch ledger. */
  onDispatchLedgerError?: (error: Error, path: string) => void
}

/** Drives rounds against a source. */
export class PatrolRunner {
  private readonly options: RunnerOptions
  private readonly ledger: WritebackLedger
  private readonly dispatchLedger: DispatchLedger

  constructor(options: RunnerOptions) {
    this.options = options
    this.ledger = options.writebackLedger ?? new WritebackLedger({ path: writebackLedgerPathFromEnv() })
    this.dispatchLedger = options.dispatchLedger ?? new DispatchLedger({ path: dispatchLedgerPathFromEnv() })
  }

  /**
   * The target both ledgers key on: one table, one key space.
   *
   * `kind` follows the source when the caller does not name it; `baseToken` / `tableId` are
   * empty for sources that have no table identity (a local JSON file is its own target).
   */
  private get scope(): DispatchTarget {
    return {
      kind: this.options.scope?.kind ?? this.options.source.kind,
      baseToken: this.options.scope?.baseToken ?? '',
      tableId: this.options.scope?.tableId ?? '',
    }
  }

  /**
   * Writes a dispatched result back into its row, unless it already landed.
   *
   * The write-back ledger is the judge: it holds one line per *successful* write, so a write
   * that failed leaves no trace and is tried again here — from the result the dispatch ledger
   * kept, not from a second dispatch.
   */
  private async writeBackResult(entry: DispatchLedgerEntry, roundId: string): Promise<void> {
    const payload = entry.payload
    if (!payload) return
    const target: WritebackTarget = { ...this.scope, itemId: entry.itemId }
    if (this.ledger.isApplied(target, payload)) return
    try {
      await this.options.source.writeBack(entry.itemId, payload)
    } catch (error) {
      this.options.onWriteBackError?.(entry.itemId, error)
      return
    }
    const appended = this.ledger.record(target, roundId, payload)
    if (!appended.ok) this.options.onLedgerError?.(appended.error, appended.path)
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

    // 派活去重（跨重启）：本轮之前已经派过的活，不再派第二次。
    //
    // 两层去重，一把键：
    //   - Engine 的进程内 Map（`Engine.dispositions`）：本进程内同一 trigger 只判一次；
    //   - 这个账本：跨进程也只派一次。进程重启会把 Map 清空，账本不会。
    //
    // 键是 trigger id，而 trigger id 是内容寻址的（`src/mapping.ts::itemToTrigger` 把行本身的
    // 字段哈希进去）：行没变则 id 不变，行变了则 id 变。所以「行没变不重派、行变了当新活」
    // 这条语义与 Engine 的进程内判重完全同源，只是活得更久。
    //
    // 账本读取是 fail-closed 的：坏行直接抛错（这一轮整体失败），不当空账重放。
    const dispatched = this.dispatchLedger.dispatchedEntries(this.scope)

    for (const item of due) {
      const trigger = triggerOf(item)
      // 假行不占键：干跑（fake）没有外部副作用，记了它就会把这一行后来真跑的那次也压掉。
      if (!item.fake && dispatched.has(trigger.id)) continue
      this.options.engine.receive(trigger)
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

      const fields: DispatchPayload = {
        currentStage: ticket.stage,
        // `下一步` is the row's own next action, and the round does not know it: writing the
        // Ticket's scope here replaced a real next step (`跑一轮 dry-run`) with the repo path.
        achievement: result.detail.slice(0, 2000),
      }

      // 派活入账：只在真的派出去之后写。派活失败不记账，下一轮（下一个进程）会重试它。
      // 键是 trigger id（内容寻址），所以「行没变不重派、行变了当新活」这条语义不变。
      // 账本里连这一轮的结果一起存下：写回若没落进行里，重启后从这里补，不必重派。
      const trigger = triggers.get(ticket.sourceItemId)
      if (trigger && !item?.fake) {
        const appended = this.dispatchLedger.record(
          this.scope,
          trigger.id,
          summary.roundId,
          ticket.id,
          ticket.sourceItemId,
          fields,
        )
        // 入账失败只报告不抛：活已经派出去了，抛错会把这一轮也带崩。下轮会重派这一行，
        // 这是「账本写不进去」与「派活重复」之间必须承认的取舍。
        if (!appended.ok) this.options.onDispatchLedgerError?.(appended.error, appended.path)
      }

      const target: WritebackTarget = { ...this.scope, itemId: ticket.sourceItemId }
      // Decide before touching the row: an unchanged payload must not produce another upsert.
      // The ledger read is fail-closed — a corrupt file throws out of `runOnce()` rather than
      // being treated as an empty ledger and replaying every write.
      if (this.ledger.isApplied(target, fields)) continue
      try {
        await this.options.source.writeBack(ticket.sourceItemId, fields)
      } catch (error) {
        // A failed write-back must not lose the work that was already done; the next round retries
        // it. Nothing is appended on failure, so the retry is not suppressed by the ledger.
        this.options.onWriteBackError?.(ticket.sourceItemId, error)
        continue
      }
      // Only a successful write is recorded. A ledger append failure is reported, not thrown:
      // the write already happened, and the next round will re-check and rewrite if necessary.
      const appended = this.ledger.record(target, summary.roundId, fields)
      if (!appended.ok) this.options.onLedgerError?.(appended.error, appended.path)
    }

    // 写回补交：此前派过的活，结果若没落进行里，在这里补一次——不重派。
    //
    // 写回原本是搭在派活上的：派完就写。重启若卡在两者之间，结果就丢了，而唯一的找回
    // 办法是再派一次——那正是这个账本要掐掉的重复。所以派活账本顺手存下那一轮的结果，
    // 补交从那里取；写回账本说了算它落没落。
    for (const entry of dispatched.values()) {
      const item = items.find((row) => row.id === entry.itemId)
      if (!item) continue
      // 行变了就是新活：它的结果由本轮自己的派活与写回负责。
      if (triggerOf(item).id !== entry.triggerId) continue
      await this.writeBackResult(entry, summary.roundId)
    }

    this.options.onSummary?.(summary, items)
    return summary
  }
}