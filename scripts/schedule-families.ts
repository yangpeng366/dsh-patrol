/**
 * `scripts/` 层的日程词表：停跑一族与未填一族。
 *
 * 为什么有这一份：`scripts/` 里的脚本要回答两个问题——「这一行属于哪一族」与「这一族空了
 * 没有」。答案只有一处：`src/core/schedule.ts` 是三态的事实源，两个 reason 也在那里
 * （`SCHEDULE_REASONS`）。本模块只做转手，不在 `scripts/` 里另写一份判定。
 *
 * 族 id（`stopped-set` / `unset-set`）与引擎同构（`src/core/engine.ts:64` / `:67`）：
 * 审计靠 `triggerId` 认出集合级标记，靠 `verdict` 认出族里的行。
 */
import { createHash } from 'node:crypto'
import { SCHEDULE_REASONS, scheduleStateOf, type ScheduleReason, type ScheduleState } from '../src/core/schedule.ts'
import { normalizeItem } from '../src/source/provider.ts'
import type { DecisionRecord } from '../src/core/engine.ts'

/**
 * 一格「巡检间隔」单元格落在哪一态。
 *
 * 事实源是 `src/source/provider.ts` 的 `readSchedule()`（经 `normalizeItem()` 露出来），
 * `src/core/schedule.ts` 的 `scheduleStateOf()` 是同一套三态的判定。`scripts/` 里不重写
 * 「空 / 0 / 正数」这套判断——以前 `if (!(interval > 0))` 那一行就是把「显式 0」与「没填」
 * 折成同一个词的第二份词表。
 *
 * 传进来的可以是一格单元格的**文本**（`''` / `'0'` / `'180'` / `'abc'`），因为多维表格里
 * 空单元格与数字读出来都是文本。
 */
export function scheduleStateOfCell(cellText: string): ScheduleState {
  const item = normalizeItem({ intervalMin: cellText })
  // `normalizeItem()` 已经把单元格读成了状态（`readSchedule()`），这里再用事实源判一次，
  // 两步都指向 `src/core/schedule.ts` 的三态，脚本里没有第二份判断。
  return scheduleStateOf(item.intervalMin, item.scheduleState)
}

/** 日程的一个族：同一件事实（这行不跑），两种原因（有意停的 / 忘了填的）。 */
export interface ScheduleFamily {
  /** 判决里这一族的名字：`stopped`（有人写了 0）/ `unset`（没人填）。 */
  readonly verdict: 'stopped' | 'unset'
  /** 集合级标记的 trigger id：审计靠它认出「这是集合，不是行」。 */
  readonly setId: string
  /** 这一族每一行带的 reason，来自 `src/core/schedule.ts`。 */
  readonly reason: ScheduleReason
}

/** 两个族。reason 字符串不在这里拼——它们住在事实源里。 */
export const SCHEDULE_FAMILIES = {
  stopped: { verdict: 'stopped', setId: 'stopped-set', reason: SCHEDULE_REASONS.stopped },
  unset: { verdict: 'unset', setId: 'unset-set', reason: SCHEDULE_REASONS.unset },
} as const satisfies Record<'stopped' | 'unset', ScheduleFamily>

/**
 * 空集合的集合标记（count=0 的快照）。
 *
 * 为什么脚本要写这一条：引擎在 `src/core/engine.ts:489` 只给停跑族写空集合标记，未填族
 * 不写——当时的理由是「审计不回放未填族，写了没人读」。审计一旦开始回放未填族，这条理由
 * 就不成立了：重启后若未填族变空，日志里没有一行说它空了，旧的未填行会一直挂着
 * （`docs/schedule-semantics-20261219.md` §5.4 也点了这一条）。
 *
 * `src/` 不在本轮写范围内，所以这一条由跑轮次的脚本补上，形状与引擎写的完全一致：同一套
 * 字段、同一个指纹算法（空集合时三处都得是 sha256('')，否则审计的心跳比对会一直说不匹配）。
 */
export function emptyScheduleSetMarker(family: ScheduleFamily, roundId: string): DecisionRecord {
  return {
    roundId,
    evalId: `eval_${family.setId.replace(/-/g, '_')}`,
    threadKey: family.setId,
    triggerId: family.setId,
    verdict: family.verdict,
    reason: family.reason,
    stoppedEvent: 'snapshot',
    stoppedCount: 0,
    stoppedFingerprint: scheduleSetFingerprint([]),
  }
}

/**
 * 集合指纹：行按 key 排序，每行 `key\0intervalMin`，换行连接。
 *
 * 与引擎的 `stoppedFingerprintOf()`（`src/core/engine.ts:776`）和审计里的同名函数同一算法。
 */
export function scheduleSetFingerprint(rows: { key: string; intervalMin?: number }[]): string {
  const material = [...rows]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((row) => `${row.key}\u0000${row.intervalMin ?? ''}`)
    .join('\n')
  return createHash('sha256').update(material).digest('hex')
}

/**
 * `driftRisk()` 的第二参：它自己按「间隔 > 0」判这行在不在跑。
 *
 * 未填行与显式停跑行的 `intervalMin` 都是 0，两者在漂移风险里都算「不在跑」；但「在不在跑」
 * 这件事由日程事实源说了算（`scheduleState`），不由这个数字说了算。
 */
export function riskIntervalOf(state: ScheduleState, intervalMin: number): number {
  return state === 'set' ? intervalMin : 0
}
