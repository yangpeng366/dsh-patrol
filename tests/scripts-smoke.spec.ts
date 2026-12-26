/**
 * `scripts/` 起不来得来：四个脚本的退出码写死在这里。
 *
 * 类型门禁只管「类型对不对」，不管「跑不跑得起来」——一个脚本连参数都不认，类型再干净也是
 * 死的。这道门禁把四个脚本的退出码钉死，钉的是**逐条写死的期望值**，不是「退出码 ∈ {0,2}」
 * 这种看着宽松、实际什么都拦不住的断言。
 *
 * 三个 `.ts` 脚本走 `--help`／无参：只读、不联网、不碰凭据。
 * `shadow-run.mjs` 另作处理：它顶层就构造 `BitableSource` 并调 `lark-cli`，真跑它等于
 * 真连真表——这里只做 `node --check` 的语法自检，**不等于**运行验证，文档里也这么写。
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function scriptPath(name: string): string {
  return fileURLToPath(new URL(`../scripts/${name}`, import.meta.url))
}

function run(name: string, args: string[] = []) {
  return spawnSync(process.execPath, [scriptPath(name), ...args], { encoding: 'utf8', cwd: repoRoot, timeout: 120_000 })
}

describe('scripts/ 冒烟：起得来，且退出码是写死的那个', () => {
  it('table-hygiene.ts 无参退 2（用法错误，不是崩溃）', () => {
    const result = run('table-hygiene.ts')
    expect(result.status).toBe(2)
    expect(`${result.stdout}${result.stderr}`).toContain('need --tasks-file or --dump')
  })

  it('trigger-delta.ts --help 退 0 并打出用法', () => {
    const result = run('trigger-delta.ts', ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('trigger-delta.ts')
  })

  it('parse-decision.ts --help 退 0 并打出用法', () => {
    const result = run('parse-decision.ts', ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('parse-decision.ts')
  })

  it('shadow-run.mjs 只做语法自检（node --check）——它真跑会连真表', () => {
    const result = spawnSync(process.execPath, ['--check', scriptPath('shadow-run.mjs')], { encoding: 'utf8', cwd: repoRoot, timeout: 120_000 })
    expect(result.status).toBe(0)
  })
})
