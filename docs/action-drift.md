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

多一个 `updated`：行留在集合里而内容变了（行的各格每轮都被改写，分歧与推荐改法都可能变），
这时写一行新的，别让日志留着首轮那个已经换掉的答案。

```
{"ts":"…","roundId":"rnd_…","verdict":"drift","reason":"action-column-drift","threadKey":"patrol:rec…",
 "triggerId":"trg_rec…_<hash>","evalId":"eval_…","recordId":"rec…","intervalMin":0,
 "actionDrift":{"columnKind":"repo-code","proseKind":"field-ops","proseField":"下一步","proseEvidence":"现场…"},
 "actionFix":{"cls":"plan","target":"column","field":"动作类型","value":"field-ops","why":"…",
   "alternative":{"target":"prose","field":"下一步","value":"","why":"…"}},
 "driftEvent":"snapshot","driftCount":20,"driftFingerprint":"<sha256>"}
```

- 集合级标记：`triggerId=drift-set`，`driftEvent=snapshot|heartbeat`，带 `driftCount` / `driftFingerprint`；
  它**不计作一行**（与 `stopped-set` 同规矩）。空集合也写一条 count=0 的 snapshot 标记——
  重启后审计要靠它清场，否则旧行永远留在回放里。
- 行级：`driftEvent=snapshot|added|removed|updated`，带 `recordId` 与 `actionDrift`（列 kind、词表 kind、
  读数来自哪个格、读数命中的原文）。
- 行级另带 `actionFix`：**该改哪一格、改成什么、为什么，以及另一条路**（见 §5）。算修法的是手里有行
  各格的那一方（`src/runner.ts`），故日志不必回表就能回答「这行该改哪儿」；`updated` 事件让这答案随行
  的变化更新，而不是停在首轮。
- 行级另带 `actionRisk`：**这一行该排第几**（`looser-running` / `tighter-running` / `looser-stopped` /
  `tighter-stopped` / `harmless`，见 §5.3）。日志是给人决定「先动哪一行」用的，只点名不排序，人还得
  自己排一遍。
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
  reczz28Z0KtPVs4e  column=repo-code  prose=field-ops  from=下一步  → 改 动作类型 := field-ops（plan）
  recvv0TxKLm7gh  column=secret  prose=release  from=下一步  → 改 动作类型 := release（plan）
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

## 5. 怎么改：改哪一格，改完会怎样

漂移点名之后，还差一句「改哪一格」。`src/core/drift-fix.ts` 给这句，判据只有一条：**两读在争什么**——
因为列说的是「这活是什么」，词表读的是「行自己说了什么」，两者答的不是同一个问题。

| 类 | 词表读数来自 | 争的是什么 | 推荐的改法 | 另一条路 |
|---|---|---|---|---|
| `plan` | 下一步 | 这一步的措辞 vs 行的性质 | 改列（写成词表读出的 kind） | 改下一步（若措辞骗人、性质没错） |
| `state` | 用户批注 / 审批状态 / 授权边界 | 行现在卡在哪 vs 行的性质 | 改列（多半写成 `decision`） | 改状态格（若那条待办已过时） |
| `placeholder` | —— | 列写的是 `unclear`（占位，不是判断） | 改列（填成词表读出的 kind） | 改下一步（若词表读错了） |

两条硬规矩：

1. **列是行的性质，性质是列唯一的职责。** 计划或现状与性质不符时，不因为被读到就变成性质——
   人来定哪一边过时。计划因此只说该动哪一格，并把另一条路的代价写出来。
2. **改下一步（人改写）没有可测效果。** 改写之后词表读到什么，只有改写的人知道；此时计划不借另一条路的
   数字充数，一律记「?」。

每条改动的效果都是**量出来的**，不是推的：动作层的准入码改前改后都走 Gate 自己的那一条规则
（`refuseActionFact()`，`src/core/policy.ts`），故本仓不会出现第二份准入判据。

### 5.1 实测（2026-12-08，同一份 2026-11-29 dump，84 行）

命令：

```bash
node scripts/drift-fix-plan.ts --dump .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson --any-repo
```

漂移 20 行按类：`plan` 15 · `state` 2 · `placeholder` 3。

