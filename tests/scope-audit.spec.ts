/**
 * The scope audit: does a row's `仓库路径` contain the directory its `下一步` names?
 *
 * Two halves, pinned separately because they fail differently:
 *
 *   - the *reading* (`pathsIn()`), which must not turn a URL or a `file:line` reference into a path,
 *     and must not treat a path that is not on disk as evidence of drift — prose noise is not a fact;
 *   - the *verdict* (`readScope()`), which is only `drift` when a directory that exists lies outside
 *     every root. `aligned`, `no-root` and `silent` are different answers and the report keeps them
 *     apart, because `silent` is the majority: a row can be dispatched out of scope without ever
 *     writing a path down. `unnamed` is the sharper half of that silence — no path, and the repo's
 *     own name written nowhere in the row, which is how a repo cell becomes a default instead of a
 *     claim.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  auditRecords,
  contains,
  locateRelative,
  namesRepo,
  parseArgs,
  pathsIn,
  readScope,
  relativePathsIn,
  renderReport,
  repoNames,
  tally,
} from '../scripts/scope-audit.ts'

describe('pathsIn', () => {
  it('reads an absolute path out of prose and trims the sentence marks after it', () => {
    expect(pathsIn('在 D:\\gitAll\\mpd 里改一处')).toEqual(['D:\\gitAll\\mpd'])
    expect(pathsIn('结论见 D:\\gitAll\\mpd\\docs\\a.md:1。下一步再说')).toEqual(['D:\\gitAll\\mpd\\docs\\a.md'])
    expect(pathsIn('E:/gitAll/x。')).toEqual(['E:/gitAll/x'])
  })

  it('does not turn a URL into a drive path', () => {
    expect(pathsIn('https://moc.example.com/articleeditor/index.html#/editor')).toEqual([])
    expect(pathsIn('ssh://git@ssh.github.com:443/org/repo.git')).toEqual([])
  })

  it('keeps one copy of a path written twice', () => {
    expect(pathsIn('D:\\gitAll\\mpd 与 D:\\gitAll\\mpd 是同一个仓')).toEqual(['D:\\gitAll\\mpd'])
  })

  it('reads a posix absolute path on any host', () => {
    expect(pathsIn('在 /tmp/scope-audit-x/repo/src 里补一条用例')).toEqual(['/tmp/scope-audit-x/repo/src'])
    expect(pathsIn('see /tmp/x/a.md:12')).toEqual(['/tmp/x/a.md'])
    expect(pathsIn('改 src/a.ts 与 /tmp/x/run.ps1')).toEqual(['/tmp/x/run.ps1'])
  })
})

describe('relativePathsIn', () => {
  it('reads a path written without a drive letter and trims what follows it', () => {
    expect(relativePathsIn('跑 pwsh -File 02_项目推进/Get-RemoteAccessReadiness.ps1 -ForceFullProbe')).toEqual([
      '02_项目推进/Get-RemoteAccessReadiness.ps1',
    ])
    expect(relativePathsIn('见 docs/a.md:12。')).toEqual(['docs/a.md'])
    expect(relativePathsIn('改 src\\core\\engine.ts 一处')).toEqual(['src\\core\\engine.ts'])
  })

  it('does not invent a token out of a URL or out of an absolute path', () => {
    expect(relativePathsIn('https://moc.example.com/articleeditor/index.html')).toEqual([])
    expect(relativePathsIn('ssh://git@ssh.github.com:443/org/repo.git')).toEqual([])
    // The token inside `D:\\gitAll\\mpd\\src\\a.ts` is never re-read as the relative `mpd\\src\\a.ts`.
    expect(relativePathsIn('改 D:\\gitAll\\mpd\\src\\a.ts')).toEqual([])
  })
})

describe('contains', () => {
  it('accepts the root itself and anything below it', () => {
    expect(contains('D:\\gitAll\\mpd', 'D:\\gitAll\\mpd')).toBe(true)
    expect(contains('D:\\gitAll\\mpd', 'D:\\gitAll\\mpd\\src\\a.ts')).toBe(true)
    expect(contains('D:\\gitAll\\mpd', 'd:\\gitall\\mpd\\src')).toBe(true)
  })

  it('rejects a sibling that only shares a prefix', () => {
    expect(contains('D:\\gitAll\\mpd', 'D:\\gitAll\\mpd-front')).toBe(false)
    expect(contains('D:\\gitAll\\mpd', 'D:\\gitAll')).toBe(false)
  })

  it('reads a posix path on any host without the host path api', () => {
    expect(contains('/tmp/scope/repo', '/tmp/scope/repo')).toBe(true)
    expect(contains('/tmp/scope/repo', '/tmp/scope/repo/src/a.ts')).toBe(true)
    expect(contains('/tmp/scope/repo', '/tmp/scope/repo-front')).toBe(false)
    expect(contains('/tmp/scope/repo', '/tmp/scope')).toBe(false)
  })
})

describe('namesRepo', () => {
  it('reads the folder name however the prose spells it', () => {
    expect(namesRepo(['dsh-patrol'], 'DSH Patrol 插件')).toBe(true)
    expect(namesRepo(['dsh-patrol'], '在 dshpatrol 里补一条用例')).toBe(true)
  })

  it('accepts the part of a compound name that identifies it', () => {
    expect(namesRepo(['articleeditor-tmp'], 'articleeditor MCH 组稿同步')).toBe(true)
    expect(namesRepo(['awesome-jev'], 'Jev 决策模式吸收清单')).toBe(true)
    // `tmp` alone identifies nothing, so it is not allowed to stand in for the name.
    expect(namesRepo(['articleeditor-tmp'], 'tmp 目录里先放一下')).toBe(false)
  })

  it('does not find a name that is written nowhere', () => {
    expect(namesRepo(['当前项目'], '继续找静默降级缺口')).toBe(false)
    expect(namesRepo(['manuscript-writer'], '文稿智能工作台 · pi-agent skill')).toBe(false)
  })

  it('makes no claim when the cell proved no directory', () => {
    expect(namesRepo([], '继续观察')).toBe(true)
  })
})

describe('repoNames', () => {
  it('keeps the folder as written and drops names too short to distinguish anything', () => {
    expect(repoNames(['D:\\gitAll\\dsh-patrol'])).toEqual(['dsh-patrol'])
    expect(repoNames(['D:\\gitAll\\dsh-patrol\\', 'D:\\gitAll\\dsh-patrol'])).toEqual(['dsh-patrol'])
    expect(repoNames(['C:\\', 'D:\\a'])).toEqual([])
  })
})

describe('locateRelative', () => {
  let root: string
  let repo: string
  let other: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'scope-relative-'))
    repo = join(root, 'repo')
    other = join(root, 'other')
    mkdirSync(repo)
    mkdirSync(other)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('anchors the token to the root it exists under, and to no other', () => {
    mkdirSync(join(repo, 'scripts'))
    writeFileSync(join(repo, 'scripts', 'scope-audit.ts'), 'x', 'utf8')
    const located = locateRelative('scripts/scope-audit.ts', [repo])
    expect(located?.path).toBe(join(repo, 'scripts'))
    expect(located?.kind).toBe('parent-of-file')
    expect(locateRelative('scripts/scope-audit.ts', [other])).toBeUndefined()
  })

  it('says nothing when there is no root to anchor to', () => {
    expect(locateRelative('scripts/scope-audit.ts', [])).toBeUndefined()
  })
})

describe('readScope', () => {
  let root: string
  let repo: string
  let other: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'scope-audit-'))
    repo = join(root, 'repo')
    other = join(root, 'other')
    mkdirSync(repo)
    mkdirSync(other)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('is aligned when the named directory sits inside the row repo', () => {
    mkdirSync(join(repo, 'src'))
    const reading = readScope(`在 ${join(repo, 'src')} 里补一条用例`, repo)
    expect(reading.verdict).toBe('aligned')
    expect(reading.roots).toEqual([repo])
    expect(reading.outside).toEqual([])
  })

  it('is drift when the named directory exists outside the row repo', () => {
    writeFileSync(join(other, 'run.ps1'), 'exit 0', 'utf8')
    const reading = readScope(`改 ${join(other, 'run.ps1')}`, repo)
    expect(reading.verdict).toBe('drift')
    // A file token is read as its parent directory: that is where the work lands.
    expect(reading.named[0]?.kind).toBe('parent-of-file')
    expect(reading.outside).toEqual([other])
  })

  it('does not count a file that is not there yet — only what exists proves scope', () => {
    const reading = readScope(`新建 ${join(other, 'later.ps1')}`, repo)
    // Nothing proves scope, and the row never writes the repo's own name either: the unnamed tier.
    expect(reading.verdict).toBe('unnamed')
    expect(reading.unreadable).toEqual([join(other, 'later.ps1')])
  })

  it('is silent when the row names no directory but does name its repo', () => {
    const reading = readScope('继续补自检，抽成纯函数，仍然在 repo 内', repo)
    expect(reading.verdict).toBe('silent')
    expect(reading.roots).toEqual([repo])
    expect(reading.mentioned).toBe(true)
  })

  it('is unnamed when the cell points at a directory the row never mentions', () => {
    const reading = readScope('继续找静默降级缺口：写回失败吞异常', repo, '巡检执行方式改造')
    expect(reading.verdict).toBe('unnamed')
    expect(reading.repoNames).toEqual(['repo'])
    expect(reading.mentioned).toBe(false)
  })

  it('reads the title and description for the name, not only 下一步', () => {
    expect(readScope('继续补用例', repo, 'repo 的 scope-audit').verdict).toBe('silent')
  })

  it('never counts a path that is not on disk', () => {
    const missing = join(root, 'nope', 'gone.md')
    const reading = readScope(`在 repo 里见 ${missing} 的第 3 节`, repo)
    expect(reading.verdict).toBe('silent')
    expect(reading.unreadable).toEqual([missing])
  })

  it('is no-root when a directory is named but the cell holds no repo', () => {
    const reading = readScope(`改 ${other} 里的脚本`, '')
    expect(reading.verdict).toBe('no-root')
    expect(reading.roots).toEqual([])
    expect(reading.rootReason).toBe('repo-empty-cell')
    expect(reading.outside).toEqual([other])
  })

  it('reads an annotated cell for what it resolves to, not for how it is written', () => {
    const reading = readScope('看看别的目录', `${repo}（本地检出）`)
    // The Gate calls the cell ambiguous (it hands no single path to a Ticket), but the audit still
    // reads the directory the cell names: that is the candidate work would land in. No path and no
    // repo name in the prose, so the reading is the unnamed tier rather than plain silence.
    expect(reading.rootReason).toBe('repo-path-ambiguous')
    expect(reading.roots).toEqual([repo])
    expect(reading.verdict).toBe('unnamed')
  })

  it('counts a repo-relative path that exists under the row root as evidence', () => {
    mkdirSync(join(repo, '02_项目推进'), { recursive: true })
    writeFileSync(join(repo, '02_项目推进', 'Get-RemoteAccessReadiness.ps1'), 'x', 'utf8')
    const reading = readScope('跑 pwsh -File 02_项目推进/Get-RemoteAccessReadiness.ps1 -ForceFullProbe', repo)
    expect(reading.verdict).toBe('aligned')
    expect(reading.named).toEqual([])
    expect(reading.relative.map((entry) => entry.raw)).toEqual(['02_项目推进/Get-RemoteAccessReadiness.ps1'])
    expect(reading.relative[0]?.kind).toBe('parent-of-file')
    expect(reading.unresolvedRelative).toEqual([])
  })

  it('records a relative path that exists under no root without counting it', () => {
    const reading = readScope('跑 pwsh -File 02_项目推进/missing.ps1', repo, 'repo 的巡检脚本')
    expect(reading.verdict).toBe('silent')
    expect(reading.relative).toEqual([])
    expect(reading.unresolvedRelative).toEqual(['02_项目推进/missing.ps1'])
  })

  it('drops a relative path that escapes the root instead of calling it drift', () => {
    writeFileSync(join(other, 'run.ps1'), 'exit 0', 'utf8')
    const reading = readScope('改 ../../other/run.ps1', repo, 'repo 的脚本')
    expect(reading.verdict).toBe('silent')
    expect(reading.relative).toEqual([])
    expect(reading.outside).toEqual([])
  })

  it('keeps a real absolute drift a drift even when a relative path also exists', () => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'a.ts'), 'x', 'utf8')
    writeFileSync(join(other, 'run.ps1'), 'exit 0', 'utf8')
    const reading = readScope(`改 src/a.ts 与 ${join(other, 'run.ps1')}`, repo)
    expect(reading.verdict).toBe('drift')
    expect(reading.outside).toEqual([other])
    expect(reading.relative.map((entry) => entry.raw)).toEqual(['src/a.ts'])
  })

  it('counts a file at the root itself as drift only when it is elsewhere', () => {
    const file = join(repo, 'notes.md')
    writeFileSync(file, 'x', 'utf8')
    expect(readScope(`更新 ${file}`, repo).verdict).toBe('aligned')
  })
})

describe('report', () => {
  it('keeps the verdicts apart and names both sides of a drift', () => {
    const root = mkdtempSync(join(tmpdir(), 'scope-report-'))
    try {
      const repo = join(root, 'repo')
      const other = join(root, 'other')
      mkdirSync(repo)
      mkdirSync(other)
      writeFileSync(join(repo, 'x'), 'x', 'utf8')
      writeFileSync(join(other, 'y'), 'y', 'utf8')
      const records = [
        { id: 'a', title: 'aligned', nextStep: `改 ${join(repo, 'x')}`, intervalMin: 60, repoPath: repo },
        { id: 'b', title: 'drift', nextStep: `改 ${join(other, 'y')}`, intervalMin: 60, repoPath: repo },
        { id: 'c', title: 'silent', nextStep: '继续观察 repo 的写法', intervalMin: 60, repoPath: repo },
        { id: 'd', title: 'no-root', nextStep: `改 ${other}`, intervalMin: 0, repoPath: '' },
        { id: 'e', title: '巡检执行方式改造', nextStep: '继续找静默降级缺口', intervalMin: 0, repoPath: repo },
      ]
      const readings = auditRecords(records)
      expect(tally(readings)).toEqual({ aligned: 1, drift: 1, 'no-root': 1, unnamed: 1, silent: 1 })
      const report = renderReport('fixture.ndjson', readings, new Set(['a', 'b', 'c']))
      expect(report).toContain('rows 5 · aligned 1 · drift 1 · no-root 1 · unnamed 1 · silent 1')
      expect(report).toContain('due  3 · aligned 1 · drift 1 · no-root 0 · unnamed 0 · silent 1')
      expect(report).toContain('b [due] drift')
      expect(report).toContain(`下一步 names ${other} — outside every root`)
      expect(report).toContain(`e [off] 巡检执行方式改造 → ${repo} · never says repo`)
      expect(report).toContain('silent = no directory on disk')
      expect(report).toContain('unnamed = no directory on disk and the repo name never appears')
      expect(report).toContain('relative = 0 rows name a repo-relative path')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('parses only the flags it documents', () => {
    expect(parseArgs(['--dump', 'x.ndjson', '--due', '--json'])).toEqual({ dump: 'x.ndjson', due: true, json: true, help: false })
    expect(() => parseArgs(['--dump'])).toThrow(/--dump/)
    expect(() => parseArgs(['--wat'])).toThrow(/unknown argument/)
  })
})
