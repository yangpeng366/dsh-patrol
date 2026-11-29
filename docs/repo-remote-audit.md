# `仓库路径` 远端体检：这行的工作还在这台机器上吗

日期：2026-11-29 · 适用版本：`policyVersion: v4` · 实测快照：`rev 5357`（`tbl2XGd8bO10NBY5_20261129_live.ndjson`，84 行）

## 1. 为什么需要它

`仓库路径` 这一格能回答「目录在不在」，回答不了「盘坏了还在不在」。

2026-11-29 这件事是真的：`pi-agent-cloud` 的工作树与 `.git` 已经不在盘上，而它**从未被推过任何远端**
（206 个相关会话里只有本地路径；GitHub 上没有对应仓；公司 GitLab 从那台机器不可达）。
Gate 在目录还在的时候一直说 `repo-exists-ok` —— 它没有说错，目录确实在；只是没有第二份副本。
恢复工作树靠的是会话日志里保存的每一次写操作（见仓库 `RECOVERY.md`），而不是任何一份远端。

所以这个脚本问的是第二个问题：**这一行的工作，除了这台机器的盘，还在别处吗？**

它只读：不写表、不派发、不 push、不 fetch。推送状态读的是**本地的远端跟踪引用**
（`HEAD...@{upstream}`），所以「已推送」= 远端引用与本地一致，不是「远端此刻可达」。

## 2. 用法

```powershell
node scripts/repo-remote-audit.mjs                    # 默认取 .artifacts/direction 下最新 ndjson
node scripts/repo-remote-audit.mjs --file <dump.ndjson>
node scripts/repo-remote-audit.mjs --file <dump.ndjson> --json
node scripts/repo-remote-audit.mjs --file <dump.ndjson> --strict   # 任一行没有远端即退出 1
```

退出码：`0` 体检跑完（`--strict` 时表示每行都有远端） · `1` `--strict` 下存在风险行 · `2` 用法错误或读不到文件。

五种状态的判据：

| 状态 | 含义 |
| --- | --- |
| `remote-ok` | 有远端，且当前分支没有未推送的提交 —— **工作不只在这块盘上** |
| `remote-unpushed` | 有远端，但有提交还没推上去（提交会跟着盘一起丢） |
| `remote-missing` | 是 git 工作树，但**一个远端都没配** —— 工作只在这块盘上 |
| `remote-unknown` | 有远端，但解析不出上游跟踪引用，说不准是否已推 |
| `not-a-git-repo` / `path-missing` | 这个路径不是 git 工作树 / 路径不存在 |
| `repo-unusable` | `仓库路径` 那一格本身解析不出唯一目录（Gate 已拒），无从问远端 |

`remote-ok` 是唯一能证明「盘坏了也不丢」的状态。「有远端」和「工作在上面」不是一回事，
所以 `remote-unknown` 不会被当成 `remote-ok`。

## 3. rev 5357 实测

```powershell
node scripts/repo-remote-audit.mjs --file .artifacts/direction/tbl2XGd8bO10NBY5_20261129_live.ndjson
```

```text
84 rows · remote-ok 47 · repo-unusable 20 · remote-unpushed 6 · not-a-git-repo 9 · remote-unknown 2
```

第47条（`recvwtYIV3rvD1`，灵活 Agent 编排与云 Runtime）在恢复之后：

```text
recvwtYIV3rvD1   remote-ok   pushed to origin
    ssh://git@ssh.github.com:443/yangpeng366/pi-agent-cloud.git  [main]
```

八行仍有风险：

| 行 | 状态 | 说明 |
| --- | --- | --- |
| `recvsoUROVsJw4` / `recvtcJ9QFAFdD` / `recvtcJp44yxWN` | `remote-unpushed` | dsh-superagent-prototype，各 8 个提交没推 |
| `recvvQoJfFH1dY` | `remote-unpushed` | awesome-jev |
| `reczz28MPstPVjaf` | `remote-unpushed` | minimax-code |
| `reczz28MPstPUO1y` | `remote-unpushed` | OpenAgentCore |
| `recvtyseVt7jdh` | `remote-unknown` | EchoBird，分支没有上游跟踪引用 |
| `reczz28d2akQ4c6b` | `remote-unknown` | articleeditor（内网 GitLab） |

## 4. 它为什么不进 Gate

这是一个**旁证**，不是拒绝理由：没有远端的仓是合法的（只在内网、还没到发布阶段的仓、临时检出）。
把它写成 Gate 的拒绝条件，等于替「要不要发布」这个决定换了个人来做。
所以 Gate 的词表（`RepoExistsReason`）没有变，脚本也不写表。

要让它参与判定，用 `--strict` 把它接到 CI 上即可：任一行没有远端就退出 1。

## 5. 相关

- `docs/repo-cell-audit.md` —— 同一列的另一半：这一格**是不是**一个纯路径
- `scripts/policy-triage-check.mjs --table <dump>` —— 用 Gate 自己的模块重算文档里的计数
- `src/core/remote-facts.ts` —— 事实模块（`inspectRemote` / `describeRemote`）
- `tests/remote-facts.spec.ts`、`tests/repo-remote-audit.spec.ts` —— 20 个用例（单元侧注入 git，CLI 侧真 git）
