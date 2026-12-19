# 表体体检与交接物使用说明（2026-12-19）

一句话：今天这张方向表有 **3 行没有内容、1 行指着自己**。两者都不影响任何判定，都只提不删，等人点头。
另有两张单子随本文交付：**复核单**（7 行，待人填一格结论）与**交接单**（27 行漂移，按危害排序的现成命令）。

本文的每个数字都是 2026-12-19 现跑现取的，不是抄上一轮的。

## 1. 量的是哪张表

| 项 | 值 |
| --- | --- |
| 快照 | `.artifacts/direction/tbl2XGd8bO10NBY5_20261219_202138_live.ndjson`（839,851 B） |
| manifest | 同名 `.manifest.json`（8,865 B） |
| rev | 5816 |
| 行数 | 110（manifest `has_more=false`，一页拉完） |
| 列数 | 30 |
| 拉取时刻 | 2026-12-19 20:21:38 |

拉法（只读，不写表）：

```
node scripts/dump-direction.ts --as user
```

旧快照 `…_20261217_204608_live.ndjson`（rev 5776）与旧复核单 `review-20261217.csv` 一律保留不动。

> 依据 AGENTS.md §7.19：下游所有数字都读 `.artifacts/direction/*.ndjson`，快照旧则数字旧，而且它不报错，只是答旧问题。
> 本文用的是今天现拉的 rev 5816，不是 12-17 那份。

## 2. 表体体检（一）：3 个全空行

### 2.1 口径

「全空」= 一行里没有内容。分两档，合起来 3 行：

- **没填**：除 `record_id` 外 29 格里一格都没填。`null` / `''` / `[]` / 未勾选的 `false` 都算空。
- **只剩占位**：只填了「动作类型 = `unclear`」。本仓把 `unclear` 当占位不当判断（`src/core/drift-fix.ts` 的 placeholder 类，见 AGENTS.md §7.15），故它同样不算内容。

复跑一条命令：

```
node scripts/table-hygiene.ts --dump --log .artifacts/patrol-decisions-20261219.jsonl
```

### 2.2 三行明细

| record_id | 档位 | 非空格 | 原文 |
| --- | --- | --- | --- |
| `reczz28eUaHgZ0dq` | 没填 | 0 / 29 | 29 格全为 `null` / `[]` / `false`；`项目名`、`简要描述`、`下一步`、`仓库路径`、`巡检间隔(分钟)`、`父记录` 均空 |
| `reczz28gB13BbeK2` | 没填 | 0 / 29 | 同上，逐格取值与上一行完全一致，仅 `record_id` 不同 |
| `reczz28SKnliHK45` | 只剩占位 | 1 / 29 | 唯一非空格是 `动作类型=["unclear"]`；其余 28 格全空 |

三行共有：`巡检间隔(分钟) = null`（故 `intervalMin = 0`）、`父记录 = []`、无标题、无描述、无下一步。

### 2.3 成因判断

- **两行全空（`reczz28eUaHgZ0dq`、`reczz28gB13BbeK2`）**：形态上就是飞书多维表格新增一行的默认态——连 `项目名` 都没起。像是建行后没填就被撂下，也可能是导入时的残行。
  **成因不可从数据断定**：表里没有「创建人 / 创建时间」列，无从查是谁、何时建的。故这里只给形态判断，不给结论。
- **一行占位（`reczz28SKnliHK45`）**：只有「动作类型 = `unclear`」。`unclear` 是本仓词表里唯一一个「明说不知道」的取值；把它当判断的填法，本仓一律按占位处理。**成因判断：多半是随手挑了第一个下拉项**，并非经过判断的结论。

### 2.4 这三行今天有没有惹麻烦

没有。实测判决（决策日志 `.artifacts/patrol-decisions-20261219.jsonl`，轮次 `rnd_20261219T122321Z_1`）：

| record_id | verdict | reason | intervalMin |
| --- | --- | --- | --- |
| `reczz28eUaHgZ0dq` | `stopped` | `schedule-stopped` | 0 |
| `reczz28gB13BbeK2` | `stopped` | `schedule-stopped` | 0 |
| `reczz28SKnliHK45` | `stopped` | `schedule-stopped` | 0 |

即：**不进 Gate、不起活、不消耗巡检配额**。三行也不在漂移集（27 行）里——空行没有散文可与「动作类型」列对照，漂移自检无从比对。

