# 更新日志

本仓所有值得记录的变更都写在这里。格式参照
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[语义化版本](https://semver.org/lang/zh-CN/)；日期为发布日（`YYYY-MM-DD`）。

条目只写已经落进代码、并有过测试或演练证据的行为；计划中的能力不进本文件。
每条末尾的短哈希指向本仓提交，便于回溯。

## [Unreleased]

### Changed

- **CI 矩阵：Node 24 与 Windows 两条腿。** `.github/workflows/verify.yml` 的 `verify` 从单腿
  （ubuntu-latest × Node 22）改成 2×2 矩阵（`os: [ubuntu-latest, windows-latest]` ×
  `node: [22, 24]`）。四个 job 各带自己的 `label` 保住必查 status check 的旧名：ubuntu/22 仍是
  `release gate (node 22)` 一字未改，另三条 `release gate (node 24)` / `release gate (node 22, windows)` /
  `release gate (node 24, windows)`。新增 `.gitattributes`（`* text=auto eol=lf`）压住 Windows 上
  core.autocrlf 的 CRLF 噪声（否则换行敏感的断言会先红）。timeout-minutes 15 → 20。

## [0.3.0] - 2026-12-20

### Added

- **派活去重跨重启有效——派活账本。** 写回侧早有 `src/core/writeback-ledger.ts`（v0.2.0 引入），
  派活侧还只有进程内 `Engine.dispositions`：重启即清空 → 同一行重新过闸、重新 dispatch（外部副作用
  做两遍）。新增 `src/core/dispatch-ledger.ts`：
  - **append-only JSONL**，一行一次派发，UTF-8 无 BOM；默认路径 `.artifacts/dispatch-ledger.jsonl`，
   `PATROL_DISPATCH_LEDGER` 可覆盖（相对路径按进程 cwd 解析，生产部署宜给绝对路径）；
  - **判重键** `targetKey = sha256(kind|baseToken|tableId|triggerId)`——trigger id 是内容寻址
   （`src/mapping.ts::itemToTrigger`），所以「行没变不重派、行变了当新活」与 Engine 的进程内判重同源；
   目标（表）是身份的一部分，**换表即换键空间**；`entryKey` 另含 roundId/ticketId，只作审计
   （roundId 进判重键就废了——它每轮都变）；
  - **只记成功派发**：派发失败不记账，下一轮（下一个进程）会重试；
  - **坏行读时 fail-closed**：损坏行直接抛错，不当空账重放（空账等于把已经派过的活再派一遍）；
   **容忍末行截断**——崩在 append 中间的半行从未提交，丢掉即可；
  - `runner.ts`：本轮先读 `dispatchedEntries`，已派过的 trigger 不再 `receive`；派活成功后入账。
   假行不占键（干跑没有外部副作用）；只覆盖自动轮次，人工写回（`patrol report`）不经此账本。
- **写回从账本补交（不必重派）。** 写回原本搭在派活上：派完立刻写，重启若卡在两者之间结果就丢了，
  而唯一的找回办法是**再派一次**——那正是要掐掉的重复。现在派活账本把那一轮的结果（stage + 成就）
  一起存下，写回若没落进行里，从账本补交；写回账本说了算它落没落（`src/runner.ts:96-109`）。
  口径与边界见 `docs/dispatch-ledger.md`。
  测试：`tests/dispatch-ledger.spec.ts` 18 例；全仓 38 文件 520 例、typecheck 零错。
- **`scripts/` 的 `.ts` 子集纳入类型门禁（提案第 2 步落地）。** `tsconfig.json` 的 include 现在显式含
  `scripts/**/*.ts` 与 `scripts/**/*.mts`——此前 `scripts/` 下只有被测试 import 的 8 个 `.ts` 顺带进了
  `tsc` 的程序，`parse-decision.ts` / `table-hygiene.ts` / `trigger-delta.ts` 这三个「只被当命令行跑、
  没人 import」的脚本**没有**任何门禁（AGENTS.md §7.22 记着这件事）。现在 13 个文件（11 个 `.ts` +
  2 个 `.d.mts`）逐个在类型程序里，`pnpm typecheck` 实测 0 错，纳入的即时代价为 0。
  - **门禁自证**：`tests/scripts-typecheck-gate.spec.ts`（3 例）——`tsconfig` 的 include 结构断言、
    13 个文件逐个在 `--listFiles` 里、以及**临时目录里的坏样本必红 / 好样本回到绿**的正反对照
    （防「恒绿」的假门禁；样本只落系统临时目录，仓内不留垃圾）。
  - **脚本冒烟**：`tests/scripts-smoke.spec.ts`（4 例）——四个脚本的退出码逐条写死
    （`table-hygiene.ts` 无参 2、`trigger-delta.ts --help` 0、`parse-decision.ts --help` 0、
    `shadow-run.mjs` 只做 `node --check` 语法自检——它真跑会连真表）。
  - **`.mjs` 仍未纳入**（`allowJs` 默认 false；实测开 `allowJs+checkJs` 是 186 处错误，且
    `repo-cell-audit.mjs` / `repo-remote-audit.mjs` 被旁边的 `.d.mts` 顶替）：逐个降错再纳入，
    路线见 `docs/proposals/scripts-typecheck-gate.md` §5。

### Changed

- **破坏性：选项 `writebackScope` → `scope`。** 该选项现在是**两张账本共用的目标身份**（派活账本 +
  写回账本），旧名只说「写回」已不实。v0.2.0 已带着 `writebackScope` 发布，故这是对外 API 的破坏性变更；
  按 0.x 的惯例（破坏性变更走 minor）本次发 **0.3.0**。v0.2.0 的调用方需改名：`PatrolRunner` 的
  `scope` 选项（`src/runner.ts:47`），形状不变（`{ kind, baseToken, tableId }`）。

### Fixed

- **账本路径形态坏了要抛错，不能当「空账」。** `DispatchLedger.read()` / `WritebackLedger.read()` 原先把
  `ENOENT` 一律当「还没有账本 → 空」。同一个「路径中间是文件」的账本路径：Linux 的 `readFileSync` 报
  `ENOTDIR`（直接抛 → 轮次崩），Windows 报 `ENOENT`（被当成空账 → 继续派活）——同一状态、两个平台行为相反，
  而 Windows 那条是危险的那条：旧实现把那种情况吞成空账，于是**整轮已派过的活被重派一遍**
  （外部副作用做两遍）。现在 `ENOENT` 时再 stat 父路径（`statSync`）：父路径是文件就抛
  `... ledger path is broken (the path above it is a file, not a directory)`（包装错误刻意不带 `code`，
  免得又被当 `ENOENT` 吞成空账），`ENOTDIR` 归成同一句。**两张账本（Dispatch / Writeback）同改**。
  `tests/dispatch-ledger.spec.ts` 把原来混合的「failed ledger append」用例拆开并补齐四条跨平台护栏：
  record 返回 `{ok:false}`、注入桩走 `onDispatchLedgerError` 不打断轮次、坏路径 `read()` 抛错、
  坏路径令整轮 reject 且不派活；`tests/writeback-ledger.spec.ts` 加一条坏路径护栏。全仓 38 文件 520 例。

- **同一轮内同一张票被派两次——已修。** `createEngine()` 曾把 `sink.start` 接到 `dispatcher.dispatch(...)`，
  而 `PatrolRunner` 自己也会派一次 → 一轮内同一张票两次派发（自 `e6e5d05` 起）。现在 `createEngine()`
  不再装 sink（派活归 `PatrolRunner`——它才有行与持久账本）；`dispatcher` 选项留着只为 API 兼容。
  `tests/runner.spec.ts` 新增用例：createEngine + PatrolRunner 共用一个 dispatcher 时，`dispatcher.seen`
  只有 1 条（`src/index.ts`）。

### Known limits

- **① 账本只增不减。** 两个账本都随成功派发 / 写入次数增长，
  长期运行需要轮转策略，本版没有。
- **② 入账失败即重派。** 这是**写侧**的取舍：账本追加失败（例如磁盘满）时，本轮只报
  `onDispatchLedgerError`（不抛——活已经派出去了），下一轮会重派该行。读侧不是同一件事：路径坏了是
  **崩轮次**（见 `docs/dispatch-ledger.md` §2 与 §6）。
- **③ 人工写回既不派活也不入账。** `patrol report` 不经派活账本（它也不派活），只覆盖自动轮次。

## [0.2.0] - 2026-12-20

### Added

- **持久幂等账本（写回不再跨重启重复）。** 新增 `src/core/writeback-ledger.ts`：append-only JSONL（形状仿
  `decision-log.ts`）、UTF-8 无 BOM、只记成功写入、**读时 fail-closed**（损坏行直接抛，绝不当空账重来），
  但容忍崩溃时截断的末行。判重键 `targetKey = sha256(kind|baseToken|tableId|itemId)`（含目标 → 换表即换
  键空间）；`entryKey` 含 roundId 与 payload 哈希，作逐条审计用——roundId 不进判重键（它每轮都变，
  进了就等于「重启后永远判为新键」，正好抵消账本存在的意义）。`runner.ts` 接线顺序：先组字段 → 查账本 →
  写（失败不入账）→ 写成功才追加。目标身份由 host 侧经 `writebackScope` 传入（`src/index.ts` 用配置里的
  `kind` / `baseToken` / `tableId`）。此前 Engine 的去重是进程内 Map，重启即清空，写回失败或重启后同一行
  会重新过闸、重新 dispatch（外部副作用重复）、重新 upsert。
- **`patrol report` 人工写回也守日程三态。** 自动轮次本来就守（`itemIsDue` 要求 `scheduleState === 'set'`），
  人工 `report` 分支此前不检查——停跑（显式 0）或未填的行，人工 report 一次就被写回。现在取到行之后、
  写任何字段之前判三态：`stopped` / `unset` 退出码 2（消息带出既有 reason `schedule-stopped` /
  `schedule-unset`，取自 `src/core/schedule.ts`），另给 `--force` 逃生口；校验先于任何字段变更。

### Fixed

- **item 契约的说明文字与主仓 patrol-scaffold 逐字统一**（`schemas/item.schema.json` 两处 description，
  键集合 / 类型 / enum 未动）：`intervalMin` 的说明由「0 = 每轮到期」改成「0 = 停跑（不进入调度）」——
  **写反的是本仓旧文**，而两仓**代码**口径一直都是「0 = 停跑」，语义矛盾藏在注释里。主仓已同步该文字，
  并把跨仓对拍里的这一个键从「注释面（只 NOTE）」提到「约束面（不同即 FAIL）」。
- CI 补齐（`.github/workflows/verify.yml`）：同仓单线程演练 `node scripts/same-repo-rehearsal.ts`
  **独立成一步**，排在 `release check` 之后——那一道门内含 `pnpm build`，构建产物在那一步产出，
  故演练落在其后。它走 Engine 真实路径（`runRound()` → `Policy.gate()` → `Assessor.assess()` →
  `openTicket()`），五个场景证明「一个仓一条 open Ticket」；期望末行 `scenarios=5 passed=5 failed=0`、
  退出码 0，任一场景的 check 失败即退出码 1。步上用 `shell: bash`（`pipefail`），`tee` 留日志但不吞退出码。
  另加**失败时上传可诊断产物**：`test` 步**同一轮**顺带开 JUnit reporter 写 `vitest-junit.xml`，
  演练步用 `tee` 留 `same-repo-rehearsal.log`，由 `upload failure artifacts` 步（`if: failure()`、
  `if-no-files-found: ignore`）打包上传——**不**在失败后重跑一遍测试来生成 xml：真仓用例是超时敏感的，
  重跑可能变绿而 job 还是红的，产物会骗人。既有的 step 顺序与语义未动：无 `|| true`、
  无 `continue-on-error`、无平台跳过。**为什么**：CI 的失败明细只在需要鉴权的 run 日志里，匿名 clone 的人
  看不见，而 step 日志有 1 MB 上限；产物是唯一能免鉴权带走的证据。
  附一条实测：`pnpm test -- --reporter=junit` **不生效**（pnpm 11 把 `--` 原样传给脚本，vitest 把 `--`
  当成文件过滤器），要带 flag 只能直接 `pnpm exec vitest run --reporter=... --outputFile.junit=<path>`。
  实测（2026-12-19 21:59，落地时的树）：演练 5 场景全 PASS、退出码 0；`pnpm test` 33 文件 / 470 例全过；
  `pnpm typecheck` 零错；`node scripts/release-check.mjs` PASS（tarball 205448 B / 28 文件 /
  sha256 `99201a6b01074e408e65c22ad4b81669d0719bf431910a61e52ee576a086caf5`）。
  **留一个未结的口子**（同日 22:07 实测）：引擎给未填族也写了空集合标记（`unset-set`）之后，
  演练变成 **3 passed / 2 failed**——演练的 `onDecision` 过滤只认 `stopped-set` / `drift-set` 两族，
  漏了 `unset-set`，那条集合级标记漏进「逐行判决」计数里。这不是被演练的不变量破了，是两个口径差了一步，
  修法在 `scripts/same-repo-rehearsal.ts`（过滤条件对齐引擎的三个族），见 AGENTS.md §7.24。
  **演练已是 CI 的一步，故它一红整个 clone 就是红的**——这一条得先结掉再推。

- 表体体检（只读脚本 + 报告）：`scripts/table-hygiene.ts` 量「这张方向表里哪些行没有内容、哪些行指着自己」——
  两档合起来量「全空行」：**没填**（除 `record_id` 外 29 格一格未填）与**只剩占位**（只填了
  「动作类型 = `unclear`」，本仓按占位不当判断，见 AGENTS.md §7.15）；另量**自指行**（文本层或父记录
  链接层指回本行）与父记录悬空、成环。`--dump`（不带路径 = `.artifacts/direction/` 下最新一份快照）/
  `--log` / `--json` 三种读法，**只提不删，一个字节都不写表**。
  实测（2026-12-19 rev 5816 快照，110 行）：**3 个全空行**（2 行没填 + 1 行只剩占位）· **1 个自指行**；
  三行今天都不进 Gate、不起活，代价在别处——「停了 90 行」这个数字会让人误读成有 90 件待恢复的活，
  其中 3 件根本不是活。随文交付两张单子：**复核单**（7 行，待人填一格结论）与**交接单**（27 行漂移，
  按危害排序的现成命令）。报告与单子用法：`docs/table-hygiene-20261219.md`。
  脚本无类型门禁（只被当命令行跑、没有任何测试 import，见 AGENTS.md §7.22），改完须自己跑一次并看退出码。

- 判决口径事实源：`docs/decision-reasons.md` 把决策日志里的 `verdict` 与 `reason` 收成一张表——
  每个取值一行，写清**触发条件（一句人话）· 产出它的 file:line（含源码摘录）· 人该怎么读 · 会不会改列**。
  起因是这些词散在四处（Gate 的拒绝码在 `src/core/policy.ts`、动作层在 `src/core/action-facts.ts`、
  仓库事实层在 `src/core/repo-facts.ts`、集合标记在 `src/core/engine.ts`），而模型侧的理由是散文、
  压根没有词表，于是人读日志只能猜「这条 `action-unclear` 到底要我动哪一格」。
  文档先分清三类 reason：**Gate 拒绝**（闭集，可按 reason 聚类）、**集合标记**（三个族，先看 `triggerId`
  区分集合级与行级）、**Assessment**（散文，不是闭集）——只有第一类成立，后两类不是缺陷是设计。
  行号基准钉在当时的 HEAD，源码动了就以摘录为准。

- 日程词表事实源：`src/core/schedule.ts` 新增「巡检间隔」的三态（`set` / `stopped` / `unset`）与两个
  reason（`schedule-stopped` / `schedule-unset`），**「显式 0 = 停跑」与「未填巡检间隔」从此在判决里
  分属两个词**。旧读法把一切非正数折成同一个 `0`，于是「21 行忘了填」与「21 行被人明确停跑」在决策
  日志里长得一模一样，人无从知道该去补哪一格。**新口径**：正数 → `set`（照旧进 Gate）；显式 `0` →
  `stopped`（语义一字未动）；空 / 缺失 / 空白串 / 负数 / 非数字 → `unset`——**负数与非数字归 `unset`
  而不是 `stopped`**，因为没有人写下「把这行停了」，声称有人停过就是在日志里说谎
  （`src/source/provider.ts:97-108`）。事实源只有一处：`scheduleStateOf()`（`src/core/schedule.ts:49-53`）
  ——「数字说了算、标签只用来分两种『不跑』」；reason 表 `SCHEDULE_REASONS`（`src/core/schedule.ts:31-34`）
  与 Gate 的 `refuseSchedule()`（`src/core/policy.ts:241-248`）共用这两个词。
  **影响面**：① 判决层多一个 verdict `unset`（`src/core/model.ts:104`）；② 停跑族拆成两族集合状态机
  （`stopped-set` / `unset-set`，`src/core/engine.ts:64` / `src/core/engine.ts:67`），轮次计数分开
  `summary.stopped` / `summary.unset`（`src/core/engine.ts:476`）；③ 决策日志每行多带 `scheduleState`
  （两种状态在日志里的 `intervalMin` 都是 `0`，光看数字分不出是哪一种，`src/core/decision-log.ts:42`）；
  ④ `itemIsDue()` 只有 `set` 能到期（`src/mapping.ts:282`），未填行不再进 Gate；⑤ `patrol row` 的
  「巡检间隔」改成三态三句话（`停跑（显式 0）` / `未填（无巡检间隔）`，`src/cli.ts:219-222`）；
  ⑥ 公开 API 导出 `itemIsUnset` / `itemScheduleState` / `SCHEDULE_REASONS`（`src/index.ts:234-238`）；
  ⑦ `DirectionItem` 新增可选 `scheduleState`，`intervalMin` 仍是 schema 的那个数字，
  `schemas/item.schema.json` 一字未动（`src/source/provider.ts:37`）。
  **实测**（2026-12-19 rev 5816 快照，110 行）：`set 20`（180×9 / 1440×7 / 2880×2 / 360×1 / 720×1）·
  `stopped 69` · `unset 21`——旧读法会读成「停跑 90 + 在跑 20」；其中 18 行内容齐全、只差间隔那一格
  （人补一格即可），另 3 行是表体问题（整行全空 / 只剩 `unclear` 占位），**不该拿「补间隔」来治**。
  测试：新增 `tests/schedule-distinguishable.spec.ts`（18 例）；全仓 **456 passed（32 files）**，
  `tsc --noEmit` 零错，`node scripts/release-check.mjs` PASS。
  口径与处置建议：`docs/schedule-semantics-20261219.md`。（`f82c2a4`）

- 方向表快照进仓：`scripts/dump-direction.ts` 把「项目方向」表按真时刻拉成一份可验的快照
  （`.artifacts/direction/<表>_<YYYYMMDD_HHMMSS>_live.ndjson` + manifest），落完即验五道闸——
  manifest 在不在、行数与 `records_count` 是否一致、每行是不是合法 JSON 且带 `record_id`、
  文件头有没有 BOM、`has_more` 是否为 false（一页不是一张表）；任一不过即退出码 1，不留半份快照。
  **为什么**：所有下游的数（漂移行、observed/ignored、切 auto 的开关数）都读这份转储，而它过去是
  手敲 `lark-cli` 留下的——快照比表旧时，数字仍是「实测的」，只是量的不是今天的表，这比算错更难发现。
  实测（2026-12-17，rev 5776，110 行）：两周多里表从 84 行长到 110 行，漂移 20 → 28 行、
  observed 3 → 10、ignored 15 → 2（其中 4 条 `action-needs-decision` 因「动作类型」列被填上而消失）、
  切 auto 会起活的行 3 → 8（改列后 7）；新旧两份快照的逐行差异与口径见 `docs/direction-snapshot.md`。
  测试：全仓 436 passed（31 files），`tsc --noEmit` 零错。

- 复核单：切 auto 会起活的那几行，连同证据与一格待填的结论。`scripts/drift-fix-plan.ts --review`
  只列真正会起活的行，`--review-csv` 出可填的 CSV，`--review-rate` 读回来算一致率（**不需要表**：
  它答的是一份文件的事）。方向表问的「切 auto 后开关数与人工复核一致率」——开关数已量出（3 → 5），
  一致率要人给标签，仓里把面缩到最小、把算法备好：**「待定」与空格不进分母**（没判的不算判错，
  否则是拿没做完当不一致），**不认识的结论是错不是待定**（打错字不能悄悄变成一个结论；退出码 2，
  并报出是哪一行哪个值）。
  实测（2026-12-15，同一份 2026-11-29 dump，84 行）：复核单 5 行（现表 3 · 改列后 5）。
  **一致率这一栏在有人复核之前是空的**——文档里那个 67% 是拿填好的样本走了一遍流程的演示，
  不是人的复核结果。
  测试：全仓 425 passed（30 files），`tsc --noEmit` 零错，`node scripts/release-check.mjs` PASS。

- 漂移的交接单：日志与审计说得出「改哪一格」，但人还得自己把命令拼出来——
  `scripts/drift-fix-plan.ts --sheet` 按危害排序、每行给一条现成的 `patrol report --action-type`
  命令，**只印不跑**（改列是人的动作，本仓任何路径都不代劳）。危害分级由
  `src/core/drift-fix.ts` 的 `driftRisk()` 判，依据两样：分歧的方向（列放行还是列挡住）与行的日程
  （在跑还是停跑）——`looser-running` / `tighter-running` / `looser-stopped` / `tighter-stopped` /
  `harmless` 五档；漂移行日志另带 `actionRisk`，`policy-audit` 按此排序，故「先动哪一行」不用人再排一遍。
  **只有改列有命令**：改「下一步」是人改表的文本，没有命令可代劳，那几行只给「该改哪一格 + 原文 +
  另一条路」。表与库从 dump 自带的 manifest 读，不必手填（手填错表就写错行）。
  实测（2026-12-15，同一份 2026-11-29 dump，84 行）：漂移 20 行——tighter-running 4 · looser-stopped 1 ·
  tighter-stopped 2 · harmless 13；**「危险」档今天是空的**（唯一一行「列放行」的行停跑，属潜伏）；
  机械改法 14 行（一条命令一行），另 6 行要人改写「下一步」。
  更正前文一处措辞：`reczz28Z0KtPVs4e`（列 `repo-code`、词表 `field-ops`）**停跑**，故是潜伏而非
  「正等着无人值守地跑」。
  测试：全仓 417 passed（29 files），`tsc --noEmit` 零错，`node scripts/release-check.mjs` PASS。

- 漂移修法进了决策日志：漂移行的日志带上 `actionFix`——该改哪一格、改成什么、为什么、另一条路，
  故 `policy-audit` 读日志即得答案，不必回表（算修法的是手里有行各格的 `src/runner.ts`，
  `src/core/drift-fix.ts` 的 `loggableFix()` 把它压成日志形状）。同时补上一个 `updated` 事件：
  行留在漂移集合里而内容变了（行的各格每轮都被改写），旧状态机只记 `added` / `removed`，
  会把首轮那个已经换掉的答案一直留着；现按每行内容摘要（分歧 + 推荐改法）写一行新的，审计回放时
  `updated` 与 `added` 同义（取最新那行）。摘要**不含** `why` 文本——改个说法不是改答案，
  摘要跟着动会让集合看起来一直在变。
  实测（2026-12-11，同一份 2026-11-29 dump，84 行）：漂移 20 行照旧，日志逐行印出改法，
  `policy-audit` 的漂移一节直接给出「改 动作类型 := X（class）」；
  另量了切 auto 的开关数：现表 admitted 3，改列后 admitted 5——即「改列」会把无人值守的开关数从 3
  抬到 5；auto 下 `ticket-already-open` 会挡住指向同一仓的另一行（observe 下不开票，故不挡）；
  `pnpm typecheck` 零错、vitest 409 passed（28 files）、`node scripts/release-check.mjs` PASS。

- 漂移从「点名」推到「可执行」：`src/core/drift-fix.ts` 给出每一行该改哪一格、改完会怎样；
  `scripts/drift-fix-plan.ts` 在内存里把每种改法各跑一轮。判据只有一条——**两读在争什么**：
  `plan`（词表读的是「下一步」，争的是这一步的措辞 vs 行的性质）、`state`（词表读的是
  「用户批注 / 审批状态 / 授权边界」，争的是行现在卡在哪 vs 行的性质）、`placeholder`（列写的是
  `unclear`，占位不是判断）。每类给出该动的那一格与另一条路；效果由 Gate 自己的准入规则量出来，
  不是推的——`src/core/policy.ts` 新增导出的 `refuseActionFact()`，Gate 内部改调它，故本仓没有
  第二份准入判据。一条硬规矩：推荐若是「人改写下一步」，其效果不可测，一律记「?」，不许借另一条路
  的数字充数。
  实测（2026-12-08，同一份 2026-11-29 dump，84 行）：漂移 20 行按类 `plan` 15 · `state` 2 ·
  `placeholder` 3；改列把漂移清零（20 → 0）且 observed 2 → 5；只改状态格几乎不动判决
  （observed 2 → 2、漂移 20 → 18，因为 Gate 读的是列，销掉一条批注不改变「列说了算」）；
  14 行可测行里 6 行准入与否翻转、6 行只换拒因、2 行怎么改都不动判决；另 2 行「动作层会放行、
  轮次仍拒」（`read-only-direction` / `schedule-stopped`）——动作层说会放行 ≠ 轮次会跑。
  只读：改法只作用于内存副本，轮次跑在临时文件上，表一个字节都不写。
  测试：全仓 404 passed（28 files），`tsc --noEmit` 零错，`node scripts/release-check.mjs` PASS。
  读法与数字：`docs/action-drift.md` §5。

- 「动作类型」列的异常自检（只提不改列）：`src/core/action-drift.ts` 用同一对读法把每行再读一遍——列读法
  `readActionCell()`（词表事实源）与词表读数 `inspectAction({actionType: undefined, …})`（把列当空读）——
  两读皆合法而 kind 不同即为漂移。方向分三档：`column-looser`（列放行了词表说不能无人值守做的事）、
  `column-tighter`（列挡住了本可自动推进的活）、`column-other`（kind 偏了）；读数来自全行，不只「下一步」，
  故「用户批注」里没销掉的「等用户拍板」也会被点名。漂移以集合状态机写进决策日志（`verdict=drift`、
  `reason=action-column-drift`；首轮 `snapshot`、其后 `added` / `removed`、不变则 12 小时 `heartbeat`；
  集合级标记 `triggerId=drift-set` 不计作一行，空集合也写 count=0 的 snapshot 供重启清场），
  `scripts/policy-audit.mjs` 增列漂移行与集合指纹。**只提不改列**：本仓任何路径都不回写「动作类型」，
  改列只有人（或人授权的 agent）显式改那张表；判决也一行未动——漂移行照旧按列判。
  实测（2026-11-29 方向表 dump，84 行）：列已填且合法 82、与词表一致 43、漂移 **20**、词表读不出 19、
  列空 2、列值非法 0（82 = 43 + 19 + 20 对得上）；漂移按读数来源 `下一步` 18 / `用户批注` 2，按方向
  `column-other` 13 / `column-tighter` 6 / `column-looser` 1；在跑 10、已停跑 10。最该看的一行仍是
  `reczz28Z0KtPVs4e`（列 `repo-code`，词表 `field-ops`，读数来自「下一步」的现场导入）。
  `scripts/local-json-round.ts` 增 `--log <path>`（本轮决策落 JSONL，追加写）与报告的漂移一节。
  测试：全仓 393 passed（27 files），`tsc --noEmit` 零错，`node scripts/release-check.mjs` PASS。
  读法、边界与数字：`docs/action-drift.md`。

- `scripts/scope-audit.ts` 相对路径回退：`pathsIn()` 要求盘符，行内写成 `02_项目推进/Get-RemoteAccessReadiness.ps1`
  的路径对它是空气——这 2 行因此长期停在 `silent`/`unnamed`。新增 `relativePathsIn()`（兄弟读者，读「至少一个
  分隔符、无盘符、无 scheme」的 token，URL 与绝对路径内部片段都进不来）与 `locateRelative()`（把 token 钉到行
  自己的 root 上，只在存在且不逃出 root 时算证据）。新读者只能产生 `aligned`，产生不了 `drift`；没接住的
  token 进 `unresolvedRelative`，不计数（报告限条展示，`--json` 存全量）。rev 4419 同 dump 前后：
  `aligned 2 → 4`、`unnamed 12 → 10`、`drift 1 / no-root 4 / silent 59` 不动；due 12 行 `unnamed 3 → 2`、
  `aligned 0 → 1`。移动的是 `reczz28QkmRdCFEv`（→ `02_项目推进/Get-RemoteAccessReadiness.ps1`）与
  `reczz28VAJ2lYf2L`（→ `docs/fangzheng-epaper-zhaotong-20261103.md`），两行都是「只有相对证据」。
  `scripts/scope-backfill.ts` 改为复用同一读者（`relativeHints` 签名不变），`silent-but-relative` 计数改名
  `relative evidence`——那些行不再是 silent。`tests/scope-audit.spec.ts` 22 → 30 passed；全仓 355 passed
  （24 files），`tsc --noEmit` 零错。读数与读法：`docs/local-json-round.md`「2026-11-28（五）」。

- `scripts/scope-backfill.ts` + `tests/scope-backfill.spec.ts`：把「补写仓名」这条最便宜的修法当实验跑一遍——只读，
  在内存里往 `下一步` 末尾拼一句 `（本行在本仓推进：<仓名|仓路径>）`，再用同一个 `readScope()` 读回来，
  给出 before/after 判决。rev 4419（due 优先，3 行）实测：baseline `unnamed 3` → 补仓名 `silent 3` →
  补仓路径 `silent 3`——**没有一行落到 `aligned`**。原因是这 3 行的格写 `D:\BaiduSyncdisk\Obsidian Vault\当前项目`，
  `pathsIn()` 的 token 断在第一个空格，读回来是 `D:\BaiduSyncdisk\Obsidian`（不存在）→ 不算证据；
  脚本用 `rootUnreadable` / `readable` 把这种「哑形式」记成事实而非失败。对照组（`articleeditor-tmp` 这类
  无空格 root，off 行）补仓路径确实 3/3 落到 `aligned`，但那是自证：写进去的就是被检查的那个 cell，
  且两种形式都产生不了 `drift`——回填能制造一致，不能纠正错格。另一条读数：行内已经写了仓内相对路径、
  只是没有盘符的行（`reczz28QkmRdCFEv` 的 `02_项目推进/Get-RemoteAccessReadiness.ps1`），表内
  `silent`/`unnamed` 里共 2 行——读相对路径不用改表。表级：`rows 78 · rooted 43 · root unreadable 4`。
  测试 14 例；`node node_modules/vitest/vitest.mjs run` 347 passed（24 files）。读数记在
  `docs/local-json-round.md`「2026-11-27」。

- `scripts/scope-audit.ts` 的新一档 `unnamed`：`仓库路径` 解析出目录、`下一步` 一个存在的目录都没写时，
  再把目录名拿到行的自身文本（标题 + `简要描述` + `下一步`）里找一遍——找不到就说明「仓库格是默认值，
  不是声明」`reczz28QOfrbeaIn` 就是这一形状（格写 vault，散文只谈 patrol 脚本与 `[preflight]`）。
  比较先折叠大小写与标点，复合名允许按段命中（`articleeditor` ≅ `articleeditor-tmp`），通用段
  （`tmp`/`src`/`docs`…）不许单独顶替仓名，短于 3 字不比；判定顺序不变，`unnamed` 只可能出现在原本的
  `silent` 里，且它是嫌疑不是证据。rev 4419 实测：`rows 78 · aligned 2 · drift 3 · no-root 2 · unnamed 19 ·
  silent 52`，`due 12 · unnamed 3 · silent 9`；due 集那 3 行全指向 Obsidian vault。
  测试 `tests/scope-audit.spec.ts` 15 → 22 passed；`npx vitest run` 333 passed（23 files）。
  读数与读法记在 `docs/local-json-round.md`「2026-11-26（三）」。

- `scripts/scope-audit.ts` + `tests/scope-audit.spec.ts` + `docs/split-proposals.md`：量「行的 `仓库路径` 是不是它
  `下一步` 真正动的目录」。判据只一条——`下一步` 里写出、且磁盘上真实存在的目录，是否落在该行 `仓库路径`
  的候选目录里；不存在的 token 单列 `unreadable`，永不计入 `drift`（散文噪声不是事实）。四种判定分开：
  `aligned` / `drift` / `no-root`（写了目录但格里没有仓）/ `silent`（一个目录都没写）。rev 4419 实测：
  `rows 78 · aligned 3 · drift 3 · no-root 2 · silent 70`，due 集 `12 · aligned 0 · drift 0 · no-root 0 · silent 12`
  ——所以「不一致」的答案只能是下界（3 行），due 集 12 行全部不可判定；`reczz28QOfrbeaIn` 那种「仓写 vault、
  脚本在 `D:\_codex-control`」的错落在 `silent` 里，本脚本抓不到，是 `silent` 这个类本身在说话。

- `rewrite-rehearsal` 的**拆行提案**（`rehearseSplits()`，同脚本同测试）：两行 C 类各拆成「仓内半行 + 等人
  半行」，四个半行都按 Gate 的 `inspectAction()` 读（带列 / 纯词表各一次），并核对每个半行引用的段落都是原行
  `下一步` 的逐字子串——提案只能搬动原行写过的事，加一件新活会以 `clauses not traceable` 变红。
  rev 4419 实测：`splits 2 · in-repo halves dispatchable 2/2 · waiting halves refused 2/2 · clauses not traceable 0`；
  仓内半行分别读成 `repo-doc` / `repo-test`（后者纯词表只有 `repo-code`，要写 `动作类型` 才读成测试），
  等人半行分别被 `secret` / `field-ops` 拒且 `巡检间隔 0`。提案全文与字段值在 `docs/split-proposals.md`，
  **未在表里建行**。

- `scripts/rewrite-rehearsal.ts` + `tests/rewrite-rehearsal.spec.ts` + `docs/local-json-round.md`：把 C 类 3 行的
  「改写 `下一步` 能不能翻成 `repo-*`」变成可复跑的演练。每行四份读数——`now`（列优先）、`after`（改写后
  清空 `动作类型`，只让词表判）、`after + cell`（保留原列值）、`control`（把触发拒绝的原句逐字塞回 `下一步`，
  必须仍被拒，否则「翻」只是删词）。只读：不写表、不开 Ticket、不改文件；退出码 0 = 测量有效（对照组都回到
  拒绝），翻几行是报告里的答案，不由退出码代判。rev 4419 实测：`prose flips 1/3 · controls refused 3/3 ·
  rows that would be repo work 0/3`——`reczz28QOfrbeaIn` 词表翻到 `repo-code`（命中「写回」）但 `动作类型`
  列写死 `release` 仍被拒；`reczz28SSxObE9Ec` 把「等人拍板」搬进 `用户批注` 后照样判 `decision`（该字段是
  `decision` 的拒绝字段）；`recvuOzY5dp9MR` 被自己 2026-10-31 的「待批三问」历史批注钉住，去掉历史同一改写
  才读到 `repo-doc`。结论写进 `docs/local-json-round.md`：3 行里没有一行靠改 `下一步` 就能进 observed。

- `local-json-round` 的**动作层逐行报表**：`actionLayerRows()`（`scripts/local-json-round.ts`）把 `ignored`
  里的动作层拒绝行（六个 `action-*` 理由） joins 回源行，对每行同时算两份读数——Gate 的
  （`itemActionFact()`，列优先）和把 `动作类型` 清空后的纯词表读数，据此给出 `cellWritten` / `cellIsGap`
  与 `proseKind`。报告新增 `--- held by the action layer, by row ---` 段：每行写 `cell=<kind>` 或
  `cell=(blank)`，并注明「prose agrees; filling it changes nothing」/「a repo kind written here would win」，
  头行给出 `cell already answers N/M | cell is the gap K/M`；`--json` 多一个 `actionRows`。
  量的是「补『动作类型』列能不能把行翻成 observed」——列已写过时，补列是覆盖而不是补全。
  rev 4419 实测：动作层 `11` 行里 **`cell is the gap 0/11`**，11 行的列值都与词表独立读数逐行相同，
  所以「补列即可转 observed」在这个 due 集上是 0 条；能翻的只有 3 条「格子里夹带可执行动作」的行，
  办法是改写/拆分 `下一步`。

- `scripts/local-json-round.ts` + `tests/local-json-round.spec.ts` + `docs/local-json-round.md`：在 `local-json`
  源上**真跑一轮** Policy（`Engine` + `DirectionPolicy`，observe），把 `ignored` 按理由拆开，并算出「被仓库事实
  拦住的行」占 `ignored` 的比例——`repo-path-ambiguous` / `repo-missing` 两种人改法不同的形状单独计数，
  其余仓库事实合并成 `other`，allowlist 层（`repo-allowlist-unset` / `repo-not-autonomous`）不计入（那些行
  根本没被探过）。转储先按 `BitableSource` 的列映射转成本地 JSON 再由 `LocalJsonSource` 读回，多段单元格只取
  第一段（与源一致）并单独计数；`--any-repo` 是量仓库事实层的诊断开关，`--json` 带逐行 `decisions`。
  不派发、不回写。rev 4419 实测：`rows=78 due=12 stopped=66`，`ignored=12` 里仓库事实 `1/12 = 8.3%`
  （ambiguous 0、missing 0、`repo-not-cloned` 1），动作层 `11/12 = 91.7%`（needs-secret 4 / release 3 /
  needs-decision 2 / field-ops 1 / unclear 1），`observed=0`。表级那 2 格 `repo-path-ambiguous` 都是停跑行，
  排期就被挡下，所以进不了本轮的 `ignored`。

- `repo-cell-audit` 的**按动作归类**：新增 `fixActionOf()` + `FIX_ACTIONS`，把 Gate 的拒绝词表翻成「人要做的事」——
  `fill-cell` / `write-absolute-path` / `point-to-directory` / `clone-repo` / `restore-path` /
  `drop-annotation` / `split-cell`。拒绝理由与人工改动不是一一对应（`repo-path-ambiguous` 既可能是「一仓夹注记」
  也可能是「一格两仓」），所以报告除了 reason 计数再打一段动作计数，每个 offender 行也带 `action`，`--json` 多
  `byAction`。rev 4419 实测：`fill-cell 9 / restore-path 3 / clone-repo 2 / split-cell 2 /
  point-to-directory 1 / write-absolute-path 1 = 18`，与 reason 计数逐项对得上（`rows=78 pure=60` 不变）。
  Gate 未动——拒绝理由已带计数发布在 `docs/policy-v4-triage.md`，这是报表关注点。
  `scripts/repo-cell-audit.d.mts` 同步补 `FixAction` 类型。（`2e10308`）

- `仓库路径` 的 `标签: 路径` 解析：`src/core/repo-facts.ts` 新增 `splitSourceLabel()`，把
  `OpenEyes: E:\gitAll\openeyes` 这类前缀读成来源标签（进 `candidates[].label`），不再把标签当路径。
  此前冒号被读作注记起点，`reczz28Wyptt06nD` 的四路来源全部退化成 `unresolved` 候选——四个目录都在盘上，
  报表却说四个都解析不出来。认标签的四个条件：前缀无路径分隔符、不是单个盘符（`D:\x`）、≤60 字、
  冒号后确实是本地绝对路径 / URL / `未克隆` 标记。标签不参与歧义判定：单条 `前端: D:\x` 是
  `repo-exists-ok`，多条带标签的不同路径仍 `repo-path-ambiguous`。rev 4419 前后对比
  `rows=78 pure=60 offenders=18` 不变（那两格本来就是「一格多仓」），变的是 offender 的候选可读：
  四个 `directory` + 各自 label，`Test-Path` 四个 `True` 一致。`repo-cell-audit` 的报告行改为
  `标签 → "路径" kind`。（`6c96cd9`）

- `scripts/repo-cell-audit.mjs` + `tests/repo-cell-audit.spec.ts` + `docs/repo-cell-audit.md`：用 Gate 自己的
  `inspectRepoPath()` + 真实文件系统逐行体检方向表 `仓库路径`，把每格判成 `pure`（文本与 `normalizedPath`
  逐字节相同）/ `normalized`（唯一目录但文本需整理）/ `offender`（空、多仓、带注记、文件、缺失、未克隆、
  相对路径，各自保留 `reason`）。`--strict` 让「没有一格写多仓」成为可复用闸门（退出 1），`--json` 供脚本消费。
  rev 4419 实测：78 行 `pure=60 / normalized=0 / offenders=18`，其中 `repo-path-ambiguous` 2 格
  （`reczz28QlJEjtOYY` 的 `mpd + mpd-front`、`reczz28Wyptt06nD` 的四路标签来源）——这就是「建纯路径列」
  诉求目前的存量。只读，不改表、不派发。（`2e9c356`）

- 结构化「动作类型」列：`DirectionItem.actionType`（可选）+ `BitableSource` 读取方向表同名列（列不存在或
  单元格为空 ⇒ `undefined`，不报错）。`inspectAction()` 先读这一列：合法值就是 `kind`，`source='column'`，
  词表不再改判（`下一步` 写「发版」也不改）；列缺失/为空才退回词表，`source='text'`，并在 `reason` 里
  写明「列值为空，已退回词表推断」；列值大小写与首尾空白容错，**非法值判 `unclear`**（不退回词表，
  否则打错字会被重新读成 `repo-code`）。`ActionFacts.source` 是新的可读标记，决策日志每行带 `actionSource`，
  `scripts/policy-triage-check.mjs` 的 `action:counts` 分别报 `source-column` / `source-text` 两个数。
  `itemFingerprint()` 纳入 `actionType`：列值被写入或改正会生成新 Trigger，列缺失时 id 与之前完全一致。
  `acceptMode` 仍为 `observe`，`auto` 仍为 0；方向表实际回填前，78 行仍是 `source-text`（`source-column=0`）。

- Policy `v4`：新增 `schedule-stopped`。`巡检间隔(分钟)` 作为结构化事实进入 `DirectionFacts`，
  `0`/空（表内约定即停跑，`巡检占用` 列写明 `0=禁用巡检`）在 Gate 第一道行级检查被拒；
  事实缺失同样拒绝（与 v3 的 `repo-allowlist-unset` 同一条理由）。`0` 不再被读成“每轮”。
  `Config.policyVersion` 默认从 `v3` 升到 `v4`；`inferredRules` 未放宽，`acceptMode` 仍为 `observe`。
- `docs/policy-v4-triage.md`：2026-11-10 那 68 条 would-accept 的逐条定性（excluded 56 / approval 10 /
  read-only 2 / auto 0）、判定口径与代码落点的对应、日志/表不一致、以及 Policy 仍未拿到的
  事实清单（`repo-exists`、动作类型、纯路径列）。
- `scripts/policy-triage-check.mjs` + `tests/policy-triage-check.spec.ts`：用同一份日志与方向表
  重算逐条表的覆盖、词表、可结构化的口径与 `triage-summary` 计数，文档与数据一处不一致即非零退出。
- `repo-exists`（Policy v4 补齐的仓库事实）：`src/core/repo-facts.ts` 把方向表 `仓库路径` 的**原始单元格**
  读成 `exists / kind / normalizedPath / reason / candidates`，处理目录、文件、相对路径、空值、多行/多路径、
  Windows 路径与带说明文字的单元格；拿不准就 fail-closed（`repo-path-ambiguous`、`repo-path-relative-unresolved`、
  `repo-path-unreachable` 各自成词，不与 `repo-missing` 混用）。`DirectionFacts.repoExists` 承载该事实，
  Gate 在仓库白名单之后读它：`reason !== 'repo-exists-ok'` 即拒，缺事实报 `repo-exists-unknown`。
- `scripts/policy-triage-check.mjs` 新增 `repo:table` / `repo:counts` / `repo:tally`：用 Gate 自己的
  `inspectRepoPath()` 重算 `docs/policy-v4-triage.md` §6.1 的 8 条候选与 §5 的 68 条分档，
  文档、机器可读块与探测结果三处必须一致。

- `action-type`（Policy v4 补齐的动作类型事实）：`src/core/action-facts.ts` 把方向表的 `下一步` /
  `简要描述` / `用户批注` / `授权边界` / `贡献类型` / `审批状态` 读成
  `kind / matched / evidence / field / reason / alternatives`，判定 `repo-code` / `repo-test` /
  `repo-doc` / `field-ops` / `release` / `secret` / `config` / `decision` / `unclear`。准入只认
  `下一步`，拒绝可来自任何一格，最严者胜，无证据即 `unclear`（绝不默认 `repo-code`）。
  `DirectionFacts.actionFacts` 承载该事实，Gate 在仓库层之后读它：非仓内 kind 各有独立理由
  （`action-field-ops` / `action-release` / `action-needs-secret` / `action-needs-config` /
  `action-needs-decision`），缺事实报 `action-facts-unknown`，事实自相矛盾报 `action-unclear`。
  `acceptMode` 仍为 `observe`，`auto` 仍为 0。
- `scripts/policy-triage-check.mjs` 新增 `action:counts`：用 Gate 自己的 `inspectAction()` 重算方向表
  78 行的动作类型，与 `docs/policy-v4-triage.md` §6.2 的 `triage-action` 块逐项核对
  （unclear 19 / secret 12 / decision 11 / field-ops 10 / release 10 / repo-code 9 / repo-doc 3 /
  repo-test 2 / config 2）；文档块缺失或与表不符即非零退出。
- `docs/policy-v4-triage.md` 新增 §6.2：动作类型的字段、准入与拒绝的不对称规则、78 行实测与残余风险
  （词表会漏判，彻底消除仍需方向表新增结构化「动作类型」列，本模块届时降级为该列的预填工具）。

### Changed

- `scripts/` 层的日程判定统一到三态词表：新增 `scripts/schedule-families.ts` 作**转手层**——
  `scheduleStateOfCell()` 把单元格原文交给 `src/core/schedule.ts` 的 `scheduleStateOf()`，
  `scheduleFamilies()` 把行分成**停跑族**（`stopped-set` / `verdict=stopped`）与**未填族**
  （`unset-set` / `verdict=unset`）两个族，集合 id 沿用引擎的既有约定。
  此前 `scripts/` 里的旧折叠（`intervalMin > 0` 那一族写法）把「未填」一并算成「不跑」，
  于是审计与交接单里**「忘了填」与「被人明确停跑」长得一模一样**，人无从知道该去补哪一格。
  改后：`scripts/policy-audit.mjs` 的 `VERDICT_ORDER` 增 `unset`（审计两族都回放）、
  `scripts/local-json-round.ts` 改用 `itemIsUnset()` 并把未填族交给 `engine.runRound()`、
  `scripts/drift-fix-plan.ts` / `scripts/policy-triage-check.mjs` 不再各写一遍旧折叠，
  `scripts/scope-audit.ts` / `scope-backfill.ts` / `trigger-delta.ts` 的「是否到期」改判
  `scheduleState === 'set'`（只有 `set` 能到期）。实测：同一张表旧折法报 `stopped=90`，
  按三态应是 **69 停跑 + 21 未填**。测试：新增 `tests/scripts-schedule-vocabulary.spec.ts`。

- AGENTS.md / README.md 对外口径同步三态：新增 `schedule-unset` / `verdict=unset` 与两个 reason、
  集合标记三族（`stopped-set` / `unset-set` / `drift-set`）、测试数改实测 33 文件 470 例，
  并点明「`scripts\` 没有类型门禁」这句话只对**新写的、没人 import 的脚本**成立
  （门禁按 import 图走，不按目录，见 AGENTS.md §7.22）。

- 「停跑」从一个词变成一族：显式 `0` 仍是 `schedule-stopped`（**语义一字未动**），未填改为
  `schedule-unset`。日程层仍是闸门第一道（`src/core/policy.ts:182-183`），两条 reason **共用一条
  规则、不共用一个词**——读日志的人必须能一眼分出「有意停的」和「忘了填的」，这正是这一层存在的理由
  （`src/core/policy.ts:235-239`）。`docs/policy-v4-triage.md` 同步两处语义：§2 口径表把「0 或空」
  拆成「0 → `schedule-stopped`」与「空 → `schedule-unset`」，§7 那条「巡检间隔『0』与『空』的区分」
  由「缺的事实」改为「已落地」。**该文档的日期化数字（68 条 / `excluded 56` /
  `replay-v1-schedule-stopped=56`）一个未动**：拿它自己声明的基线（rev 4402）重算，
  `table:structure` 与 `summary:counts` 双双 ok，即本次改动没有动过那些数；而带 `--table` 对更新
  的快照重算会 FAIL，成因是表自己长了（78 → 84 → 110 行、3 行间隔格被改）与 E 盘未挂载，
  与本次改动无关（逐条查清见 `docs/schedule-semantics-20261219.md` §6）。
  **已知缺口（`scripts/` 侧，本轮未改）**：`local-json-round.ts:415`/`:458` 不传 `unset` 族、
  `policy-audit.mjs:20`/`:161` 不回放 `unset`、`policy-triage-check.mjs:242`/`:252` 留着旧读法
  `if (!(interval > 0))`。故 `local-json-round` 那条测量路径下，21 行未填在决策日志里**一行都不出现**
  （实测 `verdict=unset` 计 0）；生产路径（`src/runner.ts:45`/`:84`）是传了的。
  口径与处置建议：`docs/schedule-semantics-20261219.md`。（`f82c2a4`）

- 停跑决策日志改为集合状态机：首轮写 `stoppedEvent="snapshot"` 全量（每行仍是 `verdict="stopped"` /
  `reason="schedule-stopped"`，Policy v4 语义不变），之后只在新增停跑行写 `added`、恢复运行写
  `removed`、集合不变且达到 `stoppedHeartbeatMs`（默认 12 小时）时写一条 `heartbeat`；每条带
  `stoppedCount` 与按 `recordId` 排序的 `recordId + intervalMin` SHA-256 指纹。心跳按真实时间而非
  轮数计，避免 `roundIntervalMs` 改变后新鲜度漂移。`scripts/policy-audit.mjs` 重放
  `snapshot / added / removed / heartbeat`，一次列出当前停跑行，并额外输出 `stoppedState`；旧日志
  无 `stoppedEvent` 的行仍兼容读取。`stoppedState` 增加两项核对：`heartbeatMatches`（最新心跳
  指纹与回放集合是否一致）与 `orphanRemovals`（无对应加入行的移除，提示日志被轮转或截断）。行级事件另带 `stoppedSince`（本进程首见停跑时刻）：真实停跑时刻不晚于它，故该字段是起点的上界、由它算出的停跑时长是下界；重启会把该值重基到较晚的快照时刻，`scripts/policy-audit.mjs` 须在同一份日志里对同一行保留更早的值（`earliestSince` 跨 snapshot 轮保留，仅 `removed` / `added` 重置），否则停跑时长被低估。首轮即使停跑集合为空也写一条集合级 `snapshot` 标记（`triggerId=stopped-set`、`stoppedCount=0`）：重启后没有停跑行时，这条空快照是审计清掉上一进程遗留停跑行的唯一依据，不留痕回放就永远留着旧行，且该标记本身不计作停跑行。
- `DirectionPolicy.refuseAction()` 接受来自 `动作类型` 列的仓内 kind：列值没有命中词（`matched` 为空）
  仍然放行，但要求 `source='column'` 且 `field='动作类型'` 且 `evidence` 非空；声称来自列却不带内容的事实
  仍是 `action-unclear`。词表推的 `repo-code` 缺 `matched` 依旧被拒。
- `itemFingerprint()` 纳入 `intervalMin`：停跑→恢复会生成新 Trigger，否则恢复的行永远被判为重复事件。
- `itemFingerprint()` 纳入仓库存在性（`exists` / `missing`）：仓被克隆回来后重新判定，而不是被当成重复事件。
- `DirectionPolicy.gate()` 的仓库层变成两步：白名单（`repo-allowlist-unset` / `no-repo-path` /
  `repo-not-cloned` / `repo-not-autonomous`）→ 存在性（`repo-exists-*`）。仍保持 `observe`，没有任何行切到 auto。
- `itemIsDue()` 不再把 `0`（停跑）当 60 分钟：`interval <= 0` 返回 `false`，停跑行不再每轮进 `runRound()`
  被 Gate 拒一次。可见性没有跟着丢：`PatrolRunner.runOnce()` 把停跑行作为 `stopped` 触发集交给同一轮，
  `Engine.runRound(now, { stopped })` 把停跑行记成 `verdict: "stopped"` / `reason: "schedule-stopped"`
  （`recordId` + `intervalMin` 原值，`RoundSummary.stopped` 计数；记录时机见上方状态机），不调 Assessor、不开 Ticket；
  `evaluated` 只数真正判过的行。决策日志行同时新增 `recordId` / `intervalMin`。`Policy.gate()` 语义与
  reason 一字未动。`docs/policy-v4-triage.md` §6.3 / §9.1 记录口径与一轮 78 行实测（66 stopped / 12 进 Gate /
  0 次 Assessment），`scripts/policy-audit.mjs` 新增 `stopped` 列表与计数。
- `patrol row <id>` 的 `巡检间隔` 显示改为 `停跑（0/空）`，不再写“每轮”。
- `scripts/release-check.mjs`：发布前一条命令完成 `pnpm typecheck` / `test` / `build`、`pnpm pack`
  到系统临时目录、tarball 必需内容（`package.json`、`lib/index.js`、`lib/index.d.ts`、`lib/cli.js`、
  `cordis.patch.yml`、`README.md`、`CHANGELOG.md`、`skills/dsh-patrol/SKILL.md`）与禁入内容
  （`src/`、`tests/`、`scripts/`、`schemas/`、`node_modules`、压缩/日志/临时残留）的校验，并从解包目录
  真实启动 `lib/cli.js`，最后核对 `package.json.version` 等于 `CHANGELOG.md` 最新 `## [x.y.z]`。
  通过时打印 `RESULT: PASS` 与一行 JSON（含 tarball SHA256、字节数、文件数），失败非零退出并指出
  具体检查项；临时目录无论成败都清理（`--keep-temp` 可保留）。不发布、不改 registry、不打 tag。
- README 的 Verification 段补上这条命令，并写清它验证什么、不验证什么。


### Fixed

- Linux CI（ubuntu-latest）的 `test` 步骤连红四周（自 243c89b / 2026-11-21 起，b4124c4 仍红）：10 条失败
  （9 条 `tests/scope-audit.spec.ts` + 1 条 `tests/scope-backfill.spec.ts`）——`scripts/scope-audit.ts`
  的路径判定是宿主绑定的：`PATH_TOKEN` 只认盘符（Linux 上的 `/tmp/...` 匹配不上 → 全判 `silent`），
  `contains()` / `locate()` / `locateRelative()` 用的 `node:path` 是 host api（Linux 上 `D:\...` 的
  `relative()` 得 `../...` → false）。改成 `pathApi(text)` 按形状选 api（盘符、UNC → win32，其余 →
  posix），四处全换；`PATH_TOKEN` 加 POSIX 绝对路径分支（lookbehind 挡相对 token 尾与 URL）。
  两条新用例在任意宿主上钉两种形状。测试：`tsc --noEmit` 零错；vitest 438 passed（31 files）。
- 真仓测试撞 5 秒默认超时，把发布闸门随机刷红：`tests/remote-facts.spec.ts` 与
  `tests/repo-remote-audit.spec.ts` 的用例在临时目录里跑**真 git**（`init` → `config` → `commit` →
  `push` → `fetch` → 设 upstream，十几次进程启动），vitest 默认每例 5 秒，机器一忙就超——失败与被测
  代码无关，`node scripts/release-check.mjs` 会随机 FAIL。给这几例显式 30 秒预算
  （`REAL_GIT_TIMEOUT_MS`），不去调全局 `testTimeout`（那会把别的用例的失败也一起拖长）。判据：
  报错是 timeout 而非 assertion，即预算问题，不是逻辑问题。

## [0.1.0] - 2026-11-11

首个可安装版本。Policy 版本为 `v3`，仓库白名单默认拒绝（fail-closed）。

### Added

- 配置项 `allowAnyRepo`（默认 `false`）：唯一能回到 v3 之前「任意仓库」规则的开关，
  不会被「`autonomousRepos` 为空」隐式打开（`src/index.ts:61`，`d077529`）。
- `Ticket.repoPath`：Ticket 记下它是为哪个仓库开的，`ticket-already-open` 才能按仓判定，
  而不再按「进程内有任意 open ticket」判定（`src/core/model.ts:84`，`fc36f15`）。
- `docs/policy-v3-allowlist.md`：v3 白名单的口径、16 条 would-accept 行的逐条归类、
  前缀比较规则，以及同仓并发演练的细则（`d077529`、`fc36f15`）。
- `scripts/same-repo-rehearsal.ts`：走 Engine 真实路径（`runRound()` → `Policy.gate()` →
- `patrol` 命令行（`bin`）：`rows` / `row <id>` / `report <id>` 三个命令，直接使用 `SourceProvider`
  契约；`report` 默认给「外部成就」追加带时间的结果，`--replace` 才覆盖。`local-json` 源新增可写变体
  `LocalJsonFileSource`，无飞书账号也能把一轮完整走完。
  `Assessor.assess()` → `openTicket()` → sink）的五个同仓场景演练，全 PASS 退出码 0
  （`fc36f15`）。
- `scripts/shadow-run.mjs --any-repo`：诊断用的显式 opt-in，脚本自己打印
  `[allowAnyRepo: diagnostic opt-in]`；默认仍然按 v3 拒绝（`d077529`）。

### Changed

- `policyVersion` 默认值由 `v1` 改为 `v3`：未写这一项的存量配置升级后按 v3 口径判定，
  每个 Mandate 仍然记录它被授予时的版本（`src/index.ts:40`，`d077529`）。
- `autonomousRepos` 为空不再是「不限制仓库」，而是 `repo-allowlist-unset`：empty 是遗忘
  配置的样子，把它读成「全部允许」正是 v3 要去掉的 fail-open 默认（`src/core/policy.ts:153-156`，`d077529`）。
- `ticket-already-open` 从「进程内任意 open ticket」收紧为「同一仓的 open ticket」；
  指向其它仓的行不再被无关的 open ticket 挡住（`src/core/policy.ts:171-180`，`fc36f15`）。
- `openTicket()` 之前用**当前** ticket 集合重新过闸：`Assessor.assess()` 是 `await`，
  不重检的话两轮可以同时过闸再各自开票（`src/core/engine.ts:166`，`fc36f15`）。
- 已被判定的 Trigger 在下一轮循环里跳过，避免同一轮内对同一 Trigger 二次判定
  （`src/core/engine.ts:124`，`fc36f15`）。
- 同一行在其 Ticket `ended` 之后再次开票时，新 Ticket id 追加 `-r2`、`-r3`……
  （`src/core/engine.ts:227-229`，`26bbe2c`）。
- `scripts/shadow-run.mjs` 的 `--policy` 默认值改为 `v3-shadow`，并打印 v3 下空白名单的
  真实含义（`d077529`）。

### Fixed

- 同一行在 Ticket 结束后再次被受理时，`openTicket()` 会用同一个 id 覆写上一代 Ticket 的记录，
  审计里只剩最后一次工作；现在保留 `ended` 记录并给新工作递增的 id（`26bbe2c`）。
- 两轮并发时同一 Trigger 被判两次、第二次仍按 `pending` 处理的问题（`src/core/engine.ts:124`，`fc36f15`）。

### Security

- **Fail-closed 仓库白名单**：`autonomousRepos` 未配置时，每一条无人值守的行都在 Assessment
  之前被拒（`repo-allowlist-unset`），而不是悄悄放到全仓；`allowAnyRepo` 必须由调用方显式写出
  （`src/core/policy.ts:153-156`，`d077529`）。
- **开票前重过闸（TOCTOU）**：Assessment 期间 ticket 集合可能已变，`openTicket()` 前用当次集合
  重跑 Gate，中间无 `await`，两轮抢同一个仓不会各开一张票（`src/core/engine.ts:166`，`fc36f15`）。
- **不可归因的 open Ticket 不得成为缺口**：早期没有 `repoPath` 的 open ticket 无法归属仓库时，
  它挡住自己所属的 thread；连 thread 都没有时挡住一切（`src/core/policy.ts:171-180`，`fc36f15`）。
- **一行两代可审计**：Ticket 记录不被覆写，几代工作各自的结果都留在 `tickets()` 里（`26bbe2c`）。

## 版本对照

| 版本 | 日期 | Policy 默认 | 说明 |
| --- | --- | --- | --- |
| 0.3.0 | 2026-12-20 | `v4` | 持久派活账本 + 账本坏路径 fail-closed |
| 0.2.0 | 2026-12-20 | `v4` | 日程三态 + 持久幂等账本 + 人工写回闸门 |
| 0.1.0 | 2026-11-11 | `v3` | 首个可安装版本：失败即拒的仓库白名单、按仓的 `ticket-already-open`、多代 Ticket 保留 |
