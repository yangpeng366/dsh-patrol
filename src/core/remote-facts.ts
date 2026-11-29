/**
 * Where the code lives when the disk does not.
 *
 * The repo-existence fact answers "is the directory there". It cannot answer
 * "would this survive a disk failure", and that question was answered the hard
 * way on 2026-11-29: a repository that existed only on one machine's drive was
 * gone, and it had never been given a remote. The directory check kept saying
 * `repo-exists-ok` until the drive went, and then the work was simply gone.
 *
 * So this is a second fact about the same path: does a remote exist, and is
 * the current branch actually pushed to it.
 *
 * It is deliberately **advisory, not a Gate reason**. A repository without a
 * remote is legal - an intranet-only repo, a scratch checkout, a repo that has
 * not earned a publish yet. Refusing rows over it would change what the patrol
 * is allowed to do, which is a decision of its own. This module only reports.
 *
 * The wording is the same everywhere: `remote-ok` is the only state that
 * proves the work is off this disk.
 */
import { execFileSync } from 'node:child_process'

/** What the remote probe could establish. */
export type RemoteState =
  /** A remote is configured and the branch is pushed to it (no unpushed commits). */
  | 'remote-ok'
  /** A remote is configured, but commits on this branch are not on it yet. */
  | 'remote-unpushed'
  /** A git working tree with no remote configured at all. */
  | 'remote-missing'
  /** The path is not inside a git working tree. */
  | 'not-a-git-repo'
  /** The path is not there at all, so git could not even look. */
  | 'path-missing'
  /** A remote exists, but the pushed state could not be established. */
  | 'remote-unknown'
  /** Git itself could not be run. */
  | 'git-unavailable'

/** The fact about a repository's remote. */
export interface RemoteFact {
  state: RemoteState
  /** The remote's name, e.g. `origin`. */
  remote?: string
  /** The remote's URL. */
  url?: string
  /** The checked-out branch. */
  branch?: string
  /** Commits on the branch that the remote does not have. */
  ahead?: number
  /** Commits on the remote that the branch does not have. */
  behind?: number
  /** Why the state is what it is, in one line. */
  detail?: string
}

/** One git invocation. Injected so the tests can decide what git says. */
export type GitRunner = (args: string[], cwd: string) => { ok: boolean; stdout: string; stderr: string }

/** Injectable options. */
export interface RemoteInspectOptions {
  /** How to run git. Defaults to the real `git` in `cwd`. */
  run?: GitRunner
}

/** The default runner: the real git, with the failure folded into the result. */
export const runGit: GitRunner = (args, cwd) => {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: 15000,
      // stderr is captured, not ignored: 'fatal: cannot change to ...' is how a
      // missing path announces itself, and that is not the same as git failing.
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout: String(stdout), stderr: '' }
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string })?.stderr
    return {
      ok: false,
      stdout: '',
      stderr: stderr ? String(stderr) : (error instanceof Error ? error.message : String(error)),
    }
  }
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? ''
}

/**
 * Reads a repository's remote state.
 *
 * The path has to be a git working tree; a directory that is not one reports
 * `not-a-git-repo`, and a tree without a remote reports `remote-missing`.
 *
 * `remote-ok` is only reported when the upstream tracking ref resolves and it
 * is not ahead: "there is a remote" is not the same claim as "the work is on
 * it", and only the second one survives a disk failure.
 */
export function inspectRemote(repoPath: string, options: RemoteInspectOptions = {}): RemoteFact {
  const run = options.run ?? runGit

  if (repoPath.trim() === '') {
    return { state: 'not-a-git-repo', detail: 'no path' }
  }

  const inside = run(['rev-parse', '--is-inside-work-tree'], repoPath)
  if (!inside.ok) {
    const stderr = firstLine(inside.stderr)
    if (/cannot change to|no such file|does not exist/i.test(stderr)) {
      return { state: 'path-missing', detail: 'the path is not there' }
    }
    if (/not a git repository/i.test(stderr)) {
      return { state: 'not-a-git-repo', detail: 'the path is not a git working tree here' }
    }
    return { state: 'git-unavailable', detail: stderr || 'git could not be run' }
  }
  if (firstLine(inside.stdout).toLowerCase() !== 'true') {
    return { state: 'not-a-git-repo', detail: 'git does not see a working tree here' }
  }

  const remotes = run(['remote'], repoPath)
  if (!remotes.ok) {
    return { state: 'git-unavailable', detail: firstLine(remotes.stderr) || 'git remote failed' }
  }
  const remote = firstLine(remotes.stdout)
  if (remote === '') {
    return { state: 'remote-missing', detail: 'no remote is configured - the work lives on this disk only' }
  }

  const url = run(['remote', 'get-url', remote], repoPath)
  const branchResult = run(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath)
  const branch = branchResult.ok ? firstLine(branchResult.stdout) : ''

  const fact: RemoteFact = {
    state: 'remote-unknown',
    remote,
    url: url.ok ? firstLine(url.stdout) : undefined,
    branch: branch === 'HEAD' ? '' : branch,
    detail: 'the remote exists, but the pushed state could not be established',
  }

  const counts = run(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], repoPath)
  if (!counts.ok) {
    return fact
  }
  const [aheadRaw, behindRaw] = firstLine(counts.stdout).split(/\s+/)
  const ahead = Number(aheadRaw)
  const behind = Number(behindRaw)
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
    return fact
  }

  fact.ahead = ahead
  fact.behind = behind
  if (ahead > 0) {
    fact.state = 'remote-unpushed'
    fact.detail = `${ahead} commit(s) on this branch are not on ${remote}`
  } else {
    fact.state = 'remote-ok'
    fact.detail = `pushed to ${remote}`
  }
  return fact
}

/**
 * One line a human can read, for reports and logs.
 *
 * The state name alone does not say *where* it is pushed, and "no remote" is
 * a sentence that needs the consequence to be understood.
 */
export function describeRemote(fact: RemoteFact): string {
  const where = fact.url ? ` (${fact.url})` : ''
  switch (fact.state) {
    case 'remote-ok':
      return `pushed to ${fact.remote ?? 'a remote'}${where}${fact.ahead === 0 ? '' : `, ahead ${fact.ahead}`}`
    case 'remote-unpushed':
      return `${fact.detail ?? 'unpushed commits'}${where}`
    case 'remote-missing':
      return 'no remote configured - the work lives on this disk only'
    case 'not-a-git-repo':
      return 'not a git working tree'
    case 'path-missing':
      return 'the path is not there'
    case 'git-unavailable':
      return `git could not be asked: ${fact.detail ?? 'unknown'}`
    default:
      return fact.detail ?? 'remote state unknown'
  }
}
