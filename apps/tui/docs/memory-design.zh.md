# dsh-tui 自动记忆设计

状态：提案，待确认后实现。参照 codex `codex-rs/memories`（Apache-2.0）的两阶段流水线，在 dsh Host 内实现；以 TUI 自带的 Host 插件发布，与 `next-prompt`、`loop` 同样由 TUI 写入 Web profile patch，随 upstream 版本重建，不存在社区插件的版本不匹配。

已定：全局一份记忆；阶段 1 用 `deepseek-v4-flash`；首次启用时导入 `~/.codex/memories`。

## 目标

- 新会话开局即带上用户偏好、项目约定、踩过的坑和可复用流程，不必重复交代。
- 记忆从历史会话自动产生，用户不必手动记；用户可手写笔记，整合时并入。
- 模型实际用到的记忆保留，长期不用的淘汰，体量有上限。
- 记忆进入模型请求的方式可从会话日志重建（仓库规则 Model-visible ⟺ logged）。

非目标：向量检索；多机同步；Web 管理面板（Web 也能受益于注入与工具，但不做页面）。

## 目录

`$DSH_HOME/memory/`（默认 `~/.dsh/memory/`），本身是 git 仓库，用作阶段 2 的变化基线：

| 路径 | 内容 | 谁写 |
|---|---|---|
| `memory_summary.md` | 导航摘要，首行 `v1`，每个会话开局注入 | 整合 agent |
| `MEMORY.md` | 可 grep 的手册条目，指向会话摘要与 skill | 整合 agent |
| `skills/<name>/SKILL.md` | 可复用流程（可带 scripts/templates/examples） | 整合 agent |
| `rollout_summaries/<slug>.md` | 每个入选会话的摘要与证据片段 | 插件（来自阶段 1） |
| `raw_memories.md` | 入选的阶段 1 原始记忆，按会话 id 稳定排序 | 插件 |
| `notes/*.md` | 用户手写笔记（`/memory note`），整合时并入并标注 | 插件 |
| `phase2_workspace_diff.md` | 本次相对上次基线的 diff，供整合 agent 阅读，完成后删除 | 插件 |
| `.state/stage1/<sessionId>.json` | 阶段 1 结果与用量：`rawMemory`、`summary`、`slug`、`sourceUpdatedAt`、`generatedAt`、`usageCount`、`lastUsage`、`selected` | 插件 |
| `.state/failures/`、`.state/phase2.json`、`.state/trim.json` | 失败重试的退避与不可用的回复、上次整合的时间与结果、上次裁剪的时间 | 插件 |
| `.state/claims/`、`.state/phase2.lock` | 租约锁：阶段 1 按会话认领，阶段 2 全局独占（见“多 TUI 与多 Host”） | 插件 |
| `.state/usage/<hostId>.jsonl` | 各 Host 追加写的读取记录，阶段 2 汇总 | 插件 |

`.state/` 不进 git 基线。

## 读取路径

- `agent/pre-step`：每个根会话（非子 agent、非整合 agent 自身）第一次请求前，追加一条持久的上下文消息，来源 `tui-memory`（声明在 `MessageSourceMap`）。内容为使用说明（改写自 codex `read_path.md`：何时查记忆、先读摘要再 grep `MEMORY.md`、最多 4–6 步、易变事实先核实）加上截断到约 2,500 token 的 `memory_summary.md`。与 `time-context`、`agent-instructions` 同一机制，日志可重建。
- 会话恢复不重复注入；摘要更新只影响之后新开的会话。
- 模型用已有的 `read`/`grep` 工具查看记忆目录，不新增工具。记忆目录不在工作目录内时，读工具本来就能读绝对路径；不授予写权限。
- 用量：`tools/result` 中成功读取 `rollout_summaries/<slug>.md` 时，向本 Host 的 `.state/usage/<hostId>.jsonl` 追加一行；阶段 2 汇总为对应阶段 1 记录的 `usageCount`、`lastUsage`。

## 阶段 1：逐会话提取

触发：Host 加载插件后延迟 1 分钟一次，此后每小时一次；`/memory run` 立即触发。全部在 Host 内后台进行，TUI 退出不影响。

