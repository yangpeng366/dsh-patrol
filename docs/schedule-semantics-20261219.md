# 巡检间隔的三态：「显式 0 = 停跑」与「未填巡检间隔」在判决里可分（2026-12-19）

一句话：方向表的「巡检间隔(分钟)」格现在读出**三种**状态而不是一种——**在跑**（正数）、
**停跑**（有人白纸黑字写了 `0`）、**未填**（没人写过这一格）。后两种在判决里分属两个 reason，
于是「哪些行被人停掉了」与「哪些行忘了填」从此是两个问题、两条查询，不再挤在同一个词里。

> 本文对应的改动：提交 `f82c2a4`（`feat(schedule): 未填巡检间隔与显式 0 停跑在判决里可分`）。
> 本轮只做接线与自证——**没有改 `src/`**；本文所有结论都指向该提交里的行号。
> 同日的另一篇 `docs/table-hygiene-20261219.md` 讲的是表体体检（空行 / 自指行），两篇不重叠。

## 1. 判定口径：三态怎么读

### 1.1 读法只有一处

日程词表是独立的事实源，不散落在别的模块里：

| 东西 | 在哪 | 是什么 |
| --- | --- | --- |
| 三态 | `src/core/schedule.ts:19` | `ScheduleState = 'set' \| 'stopped' \| 'unset'` |
| 两个 reason | `src/core/schedule.ts:22` | `ScheduleReason = 'schedule-stopped' \| 'schedule-unset'` |
| reason 表 | `src/core/schedule.ts:31-34` | `SCHEDULE_REASONS = { stopped: 'schedule-stopped', unset: 'schedule-unset' }` |
| 唯一的读法 | `src/core/schedule.ts:49-53` | `scheduleStateOf(intervalMin, stated?)` |

`scheduleStateOf()` 的规则只有两条，但顺序不能换（`src/core/schedule.ts:49-53`）：

1. **数字说了算**：间隔是正数 → `set`，不管 `stated` 写了什么。
   `{ ...row, intervalMin: 0 }` 是一行停跑行，不是一行「带过期标签的运行行」。
2. **标签只用来分两种「不跑」**：只有当间隔不是正数时，`stated` 才说了算——
   `stated === 'unset'` → `unset`；否则 → `stopped`。

### 1.2 格子怎么变成状态

源层把单元格读成状态，**状态与数字分开存**（`src/source/provider.ts:97-108`，`readSchedule()`）：

| 格子读数 | 状态 | 存进 `intervalMin` | 依据 |
| --- | --- | --- | --- |
| 正数（`60`、`360`…） | `set` | 该数（向下取整） | `src/source/provider.ts:103` |
| **显式 `0`** | **`stopped`** | `0` | `src/source/provider.ts:105` |
| 空单元格 / `null` | `unset` | `0` | `src/source/provider.ts:99` |
| 空白串（`''` / `'   '`） | `unset` | `0` | `src/source/provider.ts:100` |
| 负数 | `unset` | `0` | `src/source/provider.ts:107` |
| 非数字（`'abc'`） | `unset` | `0` | `src/source/provider.ts:102` |

**负数与非数字归 `unset` 而不是 `stopped`**，理由写在该函数的注释里
（`src/source/provider.ts:94-95`）：没有人写下「把这行停了」，声称有人停过就是在日志里说谎。

行契约上，`intervalMin` 仍是 item schema 的那个数字（`0` 对两种状态都成立），
新增的 `scheduleState?: ScheduleState` 是**运行时超集**，不改 `schemas/item.schema.json`
（`src/source/provider.ts:37`）；没有 `scheduleState` 的行（手搓行 / 老行）沿用旧读法——
非正数 = `stopped`（`src/core/schedule.ts:52-53`）。

### 1.3 三态在映射层与 Gate 层的落点

| 层 | 位置 | 说什么 |
| --- | --- | --- |
| 映射层 | `src/mapping.ts:240-242` | `itemScheduleState()`：一行一个状态 |
| 映射层 | `src/mapping.ts:253-255` | `itemIsStopped()`：**只有**显式 `0` 为真 |
| 映射层 | `src/mapping.ts:264-266` | `itemIsUnset()`：未填为真 |
| 映射层 | `src/mapping.ts:279-287` | `itemIsDue()`：**只有 `set` 能到期**（`src/mapping.ts:282`） |
| 映射层 | `src/mapping.ts:172` | 状态写进 `DirectionFacts.scheduleState`，Gate 才读得出是哪一种 |
| Gate 层 | `src/core/policy.ts:241-248` | `refuseSchedule()`：`unset` → `schedule-unset`，其余 → `schedule-stopped` |
| Gate 层 | `src/core/policy.ts:182-183` | 日程层仍是闸门第一道，排在审批 / 授权 / 仓库之前 |

