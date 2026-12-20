# 派活去重跨重启有效：派活账本（2026-12-20）

一句话：**同一份活，进程重启后不再派第二次。** 写回侧早有持久幂等账本
（`src/core/writeback-ledger.ts`），派活侧原先只有进程内 `Map`（`Engine.dispositions`）——
重启即清空，于是同一行重新过闸、重新 dispatch，外部副作用做两遍。本轮补上派活这一半。

## 1. 键的粒度：为什么是 trigger id

先看现状——**trigger id 本身已是内容寻址**：

| 环节 | 位置 | 事实 |
| --- | --- | --- |
| trigger id 的生成 | `src/mapping.ts:199`（`itemToTrigger`） | `trg_<itemId>_<sha1(fingerprint)[:16]>` |
| 指纹的字段 | `src/mapping.ts:24-47`（`FINGERPRINT_FIELDS`） | 行本身的 14 个字段（含 `巡检间隔`、`动作类型`、仓库是否存在） |
| 进程内判重 | `src/core/engine.ts:291-292`（`receive`） | `if (this.dispositions.has(trigger.id)) return false` |

所以：**行没变 → id 不变 → 判重命中；行变了（哪怕只改了「下一步」）→ id 变 → 当新活**。
这正是「行没变不重派、行变了当新活」想要的那条语义。

于是持久化的就是 **id 集合**，键的粒度天然正确，不必另造键：

| 键 | 构成 | 用途 |
| --- | --- | --- |
| `targetKey` | `kind｜baseToken｜tableId｜triggerId` 的 sha256 | 判重读它。目标（表）是身份的一部分——换表即换键空间，与写回账本 `writebackTargetKey` 同一条约定 |
| `entryKey` | `kind｜baseToken｜tableId｜triggerId｜roundId｜ticketId` 的 sha256 | 一次派发尝试的审计身份，**不参与判重** |

`roundId` 不进判重键：它每轮都变，进去了账本重启后就废了——这正是账本要补的那个洞。
（写回账本同一条规则：`writebackTargetKey` 用 `kind｜baseToken｜tableId｜itemId`。）

与写回侧的差别只在「行」这一层：写回的键是**行 id**（同一行的同一份 payload 不写第二遍，
payload 变了才再写），派活的键是**内容寻址的 trigger id**（同一状态的活不派第二遍，
状态变了就是新活，要再派）。

## 2. 落盘格式与失败语义

`src/core/dispatch-ledger.ts`，形状仿 `src/core/writeback-ledger.ts`：

- **append-only JSONL**，一行一次派发，UTF-8 无 BOM；
- **只记成功**：派发失败不记账，下一轮（下一个进程）会重试；
- **读时 fail-closed**：坏行直接抛错（`DispatchLedger: corrupt line N`），不当空账重放——
  空账等于把已经派过的活再派一遍；
- **路径坏了 ≠ 空账**：eadFileSync 的 ENOENT 在 Windows 上还会兼报「父路径是文件」（Linux 报 ENOTDIR）。ead() 遇 ENOENT 时再 stat 父路径（statSync）——父是文件就抛 DispatchLedger: ledger path is broken（包装错误不带 code），ENOTDIR 也归成同一句；不当空账（否则把派过的活重放一遍）。writeback-ledger.read() 同构；	ests/writeback-ledger.spec.ts 有一条坏路径护栏；
- **容忍末行截断**：崩在 append 中间的半行不是一条已提交的记录，丢掉即可；
- **另存一个文件**，不塞进写回账本：一个是「活派出去了吗」，一个是「格子写回去了吗」，
  混在一起两边都难读。

账本里还留着**那一轮的结果**（`payload`：阶段 + 外部成就）。原因见 §4。

## 3. 路径

| 方式 | 值 |
| --- | --- |
| 环境变量 | `PATROL_DISPATCH_LEDGER`（覆盖） |
| 默认 | `.artifacts/dispatch-ledger.jsonl`（相对 **cwd**） |

**相对 cwd 是坑**：同一个默认路径在不同工作目录下指两个文件，判重就漏了。生产部署请给绝对路径。
默认落在 `.artifacts/`，该目录已被 `.gitignore` 忽略。

## 4. 写回不再搭在派活上（连带改动）

原来写回是**搭在派活上的**：派完立刻写。重启若卡在两者之间，结果就丢了，而唯一的找回办法
是**再派一次**——那正是本账本要掐掉的重复。

于是：派活账本存下那一轮的结果，写回若没落进行里，**从账本补交，不必重派**。
写回账本（`isApplied`）说了算它落没落；落过就不补，没落就补一次。

这条保住了一条既有保证：**写回失败不记账，下一轮会重试**（`tests/writeback-ledger.spec.ts`
里「does not record a failed write, so the next round retries it」仍然绿，且不再需要重派）。

## 5. 边界

- **派活账本只覆盖自动轮次。人工写回（`patrol report`，`src/cli.ts`）不经此账本**——
  人工写回既不派活也不派发，与账本的关系是另一件待拍板的事，本轮不碰。
- 干跑（`fake` 行）不占键：干跑没有外部副作用，记了它会把这一行后来真跑的那次也压掉。

## 6. 已知缺口

- **账本只压「重派」，不压「重判」**：被账本压掉的行本轮不再进 Engine（连判决日志里也不见它）。
  它是被有意去掉的，不算丢失，但读日志的人会以为这一轮没考虑过它。
- **入账失败即重派**：账本写不进去（磁盘满、路径不对）时，本轮报 `onDispatchLedgerError`
  但不抛，下一轮会重派这一行。这是「账本写不进去」与「派活重复」之间必须承认的取舍。
- **派活账本只增不减**：文件随派发次数线性增长（每行另带结果文本，约 2 KB）。
  长期运行需要轮转策略，本轮没有。
- **同一张表里 `local-json` 源没有表身份**：`kind=local-json` 时 `baseToken` / `tableId` 皆空，
  两个不同的 JSON 文件若行 id 与内容都相同，会落进同一个键空间（写回账本同此 caveat）。
