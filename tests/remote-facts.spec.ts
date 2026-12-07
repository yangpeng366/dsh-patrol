/**
 * The remote fact: where the work lives when the disk does not.
 *
 * The unit half injects a git runner, so every state the module can report is
 * asserted without a fixture tree. The runner is keyed by the whole command,
 * because the module asks git two different questions with the same subcommand
 * (`rev-parse --is-inside-work-tree` and `rev-parse --abbrev-ref HEAD`), and a
 * table keyed by the subcommand alone cannot answer both.
 *
 * The last block asks the real git, because "the fact reflects what git says"
 * is part of the claim, and a fake runner cannot prove it.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { describeRemote, inspectRemote, type GitRunner } from '../src/core/remote-facts.ts'

/** A git runner that answers from a table of canned outputs, keyed by the whole command. */
function fakeGit(table: Record<string, { ok?: boolean; stdout?: string; stderr?: string }>): GitRunner {
  return (args) => {
    const entry = table[args.join(' ')] ?? table[args[0] ?? ''] ?? {}
    return { ok: entry.ok !== false, stdout: entry.stdout ?? '', stderr: entry.stderr ?? '' }
  }
}

const IN_A_TREE = { 'rev-parse --is-inside-work-tree': { stdout: 'true\n' } }

describe('inspectRemote: states', () => {
  it('reports a directory that is not a git tree as not-a-git-repo', () => {
    const fact = inspectRemote('D:\\not-a-repo', {
      run: fakeGit({
        'rev-parse --is-inside-work-tree': { ok: false, stderr: 'fatal: not a git repository (or any of the parent directories): .git' },
      }),
    })
    expect(fact.state).toBe('not-a-git-repo')
  })

  it('reports a path that is not there as path-missing, not as a git failure', () => {
    const fact = inspectRemote('D:\\gone', {
      run: fakeGit({
        'rev-parse --is-inside-work-tree': { ok: false, stderr: "fatal: cannot change to 'D:\\gone': No such file or directory" },
      }),
    })
    expect(fact.state).toBe('path-missing')
    expect(fact.detail).toContain('not there')
  })

  it('reports a git tree without a remote as remote-missing', () => {
    const fact = inspectRemote('D:\\repo', { run: fakeGit({ ...IN_A_TREE, remote: { stdout: '\n' } }) })
    expect(fact.state).toBe('remote-missing')
    expect(fact.detail).toContain('this disk only')
  })

  it('reports a pushed branch as remote-ok', () => {
    const fact = inspectRemote('D:\\repo', {
      run: fakeGit({
        ...IN_A_TREE,
        remote: { stdout: 'origin\n' },
        'remote get-url origin': { stdout: 'https://example.test/repo.git\n' },
        'rev-parse --abbrev-ref HEAD': { stdout: 'main\n' },
        'rev-list --left-right --count HEAD...@{upstream}': { stdout: '0\t0\n' },
      }),
    })
    expect(fact).toMatchObject({ state: 'remote-ok', remote: 'origin', ahead: 0, behind: 0 })
    expect(fact.url).toBe('https://example.test/repo.git')
    expect(fact.branch).toBe('main')
  })

  it('reports commits that are not on the remote as remote-unpushed', () => {
    const fact = inspectRemote('D:\\repo', {
      run: fakeGit({
        ...IN_A_TREE,
        remote: { stdout: 'origin\n' },
        'remote get-url origin': { stdout: 'https://example.test/repo.git\n' },
        'rev-parse --abbrev-ref HEAD': { stdout: 'main\n' },
        'rev-list --left-right --count HEAD...@{upstream}': { stdout: '3\t1\n' },
      }),
    })
    expect(fact.state).toBe('remote-unpushed')
    expect(fact.ahead).toBe(3)
    expect(fact.behind).toBe(1)
  })

  it('does not claim "pushed" when the upstream cannot be resolved', () => {
    const fact = inspectRemote('D:\\repo', {
      run: fakeGit({
        ...IN_A_TREE,
        remote: { stdout: 'origin\n' },
        'remote get-url origin': { stdout: 'https://example.test/repo.git\n' },
        'rev-parse --abbrev-ref HEAD': { stdout: 'feature/x\n' },
        'rev-list --left-right --count HEAD...@{upstream}': { ok: false, stderr: "fatal: no such branch 'upstream'" },
      }),
    })
    expect(fact.state).toBe('remote-unknown')
    expect(fact.ahead).toBeUndefined()
  })

  it('reports git itself failing as git-unavailable', () => {
    const fact = inspectRemote('D:\\repo', {
      run: fakeGit({
        'rev-parse --is-inside-work-tree': { ok: false, stderr: 'fatal: unable to access config file' },
      }),
    })
    expect(fact.state).toBe('git-unavailable')
  })

  it('treats an empty path as not a repo instead of asking git', () => {
    const fact = inspectRemote('   ', { run: fakeGit({}) })
    expect(fact.state).toBe('not-a-git-repo')
  })
})

describe('describeRemote', () => {
  it('says where the work is, and says so when there is nowhere else', () => {
    expect(describeRemote({ state: 'remote-ok', remote: 'origin', url: 'git@host:r.git', ahead: 0 })).toContain('pushed to origin')
    expect(describeRemote({ state: 'remote-missing' })).toContain('this disk only')
    expect(describeRemote({ state: 'remote-unpushed', remote: 'origin', detail: '2 commit(s) on this branch are not on origin' })).toContain('not on origin')
  })
})

describe('inspectRemote against a real repository', () => {
  let dir = ''
  // These tests drive a real git repository: `init`, `config`, `commit`, `push`, `fetch` and a
  // branch upstream — a dozen process spawns, each of them a few hundred milliseconds. Vitest's
  // 5s default is not a budget for that on a busy Windows box, and the flake it produced turned
  // the release gate red for reasons that had nothing to do with the code under test.
  const REAL_GIT_TIMEOUT_MS = 30_000
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pi-remote-'))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads a real tree with a remote and a pushed branch as remote-ok', () => {
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.test')
    git('config', 'user.name', 'test')
    git('commit', '--allow-empty', '-m', 'first')
    // A local "remote" is a second directory the branch is pushed into.
    const bare = mkdtempSync(join(tmpdir(), 'pi-remote-bare-'))
    execFileSync('git', ['init', '--bare', '-q', bare], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    git('remote', 'add', 'origin', bare)
    git('push', '-q', 'origin', 'main')
    git('fetch', '-q', 'origin')
    git('branch', '--set-upstream-to=origin/main', 'main')

    const fact = inspectRemote(dir)
    expect(fact.state).toBe('remote-ok')
    expect(fact.remote).toBe('origin')
    expect(fact.ahead).toBe(0)
    rmSync(bare, { recursive: true, force: true })
  }, REAL_GIT_TIMEOUT_MS)

  it('reads a real tree with unpushed commits as remote-unpushed', () => {
    git('commit', '--allow-empty', '-m', 'second')
    const fact = inspectRemote(dir)
    expect(fact.state).toBe('remote-unpushed')
    expect(fact.ahead).toBe(1)
  }, REAL_GIT_TIMEOUT_MS)
})