Gate 侧两条 reason **共用一条规则**（都拒绝这行），但**不共用一个词**
（`src/core/policy.ts:235-239`）：读日志的人必须能一眼分出「有意停的」和「忘了填的」，
这正是这一层存在的理由。

## 2. 新旧 reason 取值对照

| 行的格子 | 旧（v4 口径） | 新 | 变了吗 |
| --- | --- | --- | --- |
| 显式 `0` | `reason=schedule-stopped` · `verdict=stopped` | `reason=schedule-stopped` · `verdict=stopped` | **不变** |
| **空 / 缺失 / 空白 / 负数 / 非数** | `reason=schedule-stopped` · `verdict=stopped` | **`reason=schedule-unset` · `verdict=unset`** | **变了** |
| 正数 | 照旧进 Gate | 照旧进 Gate | 不变 |

**旧读法为什么是错的**：旧代码把一切非正数折成同一个 `0`，于是「21 行忘了填」和
「21 行被人明确停跑」在判决日志里长得一模一样——两边都是 `schedule-stopped`，
人无从知道该去补哪一格。新语义把这两件事拆开，**停跑那一侧一字未动**，
只有「没人填」这一侧换了自己的词。

### 2.1 日志与集合层的新形状

| 东西 | 位置 | 说明 |
| --- | --- | --- |
| 新 verdict | `src/core/model.ts:104` | 判决联合类型多一个 `unset` |
| 集合族 | `src/core/engine.ts:64` / `src/core/engine.ts:67` | 两族：`stopped-set` / `unset-set` |
| 集合状态机 | `src/core/engine.ts:460-513` | **一个**状态机跑两族，理由各归各的 |
| 轮次计数 | `src/core/engine.ts:476` | `summary.unset` 独立于 `summary.stopped` |
| 行级记录 | `src/core/engine.ts:477-479` | 每行带自己那一族的 `verdict` / `reason` |
| 集合标记 | `src/core/engine.ts:489` | 空集合时**只有**停跑族仍写标记；未填族不写（见 §5.3） |
| 日志字段 | `src/core/decision-log.ts:42` / `src/core/decision-log.ts:113` | 每行多带 `scheduleState`（`set`/`stopped`/`unset`） |
| 编排 | `src/runner.ts:45` / `src/runner.ts:84` | `PatrolRunner` 把未填行单独交给引擎 |

`scheduleState` 这个字段是**必须的**：两种状态在日志里的 `intervalMin` 都是 `0`，
光看数字分不出是哪一种（`src/core/decision-log.ts:36-41`）。

### 2.2 人看的那一面（CLI）

`patrol row <id>` 的「巡检间隔」一行改成三态三句话（`src/cli.ts:219-222`）：

| 状态 | 显示 |
| --- | --- |
| `set` | `180 分钟` |
| `stopped` | `停跑（显式 0）` |
| `unset` | `未填（无巡检间隔）` |

旧文案是 `停跑（0/空）`——一个字同时描述两种状态，正是要拆掉的那个混淆。

### 2.3 公开 API

`src/index.ts:234` 导出 `itemIsUnset` / `itemScheduleState`；`src/index.ts:237-238`
导出 `ScheduleState` / `ScheduleReason` / `SCHEDULE_REASONS`。下游要读新状态不必自己拼字符串。

## 3. 实测：今天这张表上是什么

数据源：`.artifacts/direction/tbl2XGd8bO10NBY5_20261219_202138_live.ndjson`
（rev 5816，110 行，manifest `has_more=false`；列统计 `巡检间隔(分钟)` 的 `null_count=21`）。

| 状态 | 行数 | 说明 |
| --- | --- | --- |
| `set`（在跑） | **20** | 间隔分布：180 × 9、1440 × 7、2880 × 2、360 × 1、720 × 1 |
| `stopped`（显式 0） | **69** | 表里白纸黑字写了 `0` |
| `unset`（未填） | **21** | 格子是 `null` |
| 合计 | 110 | |

**旧读法下这 110 行会被读成「停跑 90 + 在跑 20」**；新读法把它拆成「停跑 69 + 未填 21 + 在跑 20」。
两者只差 21 行，但差的正是「该人补」的那 21 行。

21 行未填的 record_id（逐行照录，供人核对）：