| 改法 | evaluated | observed | ignored | stopped | 剩余漂移 |
|---|---|---|---|---|---|
| 现状（不动） | 18 | 2 | 16 | 66 | 20 |
| 只改列（每行写上词表读出的 kind） | 18 | **5** | 13 | 66 | **0** |
| 只改状态格（销掉待决 / 改审批授权） | 18 | 2 | 16 | 66 | 18 |
| 按推荐（每行照推荐改） | 18 | **5** | 13 | 66 | **0** |

读数：

- **改列把 20 行漂移清零**，且 5 行在动作层由拒转准——但轮次里只有 **observed 2 → 5**：其中 2 行被更前面
  的层挡住了（见下）。**动作层说会放行 ≠ 轮次会跑。**
- **改状态格几乎不动判决**（observed 2 → 2，漂移 20 → 18）：Gate 读的是列，销掉一条批注并不改变「列说了算」
  这件事。它只让两读重新一致——这是「改状态格」的真实代价：**漂移消了，行为没变**。
- 14 行可测行里：6 行**准入与否翻转**（5 转准、1 转拒），6 行只换了拒因，2 行**怎么改都不动判决**（无害漂移）；
  另 6 行的推荐改法是人改写，效果不可测。
- 2 行「动作层会放行、轮次仍拒」：`reczz28O130mDDnb`（`read-only-direction`）、`reczz28eKwRj1Avi`
  （`schedule-stopped`）。两层都得看，只看动作层会把这两行算错。
- 最该看的一行仍是 `reczz28Z0KtPVs4e`：列 `repo-code`、词表 `field-ops`，改列后 `admit → action-field-ops`
  ——列放行了词表说不能无人值守做的事。**更正**：这一行停跑（巡检间隔 0），所以它是**潜伏**而不是
  正在发生；一恢复巡检就撞上（见 §5.3 的分级）。在跑的行里，没有一行属于「危险」那一档。
- 「按推荐」与「只改列」这轮数字相同：6 行混写行的推荐改法是人改写，脚本以另一条路（改列）作可测代理，
  两者恰好都是改列。代理与推荐的区别写在每行的 `?` 里。

> 本表的 due 集合随钟走（`巡检间隔` 与 `lastRun` 决定到期与否），故与 2026-12-07 那轮的数字不必相同；
> 类数与漂移行数由表本身决定，不随时钟变。

### 5.2 切 auto 的话，开关数是几

同一份 dump，`--accept-mode auto`（observe 模式不开票；auto 开票但本脚本不派工，故跑起来是安全的）：

| 改法 | admitted（会起活的行） | observed | ignored |
|---|---|---|---|
| 现状（不动） | 3 | 0 | 15 |
| 只改列 | **5** | 0 | 13 |
| 只改状态格 | 3 | 0 | 15 |
| 按推荐 | **5** | 0 | 13 |

即：**改列会把无人值守的开关数从 3 抬到 5**——多出来的那两行，今天正以「列写错」的状态被挡住或被放行。

另有一处口径要记住：auto 下同一个仓只开一张票，故 `ticket-already-open` 会挡住指向同一仓的另一行
（本次是 `reczz28QkmRdCFEv`；observe 模式不开票，故不挡）。**动作层说会放行 ≠ 轮次会跑**，两层都得看。

「人工复核一致率」要人给标签，本仓给不了；但复核不必从 84 行里挑——列与行自身矛盾的那 20 行，日志已经
逐行点名列出了（连同该改哪一格），复核从这 20 行里挑即可。

### 5.3 交接单：每行一条命令，按危害排序

日志与审计都说得出「改哪一格」，但人还得自己把命令拼出来。`scripts/drift-fix-plan.ts --sheet`
把这一步也做完：**按危害排序，每行一条现成的命令**（只印不跑）。

```
--- 交接单：20 行漂移，按危害排序（只印命令，不执行）---
改列是人的动作（或人授权的 agent 的动作）：本仓任何路径都不代劳，下面每条命令请人自己跑。

[tighter-running] 挡住：列压住了本可推进的活，而这一行在跑（改列＝放行，需人点头）  —— 4 行
  recvsoUROVsJw4    动作类型 := repo-test    action-unclear → admit
      node src/cli.ts report recvsoUROVsJw4 --action-type repo-test --source bitable --base-token … --table-id …
...
--- 汇总 ---
tighter-running: 4
looser-stopped: 1
tighter-stopped: 2
harmless: 13
机械改法（一条命令一行）: 14；需人改写「下一步」: 6
```

