/**
 * Action-column drift: the column says one kind, the row's own cells say another.
 *
 * `动作类型` is a structured fact: when the cell holds a kind, the Gate reads it and the word
 * list does not get a vote (`src/core/action-facts.ts` `inspectAction()`). That is what makes the
 * column worth having — and it is also what makes a stale column invisible: the row is judged by
 * a sentence the table no longer says, and the log only says 「列写死为 X」.
 *
 * This module is the self-check for that. It reads the row twice, with the *same* readers the
 * Gate uses, and reports the rows where the two readings disagree:
 *
 *   - the column reading: `readActionCell(value)` — the vocabulary's one reader
 *     (`src/core/action-vocabulary.ts`);
 *   - the prose reading: `inspectAction({actionType: undefined, …})` — the word list, with the
 *     column treated as absent.
 *
 * Two readings, one rule: there is no second vocabulary and no second word list here.
 *
 * What is *not* drift:
 *
 *   - a column that was never written (`missing`) — that is the four-state tally's row, not a
 *     disagreement;
 *   - a column that holds something that is not a kind at all (`invalid`: `auto`, `待定`, a typo)
 *     — the Gate already refuses it as `unclear`, and `countActionCells()` counts it;
 *   - a row whose prose the word list cannot read (`unclear`) — the list has nothing to say, so
 *     there is no second opinion to disagree with.
 *
 * Drift is reported, never repaired: nothing here writes the column back, and the Gate's verdict
 * is untouched. Only a person (or an agent a person authorised) edits that column.
 *
 * The prose reading covers the whole row, not only `下一步`: `下一步` is the only cell that can
 * *admit* a row, but `用户批注` / `授权边界` / `审批状态` can refuse one, and a pending decision
 * still written in `用户批注` is exactly the kind of stale prose this check exists to catch. The
 * cell the reading came from is reported (`proseField`), because the two cases are fixed in
 * different places: a stale `下一步` versus a `用户批注` that never got cleaned up.
 *
 * Pure: no IO, no clock, no filesystem.
 */
import { createHash } from 'node:crypto'

import { inspectAction, isRepoWork, type ActionField, type ActionInput } from './action-facts.ts'
import { readActionCell, type ActionKind } from './action-vocabulary.ts'

/**
 * Which way the column and the row's own cells disagree.
 *
 * The direction is what tells a human which edit is the fix, so it is not a cosmetic label:
 *
 *   - `column-looser` — the column calls it repo work, the row's own cells call it something an
 *     unattended round may not do (现场 / 发布 / 密钥 / 配置 / 拍板). The column **let through**
 *     what the row says it is not;
 *   - `column-tighter` — the column calls it non-repo work, the row's cells call it repo work.
 *     The column **blocked** work that could have been done;
 *   - `column-other` — both sides are repo work, or both are not, but they disagree on which.
 *     The kind is simply off.
 */
export type DriftDirection = 'column-looser' | 'column-tighter' | 'column-other'

/** One row's disagreement, with the evidence for both sides. */
export interface ActionDrift {
  /** The kind the column wrote. */
  columnKind: ActionKind
  /** The kind the row's own cells read. */
  proseKind: ActionKind
  /** The cell the prose reading came from (`''` when the reading names no cell). */
  proseField: ActionField | ''
  /** The matched fragment of that cell, at most 80 characters. */
  proseEvidence: string
  /** Which way the two disagree. */
  direction: DriftDirection
}

/**
 * Whether the column lets through more than the row's own cells allow.
 *
 * `isRepoWork()` is the Gate's own question ("may an unattended round do this inside a repo?"),
 * not a new one: a drift between two non-repo kinds is not about that boundary, so it lands in
 * `column-other`.
 */
export function driftDirection(columnKind: ActionKind, proseKind: ActionKind): DriftDirection {
  const columnRepo = isRepoWork(columnKind)
  const proseRepo = isRepoWork(proseKind)
  if (columnRepo && !proseRepo) return 'column-looser'
  if (!columnRepo && proseRepo) return 'column-tighter'
  return 'column-other'
}

/**
 * The row's disagreement, or `undefined` when there is none.
 *
 * `undefined` covers every case that is not drift (missing column, invalid value, unreadable
 * prose, and the two readings agreeing) — the caller gets one answer: "is this row drifted?".
 */
export function detectActionDrift(input: ActionInput): ActionDrift | undefined {
  const cell = readActionCell(input.actionType)
  // `missing` and `invalid` are the four-state tally's business; only a cell that names a kind
  // can disagree with the word list.
  if (cell.state === 'missing' || cell.state === 'invalid') return undefined
  const columnKind = cell.kind
  if (columnKind === undefined) return undefined

  // The prose half is the same reading the Gate falls back to, with the column treated as absent.
  const prose = inspectAction({ ...input, actionType: undefined })
  if (prose.kind === 'unclear') return undefined
  if (prose.kind === columnKind) return undefined

  return {
    columnKind,
    proseKind: prose.kind,
    proseField: prose.field,
    proseEvidence: prose.evidence,
    direction: driftDirection(columnKind, prose.kind),
  }
}

/** One row of the drift set, as the fingerprint sees it. */
export interface DriftFingerprintRow {
  /** The row key: the record id, or the thread key when there is none. */
  key: string
  drift: ActionDrift
}

/**
 * The digest of the drift set: sorted `key\0columnKind\0proseKind\0proseField`.
 *
 * The set's *membership* is not enough: a row that stayed in the set while its disagreement
 * changed (the column was fixed and re-broken, or the prose moved to another cell) has to move
 * the fingerprint, or a reader would think nothing changed. Sorted, so input order never
 * matters, and free of the clock, so the same set always digests to the same value.
 *
 * `scripts/policy-audit.mjs` recomputes this from the log; the two implementations are pinned
 * against each other by `tests/action-drift.spec.ts`.
 */
export function driftFingerprintOf(rows: Iterable<DriftFingerprintRow>): string {
  const material = [...rows]
    .map((row) => `${row.key}\u0000${row.drift.columnKind}\u0000${row.drift.proseKind}\u0000${row.drift.proseField}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .join('\n')
  return createHash('sha256').update(material).digest('hex')
}
