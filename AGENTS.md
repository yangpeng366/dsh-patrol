# AGENTS.md — dsh-patrol 交接说明

## 1. 这是什么

DSH Source 插件：把飞书多维表格的「项目方向」表（也支持本地 JSON）读成任务源——每个到期行变成一个
Trigger，在版本化 Policy 下过闸，通过的开 Ticket 并派发，最后把结果写回同一张表。

## 2. 七条主要思路

1. **单一词表事实源 + 四态统计。** 「动作类型」的九种取值只写在 `src/core/action-vocabulary.ts`；
   全仓只有一个读法 `readActionCell()`，一个单元格四态：`valid`（原样）、`normalized`（仅 trim +
   大小写折叠后救回）、`missing`（无列 / 空单元格）、`invalid`（其余一律非法，记为 `unclear`，
   计入 `invalid_action`，绝不猜）。`countActionCells()` 保证四态之和 = total。
2. **非法值拒写表。** 写回一律走 `writeActionCell()`，不在集合内的值直接抛错；`patrol report
   --action-type auto` 退出码 2 且不写表；Gate 读到非法列值判 `unclear` 并拒绝，**不**退回词表
   （否则打错字会被重新读成 `repo-code`）。
3. **日程三态：显式 0 = 停跑，「未填」是可辨的第三态。** 表的 `巡检占用` 列写明「0=禁用巡检」，
   所以**显式 `0` 仍然是停跑**（`verdict=stopped` / `reason=schedule-stopped`，那一侧一字未动）；
   但「巡检间隔」没人填是第三态 `unset`（`verdict=unset` / `reason=schedule-unset`），不再折成
   停跑。理由只有一句：**人忘了填 ≠ 人明确停跑**——合成一个词，日志里就分不出「该人补一格」
   与「不用动」。三态只写在 `src/core/schedule.ts:19`（`set` / `stopped` / `unset`），两个 reason
   只写在 `src/core/schedule.ts:22`，唯一读法是 `scheduleStateOf()`（`src/core/schedule.ts:49-53`）；
   只有 `set` 能到期（`src/mapping.ts:282`）。停跑与未填各属一族集合
   （`src/core/engine.ts:64` / `src/core/engine.ts:67`），「哪些行停跑」与「哪些行忘了填」从此是
   两条查询。
4. **三条写路径同一闸门。** `patrol report --action-type`（`src/cli.ts`）、`BitableSource.writeBack()`、
   `LocalJsonFileSource.writeBack()` 写「动作类型」列时都过同一个词表读 / 写函数——校验先于任何
   字段变更，不留半写。
5. **证据与理由同源。** `ActionFacts.evidence` 记的是单元格原文，`reason` 引用同一段文字；单元写
   `AUTO` 时日志记 `AUTO` 而不是折叠后的 `auto`，理由与证据永不互相矛盾。
6. **决策可由模型给出，阈值留在代码。** 「谁可以起活」是纯代码的 Gate（白名单、间隔、动作类型都是
   结构化字段，不读 `下一步` 的自然语言）；「这活值不值得做」是模型的 Assessment，只看有界事实、
   从不看授权。`acceptMode` 默认 `observe`，阈值改动只改代码。
7. **异常自检只提不改。** 「动作类型」列一旦过时，判决里看不见——列说了算，词表读数只进
   `alternatives`。`src/core/action-drift.ts` 用同一对读法（列读法 `readActionCell()` vs 词表读数
   `inspectAction({actionType: undefined})`）把每行再读一遍，两读皆合法而 kind 不同即为漂移，逐行写进
   决策日志并点名（`verdict=drift`，集合状态机，与停跑集合同构）。**只提不改列**：本仓任何路径都不回写
   「动作类型」，改列只有一条路——人（或人授权的 agent）显式改那张表。

## 3. 关键文件一览

