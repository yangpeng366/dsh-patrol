# 方向表快照（direction snapshot）

日期：2026-12-17 · 适用版本：`policyVersion: v5-shadow` · 实测快照：`rev 5776`（110 行）

## 1. 这是什么

仓里所有下游的数——漂移行数、observed/ignored 分布、切 auto 后的开关数——都读同一份东西：
`.artifacts/direction/*.ndjson`（方向表的转储）。这份转储过去是手敲 `lark-cli` 留下的，
文件名带日期，内容却可能停在旧的一轮。**快照一旦比表旧，数字就旧；数字仍是「实测的」，只是量的
不是今天的表。** 这不是假数，是更难发现的一种——它不会报错，只会安静地答旧问题。

所以拉快照这件事进仓了：`scripts/dump-direction.ts`。它只做一件事，但把它做死。

## 2. 怎么拉

```bash
node scripts/dump-direction.ts                    # 拉到 .artifacts/direction（最新一份）
node scripts/dump-direction.ts --json             # 同上；摘要就是 JSON
node scripts/dump-direction.ts --prune 3          # 只留最新 3 份（ndjson + manifest 一起）
node scripts/dump-direction.ts --as bot           # 换身份（默认 user，与 BitableSource 同路）
```

走的是 `lark-cli base +record-list --as user --format ndjson --output <路径> --overwrite`，
身份与 `BitableSource.listItems()` 同一条路（§八「禁租户 token 直调」）。`lark-cli` 自己写
ndjson 与同名的 `<name>.manifest.json`（manifest 里带 `rev`、行数、每列的类型与统计），
本脚本管的是**落名**与**落完就验**。

## 3. 落完就验（五道闸）

| 闸 | 不通过时 | 为什么 |
| --- | --- | --- |
| manifest 在不在 | 报错 | 没有 manifest 就无从对账 |
| 行数 == manifest 的 `records_count` | 报错 | 截断的文件会把每个 tally 悄悄缩短 |
| 每行是合法 JSON 对象且带 `record_id` | 报错 | 没有行标识的行，进不了任何以行为单位的读法 |
| 文件头没有 BOM | 报错 | §一：UTF-8 无 BOM，BOM 居首会让读法悄悄吃到 `\ufeff` |
| manifest 的 `has_more` 是 false | 报错 | 一页不是一张表；分页没拉完 = 快照静默少行 |

**失败即退出码 1，不写摘要。** 半份快照比没有快照更坏：它看起来能用。

## 4. 怎么比

两份快照之间的差异，`scripts/trigger-delta.ts` 答（行级：哪一行变了、变了哪一格、会不会起新 Trigger）：

```bash
node scripts/trigger-delta.ts --from .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson \
                             --to   .artifacts/direction/tbl2XGd8bO10NBY5_20261217_204608_live.ndjson --json
```

下游各脚本都可以直接吃最新一份（`--dump` 不带路径 = 取 `.artifacts/direction` 下最新），
不必再把日期写死在命令里——**写死日期，就是把「快照比表旧」这条坑重新挖一遍**。

## 5. 今天的实测（同一套口径，新旧两份快照）

| 口径 | 11-29（rev 5357，84 行） | 12-17（rev 5776，110 行） |
| --- | --- | --- |
| 行数 | 84 | **110**（+26 新行） |
| Trigger 差异 | — | unchanged 62 · retrigger 22 · added 26 · removed 0 |
| retrigger 里在跑的 | — | 16 |
| 静默差异（Gate 读不到的格变了） | — | 24（Gate 读的那三格 0 行变） |
| due / stopped / not-due | 18 / 66 / 0 | **12 / 90 / 8** |
| observed / ignored | 3 / 15 | **10 / 2** |
| ignored 的理由 | 4 `action-needs-decision` + 4 `read-only-direction` + … | 2 `read-only-direction` |
| 「动作类型」列漂移 | 20 行 | **28 行**（占 84 → 25.5%） |
| 切 auto 会起活的行 | 5（现表 3 · 改列后 5） | **9（现表 8 · 改列后 7）** |
| 变了最多的格 | — | lastRun 20 · nextStep 18 · **actionType 15** · intervalMin 3 · repoPath 3 |

**怎么读这张表。** 表长了两周多（84 → 110 行），带来的不是漂移变大，而是**被看见的活变多了**：
ignored 15 → 2，其中 4 条 `action-needs-decision` 直接消失——那几行的「动作类型」列被填上了
（`actionType` 变了 15 行，与此吻合）。故 observed 3 → 10。同一时期 `due` 反而从 18 降到 12：
多数新行带 `巡检间隔(分钟)=0`（停跑），停跑行 66 → 90。

漂移 20 → 28 行里，新行占多数（`reczz28m2RXq*` 一族：`column=repo-code` 而词表读的是
`decision`，来源「审批状态」）。**漂移率只升了 1.7 个百分点（23.8% → 25.5%），但绝对数多了 8 行**，
且多数落在停跑行上——按 §7.17 的危害分级，它们暂时潜伏。

## 6. 坑（实测）

- **快照比表旧**：名字里的日期骗不了人，数字会。命令行里别写死日期，用 `--dump`（最新）。
- **`--as user` 与 `--as bot` 读到的未必一样**：默认走 `user`，与 `BitableSource` 同路；
  换身份读出的表可能不同，那就不是「同一张表」了。
- **manifest 的 `has_more`**：`lark-cli` 分页没拉完时会置 true。此时文件是「一页」，不是「一张表」，
  而下游会照单全收——所以 `dump-direction.ts` 直接报错，不让它落成快照。
- **BOM**：`lark-cli` 不会写 BOM，但脚本处理过的文本会。第五道闸专门看它。
- **入口判断**：`import.meta.url` 在 Windows 上是 `file:///D:/...`，手拼 `file://D:/...` 永不匹配——
  后果是脚本直接退出 0 而什么都没做（看起来「跑过了」）。用 `pathToFileURL()`。