代价在别处，且是「账面」而非「行为」：本轮 110 行里 `stopped` 计 90（停跑集合的规模），3 个恒定的空行占其中 3 个。
停跑集合是集合状态机（首轮全量快照、集合变化才写、12 小时心跳），所以它们不会把日志刷爆；真正的问题是**「停了 90 行」这个数字会让人误读成有 90 件待恢复的活**，其中 3 件根本不是活。

### 2.5 处置建议：只提不删

不删的理由有两条，都不是怕担责：

1. **删行是不可逆的表动作**，且本仓的规矩是「改列只有一条路——人（或人授权的 agent）显式改那张表」；删行更在其上。本仓任何路径都不代劳。
2. **这 3 行今天无害**：判停跑、不起活、无漂移。删它们换来的不是正确性，只是账面好看。

三条可选处置（供人点，见 §4）：

- **A 删**：最干净，不可逆。若确认是建行后遗留的残行，这是对的。
- **B 补**：把行填成真方向（有标题、有下一步、有间隔）。若这两行本来就是有人想写却没写完的事，这是对的。
- **C 留作占位**：不动，但在表上注明是占位行。若它们还有被想起的可能，这是对的。

> 默认倾向：**C 或 A，不建议 B**——B 要求先想清楚这两行该是什么活，那是方向决策，不是表体清理。

## 3. 表体体检（二）：1 个自指行

### 3.1 口径

「自指」= 一行指着自己。分两层查，因为病法不同：

- **链接层**：「父记录」列指向自己、父记录指向不在表内的 id、父记录成环。
- **文本层**：某一格正文里写着本行的 `record_id`。

实测结果：**链接层 0 条**（父记录列有值的 15 行，无一自指；悬空 0；成环 0），**文本层 1 条**。

### 3.2 那一行

`recvrXCvTCZZnv`（项目名「OpenEyes」，优先级 P0，巡检间隔 180，正在跑）

自指落在「外部成就」列，正文第 19401 字符处，原文照录：

```
- Codex：本段 Bitable 已按原值读改写并回读成功；记录 recvrXCvTCZZnv，字段 外部成就，rev 4473→4474，原文保留。
```

即：这一行的成就日志在描述「对这一行自己的写回」，顺手把自己的 `record_id` 写进了自己的正文。

该格全长 29,475 字符，这句是全表唯一一处「正文提及自身 record_id」的地方。

### 3.3 成因判断

**留痕格式的问题，不是数据引用错误。**

写回动作会留一句「记录 <id>，字段 <列>，rev a→b，原文保留」，这句本该写在别处（决策日志、巡检汇报），却被写进了**被写的那一格本身**。
它没有造成解析歧义：「父记录」列仍是空的，没有任何一格把它当作别的行的引用。

但它有个实际后果：**唯一一条「正文提及自身 record_id」的记录，恰好是表里优先级最高、正在跑的一行**。
按 `record_id` 搜全表正文的人，会以为它在引用别人，回头反复查——每次都得重新读一遍才知道是它自己。

### 3.4 它今天有没有惹麻烦

没有。实测判决（同上轮次日志）：

| record_id | verdict | reason | intervalMin |
| --- | --- | --- | --- |
| `recvrXCvTCZZnv` | `ignored` | `repo-missing` | 180 |

`repo-missing` 的成因是仓库路径 `E:\gitAll\openeyes`——**E 盘此刻未挂载**（本机当前可见盘符只有 C: 与 D:，`Test-Path "E:\"` 为 `False`）。
同一原因挡住的还有另外 2 行：`recvwuSTYb28w0`（`E:\gitAll\ai-theory-app-radar`）、`reczz28RzGKBlSEf`（`E:\gitAll\openeyes`）。
**这是环境态，不是行本身有病**：E 盘接回后这 3 行会重新进 Gate。**待核实**：接盘后需重跑一轮确认。

### 3.5 处置建议：只提不删

**建议：不动。** 理由：

1. 它是 P0、正在跑、内容正确的一行，为一句留痕去改 29K 字的历史成就，**风险大于收益**。
2. 自指在文本层，不在任何判定路径上——Gate 不读「外部成就」，它对判决零影响。
3. 若嫌碍眼，下次**追加**成就时不再复述 `record_id` 即可，不必回改历史。