| 路径 | 作用 |
| --- | --- |
| `src/core/action-vocabulary.ts` | 词表事实源：九个取值、四态读法、写回校验、`verifyActionVocabulary()` 不变量 |
| `src/core/action-facts.ts` | 从「动作类型」列或词表读出 kind + 证据 + 理由；每种 kind 的拒绝码 |
| `src/core/action-drift.ts` | 「动作类型」列与词表读数的分歧：只提不改，方向（放行 / 挡住 / 偏了）与人要改的地方 |
| `src/core/drift-fix.ts` | 漂移该怎么改：两读在争「计划 / 现状 / 占位」哪一件，各自有该动的那一格；效果走 Gate 自己的准入规则量出来；修法随行写进决策日志（`actionFix`） |
| `src/core/policy.ts` | Gate：版本化准入规则（纯代码，不调模型），拒绝理由即 reason |
| `src/core/schedule.ts` | 日程词表事实源：三态（`set` / `stopped` / `unset`）、两个 reason（`schedule-stopped` / `schedule-unset`）、唯一读法 `scheduleStateOf()`；改停跑口径只改这里 |
| `src/core/repo-facts.ts` | 把「仓库路径」单元格探成 `exists / kind / normalizedPath / reason` |
| `src/core/engine.ts` | 一轮：收 Trigger → 过闸 → Assessment → 开票；开票前用当次集合重过闸 |
| `src/core/eval.ts` | Assessment（模型侧）与 `acceptMode`（off / observe / auto） |
| `src/core/decision-log.ts` | 决策的 append-only JSONL 审计（UTF-8 无 BOM） |
| `src/core/writeback-ledger.ts` | 写回幂等账本：append-only JSONL（`DEFAULT_WRITEBACK_LEDGER_PATH` = `.artifacts/writeback-ledger.jsonl`，`PATROL_WRITEBACK_LEDGER` 可覆盖）；`targetKey` 按 kind/baseToken/tableId/itemId 隔离键空间，`entryKey` 再含 roundId/payload；只读成功条目，读时 fail-closed、容忍末行截断，默认由 `runner.ts` 在写回前查、写成功后才记 |
| `src/core/dispatch-ledger.ts` | 派活账本：append-only JSONL（`DEFAULT_DISPATCH_LEDGER_PATH` = `.artifacts/dispatch-ledger.jsonl`，`PATROL_DISPATCH_LEDGER` 可覆盖）；`targetKey` 按 kind/baseToken/tableId/triggerId 隔离（trigger id 内容寻址：行没变不重派、行变了当新活），`entryKey` 再含 roundId/ticketId 只作审计；只记成功派发、读时 fail-closed、容忍末行截断；`runner.ts` 本轮前查、派成功后记，并带那一轮的结果供写回补交；只覆盖自动轮次 |
| `src/mapping.ts` | 行 → Trigger / facts / 指纹；`itemIsDue()`、`itemIsStopped()`、`itemIsUnset()`、`itemScheduleState()` |
| `src/source/provider.ts` | 行契约 `DirectionItem` 与 `SourceProvider`（listItems / writeBack） |
| `src/source/bitable.ts` | 飞书多维表格源（经 `lark-cli`），含「动作类型」列的读与写 |
| `src/source/local-json.ts` | 本地 JSON 源（可写变体 `LocalJsonFileSource`） |
| `src/cli.ts` | `patrol` 命令行：`rows` / `row` / `report` |
| `src/index.ts` | 插件入口与 `Config`（zod） |
| `src/runner.ts` | 一轮编排：读行 → due / stopped 分流 → 派发 → 写回；两本账共用 `scope` 目标身份（由 `writebackScope` 改名） |
| `src/dispatch.ts` | Dispatcher：`log` / `codex` / `dsh` |
| `schemas/item.schema.json` | item 契约（只作说明，刻意不写 enum） |
| `scripts/release-check.mjs` | 发布自检：三道门 + 打包内容 + 解包 CLI 自检 + 版本一致 |
| `scripts/policy-audit.mjs` | 读回决策日志，给出 counts / wouldAccept / stopped / drift；漂移行直接印出该改哪一格 |
| `scripts/local-json-round.ts` | 在 local-json 源上真跑一轮 Policy，算仓库事实占 `ignored` 的比例（`--any-repo` 只量事实层）；并按行列出动作层拒绝行，逐行标出 `动作类型` 是否已写过（`cellIsGap`） |
| `scripts/drift-fix-plan.ts` | 漂移修法演练：逐行给「改哪一格、改完会怎样」，并在内存里把每种改法各跑一轮，量出 observed / ignored 的变化；`--sheet` 另出交接单（每行一条现成命令，按危害排序）；`--review` 出复核单（切 auto 会起活的那几行 + 一格待人填的结论）；只读，不写表 |
| `scripts/same-repo-rehearsal.ts` | 同仓单线程演练：走 Engine 真实路径（`runRound()` → `Policy.gate()` → `Assessor.assess()` → `openTicket()`），五个场景证明「一个仓一条 open Ticket」；全 PASS 退出码 0，任一场景的 check 失败退出码 1；CI 里在 `release check` 之后独立成一步 |
| `scripts/schedule-families.ts` | 日程三态在 `scripts/` 层的转手层：停跑族 / 未填族分列，脚本不再各写一遍 `interval <= 0` 的旧折叠 |
| `scripts/policy-triage-check.mjs` | 用同一份模块重算方向表，与 `docs/policy-v4-triage.md` 逐项核对 |
| `scripts/dump-direction.ts` | 拉真表出快照：`.artifacts/direction/<表>_<YYYYMMDD_HHMMSS>_live.ndjson` + manifest；落完就验（行数对账 / 每行合法 JSON 且带 record_id / 无 BOM / `has_more` 为 false），失败即退出码 1；只读 |
| `scripts/table-hygiene.ts` | 表体体检（只读）：哪些行没有内容（没填 / 只剩 `unclear` 占位）、哪些行指着自己（文本层 / 父记录链接层）、父记录悬空与成环；`--dump`（不带路径 = 最新一份快照）/ `--log` / `--json`；只提不删，不写表 |
| `docs/policy-v4-triage.md` | v4 口径、68 条逐条定性、实测数字与残余风险 |
| `docs/direction-snapshot.md` | 快照这件事：怎么拉、验哪五道闸、新旧两份快照的实测对照（84 → 110 行）与坑 |
| `docs/schedule-semantics-20261219.md` | 日程三态口径：显式 `0` = 停跑、「未填」= 第三态；新旧 reason 对照、今日表上的 20 / 69 / 21 实测 |
| `docs/decision-reasons.md` | 判决口径事实源：每个 `verdict` / `reason` 取值的触发条件、出处 file:line、人该怎么读、会不会改列 |
| `docs/dispatch-ledger.md` | 派活账本口径与边界：键的粒度（为何是 trigger id）、落盘格式与失败语义、路径、为什么写回改为从账本补交、已知缺口 |
| `docs/table-hygiene-20261219.md` | 今日表体体检报告（3 个全空行 / 1 个自指行）与随附的复核单、交接单使用说明 |
| `docs/proposals/scripts-typecheck-gate.md` | 提案：`scripts\` 纳入类型门禁的三条路径与代价（**仍是提案，未落地**） |
| `tests/` | 36 个文件 / 513 例，钉住闸门、词表、指纹、日志、审计、快照校验 |

## 4. 常用命令

Node ≥ 22.19（`node src/cli.ts` 直接跑 TypeScript 源码）。以下命令均在本仓实测通过：

```bash
pnpm typecheck          # tsc --noEmit
pnpm test               # vitest run（36 files / 513 tests）
pnpm build              # tsdown → lib/index.js + lib/cli.js
node scripts/release-check.mjs   # 0=PASS，1=某项检查失败，2=用法错；另有 --skip-steps / --keep-temp
node scripts/same-repo-rehearsal.ts   # 同仓单线程演练：5 场景全 PASS 退出码 0，任一失败退出码 1
```

同仓单线程演练在 CI 里的位置：`.github/workflows/verify.yml` 的 `same-repo rehearsal` 步，**排在
`release check` 之后**（那一道门内含 `pnpm build`，构建产物在那一步产出，故演练落在其后）；
期望输出末行是 `scenarios=5 passed=5 failed=0`，退出码 0；任一场景的 check 失败 → 退出码 1 →
该 step 变红（步上用 `shell: bash`，`pipefail` 保证 `tee` 不吞掉退出码）。演练只走 Engine 真实路径，
不联网、不碰多维表格、不派发、不写表。

CLI（先跑 `--help` 看用法；`--source` / `--tasks-file` 亦可写作 `PATROL_SOURCE` / `PATROL_TASKS_FILE`）：

```bash
node src/cli.ts --help
node src/cli.ts rows --source local-json --tasks-file <path>
node src/cli.ts row <id> --source local-json --tasks-file <path>
node src/cli.ts report <id> --stage "已实现" --next "补 CLI 测试" --achievement "做了什么，证据是什么" --source local-json --tasks-file <path>
```

`report` 默认给「外部成就」追加一块带时间的记录，`--replace` 才覆盖；`--achievement -` 从标准输入读；
`--action-type` 只接受九个规范取值（大小写与首尾空白会归一化，其它值直接报错、不写表）；
停跑 / 未填的行默认拒写（退出码 2），确需人工写回加 `--force`（§6）。

表体体检（只读，不写表；`--dump` 不带路径 = `.artifacts/direction/` 下最新一份快照）：

```bash
node scripts/table-hygiene.ts --dump            # 没填的行 / 只剩占位的行 / 自指行 / 父记录悬空与成环
node scripts/table-hygiene.ts --dump --log .artifacts/patrol-decisions-20261219.jsonl --json
node scripts/table-hygiene.ts --tasks-file <path> --json   # 也可读本地 JSON 源
```

看一行落在日程三态的哪一态：

```bash
node src/cli.ts row <id> --source local-json --tasks-file <path>   # 三态三句话：180 分钟 / 停跑（显式 0）/ 未填（无巡检间隔）
```

三态在决策日志里的落点分属两族：`verdict=stopped` / `reason=schedule-stopped`（显式 `0`）与
`verdict=unset` / `reason=schedule-unset`（未填），集合标记各是 `triggerId=stopped-set` /
`unset-set`。**注意**：审计脚本对未填族的回放是后补的——基线（`03ea1b7`）的
`scripts/policy-audit.mjs:20` 的 `VERDICT_ORDER` 里没有 `unset`，那时「哪些行忘了填」只能从
**生产路径**写的日志里按 `reason=schedule-unset` 查；并行改动已把 `unset` 族接上（工作树中），
但引擎侧的空集合标记还欠着（§7.12 那条不对称）——见 §7.21。

> `scripts\` **不在 `tsconfig.json` 的 include 里**（`tsconfig.json:16` 只有 `src/**/*.ts`、
> `tests/**/*.ts`、`tsdown.config.ts`），**但 tsc 顺着 import 走，所以分两类**：**有**类型门禁的
> 是被 `tests/` 直接或间接 import 的脚本（`local-json-round.ts` / `drift-fix-plan.ts` /
> `schedule-families.ts` / `dump-direction.ts` / `rewrite-rehearsal.ts` / `same-repo-rehearsal.ts` /
> `scope-audit.ts` / `scope-backfill.ts`）；**没有**类型门禁的是只被当命令行跑、没有任何测试
> import 的脚本（`table-hygiene.ts` / `trigger-delta.ts` / `parse-decision.ts`）与全部 `.mjs`
> （`allowJs` 默认 false）。改完没有门禁的脚本只能靠「跑一次」验证。提案见
> [`docs/proposals/scripts-typecheck-gate.md`](docs/proposals/scripts-typecheck-gate.md)。

## 5. 改动规矩

1. **不要引入第二份词表。** 新增动作取值只改 `src/core/action-vocabulary.ts`，并同步
   `src/core/action-facts.ts` 的 `REFUSALS` 映射（穷举类型，漏一处编译不过）。
   `schemas/item.schema.json` 刻意不写 enum，免得它变成第二份词表。
2. **非法值一律 fail-closed。** 读不到、猜不出、事实缺失 → 拒绝（`unclear` / `*-unknown`），
   不要猜成 `repo-code` 之类。
3. **UTF-8 无 BOM。** 源文件、决策日志、写入表的文本都不带 BOM。
4. **提交前必跑** `pnpm typecheck` + `pnpm test` + `node scripts/release-check.mjs`，三者全绿才算完。
5. **不要 `git commit` / `git push`。** 改动留在工作区，交由人来提交。
6. **记住 `scripts\` 的类型门禁按 import 图走，不按目录。** `tsconfig.json:16` 的 include 只有
   `src/**/*.ts`、`tests/**/*.ts`、`tsdown.config.ts`——`scripts\` 不在列表里，**但 tsc 顺着
   import 走**：被 `tests/` 直接或间接 import 的脚本**有**门禁（如 `scripts/local-json-round.ts`
   ← `tests/local-json-round.spec.ts:32`），只被当命令行跑、没人 import 的**没有**
   （`table-hygiene.ts` / `trigger-delta.ts` / `parse-decision.ts`，以及全部 `.mjs`）。所以
   「`scripts\` 没有类型门禁」这句话只对**新写的、没人 import 的脚本**成立：改完这类脚本
   至少要**跑一次**（并看退出码），别把「没报错」当成「类型没问题」。怎么把 `scripts\` 整目录
   纳入门禁是**提案**（尚未落地）：见
   [`docs/proposals/scripts-typecheck-gate.md`](docs/proposals/scripts-typecheck-gate.md)。

## 6. 接口速查

**item 契约**（`schemas/item.schema.json`）：必填 `id` / `title` / `priority`（`P0`｜`P1`｜`P2`）/
`intervalMin`（≥ 0）；其余 `repoPath` / `description` / `nextStep` / `threadId` / `fake` / `lastRun` /
`currentStage` / `achievement` / `actionType`。运行时 `DirectionItem`（`src/source/provider.ts`）是它的
超集，另带多维表格自己的列（`authorization` / `collaboration` / `approval` / `userNote` /
`contribution` / `pendingAction` / `category`）。

**动作类型九种规范取值**（`src/core/action-vocabulary.ts`）：
`repo-code` · `repo-test` · `repo-doc` · `field-ops` · `release` · `secret` · `config` · `decision` · `unclear`

**CLI 退出码**（`src/cli.ts`）：

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 2 | 参数、配置或行不存在：未知命令、缺值、未知数据源 / 身份、未知动作类型、找不到该 id、未给命令；`report` 写停跑 / 未填行且未加 `--force` |
| 1 | 运行期失败（非用法类的异常） |

**`patrol report` 的日程闸门**（`src/cli.ts`）：取到 row 后、组 `fields` / 写任何字段之前先过
`itemScheduleState()`（`src/mapping.ts:240-242`）——`set` 照常写；`stopped`（显式 0）与 `unset`（未填）
退出码 2、不写表，错误消息带出三态与 `schedule-stopped` / `schedule-unset`（词表事实源
`src/core/schedule.ts:22` / `:31`，不自造词）。确需人工写回那两态的行时加 `--force` 跳过检查。
校验先于任何字段变更，不留半写（§2 第 4 条）。

**CI 门禁清单**（`.github/workflows/verify.yml`，2×2 matrix：node 22/24 × ubuntu-latest/windows-latest；顺序即依赖，后一步依赖前一步的产物）：

| 步 | 命令 | 通过标志 |
| --- | --- | --- |
| `typecheck` | `pnpm typecheck` | 退出码 0（`tsc --noEmit` 零错） |
| `test` | `pnpm exec vitest run --reporter=default --reporter=junit --outputFile.junit=vitest-junit.xml` | 36 文件 / 513 例全过；同一轮顺带落下 `vitest-junit.xml` |
| `decision prompt + parser` | `pnpm exec vitest run tests/parse-decision.spec.ts` | 退出码 0 |
| `release check` | `node scripts/release-check.mjs` | 打印 `RESULT: PASS`（含 tarball 条目数 / 字节数 / sha256） |
| `same-repo rehearsal` | `node scripts/same-repo-rehearsal.ts` | `scenarios=5 passed=5 failed=0`，退出码 0 |
| `upload failure artifacts` | `if: failure()` 时上传 `vitest-junit.xml` + `same-repo-rehearsal.log` | 只在已红时跑，**不参与判定** |

两处容易看错的地方：**`test` 步不是 `pnpm test`**（pnpm 11 把 `--` 原样传给脚本，flag 到不了
vitest；要带 reporter 只能直接调 `pnpm exec vitest run`，见 §7.23）；**`same-repo rehearsal` 排在
`release check` 之后**，不是随手加的一步。

## 7. 实践与调试（实测）

下面二十九条都是踩过之后才知道的：症状 → 原因 → 对策。只写实测如此的部分，能给的命令都给了。

### 7.1 动作类型有三条写路径，漏一条闸门就形同虚设

- 症状：CLI 拒绝 `--action-type auto`（exit 2），本地 JSON 源却照写进去，下一轮读成 `invalid`。
- 原因：写「动作类型」的路径有三条——`patrol report --action-type`（`src/cli.ts`）、`BitableSource.writeBack()`（`src/source/bitable.ts`）、`LocalJsonFileSource.writeBack()`（`src/source/local-json.ts`）；只在一条上校验，另两条就是后门。
- 对策：三条都调 `writeActionCell()`（`src/core/action-vocabulary.ts`），校验先于任何字段变更；新增写路径必须挂同一个闸门，不要复制校验。

### 7.2 列豁免只认标签不认内容，非法值会穿合法 kind 的衣服

- 症状：手工构造 `{ kind: 'repo-code', source: 'column', field: '动作类型', evidence: 'auto' }` 能过闸。
- 原因：结构化列没有词表命中（`matched` 为空），闸门为它开了豁免；若只看 `source` / `field` 两个标签，豁免就成了免检章。
- 对策：豁免必须自证——`normalizeActionKind(fact.evidence) === fact.kind`（`src/core/policy.ts` 的 `refuseAction()`）；证据读不成同一个 kind 就按 `action-unclear` 拒绝。

### 7.3 容错边界很窄：只 trim + 大小写折叠

- 症状：`repo_code`、`repo code`、全角连字符的写法一律 `invalid` 并被拒；被 NBSP 包着的值却能救回。
- 原因：`readActionCell()` 只做 `trim()` + `toLowerCase()`，fail-closed 是有意的：放宽一步，打错的字就会被重新读成 `repo-code`。
- 对策：不要「顺手」加别名表或分隔符归一；要支持新写法，先分清它是词表新值还是 typo。

### 7.4 evidence 必须记原文

- 症状：单元格写 `AUTO`，日志里记 `auto`，`reason` 与 `evidence` 自相矛盾。
- 原因：`evidence` 若取折叠后的 `value`，证据就不再是「表里写了什么」。
- 对策：`evidence` 取 `cell.raw.trim()`（`inspectAction()`，`src/core/action-facts.ts`），只有 kind 用折叠值；被归一化过的列值在 `reason` 里另写「已归一化为 X」。

### 7.5 词表加第 10 种，LEXICON 不会提醒

- 症状：`ACTION_KINDS` 加了新值，编译通过，却没有任何一行能被推断成它。
- 原因：`LEXICON` 的类型是 `Exclude<ActionKind, 'unclear'>`，新值不写进词表也满足类型；没有词、没有优先级，它就永远不出现在结果里。
- 对策：靠导出的 `LEXICON_KINDS` 与 `tests/action-vocabulary.spec.ts` 的断言守住（须与 `ACTION_KINDS` 去掉 `unclear` 后逐项相等）；改词表同时补 `action-facts.ts` 的 `REFUSALS`。

### 7.6 发布物会与代码脱节

- 症状：CI 绿，`node scripts/release-check.mjs` 红。
- 原因：改了计数口径（四态 / `invalid_action` / `source-column`）却没同步 `docs/policy-v4-triage.md` 的 `triage-action` 块；`scripts/policy-triage-check.mjs` 用同一份模块重算后逐项比对。
- 对策：改口径必同步 doc 块，提交前跑 `node scripts/policy-triage-check.mjs --doc docs/policy-v4-triage.md`。

### 7.7 打包内容由 package.json 的 files 决定

- 症状：本地能跑，装了插件的人报缺文件（曾漏过 `prompts/`）。
- 原因：`files` 只列了 `lib` / `cordis.patch.yml` / `README.md` / `CHANGELOG.md` / `docs` / `skills` / `prompts`；新增运行时文件没加进去，就不会进 tarball。
- 对策：新增运行时文件同时改 `package.json` 的 `files` 与 `scripts/release-check.mjs` 的 `REQUIRED_ENTRIES`（现为 9 项，含 `package/prompts/decide-next-action.md`）。

### 7.8 跨平台换行：先归一再哈希 / 计字节

- 症状：CI 把「没人动过的文件」判成改动，哈希对不上。
- 原因：本机 `git config core.autocrlf` 为 `true`，同一文件 Windows 出 CRLF、Linux 出 LF；凡是把文件内容哈希或计字节的产物（如索引）直接算，就会得到两个值。
- 对策：读入后先 `replace(/\r\n?/g, '\n')` 归一，再算哈希或字节数；不要把行尾当成内容的一部分。

### 7.9 每轮 66 行 stopped 噪声把日志撑爆

- 症状：每轮把 66 条停跑行逐行写成 `stopped`，决策日志被撑爆；原因：停跑被当成每轮重复的判决，不是一个集合的状态；对策：改成集合状态机（`src/core/engine.ts:460` 的 `recordScheduleSet()`，日程拆成三态后停跑族与未填族共用它）——首轮 `snapshot` 全量，变更才写 `added` / `removed`，无变化满 `stoppedHeartbeatMs`（默认 12 小时）写一条 `heartbeat`。

### 7.10 进程重启后审计仍列着早已恢复的停跑行

- 症状：行已恢复运行，`policy-audit` 的 `stopped` 列表还挂着它；原因：重启时停跑集合为空就不写 `snapshot`，回放没有新一轮可清场，旧行永远留着；对策：空集合也写一条集合级 `snapshot` 标记（`triggerId=stopped-set`、`stoppedCount=0`），审计靠它换 round 清空集合，且该标记不计作停跑行。

### 7.11 重启把 stoppedSince 推后、停跑时长被低估

- 症状：重启后同一行 `停跑自` 变晚、停跑时长被算短；原因：`stoppedSince` 记本进程首见时刻，真实停跑不晚于它，故字段是上界、由此算的时长是下界，重启把它重基到较晚的快照时刻；对策：`scripts/policy-audit.mjs` 在同一份日志内对同一行保留更早的值（`earliestSince` 跨 snapshot 轮保留，只有 `removed` / `added` 才重置），不要拿清场后已丢失的 `stoppedRows` 去比。

### 7.12 决策日志有三族集合标记，计数时别混

- 症状：加了漂移自检后，既有的日志断言集体多出一条记录（`records` 长度 +1），而代码一行没动那条路。
- 原因：引擎每进程首轮除停跑集的 `triggerId=stopped-set` 标记外，还写漂移集的 `triggerId=drift-set`
  标记；日程拆成三态后又多了未填族的 `triggerId=unset-set` 标记（`src/core/engine.ts:67`）。
  三族标记都不是「一行」，各属一族，且**停跑族与漂移族**在空集合时也写 count=0 的 snapshot
  （重启后审计要靠它清场，同 §7.10）。
- 对策：断言行级记录时按族过滤（`triggerId !== 'stopped-set' && triggerId !== 'unset-set' &&
  triggerId !== 'drift-set'`），集合级断言另按 `triggerId === '<set>'` 取；只数一族时，勿拿文件
  总行数当该族的行数。
- **一条不对称**（`src/core/engine.ts:489`）：空集合时**只有停跑族**仍写集合标记，未填族不写
  ——因为基线的审计不回放未填族（`scripts/policy-audit.mjs` 的 `VERDICT_ORDER` 里没有 `unset`），
  空标记是没人读的行。**审计一旦加上未填族，必须同时补上空集合标记**，否则重启后旧的未填行
  会一直挂着；审计侧的未填族回放已由并行改动接上（工作树中），引擎侧的空标记仍待补。

### 7.13 列值与词表读数不一致时，Gate 仍以列为准

- 症状：某行 `动作类型` 写 `repo-code`，而「下一步」第一句就是「现场导入…」——行被当仓内代码活放行，
  判决里却只有一句「列写死为 repo-code」，看不出列已过时。
- 原因：`inspectAction()` 让列说了算，词表读数只进 `alternatives`（可审计，但不参与判决）；这是有意的
  （列是人写的，词表只是散文的读法），代价是过时列不可见。
- 对策：`src/core/action-drift.ts` 把两读并排读一遍，分歧写进决策日志（`verdict=drift`）。**别拿它改
  判决**：漂移只报不改列，改列只有人（或人授权的 agent）显式改那张表。


### 7.14 真仓测试撞 5 秒默认超时，把发布闸门随机刷红

- 症状：`pnpm test` 偶发 1 例失败（`remote-facts` / `repo-remote-audit`），报
  `Test timed out in 5000ms`；同一提交连跑数次又全绿，`node scripts/release-check.mjs` 随机 FAIL。
- 原因：那几例在临时目录里跑**真 git**（`init` → `config` → `commit` → `push` → `fetch` →
  设 upstream，十几次进程启动），vitest 默认每例 5 秒；机器一忙就超。失败与被测代码无关。
- 对策：给真仓用例显式预算（本仓取 30 秒，`REAL_GIT_TIMEOUT_MS`），别去调全局 `testTimeout`——
  那是把别的用例的失败也一起拖长。判据：报错是 timeout 而非 assertion，说明是预算问题，不是逻辑问题。

### 7.15 漂移点了名，却答不出「改哪一格」

- 症状：日志里点名了 20 行漂移，人去改表时还是不知道该动「动作类型」列还是动「下一步」——
  两种改法都能消掉分歧，判决却可能相反（改列可能把一行从能跑变成被拒，改下一步可能什么也不变）；
- 原因：漂移自检只答「两读不一致」，没答「两读在争什么」——列说的是「这活是什么」，词表读的是
  「行自己说了什么」，两者答的不是同一个问题，分歧不必然是某一边的错；
- 对策：`src/core/drift-fix.ts` 把分歧分成三类——`plan`（词表读的是「下一步」，争的是这一步的措辞
  vs 行的性质）、`state`（词表读的是「用户批注 / 审批状态 / 授权边界」，争的是行现在卡在哪 vs 行的
  性质）、`placeholder`（列写的是 `unclear`，那是占位不是判断）；每类给出该动的那一格与另一条路，
  效果由 Gate 自己的准入规则（`refuseActionFact()`）量出来，不是推的。
  **推荐是「改列」的场合居多，但有一条硬规矩**：推荐若是「人改写下一步」，其效果不可测，
  一律记「?」，不许借另一条路的数字充数（`scripts/drift-fix-plan.ts` 逐行都这么写）。
  另有一条实测坑：**动作层说会放行 ≠ 轮次会跑**——实测 5 行在动作层转为准入，轮次只多 observed 3 行，
  差的 2 行被更前面的层挡住（`read-only-direction` / `schedule-stopped`）。

### 7.16 漂移集合的每行内容会变，只记「进出」会留下过时的答案

- 症状：日志点名了 20 行漂移，但那一行的「改哪一格」是首轮算的；几轮之后行的「下一步」被改写，
  词表读数与推荐改法都变了，日志却还是首轮那份——照日志改表，改的是一个早就换掉的答案；
- 原因：漂移集合状态机只记进出（`snapshot` / `added` / `removed`）。行留在集合里而内容变了，
  引擎什么都不写；集合指纹会动（它算的是分歧本身），但**指纹动了不等于逐行内容被刷新**；
- 对策：每行再记一份内容摘要（分歧 + 推荐改法），行留在集合里而摘要变了就写一条 `updated`；
  审计回放时 `updated` 与 `added` 同义（取最新那行）。摘要**不含** `why` 文本——改个说法不是改答案，
  摘要跟着动会让集合看起来一直在变。
- 另有一条：修法随行入日志（`actionFix`），因为日志是给人看的，而人手上未必有那张表；算修法的
  是手里有行各格的那一方（`src/runner.ts`），故日志不必回表就能回答「这行该改哪儿」。

### 7.17 交接单要按危害排序，也只能印命令

- 症状：日志点名了 20 行漂移、审计也说了「改哪一格」，但人还得自己把 `patrol report --action-type`
  拼出来；二十行一起看，先改哪一行没有依据；
- 原因：漂移日志按行身份排（稳定），不是按危害排；而「危害」要两样东西才判得出——分歧的方向
  （列放行还是列挡住）与行的日程（在跑还是停跑）；
- 对策：`src/core/drift-fix.ts` 的 `driftRisk()` 按这两样分五档（`looser-running` /
  `tighter-running` / `looser-stopped` / `tighter-stopped` / `harmless`），日志行带 `actionRisk`，
  审计按此排序，交接单按此分组。**只有改列有命令**：`patrol report --action-type` 是唯一带词表闸门
  的写路径；改「下一步」是人改表的文本，没有命令可代劳，故那几行只给「该改哪一格 + 原文 + 另一条路」。
- 另一条实测坑：**危险档未必有行**。2026-12-15 实测，20 行里「列放行且在跑」的是 0 行——唯一一行
  「列放行」的行停跑，属潜伏。故分级不是摆设：哪天它恢复巡检，它就是第一条。

### 7.18 复核单只能问「该起活吗」，算法不能替人答

- 症状：方向表问的最后一个度量是「切 auto 后开关数与人工复核一致率」——开关数量出来了（3 → 5），
  一致率还是空的：仓里没有标签来源，而「该不该让这行无人值守地跑」本来也不是代码能答的；
- 原因：这一致率需要两样东西——**人给的标签**，与**一个不必人自己拼的算法**。前者仓里给不了，
  后者一直没有，于是复核对 84 行开跑，人当然不跑；
- 对策：把面缩到最小——`--review` 只列切 auto 真正会起活的行（现表 3、改列后 5），连同证据与一格
  待填的结论；`--review-csv` 出可填的 CSV，`--review-rate` 读回来算一致率（**不需要表**：它答的是一份
  文件的事）。
- 两条算法口径，缺一不可：**「待定」与空格不进分母**（没判的不算判错，否则是拿没做完当不一致），
  **不认识的结论是错不是待定**（打错字不能悄悄变成一个结论；退出码 2，报出是哪一行哪个值）。
  「待定」之外另有一条：**一致率这一栏在有人复核之前是空的**，仓里只备好了单子与算法——演示数字不是
  复核结果，文档里要说清。

### 7.19 快照比表旧，数字就旧——它不报错，只是答旧问题

- 症状：2026-12-17 用「今天的真表」重测，发现两周多的差：漂移 20 → 28 行、切 auto 的开关数 3 → 8、
  observed 3 → 10；而仓里文档、README、命令里还钉着 11-29 那份快照的数（84 行、rev 5357）；
- 原因：所有下游的数都读 `.artifacts/direction/*.ndjson`，但那份转储是手敲 `lark-cli` 留下的——
  文件名带日期，内容却可能停在旧的一轮。**快照旧 ≠ 数错**：数仍是实测的，只是量的不是今天的表，
  于是它比算错更难发现；
- 对策：拉快照进仓（`scripts/dump-direction.ts`）——真时刻落名 `<表>_<YYYYMMDD_HHMMSS>_live`，
  落完即验五道闸（行数与 manifest 对账 / 每行合法 JSON 且带 `record_id` / 无 BOM / `has_more` 为 false /
  manifest 在），失败即退出码 1；命令里不写死日期，用 `--dump`（= 最新一份）；
- 两条附带坑：**「一页」不是「一张表」**（`lark-cli` 分页没拉完时 manifest 的 `has_more=true`，
  下游会照单全收）；**脚本入口判断写错会静默退出 0**（`import.meta.url` 在 Windows 上是
  `file:///D:/...`，手拼 `file://D:/...` 永不匹配，于是脚本「跑过了」而什么都没做——用 `pathToFileURL()`）。

### 7.20 Linux CI 上的路径判定：host 的 `node:path` + 只认盘符的 `PATH_TOKEN`

- 症状：`verify` 的 `test` 步骤在 ubuntu-latest 上连红四周（自 243c89b / 2026-11-21 起），10 条
  失败全在 `tests/scope-audit.spec.ts`（9）与 `tests/scope-backfill.spec.ts`（1）；本地四道门全绿。
- 原因：`scripts/scope-audit.ts` 的路径判定是宿主绑定的——`PATH_TOKEN` 只认 `[A-Za-z]:[\\/]`，
  POSIX 绝对路径 `/tmp/...` 匹配不上（→ 全判 silent）；`contains()` / `locate()` / `locateRelative()`
  用 `node:path` 的 host 函数，Windows 形状的 `D:\...` 在 Linux 上 `relative()` 得 `../...` → false。
- 对策：`pathApi(text)` 按形状选 api（盘符、UNC → win32，其余 → posix），四处都换；`PATH_TOKEN`
  加 POSIX 绝对路径分支（lookbehind 挡相对 token 尾与 URL）；两条新用例在任意宿主上钉两种形状。
- **无 Linux 环境也能拿 CI 失败明细**：`/commits/<sha>/check-runs` → `/check-runs/<id>/annotations`
  （免鉴权，含失败用例名与断言原文）——本轮就是这么定位的。

### 7.21 审计里「忘了填的行」不见了——脚本还停在旧折叠

- 症状：跑了 `node scripts/local-json-round.ts --dump --any-repo`，决策日志里 `verdict=unset` 的行数
  是 **0**，未填巡检间隔的那些 `record_id` **一个都没出现**——可生产路径明明会给它们各写一行；
- 原因：生产路径已经交了未填族（`src/runner.ts:45` 筛出、`src/runner.ts:84` 交给引擎），但**测量脚本
  还按旧折叠算**（行号取基线 `03ea1b7`）：`scripts/local-json-round.ts:414` 只筛停跑族
  （`itemIsStopped(item)`），没把未填族交给 `engine.runRound()`；`scripts/policy-audit.mjs:20` 的
  `VERDICT_ORDER` 里没有 `unset`，审计因此没有「未填行」这一节；`scripts/drift-fix-plan.ts:393` 仍是
  `item.intervalMin <= 0` 的旧折法；`scripts/policy-triage-check.mjs:242` / `:252` 仍是
  `if (!(interval > 0))`。**这是脚本的缺口，不是引擎的缺口**——引擎那一侧是对的
  （`tests/schedule-distinguishable.spec.ts` 钉住了生产路径）；
- 实测：`node scripts/drift-fix-plan.ts --dump --any-repo` 报 `rows=110 due=17 stopped=90 drifted=27`，
  那个 **90** 是旧折法（未填行被算成停跑）；按三态，同一张表应是 **69 停跑 + 21 未填**
  （`docs/schedule-semantics-20261219.md` §3）；
- 对策：判断一行在三态中的哪一态，**一律引用 `src/core/schedule.ts:49-53` 的 `scheduleStateOf()`**，
  不要在脚本里再写一遍 `interval <= 0` 这种旧折叠——日程词表的事实源只有那一个函数
  （`src/mapping.ts:240-242` / `:253-255` / `:264-266` 是它的三个薄封装）。改脚本时照着
  `src/runner.ts:45` / `:84` 的写法把未填族一起传进去；审计要加未填族的话，**必须同时补上
  空集合标记**（同 §7.12 的那条不对称）；
- 现状：并行改动（工作树中）已把审计与测量脚本接到未填族上——`scripts/policy-audit.mjs` 的
  `VERDICT_ORDER` 加了 `unset`，`scripts/local-json-round.ts` 改用 `itemIsUnset()` 并把未填族交给
  `engine.runRound()`。**引擎侧的空集合标记仍待补**（`src/core/engine.ts:489`，§7.12 那条不对称）：
  审计一旦回放未填族而引擎不在空集合时写标记，重启后旧的未填行会一直挂着。

### 7.22 「`scripts\` 没有类型门禁」这句话，只对一半脚本成立

- 症状：本轮工作树里新增的 `scripts/schedule-families.ts` 报 `TS2322`
  （`scripts/schedule-families.ts(28,3): Type 'ScheduleState | undefined' is not assignable to type
  'ScheduleState'`），而 `tsconfig.json:16` 的 include 里明明没有 `scripts\`——「不在 include 里」
  却照样被检查；
- 原因：**门禁按 import 图走，不按目录**。`scripts/schedule-families.ts` 只是被
  `scripts/local-json-round.ts:50` import 了一句，而后者被 `tests/local-json-round.spec.ts:32`
  import —— tsc 顺着 import 图把它拉进程序，`pnpm typecheck` 当场报出这个错。**`scripts/` 不在
  include 里 ≠ 里面的文件不被检查**；
- 反过来也成立：只被当命令行跑、**没有任何测试 import** 的脚本确实没有门禁——
  `scripts/table-hygiene.ts`（只 import `repo-cell-audit.mjs`）、`scripts/trigger-delta.ts`
  （只 import `local-json-round.ts`，但没人 import 它）、`scripts/parse-decision.ts`
  （`tests/parse-decision.spec.ts:22` 是**用子进程跑**它，不是 import），以及全部 `.mjs`
  （`allowJs` 默认 false；`repo-cell-audit.mjs` / `repo-remote-audit.mjs` 靠旁边手写的 `.d.mts`
  顶替，本体不被检查——见提案 §1.4）；
- 对策：改脚本前先问一句「**有没有测试 import 它**」——有，typecheck 会替你把关；没有，就得
  **自己跑一次**并看退出码（新脚本尤其如此）。这正是提案
  [`docs/proposals/scripts-typecheck-gate.md`](docs/proposals/scripts-typecheck-gate.md)
  想一次性解决的：把整目录纳入门禁，别让人去记这张表。

### 7.23 CI 红了只看到一行红勾，拿不到失败明细

- 症状：CI 的 `test` 步红了，日志页只剩 vitest 滚到一半的输出，看不出「哪一条用例、哪个断言」；
  想复现只能先把仓库改到同一个状态；
- 原因：失败明细只存在于**需要鉴权**的 run 日志里，匿名 clone 的人看不见，而 step 日志还有 1 MB 上限。
  免鉴权能读到失败用例名与断言原文的入口是 `/commits/<sha>/check-runs` →
  `/check-runs/<id>/annotations`（§7.20 用过），但那要手工拼 URL；
- 对策：失败时把可下载的产物传上去——`test` 步**同一轮**顺带开 JUnit reporter 写 `vitest-junit.xml`，
  演练步用 `tee` 留 `same-repo-rehearsal.log`，两者由 `upload failure artifacts` 步（`if: failure()`、
  `if-no-files-found: ignore`）打包上传。**不要**在失败后重跑一遍测试来生成 xml：真仓用例是超时敏感的
  （§7.14），重跑可能变绿而 job 还是红的，产物会骗人；
- 另一条实测：`pnpm test -- --reporter=junit` **不生效**——pnpm 11 把 `--` 原样传给脚本（命令行变成
  `vitest run "--" "--reporter=default" ...`，vitest 把 `--` 当成文件过滤器，于是全量都跑了而 flag
  没生效、xml 也没生成）。要带 flag 就直接
  `pnpm exec vitest run --reporter=default --reporter=junit --outputFile.junit=<path>`。

### 7.24 演练忽然红了：引擎多写了一条集合标记，演练没滤

- 症状：`node scripts/same-repo-rehearsal.ts` 从 5 场景全 PASS 变成 **3 passed / 2 failed**，退出码 1；
  失败的两条 check 长这样：`决策数（两行各判一次）: expected 2, actual 3`、
  `reason 集合: expected ["repo-not-autonomous"], actual ["schedule-unset","repo-not-autonomous"]`——
  多出来的那个 reason 是 `schedule-unset`，而**表里没有任何一行是没填巡检间隔的**；
- 原因：引擎给**未填族**也写了空集合标记（`triggerId=unset-set`）——这是 §7.12 那条不对称该补的，
  两族同构本就是对的。但演练的 `onDecision` 过滤只认两族（`scripts/same-repo-rehearsal.ts:122`
  滤掉 `stopped-set` 与 `drift-set`），**没滤 `unset-set`**，于是那条集合级标记漏进了「逐行判决」计数里；
  `tests/same-repo.spec.ts` 断言同一批数字，故它也一起红；
- 对策：演练的过滤条件要跟引擎的**三个族**对齐（`stopped-set` / `unset-set` / `drift-set`），
  集合级标记一律不进逐行计数——**判据是「这一行属于哪个族」，不是「这一族今天有几行」**；
- 为什么值得单列一条：这条演练现在是 CI 的一步（§4 / §6），它一红，**整个 clone 就是红的**，
  而红的原因在引擎与演练之间的口径差上，不在被演练的那条不变量。

### 7.25 写回不是幂等的：重启 / 写失败后同一行会重新 upsert

- 症状：`src/core/engine.ts` 的 `triggers` / `dispositions` / `ticketStore` 都是进程内 Map，`receive()` 用
  `dispositions.has(trigger.id)` 判重，进程重启即清空；`src/runner.ts` 又明写「failed write-back must not
  lose work; the next round retries it」；`src/source/bitable.ts` 每次都无条件 `+record-upsert`。于是写回失败
  或重启后，同一行重新过闸、重新 dispatch（外部副作用重复）、重新 upsert。主仓 `patrol-scaffold` 用幂等键 +
  `state/writeback-ledger.json` 消解了这一类，本仓原先没有对应物；
- 原因：把「这一行这一轮写过没有」只记在内存里，进程一倒就忘；而写表本身没有「同内容不写」的闸门。
- 对策：`src/core/writeback-ledger.ts` 落 append-only JSONL 账本（默认 `.artifacts/writeback-ledger.jsonl`，
  `PATROL_WRITEBACK_LEDGER` 可覆盖；路径解析仿 `resolveDecisionLogPath`）。**只记成功写入**：runner 写回**前**
  先查账本——同目标同 payload 哈希则跳过（内容未变），内容变了或不存在才写；写成功**之后**才追加条目，失败
  不入账，下一轮重试。键分两级：`targetKey = sha256(kind|baseToken|tableId|itemId)` 用于判重（含目标三件，
  等于主仓「换 target 换键空间」）；`entryKey` 再含 `roundId|payloadJson` 只作审计，**不进判重**——roundId 每轮
  都变，进判重就等于重启后永远重写，正好抵消账本存在的意义。读账本：文件不存在即空账；**损坏一律抛错**
  （fail-closed，仿主仓 `Read-WritebackLedger`），绝不静默当空账重放；末行被截断（崩溃半个 append）则忽略。
  接线见 `src/runner.ts` 的写回循环（`isApplied` 早于任何字段变更，`record` 晚于成功写入）；测试见
  `tests/writeback-ledger.spec.ts`（跨重启不重写、payload 变则重写、失败不入账、换表换键空间、损坏即抛）。

### 7.26 人工 report 绕过了日程三态，把停跑行改写一遍

- 症状：一行「巡检间隔」显式写 `0`（停跑）或压根没填，`patrol report <id>` 照样改写了它的
  「当前阶段 / 外部成就」，下一次自动轮次又把它读成停跑 / 未填——写回去像是复活，其实什么也没复活；
- 原因：自动轮次那边守着（`src/runner.ts` 用 `itemIsDue()` 筛，`scheduleState === 'set'` 才到期），
  但 `src/cli.ts` 的 `report` 分支是 `findRow()` 后直接 `source.writeBack()`，**不看日程三态**——
  校验只挂在「动作类型」上，人工写回这条路上日程那道门是空的；
- 对策：`report` 在取到 row 之后、组 `fields` 之前调 `itemScheduleState()`（`src/mapping.ts:240-242`），
  `stopped` / `unset` 直接抛 `CliError`（exit 2），错误消息点出三态与原因；reason 取
  `SCHEDULE_REASONS`（`src/core/schedule.ts:31`），不自造词。另给 `--force` 作逃生口，人工明确要写就写。
  校验先于任何字段变更，不留半写。`tests/cli.spec.ts` 用计数 provider 证明被拒时 `writeBack` 调用数为 0，
  并逐字节比对源文件——只断退出码不足以证明「没写成」；
- 复现（写前 / 写后比对）：

```bash
node src/cli.ts row <id> --source local-json --tasks-file <path>   # 巡检间隔：停跑（显式 0）/ 未填（无巡检间隔）
node src/cli.ts report <id> --stage "已实现" --source local-json --tasks-file <path>   # exit 2，带 schedule-stopped / schedule-unset，文件不变
node src/cli.ts report <id> --stage "已实现" --force --source local-json --tasks-file <path>   # 逃生口：exit 0，写回
```

### 7.27 派活去重只在进程内：重启后同一行重新过闸、重新 dispatch

- 症状：`src/core/engine.ts` 的 `triggers` / `dispositions` / `ticketStore` 都是进程内 Map，
  `receive()` 的 `dispositions.has(trigger.id)` 重启即空；重启后同一行重新过闸、重新 dispatch
  （外部副作用做两遍）。写回侧已有 `writeback-ledger`，派活侧还没有。
- 原因：判重只在内存里；而 dispositions 的键是内容寻址的 trigger id（行没变则 id 不变，行变了则 id 变）——
  这条语义本来就是对的，只是活不过一个进程。
- 对策：`src/core/dispatch-ledger.ts` 落 append-only JSONL 派活账本（默认 `.artifacts/dispatch-ledger.jsonl`，
  `PATROL_DISPATCH_LEDGER` 可覆盖）。`targetKey = sha256(kind|baseToken|tableId|triggerId)` 用于判重
  （换表换键空间）；`entryKey` 再含 roundId/ticketId 只作审计。只记成功派发；读时 fail-closed、容忍末行截断；
  假行不占键。`runner.ts`：本轮先读 `dispatchedEntries`，已派过的 trigger 不再 `receive`；派活成功后入账，
  并把那一轮的结果（stage + 成就）一起存下——写回若没落进行里，从账本补交（writeback-ledger 说了算
  落没落），不必重派。`tests/dispatch-ledger.spec.ts` 18 例钉住：跨重启不重派、行变则新活、写回补交、
  失败不记账、换表换键空间、假行不占键、损坏即抛。人工写回（`patrol report`）不经此账本——只覆盖自动轮次。
- 跨平台坑（f2a58f9 CI 红）：同一个「父路径是文件」的账本路径，Linux 的 readFileSync 报 ENOTDIR（read() 直接抛 →
  轮次崩），Windows 报 ENOENT（被当成空账 → 继续派活）——同一状态两个平台行为相反。修：ENOENT 时再 stat 父路径
  （statSync）——父是文件就抛 ledger path is broken（包装错误不带 code），ENOTDIR 同路；dispatch / writeback
  两侧同构。`tests/dispatch-ledger.spec.ts` 的混合「failed ledger append」用例拆开并补齐四条跨平台护栏
  （record 返 {ok:false} / 注入桩走 onDispatchLedgerError 不打断轮次 / 坏路径 read() 抛 / 坏路径令整轮 reject
  且不派活），`tests/writeback-ledger.spec.ts` 添一条坏路径护栏。

### 7.28 同一轮内同一张票被派两次：createEngine 的 sink 与 runner 各派一次

- 症状：插件路径里一轮同一张票看到两次派发——`createEngine()` 装的 `sink.start` 调 `dispatcher.dispatch(...)`，
  `PatrolRunner` 又派一次（自 `e6e5d05` 起）。
- 原因：派活的所有权没有单一归属：Engine（经 sink）与 Runner 各有一条路。
- 对策：`createEngine()` 不再装 sink；派活归 `PatrolRunner`（它才有行与持久账本）。`dispatcher` 选项保留
  只为 API 兼容。`tests/runner.spec.ts` 钉住：createEngine + PatrolRunner 共用一个 dispatcher 时
  `dispatcher.seen` 只有 1 条。

### 7.29 CI 矩阵加 Windows 腿：先落 .gitattributes，再把必查 check 的名字留住

- 症状：给 CI 矩阵加 `windows-latest` 腿时，若仓库没有 `.gitattributes`，`core.autocrlf` 把每个文本文件
  变成 CRLF，换行敏感的断言（内容哈希、fixture 文本）先红——红的不是被测改动。
- 原因：仓库的换行策略一直靠 Linux 端 LF 与本地约定，没有落地；Windows checkout 会重写行尾。
- 对策：`.gitattributes` 写 `* text=auto eol=lf` 把行尾钉在 LF；矩阵用 `include` + `label`（如
  `'release gate (node 22)'` 一字不改）保住 branch protection 的必查 status check 名（换名会让 required
  check 永远等不到）；`node-version` 走 `${{ matrix.node }}`，`timeout-minutes` 15 → 20。
### 本地自测怎么跑（仓内真实命令）

Node ≥ 22.19，源码可直接跑（`node src/cli.ts`）。提交前五条要全绿，改口径或查日志时再跑后面的：

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/release-check.mjs
node scripts/same-repo-rehearsal.ts   # 同仓单线程演练：scenarios=5 passed=5 failed=0，退出码 0
node scripts/policy-triage-check.mjs --doc docs/policy-v4-triage.md
node scripts/policy-audit.mjs --file .artifacts/patrol-decisions-20261110.jsonl --json
node scripts/dump-direction.ts   # 拉今天的真表快照（最新一份；五道闸任一不过即 exit 1）
node scripts/trigger-delta.ts --from .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson --to .artifacts/direction/tbl2XGd8bO10NBY5_20261217_204608_live.ndjson --json   # 两份快照的差异（哪一行变了、哪一格变了）
node scripts/local-json-round.ts --dump --any-repo --log .artifacts/patrol-decisions-20261206.jsonl   # 漂移行落日志（--dump 不带路径 = 最新一份快照）
node scripts/drift-fix-plan.ts --dump --any-repo   # 逐行给改法，并量各改法的 observed/ignored；实测报 stopped=90（旧折法），三态应为 69 停跑 + 21 未填
node scripts/local-json-round.ts --dump --any-repo --log .artifacts/patrol-decisions-20261211.jsonl   # 日志里带修法
node scripts/policy-audit.mjs --file .artifacts/patrol-decisions-20261211.jsonl   # 漂移行直接印出「改哪一格」
node scripts/drift-fix-plan.ts --dump --any-repo --sheet   # 交接单：每行一条命令，按危害排序
node scripts/drift-fix-plan.ts --dump --any-repo --review-csv .artifacts/review-20261215.csv   # 复核单：切 auto 会起活的那几行
node scripts/drift-fix-plan.ts --review-rate .artifacts/review-20261215.csv   # 读回填好的结论，算一致率
node src/cli.ts report <id> --stage "已实现" --action-type auto --source local-json --tasks-file <path>   # 预期 exit 2，文件不变
node scripts/table-hygiene.ts --dump   # 表体体检：没填的行 / 只剩占位的行 / 自指行（只读，不写表）
```

> 注意：上面带 `--log` 的 `local-json-round.ts` 跑法，**基线日志里看不到未填族**（§7.21）——
> 那是脚本的缺口（并行改动正在补），引擎那一侧是对的。