```
recvuwUETuVUFP   recvuBBWTwOEQH   recvuHteD72BrV   recvuHteD7SE4V
recvuIj52aeBBU   recvuNYpwFcoyx   recvvbMnK1j2A3   recvwtXyeKiM98
reczz28Nd43EH77J reczz28SKnliHK45 reczz28WNo4XHAT6 reczz28Wyptt06nD
reczz28Xok2p6wwg reczz28ZTcngbWEB reczz28d2akQ4c6b reczz28eKwRj1Avi
reczz28eUaHgZ0dq reczz28gB13BbeK2 reczz28iqYOyKvgo reczz28jlchWCIq4
reczz28jmdL6pwEi
```

### 3.1 这 21 行不是一种病

逐行看格子里有没有别的内容，分成两拨（实测，按「除 `record_id` 外有几格非空」计）：

- **18 行内容齐全、只差间隔那一格**：每行 9–24 格有值，标题、动作类型、授权边界都在
  （如 `reczz28jmdL6pwEi` 21 格、`reczz28d2akQ4c6b` 24 格、`reczz28iqYOyKvgo` 21 格）。
  **这是「忘了填」**，人补一格即可。
- **3 行是表体问题，不是间隔问题**：`reczz28eUaHgZ0dq`、`reczz28gB13BbeK2`（整行全空）、
  `reczz28SKnliHK45`（只填了「动作类型 = `unclear`」这一个占位）。
  这 3 行的处置属表体清理，详见 `docs/table-hygiene-20261219.md` §2.5，
  **不该拿「补个间隔」来治**——给一行空行填上间隔，等于凭空造出一个要跑的活。

## 4. 处置建议：人补列，还是别的口径

### 4.1 推荐：人补列（18 行），表体清理另走（3 行）

**18 行**：把「巡检间隔(分钟)」补成一个真间隔。补什么值有讲究：

- 表里已有的正间隔只有 5 种：`180`（9 行）、`360`、`720`、`1440`（7 行）、`2880`（2 行）。
  **优先照抄同一行族群已经在用的值**（文章编辑器 / 推流类多在 180，夜间汇总类在 1440）。
- 补完这一格，这些行才进 Gate。**但「进 Gate」≠「会起活」**：起活还要过仓库层、动作层与
  `auto` 开关，21 行里有 6 行的「动作类型」是 `secret` / `release` / `field-ops` / `decision`，
  它们本来就会被动作层拒（`src/core/policy.ts:299-301`）。**补间隔不等于批准它们无人值守地跑。**
- 改列只有一条路——人（或人授权的 agent）显式改那张表；本仓任何路径都不代劳
  （AGENTS.md §7.13）。若要写「动作类型」列，唯一带词表闸门的写路径是
  `patrol report --action-type <取值>`（AGENTS.md §7.17）。

**3 行**：按 `docs/table-hygiene-20261219.md` §2.5 的 A/B/C 三选一处理，**不补间隔**。

### 4.2 别的口径，以及为什么不推荐

| 口径 | 后果 | 评价 |
| --- | --- | --- |
| **维持现状（未填 = 未填）** | 这 21 行继续 fail-closed：不进 Gate、不起活、不消耗巡检配额 | **可以接受**，代价只是「哪些行忘了填」要从日志里查 `reason=schedule-unset`，不能只看计数 |
| **给未填一个默认间隔** | 21 行凭空进 Gate，其中若干行会因动作层被拒，但**排期不再是人的决定** | **不推荐**：默认值等于替人许诺了一条节奏 |
| **把未填当停跑（旧读法）** | 与停跑同词，日志分不出「停了」和「忘了」 | **不可取**：这正是本次要拆掉的那个混淆（§2） |
| **未填的行直接跳过、不记录** | 日志彻底失去这 21 行的痕迹 | **不可取**：§5.3 实测就是这个后果 |

**取舍一句话**：这 21 行既不危险（不起活），也不紧急（没有人在等），
所以**「人慢慢补」是当前最好的口径**；新语义的价值不在于自动处置它们，
而在于让「这 21 行忘了填」变成一个**能问出来的问题**，而不是混在 90 个停跑行里的噪声。

### 4.3 补完之后怎么确认

补列 → 下一轮该行的 `intervalMin` 变成正数 → 它会**换一个新的 Trigger id**
（`intervalMin` 在指纹里，`src/mapping.ts:36`）→ 重新进 Gate。
这是有意设计：否则恢复巡检的行永远被判成重复事件（AGENTS.md §7.10 之前的旧坑）。
日志上会看到该行从 `unset` 族里消失、并在新一轮里留下自己的判决。