危害分级（`src/core/drift-fix.ts` 的 `driftRisk()`，日志里也带 `actionRisk`）：

| 级 | 判据 | 含义 |
|---|---|---|
| `looser-running` | 列放行 + 在跑 | 列放行了词表说不能无人值守做的事，而这一行在跑——先改 |
| `tighter-running` | 列挡住 + 在跑 | 列压住了本可推进的活；改列＝放行，需人点头 |
| `looser-stopped` | 列放行 + 停跑 | 潜伏，一恢复巡检就撞上 |
| `tighter-stopped` | 列挡住 + 停跑 | 最不急 |
| `harmless` | 两读对「是不是仓内活」没分歧 | 改了也不改判决，顺手同步即可 |

实测（2026-12-15，同一份 2026-11-29 dump）：**「危险」那一档今天是空的**——唯一一行「列放行」
的行（`reczz28Z0KtPVs4e`）停跑，故属潜伏；4 行属「挡住」（改列＝放行，需人点头），13 行不改判决。

命令只印不跑：`patrol report --action-type` 是唯一带词表闸门的写路径，而**改「下一步」没有命令可代劳**
（那是人改表的文本），故那几行只给「该改哪一格 + 原文 + 另一条路」。表与库从 dump 自带的 manifest
里读，不必手填——手填错表就写错行。

### 5.4 复核单：切 auto 会起活的那几行

「该不该让这一行无人值守地跑起来」是仓里答不了的问题——只有人能答。但问的**面**可以缩到最小：
切 auto 真正会起活的行就那么几行，把它们连同证据列出来，人只标「对／错」。

```
node scripts/drift-fix-plan.ts --dump .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson --any-repo --review
```

```
--- 复核单：切 auto 会起活的 5 行（现表 3 · 改列后 5）---
复核口径：这一行该不该让无人值守的轮次起活。结论写「对」／「错」；拿不准写「待定」（不计入分母）。

recvsoUROVsJw4  DeepSeek Harness (dsh)
  现在会起活: 否    改列后会起活: 是    [tighter-running]
  漂移与改法: 列 unclear → 词表 repo-test；改 动作类型 := repo-test（action-unclear → admit）
  下一步：在 runtime-concurrency 的 retried() 假时钟下补「交付失败 2s 后自动重投成功」用例
  复核：____
```

结论写进 CSV 末列，再读回来算一致率：

```bash
node scripts/drift-fix-plan.ts --dump … --review-csv .artifacts/review-20261215.csv
# 人填 verdict 列（对 / 错 / 待定）
node scripts/drift-fix-plan.ts --review-rate .artifacts/review-20261215.csv
```

```
复核 5 行：判了 3 行（对 2 · 错 1），待定 2 行
一致率：67%（2/3）
不一致的行：
  recvvNWh9u3lQZ
```

两条算法口径：**「待定」与空格不进分母**（没判的不算判错，否则是拿没做完当不一致）；
**不认识的结论是错，不是待定**（打错字不能悄悄变成一个结论，退出码 2，报出是哪一行哪个值）。
读回一致率不需要表：它答的是一份文件的事。

> **一致率这一栏现在还是空的**——标签要人给，仓里只备好了单子与算法。上面的 67% 是拿一份填好的
> 样本走了一遍流程的演示，不是人的复核结果。

## 6. 边界

- **只报不改列。** 改列只有一条路：人（或人授权的 agent）显式改那张表。本仓不回写「动作类型」，
  也不在 `patrol report` 之外加任何自动同步。
- **不改判决。** 列仍以词表为准（`inspectAction()`），漂移只是把这处分歧记下来给人看；
  Gate 的准入规则一行未动（`docs/policy-v4-triage.md` 的口径不变）。
- **不是四态统计的替代。** `valid / normalized / missing / invalid` 仍由
  `countActionCells()` 独占；漂移是「合法但过时」，四态里没有这一档。