若人仍想彻底消掉，唯一安全的做法是在**文末追加**一句说明（「本行此前留痕中的 recvrXCvTCZZnv 指本行自身」），而不是改写历史段落。

## 4. 需人点头的具体项

逐条可勾。下表之外的东西，本轮一律没动。

| # | 事项 | record_id | 可选 | 我的倾向 |
| --- | --- | --- | --- | --- |
| 1 | 空行处置 | `reczz28eUaHgZ0dq` | A 删 / B 补成真方向 / C 留作占位 | C 或 A |
| 2 | 空行处置 | `reczz28gB13BbeK2` | A 删 / B 补成真方向 / C 留作占位 | C 或 A |
| 3 | 空行处置 | `reczz28SKnliHK45` | A 删 / B 补成真方向 / C 留作占位 | C 或 A |
| 4 | 连带项：第 3 行的「动作类型 = `unclear`」本身是占位 | `reczz28SKnliHK45` | 若选 B，须同时定一个规范取值 | 随 #3 |
| 5 | 自指留痕 | `recvrXCvTCZZnv` | 保留（推荐）/ 下次追加时改留痕写法（不改历史） | 保留 |
| 6 | E 盘未挂载导致 3 行 `repo-missing` | `recvwuSTYb28w0`、`reczz28RzGKBlSEf`、`recvrXCvTCZZnv` | 接盘后重跑一轮确认 | 需人接盘 |

关于 #3：若选 B，「补内容」与「定一个规范的动作类型」是两件事——后者要走词表闸门，仓里只有
`patrol report --action-type <取值>` 这一条带闸门的写路径，且改列只有人（或人授权的 agent）显式改表一条路。

## 5. 复核单怎么用（人话）

### 5.1 它问的是什么

一句话：**这一行该不该让无人值守的轮次起活？**

它不是漂移单。漂移问「列和行的话对不对得上」，复核单问「这活该不该撒手让它自己跑」。
范围很小：切到 `auto` 之后**会**起活的行，今天这张表只有 7 行；其余 103 行切 `auto` 也不动。

产出：

```
node scripts/drift-fix-plan.ts --dump --any-repo --review-csv .artifacts/review-20261219.csv
```

实测输出：

```
review sheet: D:\gitAll\dsh-patrol\.artifacts\review-20261219.csv
--- 复核单：切 auto 会起活的 7 行（现表 6 · 改列后 5）---
复核 7 行；判完把结论写进 CSV 末列，再用 --review-rate 算一致率。
```

7 行的构成：`现表 6` 行（今天切 auto 就会起活）+ `改列后 5` 行（按交接单改完列才会起活）；
两者去重后共 7 行。多出来的那行是 `reczz28Yx70z6oUN`（`in_as_is=no`，`in_after_fix=yes`）——
今天不起活，改完「动作类型」才起活。

### 5.2 那一格怎么填

CSV 的**最后一列 `verdict`**，填三选一：

| 填什么 | 意思 |
| --- | --- |
| `对` | 这行确实该让无人值守的轮次起活（换个动作类型也行，反正不该被 `action-needs-decision` 这类理由挡住） |
| `错` | 这行不该起活 |
| `待定` | 拿不准——**不进分母**，也不算判错 |

两条口径，缺一不可，缺了数字会骗人：

- **「待定」与空格都不进分母。** 没判的不算判错，否则是拿没做完当不一致。
- **不认识的结论是错，不是待定。** 打错字不会被悄悄当成一个结论：脚本**退出码 2**，并报出是哪一行哪个值。

### 5.3 一致率怎么读

```
node scripts/drift-fix-plan.ts --review-rate .artifacts/review-20261219.csv
```

它答的是「人标的结论」与「Gate 自己的判断」对不对得上。**它只需要一个文件，不需要表**，
所以没配表的机器也能问。

实测（今天的新单与上一轮的旧单都跑过）：

```
=== review-rate 旧表 review-20261217.csv ===
复核 9 行：判了 0 行（对 0 · 错 0），待定 9 行
一致率：无从算起（还没有判过的行）

=== review-rate 新表 review-20261219.csv ===
复核 7 行：判了 0 行（对 0 · 错 0），待定 7 行
一致率：无从算起（还没有判过的行）
```

**怎么读这行字**：现在不是 0%，是**还没数据**。分母是「判过的行」，此刻分母为 0，所以一致率无从算起。
填完至少一行才有第一个数；填满 7 行，才谈得上「这批行该不该无人值守地跑」。