## 5. 实测与已知缺口

### 5.1 四道门（跑在 `f82c2a4` + `5bcfb6c` 的工作树上，工作树干净）

| 门 | 结果 |
| --- | --- |
| `pnpm typecheck`（`tsc --noEmit`） | 通过，零错 |
| `pnpm test`（vitest） | **32 files / 456 passed**（基线 31 / 438，新增 1 文件 / 18 例） |
| `pnpm build`（tsdown） | 通过 |
| `node scripts/release-check.mjs` | **`RESULT: PASS`**（tarball 28 文件 / 204,099 B） |

> tarball 的 28 文件里含并发 agent 同期新增的 `docs/decision-reasons.md` 与 `docs/proposals/`；
> 本轮只往 `docs/` 放了 `docs/schedule-semantics-20261219.md` 一个新文件。

新增用例全在 `tests/schedule-distinguishable.spec.ts`（18 例）：读格子 5 例、判定 6 例、
过闸 5 例、一轮巡检 2 例。既有 `tests/policy.spec.ts`（39 例）与 `tests/runner.spec.ts`（4 例）
的**条数未变**，只把断言从旧词改成了新词（`schedule-stopped` → `schedule-unset`）。

### 5.2 真实流水线实测：未填的行在日志里不见了（**缺口，待拍板**）

用仓里自己的测量脚本跑今天这张表（`node scripts/local-json-round.ts --dump --any-repo`），
决策日志里 `verdict=unset` 的行数是 **0**，未填的 21 个 record_id **一个都没出现**。

原因不在 `src/`，在脚本没跟上：

- `scripts/local-json-round.ts:415` 仍只算停跑族（`itemIsStopped(item)`），
- `scripts/local-json-round.ts:458` 调 `engine.runRound()` 时**没有传 `unset` 族**。

生产路径（`src/runner.ts:45` / `src/runner.ts:84`）是传了的——`tests/schedule-distinguishable.spec.ts`
的用例就钉住了它。**所以这是脚本的缺口，不是引擎的缺口**：
`local-json-round` 用的那条测量路径下，21 行既不进停跑族也不进未填族，于是在日志里彻底消失。
同日的 `docs/table-hygiene-20261219.md:320-322` 记的「这 3 个空行当前不再产生逐行日志记录」
就是这个缺口的直接后果——**那句话在 `local-json-round` 路径上成立，在生产路径上不成立**
（生产路径会为它们各写一行 `verdict=unset`）。两件事本轮都不改（`scripts/` 不在写范围内），
列在这里交回判断。

### 5.3 另两处 `scripts/` 未跟进（同样待拍板）

| 位置 | 现状 | 后果 |
| --- | --- | --- |
| `scripts/policy-audit.mjs:20` | `VERDICT_ORDER` 里没有 `unset`；`:161` 只回放 `verdict==='stopped'` | 审计**没有「未填行」这一节**。日志里有 `reason=schedule-unset`，但 `policy-audit` 不答「哪些行忘了填」 |
| `scripts/policy-triage-check.mjs:242` / `:252` | 各自留着旧读法 `if (!(interval > 0))` | 这是日程词表在 `scripts/` 里的**第二份副本**，已与 `src/core/schedule.ts:49` 不同步；triage 文档的 `excluded 56` 仍把空格子算进 `schedule-stopped` |
| `scripts/drift-fix-plan.ts:393` | `stopped: items.filter((item) => item.intervalMin <= 0)` | 仍是旧折法，未填行被算进停跑数（实测该口径报 90，不是 69） |

### 5.4 两处刻意的不对称

1. **空集合时，未填族不写集合标记**（`src/core/engine.ts:489`）：停跑族即使为空也写一条
   `stopped-set` 快照，因为审计靠它清场（AGENTS.md §7.10）；未填族审计根本不回放
   （见 §5.3），写一条没人读的标记只是每轮多一行。**但这是一条约定，不是不变量**——
   将来若给审计加上未填族，必须同时补上空集合标记，否则重启后旧的未填行会一直挂着。
2. **`scheduleState` 字段是可选的**（`src/core/decision-log.ts:42`）：旧日志行没有它，
   读旧日志不受影响。

### 5.5 文档口径已同步

`docs/policy-v4-triage.md` 的 §2 口径表原写「`巡检间隔(分钟)` 为 0 或空（停跑）→ `schedule-stopped`」，
已按新语义拆成两行（0 → `schedule-stopped`，空 → `schedule-unset`）；§7 那条
「巡检间隔『0』与『空』的区分」已从「缺的事实」改为「已落地」。
**该文档的日期化数字（68 条 / `excluded 56` / `replay-v1-schedule-stopped=56`）一个未动**，
理由见 §6。

