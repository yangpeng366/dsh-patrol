/**
 * The fix sheet: the handoff a person executes.
 *
 * The sheet prints commands and never runs them — changing the `动作类型` column is a person's
 * edit (or an agent a person authorised), and the repo's one hard rule about that column is that
 * no path here writes it on its own. What is pinned here:
 *
 *   1. the command — it must name the table the rows came from, or it writes the wrong row;
 *   2. the order — the sheet is sorted by the harm the disagreement can do, not by row id, so the
 *      first thing on the sheet is the thing to fix first;
 *   3. the honesty — a row whose recommended edit is a rewrite of the action line gets no command,
 *      because no command can do that; the sheet names the cell instead and offers the other way.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { fixCommand, manifestFor } from '../scripts/drift-fix-plan.ts'

const script = fileURLToPath(new URL('../scripts/drift-fix-plan.ts', import.meta.url))

/** One row as the source reads it. */
function row(id: string, actionType: string, nextStep: string, intervalMin: number): Record<string, unknown> {
  return {
    id,
    title: `示例 ${id}`,
    description: '',
    nextStep,
    priority: 'P1',
    intervalMin,
    repoPath: 'D:\\gitAll\\demo',
    threadId: null,
    fake: false,
    lastRun: null,
    currentStage: '待处理',
    achievement: '',
    authorization: '自主',
    collaboration: 'sparse',
    approval: '已通过',
    pendingAction: '',
    category: '工作项目',
    actionType,
  }
}

/** A table with one row per risk tier, plus a row whose action line says two things at once. */
function sheetFixture(): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-sheet-'))
  const file = join(dir, 'items.json')
  writeFileSync(
    file,
    `${JSON.stringify([
      // The column lets through what the row forbids, and the row is running.
      row('row-a', 'repo-code', '现场导入候选包', 60),
      // The column blocks repo work the row asks for, and the row is running.
      row('row-b', 'decision', '实现新功能', 60),
      // The same disagreement, but the row is stopped: latent, not live.
      row('row-d', 'repo-code', '现场导入候选包', 0),
      // The action line says both things, so the recommendation is a rewrite — no command exists.
      // (`unclear` would not do: a placeholder column is filled in, not rewritten.)
      row('row-c', 'decision', '现场导入候选包，再补单测', 0),
    ], null, 2)}\n`,
    'utf8',
  )
  return { file, dir }
}

describe('the fix sheet', () => {
  it('names the table the rows came from', () => {
    expect(fixCommand('rec-a', 'field-ops', { kind: 'bitable', baseToken: 'base', tableId: 'table' })).toBe(
      'node src/cli.ts report rec-a --action-type field-ops --source bitable --base-token base --table-id table',
    )
    expect(fixCommand('rec-a', 'repo-doc', { kind: 'local-json', tasksFile: 'items.json' })).toBe(
      'node src/cli.ts report rec-a --action-type repo-doc --source local-json --tasks-file items.json',
    )
  })

  it('reads the table from the dump manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-manifest-'))
    const dump = join(dir, 'tbl.ndjson')
    writeFileSync(dump, '{}\n', 'utf8')
    writeFileSync(join(dir, 'tbl.manifest.json'), JSON.stringify({ base_token: 'base', table_id: 'table' }), 'utf8')

    expect(manifestFor(dump)).toEqual({ baseToken: 'base', tableId: 'table' })
    // A dump with no manifest beside it leaves the table to the caller.
    expect(manifestFor(join(dir, 'none.ndjson'))).toEqual({})
  })

  it('groups the sheet by the harm, not by the row id', () => {
    const { file } = sheetFixture()
    const result = spawnSync(process.execPath, [script, '--tasks-file', file, '--sheet'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const out = result.stdout

    // Harm first: the order is the engine's, not the table's.
    expect(out.indexOf('[looser-running]')).toBeLessThan(out.indexOf('[tighter-running]'))
    expect(out.indexOf('[tighter-running]')).toBeLessThan(out.indexOf('[looser-stopped]'))
    expect(out.indexOf('[looser-stopped]')).toBeLessThan(out.indexOf('[harmless]'))
    // One command per mechanical row, naming the table the rows came from.
    expect(out).toContain(`node src/cli.ts report row-a --action-type field-ops --source local-json --tasks-file ${file}`)
    expect(out).toContain(`node src/cli.ts report row-b --action-type repo-code --source local-json --tasks-file ${file}`)
    // The sheet says it prints commands and does not run them.
    expect(out).toContain('只印命令，不执行')
  })

  it('gives no command for an edit no command can make', () => {
    const { file } = sheetFixture()
    const result = spawnSync(process.execPath, [script, '--tasks-file', file, '--sheet'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const out = result.stdout

    // row-c's action line says 现场 and 单测 at once: the recommendation is to rewrite the line,
    // which is a person's edit, so the sheet names the cell and offers the other way out.
    expect(out).toContain('推荐改法是人改写「下一步」（本仓不代劳）')
    expect(out).toContain('另一条路：node src/cli.ts report row-c --action-type field-ops')
  })
})