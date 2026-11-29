/**
 * Types for `scripts/repo-remote-audit.mjs`, so the vitest spec can import the exported functions
 * under `strict` without an implicit-any. The runtime is JavaScript: the guard that matters is the
 * runtime one (the audit refuses to run without the Gate's `inspectRepoPath()`), and typing the
 * modules as optional here keeps the declaration honest about that. The Gate's and the remote
 * module's own types are imported rather than restated, so an audit cannot drift from them.
 */
import type { RepoExistsFact } from '../src/core/repo-facts.ts'
import type { RemoteFact, RemoteState } from '../src/core/remote-facts.ts'

/** One row's remote verdict. */
export interface RemoteAuditRow extends Partial<RemoteFact> {
  recordId: string
  title: string
  /** The repo cell exactly as the table wrote it. */
  cell: string
  state: RemoteState | 'repo-unusable'
  /** Why the row could not be asked at all (only for `repo-unusable`). */
  reason?: string
  detail?: string
  path?: string
}

/** The modules the audit calls. Both are injected so a test can decide what they say. */
export interface RemoteAuditModules {
  inspectRepoPath: (raw: unknown) => RepoExistsFact
  inspectRemote: (path: string) => RemoteFact
}

export function cellText(value: unknown): string
export function newestDump(dir?: string): string | undefined
export function parseDump(text: string): Record<string, unknown>[]
export function remoteOf(row: Record<string, unknown>, modules: RemoteAuditModules): RemoteAuditRow
export function offendersOf(rows: ReadonlyArray<{ state: RemoteAuditRow['state'] }>): RemoteAuditRow[]
