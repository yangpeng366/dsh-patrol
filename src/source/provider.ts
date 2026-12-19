/**
 * The row-shaped contract every source must produce.
 *
 * Deliberately the same shape as patrol-scaffold's item contract (`schemas/item.schema.json`),
 * so a source implementation can be shared between the two projects instead of forked.
 */
import type { ScheduleState } from '../core/schedule.ts'

export type Priority = 'P0' | 'P1' | 'P2'

/** One direction row. */
export interface DirectionItem {
  /** Stable id of the source row (Bitable record id, file key, ...). */
  id: string
  title: string
  description: string
  /** The row's own action line. Empty means there is nothing concrete to do yet. */
  nextStep: string
  priority: Priority
  /**
   * Shortest polling interval in minutes. 0 means the row has no positive interval: either the
   * table wrote an explicit 0 (停跑 — its `巡检占用` column says `0=禁用巡检` in words) or nobody
   * filled the cell in. Policy v4 refuses a stopped row with `schedule-stopped`; it never reads 0
   * as "every round". Which of the two a 0 is, is what `scheduleState` says.
   */
  intervalMin: number
  /**
   * The row's schedule, as the source wrote it.
   *
   * This is the field that tells `stopped` (somebody wrote 0) from `unset` (the cell states no
   * usable interval at all). `intervalMin` stays the schema's number — `0` for both — so the
   * item contract in `schemas/item.schema.json` is untouched.
   *
   * `undefined` means the source did not distinguish: a non-positive `intervalMin` is then read
   * as `stopped`, which is the pre-v5 reading and keeps hand-built rows working.
   */
  scheduleState?: ScheduleState
  repoPath: string
  /** Executor session id to resume, when the row has one. */
  threadId: string | null
  /** Dry-run flag from the row. */
  fake: boolean
  /** ISO timestamp of the row's last run, when known. */
  lastRun: string | null
  /** Where the work stands. */
  currentStage: string
  /** Accumulated results, written back after a round. */
  achievement: string
  /** `自主` / `需审批` / `只读`. */
  authorization: string
  /** `sparse` / `dense` / `approve`. */
  collaboration: string
  /** `待审` / `已通过` / `已忽略` / `阻塞`. */
  approval: string
  /** `用户批注` — free-form history and instructions the row's owner wrote on it. */
  userNote: string
  /** `贡献类型` — the source's own tag for the contribution, e.g. `功能增强` / `测试补充`. */
  contribution: string
  /**
   * `动作类型` — the source's structured action kind, when the table has that column.
   *
   * `undefined` means "no structured answer": either the column does not exist yet, or the cell is
   * blank. A source must not invent a value here, and a row with a value is not re-read from prose:
   * the column wins (`src/core/action-facts.ts`).
   */
  actionType?: string
  /** The action waiting for a human decision, if any. */
  pendingAction: string
  /** Free-form category, e.g. `工作项目` / `兴趣研究`. */
  category: string
}

/** Fields the engine may write back to a row. `actionType` writes the structured `动作类型` cell. */
export type WriteBackField = 'currentStage' | 'nextStep' | 'achievement' | 'threadId' | 'actionType'

/** A row-shaped task source. */
export interface SourceProvider {
  /** Stable provider id, e.g. `bitable` or `local-json`. */
  readonly kind: string
  /** Reads every row the source exposes. */
  listItems(signal?: AbortSignal): Promise<DirectionItem[]>
  /** Writes results back to one row. Implementations must be idempotent per row. */
  writeBack(id: string, fields: Partial<Record<WriteBackField, string>>, signal?: AbortSignal): Promise<void>
}

/**
 * Reads the `巡检间隔` cell into a state and a number.
 *
 * The old reading folded everything that was not a positive number into `0`, so a cell nobody
 * filled in and a cell somebody wrote `0` in arrived at the Gate as the same row. They are not
 * the same thing: `0` is the table's own "do not poll this row", while a blank cell is a
 * forgotten setting. The state keeps the two apart; the number stays the schema's number.
 *
 * A cell that states something unusable (a negative number, text) is `unset` too, not `stopped`:
 * nobody wrote "park this row", so claiming they did would be a lie in the log.
 */
function readSchedule(raw: unknown): { state: ScheduleState; intervalMin: number } {
  // 缺失 / 空单元格：这一格没人写。
  if (raw === null || raw === undefined) return { state: 'unset', intervalMin: 0 }
  if (typeof raw === 'string' && raw.trim() === '') return { state: 'unset', intervalMin: 0 }
  const value = Number(raw)
  if (!Number.isFinite(value)) return { state: 'unset', intervalMin: 0 }
  if (value > 0) return { state: 'set', intervalMin: Math.floor(value) }
  // 显式 0：表里写明了「这行停跑」。
  if (value === 0) return { state: 'stopped', intervalMin: 0 }
  // 负数：写了，但不是能用的间隔——照样没填好。
  return { state: 'unset', intervalMin: 0 }
}

/** Fills in the defaults a source may omit. */
export function normalizeItem(raw: Record<string, unknown>): DirectionItem {
  const str = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
  const priorityRaw = str(raw['priority']).trim().toUpperCase()
  const priority: Priority = priorityRaw === 'P0' || priorityRaw === 'P1' ? priorityRaw : 'P2'
  const schedule = readSchedule(raw['intervalMin'])
  return {
    id: str(raw['id']).trim(),
    title: str(raw['title']).trim(),
    description: str(raw['description']),
    nextStep: str(raw['nextStep']).trim(),
    priority,
    intervalMin: schedule.intervalMin,
    scheduleState: schedule.state,
    repoPath: str(raw['repoPath']),
    threadId: raw['threadId'] === null || raw['threadId'] === undefined || str(raw['threadId']) === '' ? null : str(raw['threadId']),
    fake: raw['fake'] === true,
    lastRun: raw['lastRun'] === null || raw['lastRun'] === undefined || str(raw['lastRun']) === '' ? null : str(raw['lastRun']),
    currentStage: str(raw['currentStage']),
    achievement: str(raw['achievement']),
    authorization: str(raw['authorization']) || '自主',
    collaboration: str(raw['collaboration']) || 'sparse',
    approval: str(raw['approval']) || '已通过',
    userNote: str(raw['userNote']),
    contribution: str(raw['contribution']),
    // Blank and missing are the same thing: no structured answer. Keeping `''` would make a row
    // indistinguishable from a typo, and the classifier reads `undefined` as "column absent".
    actionType: str(raw['actionType']).trim() === '' ? undefined : str(raw['actionType']).trim(),
    pendingAction: str(raw['pendingAction']),
    category: str(raw['category']),
  }
}