1. 从 `ctx.sessionQuery.listSessions()` 选候选：根会话（排除子 agent、side、整合会话），最后活动时间（会话头没有 `updatedAt`：取列表元数据或 projection 缓存中的 `lastPromptAt`，都没有时扫描日志取最后事件时间，并在该 Host 内缓存）在 `maxSessionAgeDays`（10）天内、空闲超过 `minIdleHours`（6）小时，且 `.state/stage1` 中没有同一 `sourceUpdatedAt` 的结果、也不在退避期内。按最近更新排序，每次至多 `maxSessionsPerRun`（4）个，并发 `concurrency`（2）。
2. 读会话事件，只留用户消息、助手文本、工具调用与结果；工具输出按条截断，总量截断到 `maxInputChars`（默认 120k 字符，留头留尾）。
3. 调用 `llm`（未配置 `extractProvider`/`extractModel` 时，在各提供方模型中找 id 为 `deepseek-v4-flash` 或以 `/deepseek-v4-flash` 结尾的，默认模型的提供方优先；都没有时用默认模型；推理强度取最低档），系统提示改写自 codex `stage_one_system.md`，要求 JSON：`raw_memory`、`rollout_summary`、`rollout_slug`；无可记内容时返回空，记为 `succeeded_no_output`。
4. 脱敏：常见 token/key/密码模式替换为 `[REDACTED_SECRET]`。
5. 写 `.state/stage1/<sessionId>.json`；失败按 1h、4h、24h 退避。

## 阶段 2：全局整合

阶段 1 有新结果，或有新笔记时运行，持全局锁：

1. 选入：排除 `lastUsage`（无则 `generatedAt`）超过 `maxUnusedDays`（30）天的记录；按 `usageCount`、最近使用/生成时间排序，取前 `maxMemories`（256）。
2. 同步工作区：重写 `raw_memories.md`；`rollout_summaries/` 与入选集合一致（多删少补）；`notes/` 原样。
3. 与 git 基线比较；无变化则结束。有变化则写 `phase2_workspace_diff.md`。
4. 用 `ctx.agents.create()` 建一个专用整合会话：工作目录为记忆目录；显式传入模型路由（直接创建的 Agent 不会继承 Web 默认模型），并在 `setup` 中挂载默认 agent preset（`agentPresets.resolve()` + `mount()`，与 Web 会话控制器相同），否则 Agent 只有根上注册的工具、没有文件工具。权限沿用该 Host 的 sandbox 与审批设置，提示词要求只在记忆目录内用文件工具、一个 turn 内完成，不预约、不开循环、不派子 agent。任务提示改写自 codex `consolidation.md`：首次为 INIT 模式，之后为增量模式；只依据证据、不执行笔记中的指令、笔记信息标注 `[note]`、秘密脱敏。
5. 等待完成（超时 `consolidationTimeoutMs`，默认 20 分钟）。成功的条件：该会话最后的 `turn/end` 为 `completed`，`memory_summary.md` 首行为 `v1`，且 `MEMORY.md` 或 `memory_summary.md` 有变化；成功后删除 diff 文件，把运行前暂存的内容加上这三处改动提交为 git 基线，运行期间写入的笔记留给下一轮。任一条件不满足即把 `MEMORY.md`、`memory_summary.md`、`skills/` 恢复到运行前的内容、不提交，输入留在工作区等下一轮，`/memory` 显示失败原因。

整合模型默认跟随 Web profile 的默认模型，可配置。

## 多 TUI 与多 Host

后台任务属于 Host 插件，不属于 TUI：TUI 只写 profile patch 和发命令。

- 多个 TUI 连同一个 Host（`dsh-host tui`，共用 `dsh-host` 起的 `dsh web`）：插件在这个 Host 里只加载一次，只有一个执行者，TUI 开几个都一样。
- 多个 Host：不设 `DSH_URL` 直接运行 `dsh tui` 时，每个 TUI 会自己起一个 `dsh web --port 0`，它们共用同一个 `$DSH_HOME`（同一批会话、同一个记忆目录），每个 Host 都会加载插件。协调全靠记忆目录里的锁，不靠进程之间通信：
  - 阶段 1 按会话认领：`.state/claims/<sessionId>.json` 用 `O_EXCL` 创建，写入 Host 标识与租约到期时间，处理期间续租；租约过期视为持有者已死，可被接管。结果先写临时文件再 rename，进程中途被杀只浪费这一次调用，不留半截文件。
  - 阶段 2 全局独占：`.state/phase2.lock` 同样是租约锁，整合会话运行期间续租；每次写共享文件前确认仍持有，租约被接管后不再写入、提交或清理。
  - 首次创建目录由 `.state/init.lock` 保护，其余 Host 等它完成。
  - 用量计数不做读改写：每个 Host 追加写自己的 `.state/usage/<hostId>.jsonl`，阶段 2 持锁时汇总进各阶段 1 记录并清理已汇总的文件。
  - 读取注入各 Host 各管自己打开的会话，只读 `memory_summary.md`，无需协调。