## 6. 为什么不改 `docs/policy-v4-triage.md` 的日期化数字

`node scripts/policy-triage-check.mjs --doc docs/policy-v4-triage.md`（**不带** `--table`）→ **`RESULT: PASS`**。
脚本自己说明不带 `--table` 时只核对「覆盖 / 判定词表 / 计数」，**结构化口径块不参与重算**
（输出原文：`table:structure: skipped: no --table dump`、`repo:*: skipped`、
`action:counts: skipped`、`summary:counts: not checked without --table`）。

带 `--table` 时会 FAIL，但**与本次改动无关**，三份快照实测如下：

| `--table` 快照 | `table:structure` | `summary:counts` | `repo:*` | `action:counts` | 结果 |
| --- | --- | --- | --- | --- | --- |
| rev 4402（该文档自己声明的基线，78 行） | **ok** | **ok**（68 · auto 0 · approval 10 · read-only 2 · excluded 56） | FAIL | FAIL | FAIL |
| 2026-11-29（84 行） | FAIL | FAIL | FAIL | FAIL | FAIL |
| 2026-12-19 今天（110 行） | FAIL | FAIL | FAIL | FAIL | FAIL |

三处 FAIL 的成因，逐条查清：

1. **`repo:*` FAIL = 机器相关，不是文档错**：文档 §6.1 记的是 E 盘挂载时测的
   （`E:\gitAll\openeyes` 等 3 行当时 `repo-exists-ok`），本机此刻只有 C: 与 D:，
   故重算成 `repo-missing`。把文档改成本机的 E 盘缺失，等于把**这台机器的盘况**写进文档——
   E 盘接回去就会再次对不上。
2. **`action:counts` FAIL = 各块的基线不同**：文档 §6.2 的 `triage-action` 块
   （`source-column=78`）是在「动作类型」列已建、且表是 78 行时写的；
   rev 4402 那份快照**早于该列**（重算得 `source-column=0` / `source-text=78`），
   今天的快照则是 110 行（重算得 `source-column=103`）。**一份 `--table` 同时喂所有块，
   必然喂不对**——它们本来就不是同一张表、同一批行。
3. **`table:structure` / `summary:counts` FAIL（对 11-29 与今天）= 表自己变了**：
   表从 78 行长到 84 再到 110 行，且 3 行的间隔格被改过
   （`reczz28O130mDDnb` 1440→0、`reczz28ZjFbMNCND` 720→1440、`reczz28eYk83XSJv` 1440→0）。

**结论**：本次改动**没有动** triage 文档的任何计数——证据是拿该文档**自己声明的基线**
（rev 4402）重算，`table:structure` 与 `summary:counts` **双双 ok**，数字与文档逐字相同
（68 · auto 0 · approval 10 · read-only 2 · excluded 56）。
把日期化的数字改写成今天 110 行的口径，等于用另一张表的读数覆盖一次有日期的测量
（AGENTS.md §7.19：「快照比表旧，数字就旧——它不报错，只是答旧问题」），
而且 §3 的 68 行逐条定性**无法按实测更新**：它定性的是 `patrol-decisions-20261110.jsonl`
里那 68 条 would-accept 记录，源头是**那份日志**，不是今天的表。

**故本轮对 `docs/policy-v4-triage.md` 只做两处语义同步**（§2 口径表的 0/空 拆开、§7 的事实状态），
不重写任何日期化数字。

## 7. 复跑清单

```bash
pnpm typecheck
pnpm test
node scripts/release-check.mjs
node scripts/policy-triage-check.mjs --doc docs/policy-v4-triage.md
node scripts/local-json-round.ts --dump --any-repo --log .artifacts/patrol-decisions-20261219.jsonl
```

前四条是本轮跑过的四道门；最后一条是 §5.2 那个缺口的复现命令
（跑它之前先确认 `scripts/local-json-round.ts` 是否已跟上 `unset` 族——**没跟上之前，
它的日志里那 21 行是缺失的**）。

## 8. 交付物

| 文件 | 说明 |
| --- | --- |
| `docs/schedule-semantics-20261219.md` | 本文 |
| `CHANGELOG.md` | 「日程词表事实源」一条（Added / Changed 各一） |
| `docs/policy-v4-triage.md` | 两处语义同步（§2 口径表、§7 事实状态）+ 一段口径说明 |
