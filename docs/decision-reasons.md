# decision-reasons — 判决口径事实源（verdict / reason）

决策日志（JSONL）里每一行都带 `verdict` 与 `reason`，但这两个字段的取值**散在多处代码里**：
Gate 的拒绝码在 `src/core/policy.ts`，动作层的拒绝码在 `src/core/action-facts.ts`，
仓库事实层的拒绝码在 `src/core/repo-facts.ts`，集合标记在 `src/core/engine.ts`，
模型侧的理由是散文，压根没有词表。人读日志时只能猜「这条 `action-unclear` 到底要我动哪一格」。

本文件是**判决口径的事实源**：每个 `verdict`、每个 `reason` 取值各占一行，写清
**触发条件（一句人话）· 产出它的 file:line（含源码摘录）· 人该怎么读 · 会不会改列**。

- 行号基准：当前 HEAD `5bcfb6c`（`git log --oneline -1`）。行号会随源码漂移——
  读的时候以「摘录」为准，摘录对不上就说明代码动了、该更新本文件。
- 边界：本文件只说**判决口径**（这一行为什么被判成这个样），不说「这活值不值得做」
  （那是模型侧 Assessment 的事），也不说「谁有权限起活」（那是 Gate 的事，判据在 `src/core/policy.ts` 的注释里）。
- 由来：方向表那行 `reczz28XopBpg9xU`（dsh-patrol 插件行）提出「『未填巡检间隔』与『显式 0 停跑』
  要在判决里可分」——同一件事要能分开，理由的取值得先有词表。

## 0. 先分清三类 reason

按 reason 聚类日志，只有第一类成立。

| 类别 | 谁产生 | 取值是闭集吗 | 怎么读 |
| --- | --- | --- | --- |
| **Gate 拒绝** | `DirectionPolicy.gate()` | 是，闭集 | 直接查本文件 §2；可按 reason 聚类 |
| **集合标记** | 三个集合状态机（`src/core/engine.ts`） | 是，三个族 | 先看 `triggerId` 区分「集合级标记」与「行级行」 |
| **Assessment** | `Assessor.assess()` | **否，散文** | 只能当人话读；`admitted` 的 reason 往往是模型自己的话 |

第三类不是缺陷，是设计：Gate 管「能不能起活」（纯代码、结构化字段），
Assessment 管「值不值得做」（模型、只看有界事实）。但**日志里两者混在同一列**，
读的人得先看 verdict 才知道这个 reason 是不是闭集取值。

## 1. verdict 七种

出处统一为 `src/core/engine.ts:112`：
`verdict: 'ignored' | 'unavailable' | 'admitted' | 'observed' | 'stopped' | 'unset' | 'drift'`