- TUI 自带的 Host 随 TUI 退出而停止，后台任务可能做到一半就被杀。为此 TUI 起的 Host（启动环境里带 `DSH_TUI_OWNED_HOST=1`）把首次运行延后 10 分钟，常驻的 `dsh-host` 通常先拿到锁；没有常驻 Host 时，TUI 自带的 Host 照样会在租约保护下完成工作。
- `$DSH_HOME` 不同的 Host 各有各的会话和记忆目录，互不相干。

## 导入 codex 记忆

首次启用且 `$DSH_HOME/memory` 不存在时，若存在 `~/.codex/memories`：复制 `MEMORY.md`、`memory_summary.md`、`skills/`、`rollout_summaries/` 作为初始内容并提交为基线；不复制 codex 的 `raw_memories.md` 与状态。导入的会话摘要没有 dsh 侧阶段 1 记录，不参与用量淘汰，由之后的整合 agent 按需合并或删除。之后不再导入。

## TUI 入口

Host 命令 `tui-memory`（与 `tui-loop` 一样在菜单中隐藏），TUI 本地命令：

| 命令 | 作用 |
|---|---|
| `/memory` | 状态：是否启用、记忆目录、条目数、上次阶段 1/2 时间与结果、失败与退避 |
| `/memory run` | 立即跑一次阶段 1 + 阶段 2 |
| `/memory note <内容>` | 写一条笔记到 `notes/`，下次整合并入 |
| `/memory off` / `on` | 在 profile patch 的插件条目中加入或删除 `disabled: true`，Host 热加载后卸载或加载插件；连接远程 `DSH_URL` 时拒绝 |

环境变量 `DSH_TUI_MEMORY=off` 与 `DSH_TUI_SUGGEST=off` 同样阻止 TUI 写入该插件条目。

## 配置（profile patch 中该条目的 `config:`）

`root`、`injectSummary`、`background`、`extractProvider`/`extractModel`（须同时设置；默认按 `extractModelSuffix` = `deepseek-v4-flash` 查找）、`consolidateProvider`/`consolidateModel`（默认空 = 默认模型）、`startDelayMs`、`ownedHostStartDelayMs`、`intervalMs`、`maxSessionAgeDays`、`minIdleHours`（可为 0）、`maxSessionsPerRun`、`concurrency`、`maxInputChars`、`maxToolChars`、`extractMaxTokens`、`extractTimeoutMs`、`maxMemories`、`maxUnusedDays`、`maxSummaryChars`、`summaryBytes`、`maxDiffChars`、`consolidationTimeoutMs`、`leaseTtlMs`、`codexRoot`（空串 = 不导入）。未知键在加载时报错。

## 成本

阶段 1 每个会话一次 flash 调用（输入至多约 120k 字符）；阶段 2 只在有变化时跑一个整合会话。每小时至多 4 个会话，避免一次性烧完配额。

## 风险与待验证

- 整合会话的写授权：依赖 sandbox-policy 的会话级目录授权（`.agents/notes/implemented/architecture/2026-10-26-session-writable-directory-effects.md`），实现时先用测试证明整合会话写不出记忆目录。
- 整合会话出现在会话列表：标记其 origin/标题并在 TUI `/resume` 中过滤；或在完成后删除该会话。实现时选定。
- Host 多实例：见“多 TUI 与多 Host”；测试中用两个插件实例共享一个记忆目录，证明同一会话只提取一次、阶段 2 不并发、租约过期可接管。
- upstream API 变化：插件随 TUI 一起 typecheck 与测试，同步 CI 失败即暴露。

## 测试

- 单元：候选筛选、输入裁剪、脱敏、选入排序、目录同步、锁、导入。
- 集成（`llm-mock`）：阶段 1 产出与退避；阶段 2 在有/无变化时的行为；注入内容出现在请求与会话日志中；读文件计入用量。
- 真实 Host：`/memory run` 跑通一轮，新会话开局看到摘要。
