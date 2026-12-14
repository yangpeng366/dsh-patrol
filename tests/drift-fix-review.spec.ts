/**
 * The review sheet: the rows an unattended round would start, and the agreement rate.
 *
 * Whether a row may run unattended is the one question the repo cannot answer — only a person can.
 * What the repo can do is make the question small enough to answer, and then not fudge the answer
 * it gets back:
 *
 *   1. the sheet — the rows auto would start, with the evidence and one blank for the verdict;
 *   2. the round trip — the CSV the human fills in, read back without losing a comma or a quote;
 *   3. the rate — `待定` stays out of the denominator (an undecided row is not a disagreement),
 *      and an unrecognised verdict is an error rather than a silent count.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  parseReviewCsv,
  reviewRate,
  writeReviewCsv,
  type ReviewRow,
} from '../scripts/drift-fix-plan.ts'

const script = fileURLToPath(new URL('../scripts/drift-fix-plan.ts', import.meta.url))

/** One review row, built by hand. */
function review(overrides: Partial<ReviewRow> = {}): ReviewRow {
  return {
    id: 'rec-a',
    title: '示例方向',
    inAsIs: true,
    inAfterFix: true,
    columnKind: 'repo-code',
    proseKind: 'field-ops',
    fix: '动作类型 := field-ops',
    actionBefore: 'admit',
    actionAfter: 'action-field-ops',
    nextStep: '现场导入候选包',
    verdict: null,
    ...overrides,
  }
}

describe('the review sheet', () => {
  it('leaves the verdict column empty for the human', () => {
    const csv = writeReviewCsv([review()])
    const lines = csv.trim().split('\n')
    expect(lines[0]).toContain('verdict')
    expect(lines[1]?.endsWith(',')).toBe(true)
  })

  it('keeps a comma inside a field', () => {
    const csv = writeReviewCsv([review({ title: '示例, 带逗号' })])
    expect(csv).toContain('"示例, 带逗号"')
    const parsed = parseReviewCsv(csv)
    expect(parsed[0]?.id).toBe('rec-a')
  })

  it('reads the verdicts back', () => {
    const csv = writeReviewCsv([review({ id: 'rec-a' }), review({ id: 'rec-b' })])
    const filled = csv.replace(/,(\r?\n|$)/g, (match, tail) => `,对${tail}`)
    const parsed = parseReviewCsv(filled)
    expect(parsed.map((row) => row.verdict)).toEqual(['对', '对'])
  })
})

describe('the agreement rate', () => {
  it('counts the judged rows and leaves the undecided ones out of the denominator', () => {
    const rate = reviewRate([
      { id: 'rec-a', verdict: '对' },
      { id: 'rec-b', verdict: '对' },
      { id: 'rec-c', verdict: '错' },
      { id: 'rec-d', verdict: '待定' },
      { id: 'rec-e', verdict: '' },
    ])
    expect(rate.judged).toBe(3)
    expect(rate.agree).toBe(2)
    expect(rate.disagree).toBe(1)
    expect(rate.pending).toBe(2)
    expect(rate.rate).toBeCloseTo(2 / 3)
    // The disagreeing row is named: a rate without the rows behind it is a number, not an answer.
    expect(rate.disagreements.map((row) => row.id)).toEqual(['rec-c'])
  })

  it('has no rate before anything is judged', () => {
    const rate = reviewRate([{ id: 'rec-a', verdict: '' }])
    expect(rate.rate).toBeNull()
  })

  it('refuses a verdict it does not know, rather than counting it silently', () => {
    expect(() => reviewRate([{ id: 'rec-a', verdict: 'maybe' }])).toThrow(/未知的复核结论/)
  })
})

describe('the review sheet as a command', () => {
  it('lists the rows auto would start, with one blank each', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-review-'))
    const file = join(dir, 'items.json')
    writeFileSync(
      file,
      `${JSON.stringify([
        {
          id: 'row-1',
          title: '示例方向',
          description: '',
          nextStep: '实现新功能',
          priority: 'P1',
          intervalMin: 60,
          // The repo layer probes the path: the working directory exists, so the row reaches the
          // action layer instead of being refused as repo-missing.
          repoPath: process.cwd(),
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
          actionType: 'repo-code',
        },
      ], null, 2)}\n`,
      'utf8',
    )

    const result = spawnSync(process.execPath, [script, '--tasks-file', file, '--any-repo', '--review'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('复核单')
    expect(result.stdout).toContain('row-1')
    expect(result.stdout).toContain('复核：____')
  })

  it('reads a filled sheet and prints the rate, without a table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-patrol-review-'))
    const file = join(dir, 'filled.csv')
    writeFileSync(
      file,
      'id,title,in_as_is,in_after_fix,risk,column,prose,fix,action_before,action_after,next_step,verdict\n' +
        'rec-a,示例,yes,yes,,,,,,,下一步,对\n' +
        'rec-b,示例,no,yes,,,,,,,下一步,错\n' +
        'rec-c,示例,no,yes,,,,,,,下一步,待定\n',
      'utf8',
    )

    const result = spawnSync(process.execPath, [script, '--review-rate', file], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('一致率：50%（1/2）')
    expect(result.stdout).toContain('rec-b')
  })
})