| verdict | 一句人话 | 产出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `ignored` | 这行没被放行 | `src/core/engine.ts:354`（Gate 拒绝）<br>`this.decide(trigger, roundId, evalId, 'ignored', gate.reason, summary)` | 看 reason 是哪一层挡的 | 否 |
| `unavailable` | 评估器没给出结论（超时/不可用） | `src/core/engine.ts:369`<br>`if (outcome.kind === 'unavailable') { this.decide(trigger, roundId, evalId, 'unavailable', outcome.reason, summary); continue }` | 不用动，下一轮再来 | 否 |
| `observed` | 评估器说该做，但被模式按住，没起活 | `src/core/engine.ts:379`<br>``this.decide(trigger, roundId, evalId, 'observed', `held-by-mode:${this.acceptMode}`, summary, {`` | 看 `wouldAccept` 字段：本来会做什么 | 否 |
| `admitted` | 放行了，已开票（`ticketId` 有值） | `src/core/engine.ts:395`<br>`this.decide(trigger, roundId, evalId, 'admitted', outcome.reason, summary, undefined, ticket.id)` | 已经在跑了 | 否 |
| `stopped` | 有人把间隔写成 0，**故意**停跑 | `src/core/engine.ts:64`<br>`const STOPPED_FAMILY: ScheduleFamily = { setId: 'stopped-set', verdict: 'stopped', reason: SCHEDULE_REASONS.stopped }` | 不用动；这一行是故意停的 | 否 |
| `unset` | 间隔没人填，**忘了** | `src/core/engine.ts:67`<br>`const UNSET_FAMILY: ScheduleFamily = { setId: 'unset-set', verdict: 'unset', reason: SCHEDULE_REASONS.unset }` | 要动：补一个正数，或明写 0 | 否 |
| `drift` | 「动作类型」列与行内文字读出不同 kind | `src/core/engine.ts:647-648`<br>`verdict: 'drift',` / `reason: 'action-column-drift',` | 看 `actionFix`：改哪一格 | 否（只建议，不改） |

> `stopped` 与 `unset` 是同一件事的两种意思：一个有人明写「别巡检」，一个根本没人填。
> 合成一个理由，就分不清「21 行忘了填」和「21 行是故意停的」——这正是 `reczz28XopBpg9xU` 要分开的那件事。

## 2. reason 逐条

### 2.1 调度层（最先判，决定「这轮跑不跑」）

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `schedule-stopped` | 「巡检间隔(分钟)」写的是 `0`——有人明写「别巡检这一行」 | `src/core/policy.ts:247`<br>`return SCHEDULE_REASONS.stopped`<br>（常量在 `src/core/schedule.ts:32`：`stopped: 'schedule-stopped',`） | 不用动。这是故意的 | 否 |
| `schedule-unset` | 间隔列没填、空白、或不是数字——没人说过跑不跑 | `src/core/policy.ts:246`<br>`if (state === 'unset') return SCHEDULE_REASONS.unset`<br>（常量在 `src/core/schedule.ts:33`：`unset: 'schedule-unset',`） | **要动**：补一个正数，或明写 0 | 否 |

判读顺序：`src/core/policy.ts:182-183` 先读调度，再读审批——所以一个停跑行只报 `schedule-stopped`，
不会同时报 `approval-pending`（`tests/policy.spec.ts:132` 钉住这条）。

### 2.2 审批 / 授权层

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `approval-ignored` | 「审批状态」= `已忽略` | `src/core/policy.ts:184`<br>`if (facts.approval === '已忽略') return { admissible: false, reason: 'approval-ignored' }` | 不用动，除非这一行该复活 | 否 |
| `approval-blocked` | 「审批状态」= `阻塞` | `src/core/policy.ts:185`<br>`if (facts.approval === '阻塞') return { admissible: false, reason: 'approval-blocked' }` | 看「待审行动」列 | 否 |
| `approval-pending` | 「审批状态」= `待审` | `src/core/policy.ts:186`<br>`if (facts.approval === '待审') return { admissible: false, reason: 'approval-pending' }` | 等人批；改列不解决 | 否 |
| `read-only-direction` | 「授权边界」= `只读` | `src/core/policy.ts:187`<br>`if (facts.authorization === '只读') return { admissible: false, reason: 'read-only-direction' }` | 不用动。这一行本就不该无人值守跑 | 否 |
| `needs-approval` | 「授权边界」= `需审批` | `src/core/policy.ts:188`<br>`if (facts.authorization === '需审批') return { admissible: false, reason: 'needs-approval' }` | 要人点头。改列不解决 | 否 |

### 2.3 行自身的形状

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `no-next-step` | 「下一步」是空的（Gate 层） | `src/core/policy.ts:189`<br>`if (!facts.nextStepPresent) return { admissible: false, reason: 'no-next-step' }`<br>（`nextStepPresent` 来自 `src/mapping.ts:166`：`item.nextStep.trim().length > 0`） | **要动**：填「下一步」 | 否 |
| `policy-paused` | 整个 Policy 被 `paused`（配置开关，与哪一行无关） | `src/core/policy.ts:177`<br>`if (this.paused) return { admissible: false, reason: 'policy-paused' }` | 运维开关，不是这一行的问题 | 否 |
| `no-direction-facts` | Trigger 上根本没有 `facts`——调用方手搓的行 | `src/core/policy.ts:179`<br>`if (!facts) return { admissible: false, reason: 'no-direction-facts' }` | 不是行的问题，是调用方的问题 | 否 |

### 2.4 仓库层 · 允许清单（Gate 第三层）

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `repo-allowlist-unset` | 没配 `autonomousRepos`——**忘了配**，不等于「随便哪个都行」 | `src/core/policy.ts:264`<br>`if (this.autonomousRepos.length === 0) return 'repo-allowlist-unset'` | 运维配置。要配清单才可能跑 | 否 |
| `no-repo-path` | 「仓库路径」是空的 | `src/core/policy.ts:266`<br>`if (!repo) return 'no-repo-path'` | **要动**：填路径 | 否 |
| `repo-not-cloned` | 单元格原文以 `（未克隆）` 或 `(未克隆)` 开头 | `src/core/policy.ts:267`<br>`if (raw.startsWith('（未克隆）') \|\| raw.startsWith('(未克隆)')) return 'repo-not-cloned'` | **要动**：先把仓库 clone 下来 | 否 |
| `repo-not-autonomous` | 路径不在允许清单的任何前缀里 | `src/core/policy.ts:269`<br>`return inside ? undefined : 'repo-not-autonomous'` | **要动**：换路径，或把仓库加进清单 | 否 |

### 2.5 仓库层 · 存在性（事实层）

这一层的 reason 是「单元格探出来是什么」，由 `inspectRepoPath()` 写在 `RepoExistsFact.reason` 上，
Gate 原样透传（`src/core/policy.ts:287`：`if (fact.reason !== 'repo-exists-ok') return fact.reason`）。

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `repo-exists-unknown` | 这一行没有仓库事实——调用方跳过了探测 | `src/core/policy.ts:286`<br>`if (!fact) return 'repo-exists-unknown'` | 不是行的问题，是调用方的问题 | 否 |
| `repo-empty-cell` | 「仓库路径」单元格是空的 | `src/core/repo-facts.ts:329`<br>`if (rawText === '') return refuse('repo-empty-cell', 'empty')` | **要动**：填路径（真实轮次上多半见不到，见 §4.3） | 否 |
| `repo-missing` | 路径在磁盘上不存在 | `src/core/repo-facts.ts:302`<br>`case 'missing': return 'repo-missing'` | **要动**：clone 或挂盘 | 否 |
| `repo-not-a-directory` | 那儿有个文件，或既不是文件也不是目录的东西（`RepoKind` 的 `file` / `other`） | `src/core/repo-facts.ts:306`<br>`default: return 'repo-not-a-directory'` | **要动**：指向真正的目录 | 否 |
| `repo-path-unreachable` | 路径探不到（盘掉链、权限拒了） | `src/core/repo-facts.ts:303`<br>`case 'unreachable': return 'repo-path-unreachable'` | **要动**：恢复介质 | 否 |
| `repo-path-relative-unresolved` | 相对路径，且没给 `baseDir` | `src/core/repo-facts.ts:304`<br>`case 'unresolved': return 'repo-path-relative-unresolved'` | **要动**：写成绝对路径 | 否 |
| `repo-not-local-path` | 单元格是个 URL（`https://…`） | `src/core/repo-facts.ts:305`<br>`case 'url': return 'repo-not-local-path'` | **要动**：写本地路径 | 否 |
| `repo-path-ambiguous` | 一格里塞了两个路径，或路径后面粘着说明文字 | `src/core/repo-facts.ts:383`<br>`if (unique.length > 1) return refuse('repo-path-ambiguous', 'multiple', unique)`<br>（另见 `:380` / `:386` / `:402`） | **要动**：一格只写一个路径，说明另起一格 | 否 |
| `repo-not-cloned`（事实层） | 单元格任一段带「未克隆」标记 | `src/core/repo-facts.ts:377`<br>`if (sawNotCloned) return refuse('repo-not-cloned', 'url')` | **要动**：先 clone（与 §2.4 同名不同触发，见 §4.2） | 否 |
| `repo-exists-ok` | （**不是** reason）事实层说「就是这一个本地目录」 | `src/core/repo-facts.ts:301`<br>`case 'directory': return 'repo-exists-ok'` | 通过值，只在事实里存，**不会进日志**（见 §4.4） | — |

### 2.6 动作类型层（这一层决定「这活是不是仓内活」）

出处是 `src/core/action-facts.ts` 的 `REFUSALS` 表（`:556-565`，按 kind 一一对应），
Gate 通过 `refuseActionFact()` 取它（`src/core/policy.ts:64-67`）。

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `action-facts-unknown` | 这一行没有动作事实——调用方跳过了分类 | `src/core/policy.ts:64`<br>`if (!fact) return 'action-facts-unknown'` | 不是行的问题，是调用方的问题 | 否 |
| `action-unclear` | 读不出「下一步是哪种活」：列值非法（`auto`/打错字），或词表读不出任何词 | `src/core/policy.ts:66`<br>`if (isRepoWork(fact.kind) && fact.matched.length === 0 && !fromColumn) return 'action-unclear'`<br>（kind 侧：`src/core/action-facts.ts:565` `unclear: 'action-unclear',`） | **要动**，但看 `actionSource` 才知道动哪一格：`column` → 改「动作类型」列；`text` → 改「下一步」 | 否（非法值由人改，代码拒写） |
| `action-field-ops` | 这活要人上现场 | `src/core/action-facts.ts:560`<br>`'field-ops': 'action-field-ops',` | 不用动。无人值守轮不该做 | 否 |
| `action-release` | 这活是发版 / 部署 / 打 tag | `src/core/action-facts.ts:561`<br>`release: 'action-release',` | 不用动 | 否 |
| `action-needs-secret` | 这活要密钥 / 凭据 | `src/core/action-facts.ts:562`<br>`secret: 'action-needs-secret',` | 不用动 | 否 |
| `action-needs-config` | 这活要改配置 / Bitable / 字段 | `src/core/action-facts.ts:563`<br>`config: 'action-needs-config',` | 不用动 | 否 |
| `action-needs-decision` | 这活在等一个人拍板 | `src/core/action-facts.ts:564`<br>`decision: 'action-needs-decision',` | 不用动。等的是人，不是列 | 否 |

`repo-code` / `repo-test` / `repo-doc` 三种 kind **不产生** reason——它们是仓内活，Gate 放行（`src/core/action-facts.ts:556-559` 的 `undefined`）。

### 2.7 工单层

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `ticket-already-open` | 同一个仓库已有一张没关的票 | `src/core/policy.ts:205`<br>`return { admissible: false, reason: 'ticket-already-open' }` | 不用动。一仓一票是设计 | 否 |

### 2.8 Assessment 层（reason 是散文，不是词表）

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `held-by-mode:off` | `acceptMode=off`：评估器认可，但模式按住不起活 | `src/core/engine.ts:379`<br>``this.decide(trigger, roundId, evalId, 'observed', `held-by-mode:${this.acceptMode}`, summary, {`` | 看 `wouldAccept` | 否 |
| `held-by-mode:observe` | `acceptMode=observe`：同上，只是这一档专门留给人看 | 同上 | 看 `wouldAccept` | 否 |
| `held-by-mode:auto` | `acceptMode=auto`，但这活是**推断**出来的、规则不被 Policy 准许 | `src/core/engine.ts:408-411`<br>`if (this.acceptMode !== 'auto') return true` / `if (strength === 'inferred') return !this.policy.admitsInferred(rules)` | 看 `wouldAccept.rules` | 否 |
| `assessment-timeout` | 评估器超时 | `src/core/eval.ts:63`<br>`const handle = setTimeout(() => resolve({ kind: 'unavailable', reason: 'assessment-timeout' }), this.timeoutMs)` | 不用动。下一轮再来 | 否 |
| `row-carries-next-step` | 默认评估器：有下一步就认 | `src/index.ts:129`<br>`reason: 'row-carries-next-step',` | 默认评估器的固定串 | 否 |
| `no-next-step`（默认评估器） | 默认评估器：这次拿不到下一步 | `src/index.ts:124`<br>`if (!nextStep) return { kind: 'ignore', reason: 'no-next-step' }` | 与 §2.3 同名不同触发，见 §4.1 | 否 |
| （散文，任意串） | 模型评估器自述的理由 | `src/core/eval.ts:13`<br>`\| { kind: 'accept'; title: string; scope: string; reason: string; rules?: string[]; note?: string }` | **当人话读**，不可枚举、不可按串聚类 | 否 |

### 2.9 集合标记

| 取值 | 触发条件 | 出处（file:line + 摘录） | 人该怎么读 | 改列 |
| --- | --- | --- | --- | --- |
| `action-column-drift` | 「动作类型」列与行内文字读出不同 kind（行级） | `src/core/engine.ts:648`<br>`reason: 'action-column-drift',`（`emitDriftRow`，`:635`） | 看 `actionFix`：`field` / `value` 说改哪一格；`actionRisk` 说多急 | 否（只建议） |
| `action-column-drift`（集合级标记） | 同上，但 `triggerId='drift-set'`，是整集的摘要 | `src/core/engine.ts:674`<br>`reason: 'action-column-drift',`（`emitDriftHeartbeat`，`:662`） | 看 `driftCount` / `driftFingerprint` | 否 |

## 3. 集合与状态机

### 3.1 三个集合族

| 族 | 集合级标记 `triggerId` | verdict | reason | 事件 | 状态机 |
| --- | --- | --- | --- | --- | --- |
| 停跑 | `stopped-set` | `stopped` | `schedule-stopped` | `snapshot` / `added` / `removed` / `heartbeat` | `recordScheduleSet()`（`src/core/engine.ts:460`） |
| 忘了填 | `unset-set` | `unset` | `schedule-unset` | 同上 | 同一个方法，同一段代码 |
| 漂移 | `drift-set` | `drift` | `action-column-drift` | `snapshot` / `added` / `removed` / **`updated`** / `heartbeat` | `recordDriftSet()`（`src/core/engine.ts:577`） |

- **行级行 vs 集合级标记**：集合级标记的 `triggerId` 就是族名（`stopped-set` / `unset-set` / `drift-set`），
  `evalId` 为 `eval_stopped_set` / `eval_unset_set` / `eval_drift_set`（`src/core/engine.ts:556`）。
  行级行的 `triggerId` 是 Trigger id。审计脚本靠 `triggerId` 区分两者，计数时**别把标记当行**。
- **首轮全量、之后只写变化**：首轮写一份 `snapshot`（含每一行），之后只写 `added` / `removed`。
  停跑 66 行若逐轮复记，日志会被撑爆——这是 §7.9 那条坑的由来。
- **漂移族多一个 `updated`**：行留在集合里、但「下一步」被改写时，分歧与推荐改法都变了，
  只记进出就会一直留着首轮那份答案（`src/core/engine.ts:614-623`）。
  摘要刻意不含 `why` 文本——换个说法不是换个答案（`driftRowDigest()`，`src/core/engine.ts:759`）。

### 3.2 心跳口径

| 项 | 值 | 出处 |
| --- | --- | --- |
| 停跑/忘了填两族的心跳间隔 | 默认 12 小时 | `src/core/engine.ts:32` `const DEFAULT_STOPPED_HEARTBEAT_MS = 12 * 60 * 60 * 1000` |
| 漂移族的心跳间隔 | 默认 12 小时 | `src/core/engine.ts:35` `const DEFAULT_DRIFT_HEARTBEAT_MS = 12 * 60 * 60 * 1000` |
| 停跑心跳可配 | `stoppedHeartbeatMs`，默认 `43_200_000` | `src/index.ts`（`Config.stoppedHeartbeatMs`） |
| 漂移心跳**不可配** | 永远走引擎默认 12 小时 | `src/index.ts`（`Config` 里没有 `driftHeartbeatMs`，`createEngine` 也没传） |

- **心跳按真实时间计，不按轮数计**：`if (count > 0 && now.getTime() - set.heartbeatAt >= this.stoppedHeartbeatMs)`
  （`src/core/engine.ts:509`，漂移族同构于 `:628`）。轮数随配置漂移，按轮数算会失真。
- **空集不心跳**：`count > 0` 是条件。集合空了就不再有心跳行。
- **变了就打断心跳**：有 `added` / `removed` / `updated` 的那一轮直接写变化行并把 `heartbeatAt` 推到当下
  （`src/core/engine.ts:503-505`、`:621-624`），心跳只描述「一直没变」。

### 3.3 空集合标记的不对称（重启后清场靠它）

| 族 | 空集时写不写 `snapshot` 标记 | 出处 |
| --- | --- | --- |
| 停跑 | **写**（重启后审计靠它清掉早已恢复的行） | `src/core/engine.ts:489` `if (family.verdict === 'stopped' \|\| count > 0) {` |
| 忘了填 | **不写**（审计不重放这一族，空标记是没人读的行） | 同上（条件里的 `count > 0`） |
| 漂移 | **写** | `src/core/engine.ts:600` `this.emitDriftHeartbeat(roundId, count, fingerprint, 'snapshot')` |

### 3.4 `stoppedSince` 是上界，不是真实起点

`stoppedSince` 记的是**本进程第一次看见这一行停跑**的时刻；真实停跑不晚于它，
所以 `now - stoppedSince` 算出的是**停跑时长的下界**。重启把它重基到较晚的快照时刻，
审计须在同一份日志内保留更早的原值（`scripts/policy-audit.mjs` 的 `earliestSince`）。
读日志时别把 `stoppedSince` 当成「他那天停的」。

## 4. 可疑项

以下每条都是**当前 HEAD 实测**的，不是我推测的。凡「不可达」都是指真实轮次路径——
手搓 facts 的用例仍能打出来（`tests/policy.spec.ts` 里就有）。

### 4.1 `no-next-step` 有两个产出点，一个是死路

- `src/core/policy.ts:189`（Gate 层）：`facts.nextStepPresent` 为假。
- `src/index.ts:124`（默认评估器层）：`if (!nextStep) return { kind: 'ignore', reason: 'no-next-step' }`——下一步取自 `src/index.ts:123` 的 `trigger?.meta['nextStep']`。
- 两者读的是**同一个字段**（`src/mapping.ts:166` 把 `item.nextStep` 同时写进 `meta` 与 `facts`），
  所以真实行必然先被 Gate 拦下，评估器那条**在真实轮次不可达**。
- 也就是说：同名两义，一个是「这一行没写下一步」，一个是「这次评估没拿到下一步」。

### 4.2 `repo-not-cloned` 有两个产出点，触发条件不同

- `src/core/policy.ts:267`（允许清单层）：单元格**以** `（未克隆）` 开头。
- `src/core/repo-facts.ts:377`（事实层）：`if (sawNotCloned) return refuse('repo-not-cloned', 'url')`——单元格**任一段**带「未克隆」标记（连「未克隆: E:\x」这种带冒号的写法也认）。
- 允许清单层只认前一种写法，所以 `未克隆：E:\x` 这类单元格在允许清单层会先撞 `repo-not-autonomous`，
  永远到不了事实层。日志里同一个 `repo-not-cloned` 可能指两种触发，读的时候得回去看单元格原文。

### 4.3 `repo-empty-cell` 在真实路径上取不到

- 产出点 `src/core/repo-facts.ts:329`，但 Gate 先过允许清单层 `src/core/policy.ts:266`
  （`if (!repo) return 'no-repo-path'`）——空单元格必然被它拦下。
- 于是 `scripts/local-json-round.ts:82` 的 `REPO_FACT_REASONS` 列了它，真实轮次里却恒为 0；
  只有手搓 facts 的用例（`tests/policy.spec.ts:235`）打得出。
- 「取了值，但真实路径上取不到」——统计口径里它是个空项。

### 4.4 `repo-exists-ok` 永远不是 reason

- `src/core/repo-facts.ts:301` 产出，但 `src/core/policy.ts:287` 只拿它当**通过条件**
  （`if (fact.reason !== 'repo-exists-ok') return fact.reason`），通过时不写进日志。
- 它是事实层的 ok 值，不是判决口径。日志里按 reason 找它，永远找不到。

### 4.5 `AcceptMode` 自己的注释与行为不符

- `src/core/eval.ts:34-35` 写着：`off` —— `Nothing starts; verdicts are recorded as ignored.`
- 实际：`src/core/engine.ts:408-410`，`holds()` 在 `acceptMode !== 'auto'` 时一律返回 true，
  于是 `src/core/engine.ts:379` 记的是 `'observed'`，**不是** `'ignored'`。
- 读者若照注释去日志里找 `off` 模式的 `ignored` 行，会找不到。

### 4.6 `evalTimeoutMs` 是声明了没人读的配置

- `src/core/policy.ts:36`（接口声明 `evalTimeoutMs: number`）、`:143`（字段）、`:162`（构造参数）、`:171`（赋值）——全仓再无第二次引用。
- 真正生效的评估超时在 `FunctionAssessor`（`src/core/eval.ts:63`）：`const handle = setTimeout(() => resolve({ kind: 'unavailable', reason: 'assessment-timeout' }), this.timeoutMs)`（`timeoutMs ?? 120_000`），
  而 `src/index.ts` 的 `createEngine` 连 `evalTimeoutMs` 都没往 `DirectionPolicy` 传。
- 读者若以为「Gate 侧配了评估超时」，那是错觉。

### 4.7 `unset` 族没有集合级审计

- `scripts/policy-audit.mjs` 里**没有** `'unset'` 这个词：重放逻辑只认 `stopped` 与 `drift`
  （`VERDICT_ORDER` 也没有它），所以 `unset` 行只进总数，不进任何集合视图。
- 「哪些行忘了填巡检间隔」这个问题，审计脚本答不了，只能自己扫原始行。

### 4.8 两个演练脚本都不跑 `unset` 族

- `scripts/local-json-round.ts:458`：`const summary = await engine.runRound(now, { stopped: stopped.map((item) => triggerOf(item)), drift })`——**不传** `unset`。
- `scripts/drift-fix-plan.ts:249-259` 走的是 `runLocalJsonRound()`，因此同样不产生 `unset` 判决。
- 后果：`summary.unset`（`src/core/engine.ts:237`）在演练脚本里恒为 0，没人读；
  且 `scripts/local-json-round.ts:465` 的 `notDue` 把「忘了填」和「没到期」混算成一个数
  （`items.length - due.length - stopped.length`），与真插件路径（`src/runner.ts` 把两者分开）的口径不同。

### 4.9 插件路径上轮次汇总没人读

- `src/index.ts:188`：`new PatrolRunner({ source, engine, dispatcher })`——**没接** `onSummary`。
- 于是 `RoundSummary` 算完就丢：插件运行时日志里只有逐条判决，没有「本轮 evaluated/admitted/stopped/unset/drift 各多少」。
- 集合大小仍可从集合级标记的 `stoppedCount` / `driftCount` 读到（这两列有人读），但汇总口径没人读。

### 4.10 `held-by-mode:*` 的取值随配置变

- `src/core/engine.ts:379` 的 reason 是 `held-by-mode:${this.acceptMode}`，取值随 `acceptMode` 变。
- 同一个「被按住」事件，在 `off` / `observe` / `auto` 三种配置下是三个不同的串——
  **按 reason 聚类会把同一件事拆成三堆**。聚类前先按 `verdict` 与 `acceptMode` 归一。

### 4.11 `admitted` / `ignored` 的 reason 不是闭集

- `src/core/engine.ts:395`（`admitted`）与 `:368` / `:372`（`ignored`）的 reason 直接来自
  `AssessmentOutcome.reason`（`src/core/eval.ts:11-14`，类型就是 `string`）。
- 默认评估器给固定串（`src/index.ts:124` / `:129`），换成模型评估器就是模型自己的散文。
- 所以「按 reason 聚类」只在 Gate 层成立；`admitted` 行的 reason 一律当人话读。

### 4.12 `repo-not-a-directory` 也有两个产出点

- `src/core/repo-facts.ts:306`（事实层）：路径存在但不是目录（那儿是个文件）。
- `src/core/policy.ts:289`（Gate 兜底）：事实自相矛盾（`!fact.exists || fact.kind !== 'directory'`）。
- 都读作「不是目录」，但前者是「那儿有个文件」，后者是「事实坏了」。

## 5. 怎么复核这份表

```bash
git log --oneline -1                                     # 行号基准
rg -n "reason: '|return '" src/core/policy.ts src/core/schedule.ts src/core/repo-facts.ts
rg -n "REFUSALS|action-" src/core/action-facts.ts
node scripts/policy-audit.mjs --file <decisions.jsonl>    # 按 reason 聚类实际出现过哪些
node scripts/local-json-round.ts --dump --any-repo         # 真跑一轮，看四态与动作层拒绝
```

改了 Gate / 动作层 / 事实层任何一个拒绝码，**本文件与 `docs/policy-v4-triage.md` 的计数块要一起改**，
否则 `node scripts/policy-triage-check.mjs --doc docs/policy-v4-triage.md` 会红。
