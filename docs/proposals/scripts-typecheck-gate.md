# 提案：把 `scripts\` 纳入类型门禁

> **状态：第 2 步已落地（2026-12-26）**——`tsconfig.json` 的 include 已显式加入
> `scripts/**/*.ts` 与 `scripts/**/*.mts`，13 个 `.ts` / `.d.mts` 文件逐个进 `tsc` 的程序
> （`pnpm typecheck` 实测 0 错），门禁自证与脚本冒烟各有一道测试
> （`tests/scripts-typecheck-gate.spec.ts` / `tests/scripts-smoke.spec.ts`）。
> **第 1 步（`.mjs`）仍未落地**：6 个 `.mjs` 本体还在门禁外，路线见 §5。
> 本文其余部分是当时的量化与判读记录，数字以 §1.1 为准。

## 0. 一句话

`scripts\` 下 19 个文件**没有一个**在 `pnpm typecheck` 的覆盖里；把 `scripts\**\*.ts` 拉进
同一份 tsconfig 量一遍，**只有 3 处错误**，全在同一行，且**一处都不会让脚本崩**——
所以这不是一个「先欠了一屁股债」的仓库，而是一个「门禁缺席但代码恰好干净」的仓库。
修完那 3 处，纳入门禁的即时代价是 **0**。

---

## 1. 现状与量化数字

### 1.1 缺口是怎么形成的

`tsconfig.json` 的 include 只有三项：

```json
"include": ["src/**/*.ts", "tests/**/*.ts", "tsdown.config.ts"]
```

CI（`.github\workflows\verify.yml`）的 typecheck 步骤就是 `pnpm typecheck`，而
`package.json` 里 `"typecheck": "tsc --noEmit"`。两者指同一条命令，因此：

> `scripts\` 下的脚本**无论新增还是改动**，只要不碰 `src\` 与 `tests\`，类型错不会让 CI 变红。

`scripts\` 目录实测 19 个文件：

| 类别 | 个数 | 文件 |
| --- | --- | --- |
| `.ts` | 11 | `drift-fix-plan` / `dump-direction` / `local-json-round` / `parse-decision` / `rewrite-rehearsal` / `same-repo-rehearsal` / `schedule-families` / `scope-audit` / `scope-backfill` / `table-hygiene` / `trigger-delta` |
| `.mjs` | 6 | `policy-audit` / `policy-triage-check` / `release-check` / `repo-cell-audit` / `repo-remote-audit` / `shadow-run` |
| `.d.mts` | 2 | `repo-cell-audit.d.mts` / `repo-remote-audit.d.mts`（`.mjs` 的手写类型声明） |

### 1.2 量化命令与输出原文

**不改仓库任何文件**的做法：在 `$env:TEMP` 写一份临时 tsconfig，`extends` 本仓的
tsconfig，只把 `include` 扩到 `scripts\`，然后 `tsc --noEmit --project` 指向它。

临时配置原文（`$env:TEMP\dsh-patrol-scripts-typecheck.json`）：

```json
{
  "extends": "D:/gitAll/dsh-patrol/tsconfig.json",
  "compilerOptions": {
    "typeRoots": ["D:/gitAll/dsh-patrol/node_modules/@types"]
  },
  "include": [
    "D:/gitAll/dsh-patrol/src/**/*.ts",
    "D:/gitAll/dsh-patrol/tests/**/*.ts",
    "D:/gitAll/dsh-patrol/tsdown.config.ts",
    "D:/gitAll/dsh-patrol/scripts/**/*.ts",
    "D:/gitAll/dsh-patrol/scripts/**/*.mts"
  ]
}
```

> `typeRoots` 必须显式写：配置文件落在 TEMP，`tsc` 从**配置文件所在目录**往上找
> `node_modules\@types`，找不到就会报 `Cannot find type definition file for 'node'`。
> 这一条是「临时配置放在 TEMP」这件事本身带来的，不影响仓库里的结论。

**关于 `npx`**：本机 `nvm4w` 只装了 node，PATH 上没有 `npx`（`Get-Command npx` 失败）。
`npx tsc` 在本仓会解析到 `node_modules\.bin\tsc`（TypeScript **6.0.3**，`package.json`
devDependencies 钉死），因此本轮直接跑仓库本地二进制，与 `npx tsc` 等价：

```
node_modules\.bin\tsc.cmd --noEmit --project "$env:TEMP\dsh-patrol-scripts-typecheck.json"
```

**修复前输出原文**（exit 2）：

```
scripts/trigger-delta.ts(125,9): error TS2532: Object is possibly 'undefined'.
scripts/trigger-delta.ts(125,24): error TS2532: Object is possibly 'undefined'.
scripts/trigger-delta.ts(125,49): error TS2532: Object is possibly 'undefined'.
```

**修复后输出原文**（exit 0，无任何输出行）：

```
=== TEMP CONFIG (src+tests+scripts) ===
exit=0
```

### 1.3 分布

**按文件**：

| 文件 | 错误数 | 是否在现有门禁内 |
| --- | --- | --- |
| `scripts/trigger-delta.ts` | 3 | 否 |
| 其余 9 个 `.ts` + 2 个 `.d.mts` | 0 | 否 |
| `src/**` + `tests/**` + `tsdown.config.ts` | 0 | 是（基线绿） |

**按错误类别**：

| 类别 | 错误码 | 错误数 |
| --- | --- | --- |
| 类型不匹配 | TS2322 / TS2345 / TS2339 | 0 |
| 隐式 any | TS7006 / TS7034 / TS7053 / TS7005 | 0 |
| 模块解析 | TS2307 | 0 |
| 其它（严格模式洁癖） | TS2532（`noUncheckedIndexedAccess`） | **3** |

**总错数 = 3**，分布高度集中：**1 个文件 / 1 行 / 1 种错误码**。

### 1.4 第二层盲区：6 个 `.mjs` 脚本根本不在 `tsc` 的世界里

`allowJs` 默认 `false`，所以**即使把 include 写成 `scripts/**/*`，`.mjs` 也不会被解析**。
实测确认：include 改成 `scripts/**/*` 后，被 pick up 的 `scripts\` 文件仍是 12 个
（10 `.ts` + 2 `.d.mts`），6 个 `.mjs` 一个都没进来。

若要真覆盖 `.mjs`，得再开 `allowJs: true` + `checkJs: true`。实测代价：

```
TOTAL = 186
```

| 文件 | 错误数 |
| --- | --- |
| `scripts/policy-triage-check.mjs` | 95 |
| `scripts/release-check.mjs` | 52 |
| `scripts/policy-audit.mjs` | 29 |
| `scripts/shadow-run.mjs` | 10 |
| `scripts/repo-cell-audit.mjs` | 0 |
| `scripts/repo-remote-audit.mjs` | 0 |

按错误码：TS7006 = 69、TS7053 = 38、TS2322 = 17、TS7005 = 17、TS2339 = 10、TS7034 = 8、
TS2345 = 5、TS7031 = 5、TS2532 = 2、TS2353 = 1。
其中**隐式 any 合计 132 处（69+38+17+8），占 186 的 71%**；剩下 40 处才是真正的类型不匹配。

> 说明：186 是开 `allowJs+checkJs` 后的实测错误数（`policy-triage-check` 95 / `release-check` 52 /
> `policy-audit` 29 / `shadow-run` 10），而 `.ts` 子集纳入门禁的即时代价是 **0**。

> 顺带一个反直觉的事实：`repo-cell-audit.mjs` 与 `repo-remote-audit.mjs` 是 0 错，
> **不是因为它们写得好**，而是因为它们旁边各有一个手写 `.d.mts`——TS 解析 import 时
> 用了声明文件顶替 `.mjs` 本体，本体根本没被检查。那 2 份 `.d.mts` 自己也**零覆盖**
> （没有任何 tests/ 或 CI 引用它们），它们与 `.mjs` 本体的一致性同样无人看守。

### 1.5 另一个量：脚本在 CI 里的执行覆盖率

按文件名统计 `tests\` 与 `.github\workflows\verify.yml` 的引用：

- **CI 直接执行的脚本只有 1 个**：`scripts/release-check.mjs`（`verify.yml:70`）。
- **零测试 / 零 CI 覆盖的脚本有 3 个**：`table-hygiene.ts`、`trigger-delta.ts`、`shadow-run.mjs`。

这 3 个恰好是「最容易积灰的一批」——本轮新加的 `table-hygiene.ts`、本轮出错所在的
`trigger-delta.ts`、以及一个纯 `.mjs` 的 `shadow-run.mjs`。**类型门禁缺席与执行覆盖率
缺席，在这份仓里是同一个洞的两面。**

---

## 2. 判读：真错 vs 严格模式洁癖

那 3 处错误全在 `scripts/trigger-delta.ts:125` 的同一行：

```ts
for (let i = 0; i < a.length; i += 1) {
  if (a[i].value !== b[i].value) changed.push(a[i].field)
}
```

- **真错（会让脚本在边界输入下崩）：0 处**
- **严格模式洁癖：3 处**

**理由**：`a` 与 `b` 都来自 `fingerprintParts()`（`src/mapping.ts:63`），而它内部是
`FINGERPRINT_FIELDS.map(...)`（`src/mapping.ts:84`）的产物——固定 14 个字段、**同一个函数、
同一个数组**，所以 `a.length === b.length` 恒成立，`b[i]` 永远不可能是 `undefined`。
TS 报它，是因为 `noUncheckedIndexedAccess: true` 把 `a[i]` / `b[i]` 标成 `T | undefined`，
而 TS 无法从「两个独立数组」推出「长度相等」。

**但它不是完全无害的**：它属于「今天不会崩、明天可能崩、且崩起来无声」那一档。
若将来 `fingerprintParts()` 改成可变长（例如跳过缺失字段），`b[i]` 就是 `undefined`，
`b[i].value` 会抛 `TypeError`——脚本在边界输入下崩，且崩在一次比较里，不留日志。

> 对照：本轮新加的 `scripts/table-hygiene.ts:114` 用 `byId.get(current.parents[0]!)`
> 绕过了同一类问题。非空断言能消掉报错，但把「万一越界」从**编译期**挪到了**运行期**——
> 门禁看不见它，崩了才看得见。这正是「没有门禁」的真实代价形态。

---

## 3. 三条路径对比

### 路径 A：全量纳入 `scripts\`

**做法**：`tsconfig.json` 的 include 加上 `scripts/**/*.ts` + `scripts/**/*.mts`。

**CI 会不会变红**：**不会**——实测修完那 3 处后，同一份临时配置 exit 0。

**代价**：

1. **即时代价 0，收益 10 个脚本进门禁。**
2. **行为代价**：从今往后 `scripts\` 也要过 `strict` + `noUncheckedIndexedAccess`。
   下一个写脚本的人会撞门——这是好事，但要有预期：本轮新增的 `table-hygiene.ts`
   自己就写了 `!` 来绕。
3. **`.mjs` 进不来**：`allowJs` 默认 false（§1.4）。要真覆盖 6 个 `.mjs`，
   还需开 `allowJs` + `checkJs`，代价是 **186 处错误**，其中 71% 是隐式 any 噪音。
4. **触碰 CI 基线**：`verify.yml` 的 typecheck 步骤就是 `pnpm typecheck`，改 include
   等于改这条步骤的覆盖面。但今天它的结果是 0 错，所以**这一步是加严而不是变红**。

### 路径 B：渐进纳入

**做法**：分档推进。第一档先纳入本轮新增 + 近期改动的脚本，第二档扩到其余，第三档
才考虑 `.mjs`。

**每档的判据**（与本轮用的判据同一条）：

| 档位 | 纳入名单 | 推进条件 |
| --- | --- | --- |
| 第 1 档 | `table-hygiene.ts` / `trigger-delta.ts` / `drift-fix-plan.ts` / `dump-direction.ts` | 用临时配置量该档错误数：**≤ 5 且修法显然 → 先修再纳入**；> 5 → 停在当前档，列出清单交给人 |
| 第 2 档 | 其余 6 个 `.ts` | 同上 |
| 第 3 档 | 6 个 `.mjs` | 逐文件收敛：每个 `.mjs` 单独降到 0 才并入 `allowJs`；**禁止一次性把 186 处一起改** |

**优点**：把「一次性改 186 处」的恐惧，拆成「一次改 3 处」的实际动作。每一档都是
review 得住的 diff。

**缺点**：档与档之间会出现「有的脚本受门禁、有的不受」的不一致期，读代码的人得先查
才知道某个脚本归哪一档。**建议**：在 `AGENTS.md` §4 的命令清单旁标出每档名单
（§4 本轮不在写范围内，属于下一轮的改动）。

### 路径 C：维持现状，补一条「脚本冒烟执行」门禁

**做法**：遍历 `scripts\` 的每个入口跑 `--help` / 无参，断言退出码 ∈ {0, 2}，不做类型检查。

**优点**：抓的是「脚本根本跑不起来」——语法错、import 路径错、入口判断写错
（§7.19 那个 `import.meta.url` 在 Windows 上不匹配的坑就属这一类）。这比类型检查
更贴近「脚本能不能用」。

**局限**（这三条是实测，不是推测）：

1. **抓不到类型错**。本轮那 3 处 TS2532 冒烟跑 100 次都抓不到——它们是「今天不崩」的洁癖。
2. **退出码语义不统一**，门禁需要一张逐脚本的「期望退出码」表，否则门禁自己会变成噪声源：
   `dump-direction.ts` 用 `-h`（`scripts/dump-direction.ts:238`），而 `table-hygiene.ts`
   无参是 exit 2（`scripts/table-hygiene.ts:193` 的用法错）。**门禁的期望值必须逐条写死**，
   不能是「跑通就算」。
3. **它补的是另一个洞**。CI 目前直接执行 `scripts\` 的入口只有 1 个（`release-check.mjs`），
   零覆盖脚本有 3 个。冒烟门禁正好治这 3 个——但它**治不了**类型错。

### 对比小结

| 维度 | A 全量纳入 | B 渐进纳入 | C 冒烟执行 |
| --- | --- | --- | --- |
| 治「类型错」 | ✅ | ✅（分档） | ❌ |
| 治「脚本跑不起来」 | ❌ | ❌ | ✅ |
| 治「零 CI 执行」 | ❌ | ❌ | ✅（但只治点名的几个） |
| 即时成本 | 0（`.ts`）/ 186 处（`.mjs`） | 每档 ≤ 5 处 | 一张期望退出码表 |
| review 难度 | 高（`.mjs` 混进来） | 低 | 低 |
| 引入不一致期 | ❌ | ⚠️ 有 | ⚠️ 有 |

---

## 4. 推荐路径与理由

**推荐：先做路径 A 的 `.ts` 子集（等价于路径 B 的第 1、2 档一次走完），再单独处理
`.mjs`；同时并行做路径 C 的最小版，只点名那 3 个零覆盖脚本。**

### 第 1 步（本轮已完成铺垫）：修 `scripts\` 内的错

把 `scripts\**\*.ts` 拉到门禁下的**前置条件**是它得先过门禁。本轮已修那 3 处
（详见 §5），修后临时配置 exit 0。

**判据**：临时配置 exit 0；`pnpm typecheck` 仍 exit 0。
**回退**：`git checkout scripts/trigger-delta.ts`（单文件、单块 diff）。

### 第 2 步（下一轮）：`tsconfig.json` include 扩到 `scripts\**\*.ts` + `scripts\**\*.mts`

**收益**：10 个 `.ts` 脚本从此进门禁，包括本轮新加的 `table-hygiene.ts`。
**判据**：
- 改完后 `pnpm typecheck` **必须 exit 0**（今天实测就是 0）；
- 若某次新增脚本导致错误 **> 5 处**，则**回退到路径 B 第 1 档**（只纳入
  `table-hygiene.ts` / `trigger-delta.ts` / `drift-fix-plan.ts` / `dump-direction.ts`），
  其余留到下一档；
- 若错误 **≤ 5 处且修法显然**，当次一并修掉再纳入。

**回退方式**：改回 `tsconfig.json` 的 include 一行（单行 diff，可直接 revert）。
本步**不改** `package.json`、`src\`、`tests\`、发布产物——`scripts\` 不在
`package.json` 的 `files` 里，所以门禁加严**不影响打包内容**。

### 第 3 步（可延后）：`.mjs` 的 186 处另开一轮

**不要和第 2 步混在一起做。** 186 处里 132 处是隐式 any（清噪）、40 处才是真类型错；
混成一次 diff，review 的人看不出哪一处是行为变化。

**判据**：逐文件收敛——`policy-triage-check.mjs`（91）→ `release-check.mjs`（46）→
`policy-audit.mjs`（25）→ `shadow-run.mjs`（10），每个降到 0 才把 `allowJs`/`checkJs`
并进 `tsconfig.json`。`repo-cell-audit.mjs` 与 `repo-remote-audit.mjs` 因为旁边已有
`.d.mts`，本体不会被检查——若要真覆盖，得先决定是**删掉 `.d.mts` 让 TS 检查本体**，
还是**保留声明文件并给声明文件本身加测试**（现在这 2 份 `.d.mts` 零覆盖）。
**回退**：不开 `allowJs`（默认就是 false），零风险。

### 第 4 步（与第 2 步并行，不冲突）：路径 C 的最小版

只点名当前零 CI 覆盖的 3 个脚本（`table-hygiene.ts`、`trigger-delta.ts`、
`shadow-run.mjs`），各补一条「跑一次入口，断言退出码 ∈ {0, 2}」的冒烟断言。

**判据**：3 个脚本各能一条命令在 CI 里跑完，且退出码稳定。
**局限**（不要过度承诺）：这抓不到类型错，只抓「跑不起来」。
**回退**：删掉那一条 CI 步骤。

### 为什么不直接选 A 也不直接选 C

- **不直接选 A**：`.mjs` 的 186 处会把一次「加严门槛」的改动，变成一次「大扫除」，
  两件事混在一起，review 与回退都变难。
- **不直接选 C**：本轮发现的问题全是类型错，**C 一处都抓不到**。
- **推荐是 B + C 各做一件**：B 治类型、C 治执行率，两件事互不替代。
  先做 B 的第 2 步（成本 0），C 的第 4 步规模小且独立。

---

## 5. 本轮改了什么（仅 `scripts\` 内）

### `scripts/trigger-delta.ts` —— `compareHashed()` 的 3 处 TS2532

**改前**：

```ts
for (let i = 0; i < a.length; i += 1) {
  if (a[i].value !== b[i].value) changed.push(a[i].field)
}
```

**改后**：

```ts
for (let i = 0; i < a.length; i += 1) {
  const left = a[i]
  if (!left) continue
  const right = b[i]
  // Both sides come from `fingerprintParts()`, so they always have the same length and `right`
  // is never missing. The guard is there for the day that stops being true: a field absent on
  // the `to` side *is* a change (the row lost that material), so it is reported rather than
  // skipped — and never dereferenced while `undefined`.
  if (!right || left.value !== right.value) changed.push(left.field)
}
```

**为什么这么改**：

1. **修的是「会崩」的那个形状**。原式在 `b[i]` 为 `undefined` 时会抛 `TypeError`。
   现在 `right` 先被守卫，再解引用，**不可能再抛**。
2. **不改变今天的任何行为**。`a` 与 `b` 恒等长（§2），故 `!right` 分支今天不可达，
   逐字段比较结果与改前**逐位相同**。
3. **若将来长度不等，方向是「报出」而不是「跳过」**。`to` 侧缺一个字段，
   意味着那行在这一格上**丢了材料**——那是变化，应当报出来。这与本仓
   「宁可多报、不可静默吞掉」的取向一致（对照 `src/core/action-vocabulary.ts`
   的四态统计：缺就是缺，不猜）。
4. **不用 `!` 非空断言**。`table-hygiene.ts:114` 的 `parents[0]!` 那种写法能把报错消掉，
   但把越界从编译期推到运行期；这里选择显式守卫 + 显式语义。

**验证**（本轮实跑）：

- 临时配置（含 `scripts\`）→ `exit=0`，无输出行；
- `pnpm typecheck` → exit 0；
- `pnpm test` → 32 文件 / 456 例全绿；
- `node scripts/release-check.mjs` → **`RESULT: PASS`**（typecheck / test / build 三步 exit 0；
  打包 28 个文件，required 9/9，forbidden 0，version 0.1.0 == CHANGELOG 0.1.0）。

---

## 6. 跨仓影响：兄弟仓 `patrol-scaffold` 的 PowerShell 侧

> 只给判断与依据，**本轮没有改兄弟仓任何文件**。

**判断：有同类缺口，但性质不同。** `patrol-scaffold` 不是「脚本不在门禁里」，
而是「**没有静态分析门禁**」；但它的**行为门禁密度远高于本仓**，覆盖比本仓宽得多。

**依据（只读核查）**：

1. 该仓没有 `package.json` / `tsconfig.json` / `.psd1` / `.psm1` → 纯 PowerShell 仓，
   没有 TS 类型系统可谈。PowerShell 侧对应 `tsc` 的静态工具是 **PSScriptAnalyzer**。
2. 全仓 grep `PSScriptAnalyzer|Invoke-ScriptAnalyzer|ScriptAnalyzer` → **0 命中**。
   即：**没有任何静态分析门禁**。
3. 文件规模（实测）：`scripts\` **22 个 `.ps1`**，`tests\` **33 个 `.ps1`**。
4. CI（`.github\workflows\verify.yml`）有 **22 个 pwsh 步骤**，每个都是真跑一个 `.ps1`
   （20 个 `tests\*.ps1` + 2 个 `scripts\*.ps1`）。
5. 脚本被覆盖的情况（实测，按文件名统计引用）：

   | 覆盖方式 | 数量 | 例子 |
   | --- | --- | --- |
   | CI 直接执行 | 2 | `adapter-contract-test.ps1` / `build-release.ps1` |
   | 被 `tests\*.ps1` 间接调起 | 18 | `patrol-loop.ps1`（被引用 22 次）、`patrol-writeback.ps1`（7）、各 provider adapter、`sync-install.ps1` |
   | **零覆盖** | **2** | `drill-real-table-writeback.ps1`（需真表 + 凭据）、`JevShadowControlledSample.ps1` |

   > 统计口径：CI 侧按**精确路径** `scripts/<文件名>` 匹配，tests 侧按文件名匹配。
   > 早先一版用子串匹配，把 `tests/verify-command-adapter.ps1` 误算成
   > `scripts/command-adapter.ps1` 的直接执行——已按精确口径修正。

**结论与对照**：

| 维度 | `dsh-patrol`（本仓） | `patrol-scaffold`（兄弟仓） |
| --- | --- | --- |
| 静态门禁 | `tsc`，但**不含 `scripts\`** | **无**（无 PSScriptAnalyzer） |
| 行为门禁 | CI 直接执行 `scripts\` 的入口 **1** 个 | CI **22** 步，几乎每步一个 `.ps1` |
| 零覆盖脚本 | **3 / 18**（17%） | **2 / 22**（9%） |

所以：**兄弟仓的「类型门禁缺口」是同一个洞，但它用 22 道 pwsh 行为闸门（行为）替代了
类型检查（静态），覆盖面比本仓的 1 道宽得多。** 本仓更像是「两边都没有」。

**若将来要动兄弟仓，建议顺序**（本轮不执行）：

1. 先加 **PSScriptAnalyzer**（`Invoke-ScriptAnalyzer`，severity 先取 `Error` 再放宽到
   `Warning`）作为一条新 CI 步骤——这是 PowerShell 侧对应 `tsc` 的那把尺子。
2. **注意它自己的机制**：该仓有 `tests/verify-ci-gate-parity.ps1`，CI 跑的每一道闸门
   都必须在 `docs/releasing.md` §1 的发布清单里列出来，两边不同源即判红。
   **新增一条 CI 步骤就必须在 §1 清单加一条**，否则那道 parity 门禁会先判红。
3. 那 2 个零覆盖脚本（`drill-real-table-writeback.ps1` 需要真表 + 凭据）——
   与本仓的 3 个零覆盖脚本同类：要么补一条**离线替身**（像该仓 `verify-bitable-writeback.ps1`
   那样用仓内 mock 顶替真表），要么在清单里**显式豁免并写明理由**。

---

## 7. 残余风险

1. **`.mjs` 仍是盲区（6 个脚本）**。第 3 步未做之前，`policy-audit.mjs` /
   `release-check.mjs` / `policy-triage-check.mjs` / `shadow-run.mjs` 的类型错
   依然不会被任何门禁发现；`repo-cell-audit.mjs` / `repo-remote-audit.mjs`
   因有 `.d.mts` 顶替，连本体都不会被检查。
2. **2 份 `.d.mts` 与 `.mjs` 本体的一致性无人看守**。它们现在零覆盖——声明文件写错了
   （比如少一个字段、类型写宽了），`tests\` 里的调用方照样编译通过，但运行时会拿到错的东西。
3. **冒烟门禁的期望值必须逐条写死**。`scripts\` 各入口的退出码语义不统一
   （`-h` vs 无参 vs `--help`），期望值一旦写成「跑通就算」，门禁就会变成噪声源。
4. **`trigger-delta.ts` 与 `table-hygiene.ts` 仍然零测试覆盖**。本轮修的是类型层，
   没补行为测试——它们的**行为**仍无回归保护（`trigger-delta.ts` 的 `compareHashed`
   恰好是本轮唯一被改的逻辑，而它没有任何测试断言）。
5. **本轮的门禁结论建立在「当前工作区」上**。若另一条 agent 线正在改 `scripts\` 下的其它
   文件（本次未观测到），量化数字需重跑。

---

## 8. 复现本文全部数字的命令

```powershell
# 1) 建临时配置（写到 TEMP，不碰仓库）
$cfg = @"
{
  "extends": "D:/gitAll/dsh-patrol/tsconfig.json",
  "compilerOptions": { "typeRoots": ["D:/gitAll/dsh-patrol/node_modules/@types"] },
  "include": [
    "D:/gitAll/dsh-patrol/src/**/*.ts",
    "D:/gitAll/dsh-patrol/tests/**/*.ts",
    "D:/gitAll/dsh-patrol/tsdown.config.ts",
    "D:/gitAll/dsh-patrol/scripts/**/*.ts",
    "D:/gitAll/dsh-patrol/scripts/**/*.mts"
  ]
}
"@
Set-Content -Path "$env:TEMP\dsh-patrol-scripts-typecheck.json" -Value $cfg -Encoding utf8NoBOM

# 2) 量化
cd D:\gitAll\dsh-patrol
node_modules\.bin\tsc.cmd --noEmit --project "$env:TEMP\dsh-patrol-scripts-typecheck.json"

# 3) .mjs 全量纳入的代价（另建一份配置，开 allowJs + checkJs）
node_modules\.bin\tsc.cmd --noEmit --project "$env:TEMP\dsh-patrol-scripts-all-js.json"
```
