/**
 * The backfill drill: what writing the repo into `下一步` buys, measured instead of assumed.
 *
 * Three halves, pinned separately because they answer different questions:
 *
 *   - `readBackfill()` — the before/after verdicts. The `name` form must land on `silent` (a name in
 *     prose is still not a directory), and the `path` form may only reach `aligned` when the reader
 *     can actually see the path it was handed;
 *   - `rootUnreadable` / `readable` — the mute forms. A root with a space in it does not survive
 *     `pathsIn()`, so no sentence can lift such a row to `aligned`; the drill must say so rather than
 *     report the row as repairable by copy-editing;
 *   - `relativeHints()` — the evidence a row already carries. A repo-relative path that exists under
 *     a root is a scope claim the audit currently cannot see, and it needs no table edit.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  backfillSentence,
  folderOf,
  parseArgs,
  readBackfill,
  readTable,
  relativeHints,
  renderReport,
  selectRows,
  type BackfillReading,
  tallyBackfill,
} from '../scripts/scope-backfill.ts'

let base = ''

function repo(name: string): string {
  const path = join(base, name)
  mkdirSync(path, { recursive: true })
  return path
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'scope-backfill-'))
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('folderOf', () => {
  it('takes the last segment, whatever the separator', () => {
    expect(folderOf('D:\\gitAll\\dsh-patrol')).toBe('dsh-patrol')
    expect(folderOf('D:\\gitAll\\dsh-patrol\\')).toBe('dsh-patrol')
    expect(folderOf('/home/dev/repo')).toBe('repo')
  })
})

describe('backfillSentence', () => {
  it('writes the folder name for the name form and the whole path for the path form', () => {
    const root = 'D:\\gitAll\\dsh-patrol'
    expect(backfillSentence(root, 'name')).toContain('dsh-patrol')
    expect(backfillSentence(root, 'name')).not.toContain('D:\\')
    expect(backfillSentence(root, 'path')).toContain(root)
  })
})

describe('relativeHints', () => {
  it('keeps a repo-relative path that exists under a root', () => {
    const root = repo('hinted')
    mkdirSync(join(root, '02_项目推进'), { recursive: true })
    writeFileSync(join(root, '02_项目推进', 'Get-RemoteAccessReadiness.ps1'), 'x')
    expect(relativeHints('跑 pwsh -File 02_项目推进/Get-RemoteAccessReadiness.ps1 -ForceFullProbe', [root])).toEqual([
      '02_项目推进/Get-RemoteAccessReadiness.ps1',
    ])
  })

  it('drops a path that is not on disk, a URL, and an escape out of the root', () => {
    const root = repo('quiet')
    expect(relativeHints('见 docs/missing.md', [root])).toEqual([])
    expect(relativeHints('https://moc.example.com/articleeditor/index.html', [root])).toEqual([])
    expect(relativeHints('见 ../../other/README.md', [root])).toEqual([])
  })

  it('says nothing when the cell proved no root', () => {
    expect(relativeHints('跑 02_项目推进/x.ps1', [])).toEqual([])
  })
})

describe('readBackfill', () => {
  it('turns unnamed into silent with the name form, and into aligned with the path form', () => {
    const root = repo('plain-repo')
    const reading = readBackfill('再跑一遍用例', root, 'r1', '一行描述')
    expect(reading.baseline).toBe('unnamed')
    expect(reading.rootUnreadable).toBe(false)
    const name = reading.forms.find((form) => form.form === 'name')
    const path = reading.forms.find((form) => form.form === 'path')
    expect(name?.verdict).toBe('silent')
    expect(path?.verdict).toBe('aligned')
    expect(path?.readable).toBe(true)
  })

  it('reports the path form as mute when the root itself contains a space', () => {
    const root = repo('Obsidian Vault')
    const reading = readBackfill('再跑一遍用例', root, 'r2', '一行描述')
    expect(reading.baseline).toBe('unnamed')
    expect(reading.rootUnreadable).toBe(true)
    const path = reading.forms.find((form) => form.form === 'path')
    // The sentence names the root; the reader stops at the first space, so nothing reaches the verdict.
    expect(path?.readable).toBe(false)
    expect(path?.verdict).toBe('silent')
  })

  it('writes nothing when 仓库路径 proved no directory', () => {
    const elsewhere = repo('elsewhere-unrooted')
    const reading = readBackfill(`在 ${elsewhere} 里改`, join(base, 'never-cloned'), 'r3')
    expect(reading.baseline).toBe('no-root')
    expect(reading.forms).toEqual([])
  })

  it('keeps the baseline drift — a row that already points outside stays outside', () => {
    const root = repo('inside')
    const elsewhere = repo('elsewhere')
    const reading = readBackfill(`改 ${elsewhere} 里的文件`, root, 'drifted-row', '描述')
    expect(reading.baseline).toBe('drift')
    expect(reading.forms.find((form) => form.form === 'path')?.verdict).toBe('drift')
  })
})

describe('selectRows', () => {
  const row = (id: string, baseline: BackfillReading['baseline'], due: boolean): BackfillReading => ({
    id,
    title: id,
    due,
    roots: [],
    baseline,
    rootUnreadable: false,
    relativeHints: [],
    forms: [],
  })
  const rows = [row('a', 'unnamed', false), row('b', 'unnamed', true), row('c', 'silent', true)]

  it('drills the rows the scheduler polls first', () => {
    expect(selectRows(rows, { verdict: 'unnamed', rows: 1 }).map((reading) => reading.id)).toEqual(['b'])
  })

  it('filters by baseline verdict and honours --ids over everything', () => {
    expect(selectRows(rows, { verdict: 'silent', rows: 5 }).map((reading) => reading.id)).toEqual(['c'])
    expect(selectRows(rows, { ids: ['a', 'c'], rows: 1 }).map((reading) => reading.id)).toEqual(['a', 'c'])
  })
})

describe('tallyBackfill', () => {
  it('counts each form apart and names the mute rows', () => {
    const plain = repo('tally-plain')
    const spacey = repo('tally spacey')
    const readings: BackfillReading[] = [
      { id: 'p', title: 'p', due: true, ...readBackfill('做点什么', plain, 'p') },
      { id: 's', title: 's', due: false, ...readBackfill('做点什么', spacey, 's') },
    ]
    const counts = tallyBackfill(readings)
    expect(counts.rows).toBe(2)
    expect(counts.baseline.unnamed).toBe(2)
    expect(counts.name.silent).toBe(2)
    expect(counts.path.aligned).toBe(1)
    expect(counts.path.silent).toBe(1)
    expect(counts.rootUnreadable).toBe(1)
    expect(readTable(readings).rootUnreadable).toBe(1)
  })
})

describe('renderReport', () => {
  it('states that aligned after backfill is copy-editing, and that drift never appears', () => {
    const root = repo('report-repo')
    const reading: BackfillReading = { id: 'r', title: 'r', due: true, ...readBackfill('做点什么', root, 'r') }
    const report = renderReport('dump.ndjson', [reading], readTable([reading]))
    expect(report).toContain('aligned after backfill is copy-editing')
    expect(report).toContain('drift never appears in either form')
    expect(report).toContain('[due] r')
  })
})

describe('parseArgs', () => {
  it('defaults to three unnamed rows and rejects nonsense', () => {
    expect(parseArgs([])).toMatchObject({ rows: 3, verdict: 'unnamed', json: false })
    expect(parseArgs(['--ids', 'a,b']).ids).toEqual(['a', 'b'])
    expect(() => parseArgs(['--rows', '0'])).toThrow(/positive/)
    expect(() => parseArgs(['--verdict', 'nope'])).toThrow(/--verdict/)
    expect(() => parseArgs(['--what'])).toThrow(/unknown argument/)
  })
})