**别把空当成及格**：旧单 `review-20261217.csv` 至今 9 行全空、判了 0 行——
它已经空了一轮，本轮的 7 行是重排后的新单，旧单保留不动。

### 5.4 这批行为什么值得人看

**因为「列放行且在跑」从 0 行变成了 3 行。**

- 上一轮（2026-12-15 实测，AGENTS.md §7.17 记录）：20 行漂移里「列放行且在跑」的是 **0 行**，
  唯一一行「列放行」的停跑，属潜伏。结论当时写得很明白：*分级不是摆设，哪天它恢复巡检，它就是第一条。*
- 今天实测：漂移 27 行，`looser-running`（列放行 + 在跑）**3 行**：
  `recvwuSTYb28w0`、`reczz28SKDwSQkl9`、`reczz28Yx6lQb9MG`。
- 另有 **12 行** `looser-stopped`（列放行但停跑）潜伏着，一恢复巡检就会撞上同一条路。

换句话说：这一轮之前，「列放行」只是纸面上的风险；这一轮，它已经落到 3 个正在跑的行上。
这 3 行正是交接单里排在最前面的三档。

复核单与交接单是同一件事的两头：**交接单说「列该改成什么」，复核单说「改完之后这活该不该自己跑」**。
先看交接单把 3 个危险行改掉，再在复核单上标那几行「对」或「错」，一致率才有意义。

## 6. 交接单怎么用（人话）

### 6.1 它是什么

27 行漂移的「**改哪一格、改成什么、这一改会带来什么**」的现成清单，按危害排序。

```
node scripts/drift-fix-plan.ts --dump --any-repo --sheet
```

实测输出（20:22 与 20:27 两次跑，逐档计数相同）：

```
--- 交接单：27 行漂移，按危害排序（只印命令，不执行）---
[looser-running] 危险：列放行了词表说不能无人值守做的事，而这一行在跑  —— 3 行
[looser-stopped] 潜伏：列放行着，但这一行停跑——一恢复就撞上  —— 12 行
[tighter-stopped] 停跑且被压住：最不急  —— 1 行
[harmless] 不改判决：两读对「是不是仓内活」没分歧，顺手同步即可  —— 11 行
--- 汇总 ---
looser-running: 3
looser-stopped: 12
tighter-stopped: 1
harmless: 11
机械改法（一条命令一行）: 18；需人改写「下一步」: 9
```

### 6.2 怎么跑

**它只印命令，从不代跑。** 改「动作类型」列是人（或人授权的 agent）的事——本仓任何路径都不回写这一列。
每条命令形如：

```
node src/cli.ts report recvwuSTYb28w0 --action-type decision --source bitable --base-token Vb6pb5SJ4aWpEpsqPxvcR5Tqnte --table-id tbl2XGd8bO10NBY5
```

这是仓里**唯一**带词表闸门的写路径：取值不在九个规范取值里，命令直接报错、不写表。

### 6.3 两件事它不会替你做

- **9 行推荐改的是「下一步」，没有命令可代劳。** 改「下一步」是人改表的文本，脚本只能给「该改哪一格 + 原文 + 另一条路」。
  这些行的效果栏一律记 `?`——**不许借另一条路的数字充数**。
- **它不改判决，只改列。** 漂移是「列与行的话不一致」的报告，不是判决；改列前后的效果由 Gate 自己的准入规则量出来。

### 6.4 落在哪

`.artifacts/drift-handoff-20261219.txt`（本轮落盘版，含全部命令）。
旧的 `.artifacts/drift-fix-plan-20261208.txt` 保留不动。

## 7. 本轮工作树说明（有并发改动，未清理）

开工时的工作树是干净的：

```
$ git -C D:\gitAll\dsh-patrol log --oneline -1
bb3f753 [auto-patrol] fix(scope-audit): 宿主无关的路径判定——Linux CI 连红四周的 10 条用例

$ git -C D:\gitAll\dsh-patrol status --short
（空）
```

