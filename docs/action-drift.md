# action-drift — 「动作类型」列与词表读数不一致的行

「动作类型」列是结构化事实，Gate 读它时它就说了算（`src/core/action-facts.ts`
`inspectAction()`：列值合法即 `kind`，词表读数只进 `alternatives`）。所以列一旦过时，
**判决里看不见**：行按一个表上早已不再说的话被判，而日志里只有一句「列写死为 X」。

本目录记这条自检：列值与**词表读数**（把列当空、只用词表读这一行）读出不同 kind 的行，
全部写进决策日志并逐行点名。**只报不改列**——本仓任何路径都不会去改那张表的「动作类型」列。

## 1. 判据（一个读法，不设第二套）

漂移只在一处判，读法是现成的那个：

| 读 | 函数 | 出处 |
|---|---|---|
| 列读法 | `readActionCell(value)` | `src/core/action-vocabulary.ts`（词表事实源） |
| 词表读数 | `inspectAction({actionType: '', …})` | `src/core/action-facts.ts`（把列当空读） |

两读都合法且 kind 不同 ⇒ 漂移。四种不漂移的情形，各有理由：

- 列是合法 kind，词表也读出同一个 kind ⇒ 一致；
- 列是合法 kind，词表读不出（`unclear`）⇒ 词表没话说，不是分歧；
- 列空 / 无此列 ⇒ 没有列值可比（这是「列还没填」，四态统计里的 `missing`，不归本条）；
- 列值非法（`auto`、`待定`、打错字）⇒ 这是 `invalid_action`，非法值一律拒写表、判 `unclear`，
  另有四态统计在管，不与漂移混为一谈。

**词表读数读的是全行，不只「下一步」**：`下一步` 是唯一能**准入**的字段；`用户批注` / `授权边界` /
`审批状态` 只会读出 `decision` 这一类拒绝理由，且按最严优先级压过 `repo-*`。
所以一条漂移可能来自「下一步」，也可能来自「用户批注」里那句还没销掉的「待拍板」——
两种都要点名列出来，因为它们要改的地方不一样。

方向也分三种，因为它们要人做的事不一样（`isRepoWork()` 判 kind 是否属仓内工作）：

| 方向 | 列 vs 词表 | 后果 | 人要做什么 |
|---|---|---|---|
| `column-looser` | 列是仓内工作，词表读出非仓内（现场/发布/密钥/配置/拍板） | **列放行了词表说不能无人值守做的事** | 改列（或改「下一步」） |
| `column-tighter` | 列是非仓内，词表读出仓内工作 | 列挡住了本可自动推进的活 | 改列（或改「下一步」） |
| `column-other` | 两边都是仓内（或都是非仓内），但 kind 不同 | 判的 kind 偏了 | 改列 |

## 2. 日志里长什么样

漂移是**集合状态机**，与停跑集合同构：首轮全量 `snapshot`，之后只写 `added` / `removed`，
集合不变时按 `driftHeartbeatMs`（默认 12 小时）写一条 `heartbeat`。
逐行判定不逐轮复记——20 行漂移每轮重写一遍就是把日志撑爆。

```
{"ts":"…","roundId":"rnd_…","verdict":"drift","reason":"action-column-drift","threadKey":"patrol:rec…",
 "triggerId":"trg_rec…_<hash>","evalId":"eval_…","recordId":"rec…","intervalMin":0,
 "actionDrift":{"columnKind":"repo-code","proseKind":"field-ops","proseField":"下一步","proseEvidence":"现场…"},
 "driftEvent":"snapshot","driftCount":20,"driftFingerprint":"<sha256>"}
```

- 集合级标记：`triggerId=drift-set`，`driftEvent=snapshot|heartbeat`，带 `driftCount` / `driftFingerprint`；
  它**不计作一行**（与 `stopped-set` 同规矩）。空集合也写一条 count=0 的 snapshot 标记——
  重启后审计要靠它清场，否则旧行永远留在回放里。
- 行级：`driftEvent=snapshot|added|removed`，带 `recordId` 与 `actionDrift`（列 kind、词表 kind、
  读数来自哪个格、读数命中的原文）。
- `driftFingerprint` = 排序后 `recordId\0columnKind\0proseKind\0proseField` 的 sha256：
  集合成员不变但某一行的漂移内容变了，指纹也会动。

## 3. 怎么看

```bash
node scripts/local-json-round.ts --dump .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson --any-repo --log .artifacts/patrol-decisions-20261206.jsonl
node scripts/policy-audit.mjs --file .artifacts/patrol-decisions-20261206.jsonl
```

`--log` 把本轮决策落成 JSONL（追加写，不覆盖），`policy-audit` 再从这份日志读回漂移集合。

`policy-audit` 单独一节列出漂移行：

```
drift rows (the column disagrees with the row's own cells): 20
  reczz28Z0KtPVs4e  column=repo-code  prose=field-ops  from=下一步
  recvv0TxKLm7gh  column=secret  prose=release  from=下一步
```

`--json` 另给 `drift`（逐行）与 `driftState`（集合计数、指纹、心跳是否仍新鲜）。

## 4. 实测（2026-11-29 方向表 rev 5357，84 行）

用 `.artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson`，词表读数与列读法都用仓内模块：

| 读数 | 值 |
|---|---|
| 行数 | 84 |
| 列已填且合法 | 82 |
| 列与词表**一致** | 43 |
| 列与词表**漂移** | **20** |
| 列已填但词表读不出（`unclear`） | 19 |
| 列空 / 无此列 | 2 |
| 列值非法 | 0 |

漂移 20 行按读数来源：`下一步` 18 行、`用户批注` 2 行。
按方向（列 vs 词表）：`column-other` 13 行、`column-tighter` 6 行、`column-looser` 1 行。
漂移行里 10 行在跑（`巡检间隔 > 0`）、10 行已停跑——停跑行同样会漂，停跑不改列的时效。

> 更正：本节初稿写的是 `column-looser` 4 / `column-tighter` 12 / `column-other` 4，那三个数是手数的，
> 与实现不符。上表的行数与一致数（84 / 82 / 43 / 20 / 19 / 2 / 0）经 `src/core/action-drift.ts`
> 实测复核无误；方向分布以实测为准：三个方向只由「列是否属仓内工作」与「词表是否属仓内工作」决定，
> 而本表里列写着仓内工作的只有 3 行（`repo-code` × 2、`repo-code` 对 `repo-test` × 1），
> 其中词表也判仓内工作的 2 行，故 `column-looser` 只可能有 1 行。

最该看的一行：`reczz28Z0KtPVs4e` 的列写 `repo-code`，而它的「下一步」第一句就是
「① 现场导入『同音候选 2 字』包…试用一段时间，收误报样本回来再决定…」——
`field-ops`（现场）被列压成了仓内代码工作，列放行了词表说不能无人值守做的事。

## 5. 边界

- **只报不改列。** 改列只有一条路：人（或人授权的 agent）显式改那张表。本仓不回写「动作类型」，
  也不在 `patrol report` 之外加任何自动同步。
- **不改判决。** 列仍以词表为准（`inspectAction()`），漂移只是把这处分歧记下来给人看；
  Gate 的准入规则一行未动（`docs/policy-v4-triage.md` 的口径不变）。
- **不是四态统计的替代。** `valid / normalized / missing / invalid` 仍由
  `countActionCells()` 独占；漂移是「合法但过时」，四态里没有这一档。
