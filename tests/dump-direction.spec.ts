/**
 * The snapshot dump: a pull of the direction table, and the checks that make it trustworthy.
 *
 * Every downstream number (drift rows, observed/ignored, the auto switches) is read off a snapshot,
 * so a snapshot that is stale, truncated or BOM-prefixed does not fail loudly — it just makes every
 * tally quietly wrong. The checks here are the ones that turn "a file exists" into "the file is the
 * table": the row count must agree with the manifest, every row must be a JSON object with a
 * `record_id`, no BOM may sit at the head, and a manifest that says `has_more` must be refused
 * rather than passed off as the whole table.
 */
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  dumpDirection,
  parseArgs,
  pruneSnapshots,
  snapshotStem,
  stampFor,
  verifySnapshot,
  type DumpManifest,
} from '../scripts/dump-direction.ts'

const script = fileURLToPath(new URL('../scripts/dump-direction.ts', import.meta.url))

/** A temp directory for one snapshot. */
function dir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-dump-direction-'))
}

/** Writes a good snapshot (two rows) and returns the two paths. */
function goodSnapshot(overrides: Partial<DumpManifest> = {}, rows = 2): { ndjson: string; manifest: string } {
  const root = dir()
  const ndjson = join(root, 'tbl.ndjson')
  const manifest = join(root, 'tbl.manifest.json')
  const lines: string[] = []
  for (let index = 0; index < rows; index += 1) {
    lines.push(JSON.stringify({ record_id: `rec${index}`, 项目名: `行 ${index}` }))
  }
  writeFileSync(ndjson, `${lines.join('\n')}\n`, 'utf8')
  writeFileSync(manifest, JSON.stringify({
    manifest_version: 'v1',
    base_token: 'Vb6pb5SJ4aWpEpsqPxvcR5Tqnte',
    table_id: 'tbl2XGd8bO10NBY5',
    rev: 5776,
    records_count: rows,
    has_more: false,
    columns: { 项目名: { field_id: 'fldX' } },
    ...overrides,
  }), 'utf8')
  return { ndjson, manifest }
}

describe('the snapshot name', () => {
  it('stamps the local moment into the stem', () => {
    const at = new Date(2026, 11, 17, 20, 45, 0)
    expect(stampFor(at)).toBe('20261217_204500')
    expect(snapshotStem('tbl2XGd8bO10NBY5', at)).toBe('tbl2XGd8bO10NBY5_20261217_204500_live')
  })
})

describe('verifying a snapshot', () => {
  it('reports what the snapshot says about itself', () => {
    const { ndjson, manifest } = goodSnapshot()
    const facts = verifySnapshot(ndjson, manifest)
    expect(facts.records).toBe(2)
    expect(facts.rev).toBe(5776)
    expect(facts.columns).toBe(1)
    expect(facts.bytes).toBeGreaterThan(0)
  })

  it('refuses a snapshot whose rows disagree with the manifest', () => {
    const { ndjson, manifest } = goodSnapshot({ records_count: 5 })
    expect(() => verifySnapshot(ndjson, manifest)).toThrow(/5 records/)
  })

  it('refuses a snapshot that is only a page of the table', () => {
    const { ndjson, manifest } = goodSnapshot({ has_more: true })
    expect(() => verifySnapshot(ndjson, manifest)).toThrow(/has_more/)
  })

  it('refuses a BOM-prefixed file', () => {
    const { ndjson, manifest } = goodSnapshot()
    const body = readFileSync(ndjson)
    writeFileSync(ndjson, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]))
    expect(() => verifySnapshot(ndjson, manifest)).toThrow(/BOM/)
  })

  it('refuses a row that is not JSON, and a row without a record_id', () => {
    const { ndjson, manifest } = goodSnapshot()
    writeFileSync(ndjson, `${JSON.stringify({ record_id: 'rec0' })}\nnot json\n`, 'utf8')
    writeFileSync(manifest, JSON.stringify({ records_count: 2, has_more: false }), 'utf8')
    expect(() => verifySnapshot(ndjson, manifest)).toThrow(/not JSON/)

    writeFileSync(ndjson, `${JSON.stringify({ 项目名: '无 id' })}\n`, 'utf8')
    writeFileSync(manifest, JSON.stringify({ records_count: 1, has_more: false }), 'utf8')
    expect(() => verifySnapshot(ndjson, manifest)).toThrow(/record_id/)
  })

  it('refuses a missing manifest or an empty file', () => {
    const { ndjson } = goodSnapshot()
    expect(() => verifySnapshot(ndjson, join(dir(), 'nope.manifest.json'))).toThrow(/no manifest/)
    const root = dir()
    const empty = join(root, 'empty.ndjson')
    writeFileSync(empty, '')
    writeFileSync(join(root, 'empty.manifest.json'), JSON.stringify({ records_count: 0 }), 'utf8')
    expect(() => verifySnapshot(empty, join(root, 'empty.manifest.json'))).toThrow(/empty/)
  })
})

describe('the pull itself', () => {
  it('asks lark-cli for a full-table ndjson and lands it under the stamped name', async () => {
    const outDir = dir()
    const seen: string[][] = []
    const facts = await dumpDirection({
      outDir,
      now: new Date(2026, 11, 17, 20, 45, 0),
      exec: async (_file, args) => {
        seen.push(args)
        const output = args[args.indexOf('--output') + 1] as string
        writeFileSync(output, `${JSON.stringify({ record_id: 'rec1' })}\n`, 'utf8')
        writeFileSync(output.replace(/\.ndjson$/, '.manifest.json'), JSON.stringify({
          records_count: 1,
          has_more: false,
          rev: 42,
          columns: { 项目名: {} },
        }), 'utf8')
        return { stdout: '' }
      },
    })
    expect(facts.records).toBe(1)
    expect(facts.rev).toBe(42)
    const call = seen[0] ?? []
    expect(call).toContain('+record-list')
    expect(call[call.indexOf('--as') + 1]).toBe('user')
    expect(call[call.indexOf('--limit') + 1]).toBe('2000')
    expect(facts.ndjson).toContain('tbl2XGd8bO10NBY5_20261217_204500_live.ndjson')
  })
})

describe('pruning old snapshots', () => {
  it('keeps the newest ones and removes the rest, manifest included', () => {
    const root = dir()
    const stems = ['a', 'b', 'c']
    stems.forEach((stem, index) => {
      writeFileSync(join(root, `${stem}.ndjson`), 'x', 'utf8')
      writeFileSync(join(root, `${stem}.manifest.json`), '{}', 'utf8')
      // The mtime ranks the snapshots; write them oldest-first with a gap the clock can see.
      const when = new Date(Date.now() - (stems.length - index) * 60_000)
      utimesSync(join(root, `${stem}.ndjson`), when, when)
      utimesSync(join(root, `${stem}.manifest.json`), when, when)
    })
    const removed = pruneSnapshots(root, 1)
    expect(removed).toHaveLength(4)
    expect(existsSync(join(root, 'c.ndjson'))).toBe(true)
    expect(existsSync(join(root, 'c.manifest.json'))).toBe(true)
    expect(existsSync(join(root, 'a.ndjson'))).toBe(false)
    expect(existsSync(join(root, 'b.manifest.json'))).toBe(false)
  })
})

describe('the command line', () => {
  it('rejects an unknown option and a missing value', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown option/)
    expect(() => parseArgs(['--limit'])).toThrow(/needs a value/)
    expect(() => parseArgs(['--as', 'root'])).toThrow(/user or bot/)
  })

  it('prints usage and exits 2 when asked for help', () => {
    const result = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('usage: node scripts/dump-direction.ts')
  })
})