**2026-12-19 20:23:45 – 20:26:05 期间，另一路改动落进了 `src/`**（本轮未动、未清理、也不覆盖）：
新增 `src/core/schedule.ts`（日程词表：`set` / `stopped` / `unset` 三态），
另改 `src/cli.ts`、`src/core/decision-log.ts`、`src/core/engine.ts`、`src/core/model.ts`、
`src/core/policy.ts`、`src/index.ts`、`src/mapping.ts`、`src/runner.ts`、`src/source/provider.ts`；
`tests/` 侧也动了（改 `tests/policy.spec.ts`、`tests/runner.spec.ts`，新增 `tests/schedule-distinguishable.spec.ts`）。
故 AGENTS.md §3 记的「31 个文件 / 438 例」已过期——现为 **32 个文件 / 456 例**。

- 中途 `pnpm typecheck` 曾红（`engine.ts` 的 `"unset"` 未收进 verdict 联合类型），对方随后自行修好，
  20:28 复跑转绿。**该红不是本轮造成的**（本轮只新增了 `scripts/table-hygiene.ts`，不碰 `src/`）。
- **对本文数字的影响**：只改了 `stopped` / `not-due` 的划分（`stopped 90 → 69`、`not-due 4 → 25`）；
  漂移 27 行、复核 7 行、交接单四档计数**重跑逐字相同**（复核单 CSV 逐行比对 `True`）。
- **引用判决时须注明口径**：本文 §2.4 / §3.4 引的是 HEAD（bb3f753）口径，判 `stopped` / `schedule-stopped`；
  在那路改动下，「巡检间隔未填」被拆成 `unset`（`schedule-unset`），这 3 个空行当前**不再产生逐行日志记录**
  （实测：两轮重跑日志中 `reczz28eUaHgZ0dq` / `reczz28gB13BbeK2` / `reczz28SKnliHK45` 均 0 命中）。

## 8. 交付物与复跑清单

| 文件 | 字节 | 说明 |
| --- | --- | --- |
| `docs/table-hygiene-20261219.md` | 本文 | 表体体检 + 两张单子的用法 |
| `.artifacts/review-20261219.csv` | 1,729 | 复核单（7 行，末列待填） |
| `.artifacts/drift-handoff-20261219.txt` | 10,014 | 交接单（27 行，含现成命令） |
| `.artifacts/table-hygiene-20261219.txt` | 4,375 | 体检报告（脚本输出原样） |
| `.artifacts/patrol-decisions-20261219.jsonl` | 82,876 | 本轮决策日志（HEAD 口径，135 条） |
| `.artifacts/direction/tbl2XGd8bO10NBY5_20261219_202138_live.ndjson` | 839,851 | 今天的真表快照（rev 5816） |
| `.artifacts/direction/tbl2XGd8bO10NBY5_20261219_202138_live.manifest.json` | 8,865 | 快照清单（rev / 行数 / `has_more` / 各列统计） |
| `.artifacts/patrol-decisions-20261219-rerun.jsonl` | 75,982 | 并发改动后的对照轮（§7 用） |
| `.artifacts/patrol-decisions-20261219-rerun2.jsonl` | 75,982 | 同上，两次字节数相同（同输入同输出） |
| `scripts/table-hygiene.ts` | 13,112 | 体检脚本（只读；不改判定逻辑） |

本轮三道门（跑在含并发改动的当前工作树上）：

| 门 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过 |
| `pnpm test` | 32 个文件 / 456 例，全绿 |
| `node scripts/release-check.mjs` | `RESULT: PASS`（tarball 25 文件 / 173,817 B，sha256 `73c49caa…f3f6af`） |

> 中途 `pnpm test` 曾红 1 例（`summary.stopped` 期望 3）——那是并发改动写到一半的瞬态，
> 对方补完 `src/core/schedule.ts` 与新用例后即自愈，与本轮无关（本轮只新增 `scripts/table-hygiene.ts`）。

复跑四条：

```
node scripts/dump-direction.ts --as user
node scripts/drift-fix-plan.ts --dump --any-repo --sheet
node scripts/drift-fix-plan.ts --dump --any-repo --review-csv .artifacts/review-20261219.csv
node scripts/table-hygiene.ts --dump --log .artifacts/patrol-decisions-20261219.jsonl
```

一致率（待人填完 `verdict` 后）：

```
node scripts/drift-fix-plan.ts --review-rate .artifacts/review-20261219.csv
```

> 本文所有数字取自 2026-12-19 现跑现取的 rev 5816 快照与当时的 `src/` 状态；
> §7 已列明并发改动及其影响口径。凡标注「待核实」者，为当时未能实测到的项。
