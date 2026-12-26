/**
 * `scripts/` 的类型门禁：`.ts` 子集真在门禁里，而且门禁会红。
 *
 * 提案 `docs/proposals/scripts-typecheck-gate.md` 说「`scripts\` 不在类型门禁里」——属实，
 * 但只对一半脚本成立：沿 import 图走，`scripts/` 下已有 8 个 `.ts` 因为被测试 import 而
 * 被动进了 `tsc` 的程序；真正漏网的是那三个**没人 import** 的（`parse-decision.ts`、
 * `table-hygiene.ts`、`trigger-delta.ts`）与两个 `.d.mts` 声明。靠「谁 import 了谁」当门禁，
 * 覆盖面会随测试写法漂移——测试一改，门禁就跟着变。
 *
 * 这里把两件事钉死：
 *   1. `tsconfig.json` 的 `include` **显式**写了 `scripts/` 目录下的 `.ts` 与 `.mts` 两种 glob；
 *   2. 这道门禁**会红**：临时目录里造一个坏样本，同一套配置对它判红；把样本改好，
 *      同一套配置必须回到绿。正反对照都在，防止门禁退化成「恒绿」。
 *
 * 坏样本只落在系统临时目录：仓内不留垃圾，也不怕 CI 被中断时留下半个文件。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')

/** `scripts/` 下被门禁覆盖的 13 个文件（11 个 `.ts` + 2 个 `.d.mts`）。 */
const SCRIPT_FILES = [
  'drift-fix-plan.ts',
  'dump-direction.ts',
  'local-json-round.ts',
  'parse-decision.ts',
  'repo-cell-audit.d.mts',
  'repo-remote-audit.d.mts',
  'rewrite-rehearsal.ts',
  'same-repo-rehearsal.ts',
  'schedule-families.ts',
  'scope-audit.ts',
  'scope-backfill.ts',
  'table-hygiene.ts',
  'trigger-delta.ts',
]

/** 临时目录清单：每个用例结束都清掉，仓内与用户临时目录都不留残骸。 */
const temps: string[] = []

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function runTsc(args: string[]) {
  return spawnSync(process.execPath, [tscBin, ...args], { encoding: 'utf8', cwd: repoRoot, timeout: 120_000 })
}

/** 临时工程：一个样本 + 一份 extends 本仓配置的临时 tsconfig。 */
function makeTempProject(sampleBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-typecheck-gate-'))
  temps.push(dir)
  // NodeNext 下没有 package.json 的目录按 CommonJS 解析，样本里的 `export` 会被判成
  // TS1287（那是模块形态问题，不是类型问题）。补一个 `{"type":"module"}` 让样本与仓内脚本同构。
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
  writeFileSync(join(dir, 'sample.ts'), sampleBody, 'utf8')
  const slash = (value: string) => value.replaceAll('\\', '/')
  writeFileSync(join(dir, 'tsconfig.json'), `${JSON.stringify({
    extends: slash(join(repoRoot, 'tsconfig.json')),
    compilerOptions: { typeRoots: [slash(join(repoRoot, 'node_modules', '@types'))] },
    include: [slash(join(repoRoot, 'scripts', '**', '*.ts')), slash(join(dir, 'sample.ts'))],
  }, null, 2)}\n`, 'utf8')
  return dir
}

describe('scripts/ 在类型门禁里', () => {
  it('tsconfig 的 include 显式写了 scripts 的 .ts 与 .mts', () => {
    const result = runTsc(['--showConfig', '--project', 'tsconfig.json'])
    expect(result.status).toBe(0)
    const config = JSON.parse(result.stdout) as { include?: string[] }
    expect(config.include ?? []).toContain('scripts/**/*.ts')
    expect(config.include ?? []).toContain('scripts/**/*.mts')
  }, 120_000)
  it('13 个 scripts/ 文件都在类型程序里（含此前没人 import 的三个）', () => {
    const result = runTsc(['--noEmit', '--listFiles', '--project', 'tsconfig.json'])
    expect(result.status).toBe(0)
    const files = result.stdout.replaceAll('\\', '/')
    for (const name of SCRIPT_FILES) {
      expect(files, `scripts/${name} is not in the type program`).toContain(`/scripts/${name}`)
    }
  }, 120_000)
})

describe('这道门禁会红', () => {
  it('坏样本判红、好样本回到绿（防「恒绿」的假门禁）', () => {
    const badDir = makeTempProject("export const bad: number = 'not-a-number'\n")
    const bad = runTsc(['--noEmit', '--project', join(badDir, 'tsconfig.json')])
    expect(bad.status).not.toBe(0)
    const badOutput = `${bad.stdout}${bad.stderr}`
    expect(badOutput).toContain('sample.ts')
    expect(badOutput).toContain('TS2322')

    const goodDir = makeTempProject('export const good: number = 42\n')
    const good = runTsc(['--noEmit', '--project', join(goodDir, 'tsconfig.json')])
    expect(good.status).toBe(0)
  }, 120_000)
})
