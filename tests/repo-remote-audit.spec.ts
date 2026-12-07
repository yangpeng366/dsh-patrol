/**
 * The repo-remote audit: which direction-table repos would survive a disk failure?
 *
 * The unit half injects both modules, so the row-to-state mapping can be
 * asserted without a fixture tree. The CLI half runs the real script over a
 * real temp repository, because the one thing a fake cannot prove is that the
 * script's own argument handling, dump reading and exit code line up with what
 * the docs tell a human to run.
 */
import { spawnSync } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cellText, newestDump, offendersOf, parseDump, remoteOf } from '../scripts/repo-remote-audit.mjs'
import type { RepoExistsReason, RepoKind } from '../src/core/repo-facts.ts'
import type { RemoteState } from '../src/core/remote-facts.ts'

const script = fileURLToPath(new URL('../scripts/repo-remote-audit.mjs', import.meta.url))

/** A stand-in for the two modules the audit calls. */
function fakeModules(repoReason: RepoExistsReason, remoteState: RemoteState) {
  return {
    inspectRepoPath: () => ({
      raw: '',
      exists: repoReason === 'repo-exists-ok',
      kind: (repoReason === 'repo-exists-ok' ? 'directory' : 'missing') as RepoKind,
      normalizedPath: 'D:\\gitAll\\alpha',
      reason: repoReason,
      candidates: [],
    }),
    inspectRemote: () => ({ state: remoteState, remote: 'origin', url: 'git@host:r.git' }),
  }
}

describe('cellText', () => {
  it('reads a cell the way the provider does', () => {
    expect(cellText(null)).toBe('')
    expect(cellText('  D:\\gitAll\\alpha ')).toBe('D:\\gitAll\\alpha')
    expect(cellText([null, 'D:\\gitAll\\alpha'])).toBe('D:\\gitAll\\alpha')
    expect(cellText(['a', 'b'])).toBe('ab')
  })
})

describe('remoteOf', () => {
  it('asks the remote for a row whose repo cell resolves', () => {
    const row = remoteOf({ record_id: 'recA', 项目名: 'alpha', 仓库路径: 'D:\\gitAll\\alpha' }, fakeModules('repo-exists-ok', 'remote-ok'))
    expect(row.state).toBe('remote-ok')
    expect(row.recordId).toBe('recA')
    expect(row.url).toBe('git@host:r.git')
  })

  it('does not ask a remote for a row whose cell does not resolve', () => {
    const row = remoteOf({ record_id: 'recB', 项目名: 'beta', 仓库路径: 'D:\\gitAll\\beta + D:\\gitAll\\gamma' }, fakeModules('repo-path-ambiguous', 'remote-ok'))
    expect(row.state).toBe('repo-unusable')
    expect(row.reason).toBe('repo-path-ambiguous')
  })
})

describe('offendersOf', () => {
  it('lists the rows whose work lives on this disk only', () => {
    const rows = [
      { state: 'remote-ok' as const },      { state: 'remote-missing' as const },      { state: 'remote-unpushed' as const },      { state: 'repo-unusable' as const },      { state: 'remote-unknown' as const },
    ] as const
    expect(offendersOf(rows).map((row) => row.state)).toEqual(['remote-missing', 'remote-unpushed'])
  })
})

describe('the script itself', () => {
  let root = ''
  let repo = ''
  const dumpOf = (rows: Record<string, unknown>[]) => {
    const path = join(root, 'dump.ndjson')
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n'), 'utf8')
    return path
  }

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  // Same as in `remote-facts.spec.ts`: a real repository means a dozen git spawns, which do not
  // fit in vitest's 5s default on a loaded machine.
  const REAL_GIT_TIMEOUT_MS = 30_000

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-remote-audit-'))
    repo = mkdtempSync(join(tmpdir(), 'pi-remote-repo-'))
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.test')
    git('config', 'user.name', 'test')
    git('commit', '--allow-empty', '-m', 'first')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('reports a repo with a remote as pushed', () => {
      const bare = mkdtempSync(join(tmpdir(), 'pi-remote-bare-'))
      execFileSync('git', ['init', '--bare', '-q', bare], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git('remote', 'add', 'origin', bare)
      git('push', '-q', 'origin', 'main')
      git('fetch', '-q', 'origin')
      git('branch', '--set-upstream-to=origin/main', 'main')

      const dump = dumpOf([{ record_id: 'recA', 项目名: 'alpha', 仓库路径: repo }])
      const result = spawnSync(process.execPath, [script, '--file', dump], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('remote-ok')
      rmSync(bare, { recursive: true, force: true })
    }, REAL_GIT_TIMEOUT_MS)

    it('flags a repo without a remote and exits 1 under --strict', () => {
      // A tree that never got a remote at all.
      const lonely = mkdtempSync(join(tmpdir(), 'pi-remote-lonely-'))
      const gitLonely = (...args: string[]) =>
        execFileSync('git', ['-C', lonely, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      gitLonely('init', '-b', 'main')
      gitLonely('config', 'user.email', 'test@example.test')
      gitLonely('config', 'user.name', 'test')
      gitLonely('commit', '--allow-empty', '-m', 'first')

      const dump = dumpOf([{ record_id: 'recB', 项目名: 'lonely', 仓库路径: lonely }])
      const result = spawnSync(process.execPath, [script, '--file', dump, '--strict'], { encoding: 'utf8' })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain('remote-missing')
      rmSync(lonely, { recursive: true, force: true })
    }, REAL_GIT_TIMEOUT_MS)

    it('prints JSON when asked, and refuses a missing dump with exit 2', () => {
      const dump = dumpOf([{ record_id: 'recA', 项目名: 'alpha', 仓库路径: repo }])
      const json = spawnSync(process.execPath, [script, '--file', dump, '--json'], { encoding: 'utf8' })
      expect(json.status).toBe(0)
      expect(JSON.parse(json.stdout).counts['remote-ok']).toBe(1)

      const missing = spawnSync(process.execPath, [script, '--file', join(root, 'nope.ndjson')], { encoding: 'utf8' })
      expect(missing.status).toBe(2)
      expect(missing.stderr).toContain('cannot read')
    })
})

describe('parseDump', () => {
  it('reads one record per line and skips the broken ones', () => {
    const rows = parseDump('{"a":1}\n\nnot json\n{"b":2}\n')
    expect(rows).toEqual([{ a: 1 }, { b: 2 }])
  })
})

describe('newestDump', () => {
  it('has no dump in a directory that does not exist', () => {
    expect(newestDump(join(tmpdir(), 'pi-no-such-dir'))).toBeUndefined()
  })
})
