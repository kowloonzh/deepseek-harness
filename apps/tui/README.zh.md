# @deepseek-ai/dsh-tui-app

[English](README.md) | 中文

现有 `web` profile 的最简终端前端。`dsh tui` 通过公开的 Client Remote 接口
连接运行中的 `dsh web` 进程。未提供 host URL 时，
它会启动 `dsh web --no-open`，并连接该进程
输出的带 token 的 URL。自启动 host 使用可用的 loopback 端口，
因此不会与已经运行在 `3080` 的 Web host 冲突。

TUI 不单独维护 profile，不创建 `$DSH_HOME/profiles/tui`，
也不复制或重写 web profile 配置。会话、模型、
工具、审批、凭据和插件均由 web profile 的
host 管理。

当 TUI 自己启动 host 时，会应用一个内部 host-only overlay，禁用浏览器应用、
客户端模块/HMR 链、仅浏览器使用的投影，以及 TUI 不调用的 Remote controller。
该 overlay 同时禁用浏览器 UI 模块，因此打印出的 Web URL 是 API host，
不能替代正常的 `dsh web` 界面。

## 用法

```sh
dsh tui
dsh tui --resume
dsh tui --resume <session-id>
dsh tui --prompt '<task text>'
dsh tui --model magpie-anthropic/fab/deepseek-v4-flash --effort high --prompt '<task text>'
DSH_URL='http://127.0.0.1:3080/?token=...' dsh tui
DSH_URL='http://127.0.0.1:3080/?token=...' dsh tui --running
```

`dsh tui --help` 输出 TUI 自身的选项。

`--prompt` 在 Session 打开后直接通过 Remote prompt 调用提交文本，并在该回合
停止运行时退出。它不依赖粘贴内容被 Enter 提交，单个 `Ctrl+C` 或 `Esc` 即可
中止，因此启动器可以在 pane 中拉起 TUI 并注入一个任务，无需轮询屏幕。文本
作为单个参数传入，所以仍需要交互式终端。

`--model`（`-m`）和 `--effort`（`-e`）在发送任何内容之前，为新建或恢复的 Session
选择模型和推理深度，效果与 `/model` 相同。模型写成 `/status` 显示的
`<provider>/<model>`；只有一个 provider 提供该模型时，也可以只写模型 id。深度取
`/model` 为该模型列出的值（`low`、`high`、`max` 等）。只给 `--effort` 时作用于默认
模型。配合 `--prompt` 时，模型或深度无法选择会在发送任务前以状态码 1 退出，脚本不会
在别的模型上跑任务；不带 `--prompt` 时，TUI 提示错误并保留 Session 原来的模型。与 `/model`
一样，Host 会把这次选择同时保存为新 Session 的默认模型。

`DSH_URL` 会按原样连接已有 host；内部精简 overlay 不会应用到该 host。

`--running` 打印 `DSH_URL` 指向的 host 上有回合或子 agent 正在运行的会话，每行一个，包含 Session id、标题和正在运行的内容，然后退出，不需要终端。状态码为 0 且没有输出，表示没有任何任务在运行；无法向 host 查询时状态码为 1，未设置 `DSH_URL` 时为 2。重启 host 会中断这些任务，因此重启脚本可以先用它检查。记忆整理会话不在列表中。

host 重启后会生成新的 launch token，正在运行的 TUI 持有的登录随之失效。如果 `DSH_URL_FILE` 指向一个文件，host 的启动脚本每次启动都会把新的带 token URL 写入其中，那么连接断开的 TUI 会每秒读取这个文件，登录新的 host 并重新打开同一个会话，草稿和界面保持不变。未设置时，TUI 会继续重试旧 URL。无论哪种情况，状态栏都会提示连接已断开，连接库的重试日志不会打到屏幕上。

退出时会打印当前 Session 的恢复命令：`dsh tui --resume <session-id>`。
`SIGTERM` 走同一路径：恢复 alternate screen、鼠标追踪和 raw 模式，并以退出码
143 结束，因此 pane 管理器停掉 worker 时不会留下卡死的终端。

Session 建立前 TUI 先画一帧启动画面（`DeepSeek Harness` 和
`Starting session...`），之后才画带 `Type a message or /help` 的首个完整画面。
启动器可以把该占位符当作“输入已被接受”的稳定依据。

### Shell 命令行

以 `!` 开头的输入会在前端自身进程中、于前端工作目录下执行，并把捕获的输出打印到 transcript。与 codex 一样，输入框此时用红色的 `!` 代替 `❯` 标记显示；在命令开头按退格即可删除它：

```text
!pwd
!git log --oneline -5
```

该行不会进入 host 的命令执行器，也不会进入模型，因此输出是人阅读的 transcript 文本，
而不是模型会据以行动的提示词内容。shell 取自 `$SHELL`（Windows 回退 `cmd.exe`，
其余回退 `/bin/sh`）。每个流最多捕获 256 KB，命令超过 120 秒会被终止；截断、超时、
被信号终止和非零退出码都会在结果块中写明。`!` 行不能携带输入框图片，单独的 `!`
以及 `!=`、`!==` 仍按普通输入处理。

### 委派给其他 agent

`/agy <task>`、`/codex <task>` 和 `/claude <task>` 把一个子任务交给对应的编码 agent。TUI 给 Session 的模型发一条指令：为该 agent 写一份自包含的提示词，并通过 shell 工具在后台用 `bin/dsh-delegate.sh` 运行；job 启动后模型即结束本轮，agent 运行期间 Session 可以继续处理其他消息。模型在这条回复中给出提示词文件路径，并概述它写的提示词；对话记录把这条消息显示为输入的命令，而不是展开后的指令。job 结束时，完成通知（tool-jobs 默认的 `completionDelivery: wakeup`）会开启新的一轮，把 agent 的最终报告带回 Session，模型对照实际改动核对后再回复。

```text
/codex add unit tests for parseInterval in apps/tui/src/loop.ts
```

在 Herdr pane 中，agent 运行在同一 workspace 的新 tab 里，打开时不抢焦点，过程可见且不挤占 TUI 的 pane，agent 退出后 tab 自动关闭；不在 Herdr 中或无法打开 tab 时以无头方式运行。两种方式都用打印模式（`agy -p`、`claude -p`、`codex exec`）并跳过权限确认，因为没有人应答；agy 和 claude 以 stream-json 格式输出，由 `bin/dsh-delegate-progress.mjs` 转成实时显示的 agent 文字和工具调用，保存为 `progress.log`，原始事件保存在 `events.jsonl`；TUI 环境中的 `DSH_DELEGATE_AGY_ARGS`、`DSH_DELEGATE_CLAUDE_ARGS` 和 `DSH_DELEGATE_CODEX_ARGS` 会替换这些默认参数；值按空白拆分，空值表示不传任何参数。除非模型传入 `--timeout`，一次运行在一小时后停止；每次运行在 TUI 指定、经 `--run-dir` 传入的目录中保留 `prompt.md`、`result.md` 和 `run.log`，该目录位于 `$XDG_STATE_HOME/dsh-delegate/`（默认 `~/.local/state/dsh-delegate/`）下。这些命令要求 agent 在 Host 的 `PATH` 中；`DSH_URL` 指向其他机器上的 Host 时它们会隐藏，因为脚本由 Host 的 shell 运行。它们还要求 Host 运行在 Linux 或 macOS 上。脚本和 agent 会写工作目录以外的位置，因此模型在这次 shell 调用中申请完全访问权限；会话尚未以完全访问权限运行时会弹出审批。Host 不把 `*_API_KEY` 之类的凭据变量传给它的 shell，因此无头运行的 agent 需要自己已保存的登录状态。超过 120,000 字节的提示词不经命令行传递，改为让 agent 读取 `prompt.md`。agent 在会话的工作目录中工作，运行期间模型不应修改相同的文件。

## 在 fork 中工作

本分支位于 `deepseek-ai/deepseek-harness` 的 fork 中。把 fork 命名为 `origin`，
官方仓库命名为 `upstream`，并把 TUI 工作放在独立分支而不是 `master` 上：

```sh
git remote add origin   git@github.com:<you>/deepseek-harness.git
git remote add upstream git@github.com:deepseek-ai/deepseek-harness.git
git config rerere.enabled true
git config pull.rebase true
```

用一个可移动的 tag 记录已同步的基线，下次同步就能列出本次改了什么：

```sh
git fetch upstream --tags
git log --oneline my-last-sync..upstream/master        # commits since the last sync
git diff --stat my-last-sync..upstream/master -- apps/tui  # empty means no TUI conflict
```

### 升级到新的 upstream tag

在 fork 上，`.github/workflows/dsh-tui-publish.yml` 每天自动完成这件事：upstream 打了更新的 `dsh-v<version>`
且 npm 上已发布该版本时，它把分支 rebase 到该 tag，同步版本号，构建并运行 TUI 测试，然后推送分支并打
`dsh-tui-v…` tag，从而发布独立包。遇到冲突或测试失败时不推送任何内容，运行标记为失败，此时按下文手动同步。
自动同步之后，本地继续开发前先 `git pull --rebase`。手动运行时勾选 `sync` 和 `rehearse`，会在当前版本上
演练一遍，但不推送。


每次 upstream 同步都必须按顺序走完这三步。漏掉任一步构建，TUI 集成测试就会
针对新的 upstream 代码失败。

```sh
# 1. Take the new upstream code on master, then refresh dependencies and artifacts.
git checkout master
git pull --ff-only upstream master
pnpm install                # upstream may add workspace packages the TUI imports
pnpm run build:artifacts    # the integration tests run against built lib/ and dist/

# 2. Rebase the TUI branch onto it.
git checkout feat/dsh-tui-profile
git rebase master
# Keep the TUI package at the release version; a test fails until it matches.
(cd apps/tui && npm pkg set version="$(jq -r .version ../../package.json)")
git commit -m "chore(tui): follow the upstream release version" apps/tui/package.json   # only when it changed

# 3. Publish the rebased branch and move the baseline tag.
git push --force-with-lease origin feat/dsh-tui-profile
git tag -f -a my-last-sync dsh-v<new-version> -m "Last upstream sync: dsh-v<new-version>"
```

即使变基没有任何冲突，第 1 步也不能省：漏掉 `pnpm install` 会让测试报
`Cannot find package '@deepseek-ai/<new-package>/remote'`；漏掉 `build:artifacts`
时，包虽然存在但没有构建出的 `lib/`，报错相同。变基因冲突中断，说明改动越出了
TUI 声明的文件范围——`apps/tui/tests/fork-boundary.spec.ts` 正是在这种情况下失败，
从而保证该分支始终可变基。

### 让本地改动生效

`dsh tui` 执行的是打包产物 `apps/tui/lib/index.js`，从不读取 `src/`。因此修改源码后，
在重新打包之前界面不会有任何变化：

```sh
pnpm --filter @deepseek-ai/dsh-tui-app run bundle
```

测试通过 tsconfig paths 直接读 `src/`，不需要这一步，所以测试全绿并不代表运行中的终端
已经用上了改动。

### 独立 npm 包

同一份构建也以 `@kowloonzh/dsh-tui` 发布到公开 npm registry，供只想使用 TUI 的人安装。
它提供 `dsh-tui` 命令，并依赖精确版本的 `@deepseek-ai/dsh`，由后者启动 Host：

```sh
npm install -g @kowloonzh/dsh-tui
dsh-tui
```

workspace 中的包仍是 `dsh tui` 背后的 `@deepseek-ai/dsh-tui-app`，因此本分支依然可以 rebase
到 upstream。`apps/tui/standalone/` 存放发布包自己的 `package.json` 与 `README.md`；
`scripts/pack-standalone.ts` 根据构建产物组装发布包：

```sh
pnpm --filter @deepseek-ai/dsh-tui-app run pack:standalone   # dist/standalone/kowloonzh-dsh-tui-<version>.tgz
```

脚本自动推导依赖而不是照抄：bundle 中残留的每个裸 import 都成为依赖，workspace 包固定为当前检出的精确版本，
`@deepseek-ai/dsh` 固定为 `apps/cli` 的版本。通过 `alwaysBundle` 打进 bundle 的包不算依赖，因此 npm 上尚未发布的
upstream 包（例如 `@deepseek-ai/dsh-typert-registry`）可以这样使用。遇到 `apps/tui/package.json` 未声明的 import
或私有 workspace 包时，打包会失败。

只在 upstream 基线是已发布 `@deepseek-ai/dsh` 版本的提交上发布。`.github/workflows/dsh-tui-publish.yml`
通过 npm Trusted Publishing 在 GitHub Actions 中发布，不需要 npm 登录、2FA 确认或 token：

```sh
# after the suite passes: bump `release` in apps/tui/standalone/package.json, commit, push
pnpm --filter @deepseek-ai/dsh-tui-app run pack:standalone
v=$(jq -r .version dist/standalone/package/package.json)
git tag "dsh-tui-v$v" && git push origin "dsh-tui-v$v"
```

该 job 先编译 workspace（`pnpm run typecheck`），再打包；tag 与打包版本不一致时拒绝发布；随后在空目录中安装
tarball 并启动 `dsh-tui`（`verify:standalone`），全部通过后才发布，并附带 provenance 证明。手动运行该
workflow 只打包和验证，不发布。

版本号是锁定的 Host 版本后面加 `tui.<release>`：正式版 `0.2.3` 得到 `0.2.3-tui.<release>`；预发布版
`0.2.3-alpha.2` 已经带有 `-`，因此得到 `0.2.3-alpha.2.tui.<release>`。两者都紧排在对应 Host 版本之后、
下一个 Host 版本之前；`0.2.3-alpha.2-tui.1` 则不行，semver 会把 `2-tui` 当成一个标识符，排到 `alpha.3` 之后。
只有 `standalone/package.json` 里的 `release` 需要手动维护：同一 Host 上只改 TUI 时加 1，Host 版本变化时重置为 1。
这些版本都属于 semver 预发布版本，因此发布时要显式加 `--tag latest`；`^0.2.3` 这样的范围也不会选中它们。

### 为某个 Node 版本注册 `dsh`

全局链接的 `dsh` 只属于一个 Node 版本目录。用 `nvm` 装了新版本后，该版本下没有 `dsh`，
需要补上同样的链接；否则 shell 会静默沿用旧版本的 `dsh`，运行的也是旧产物：

```sh
N="$HOME/.nvm/versions/node/<version>"
mkdir -p "$N/lib/node_modules/@deepseek-ai"
ln -sfn <repo>/apps/cli "$N/lib/node_modules/@deepseek-ai/dsh"
ln -sfn ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js "$N/bin/dsh"
```

在信任本地构建之前，先确认实际解析到的入口：

```sh
node -v; command -v dsh; readlink -f "$(command -v dsh)"
```

## 功能范围

首版实现：

- 流式助手文本和紧凑的工具卡片；
- 将助手 Markdown 渲染为终端标题、强调、列表、代码块和表格；表格采用 codex 的版式：表头加粗并以粗线分隔，行间以细线分隔，不画竖线，单元格在列内换行；表格过于拥挤时，每一行改为一组 `表头  值` 记录；
- 支持 readline 风格 kill/yank 编辑、历史记录、取消
  和会话滚动的多行输入；
- 从系统剪贴板读取文本和 PNG/JPEG/WebP/GIF 图片；
- 采用纯边框、随内容增长的输入框，状态栏位于其下方；
- `/help`、`/new`、`/resume`、`/model`、`/status` 和 `/exit`（别名 `/quit`）；
- `/resume [会话 ID 或搜索词]`：完整 ID，或只对应一个会话、至少四个字符的 ID 前缀，直接打开该会话；其他文本列出标题、目录或 ID 中包含每个词的会话（标题匹配的排在前面），都匹配不到时，再列出按顺序包含每个词各字符的标题。输入框里只有命令名时，`/resume`、`/rename`、`/loop`、`/export` 的参数格式会以暗色显示在后面；
- `/resume` 每个会话显示为标题加一行暗色详情（最后更新时间、目录、是否为当前或运行中的会话），会话之间空一行，列表滚动时显示高亮项的位置；
- `/compact` 在 Agent 空闲时执行 Host 的手动压缩，运行期间状态栏会显示进度，完成后对话记录中会说明压缩了多少内容，或无法压缩的原因；
- `/rename <名称>` 为当前会话设置用户自定义标题，Host 会保留它而不再自动生成；标题显示在顶栏和 `/resume` 列表中；
- queue/steer 投递、待处理消息管理和 Alt+Up 召回；
- `/queue`、`/retry` 和 `/context`，分别管理待处理输入、继续失败轮次和查看上下文明细；
- `/loop [间隔] <提示词>` 在当前会话中重复执行提示词：给出间隔（`5m`、`2h`，或句尾的 `every 10 minutes`）时，它是一个按整分钟向上取整的周期性 Host Schedule 任务，立即运行一次；不给间隔时，由模型通过 `loop_wakeup` 工具在 1 分钟到 1 小时后预约下一次运行。模型收到的说明是：只有提示词写明的终点已到（条件达成、事件发生）或你要求停止时才结束循环；没有写明终点的提示词一直重复。两种循环都在启动 7 天后结束。`/loop` 按启动先后列出会话中所有生效或暂停的定时任务，编号因此始终对应同一个任务，标明 `[loop]` 或 `[schedule]`（模型用 `schedule_create` 创建的任务），间隔按任务实际的定时计算，`/loop stop [n]` 停止其中一个或全部，并告知仍在进行的自定节奏运行不再预约下一次。循环跟随会话：TUI 退出或切换到其他会话时，暂停该会话的循环（仍在进行的自定节奏运行会把下一次运行预约为暂停状态），再次打开该会话时恢复它们，并删除已超过 7 天期限的循环；暂停期间已到期的自定节奏运行在一分钟后执行，无法恢复的循环会提示并保持暂停。模型改过标题的循环也在此列；其他定时任务照常运行。TUI 通过其 `loop_wakeup` 插件提供的 `tui-loop` Host 命令完成这些任务写入，该命令以会话自身的身份执行，因此 Schedule 不会为这些写入向会话追加 `[SCHEDULE CHANGE]` 通知；若 Host 仍在运行旧版插件，写入改经 Remote 完成，会话随之会收到这些通知。循环只重复提示词，不重复斜杠命令；
- `/memory` 显示跨会话记忆：TUI 维护其 Web profile 条目的 `tui-memory` Host 插件在后台读取近 10 天内已空闲的会话（有提供方提供 `deepseek-v4-flash` 时用它），由一个 agent 整合进 `$DSH_HOME/memory/`（`MEMORY.md`、`memory_summary.md`、`skills/`，每次整合留一条 git 记录），并在每个新会话的第一步加入摘要。首次运行会导入 `~/.codex/memories`。`/memory run` 立即执行一轮，`/memory note <文本>` 给下次整合留言，`/memory off` / `/memory on` 在 profile patch 中禁用或启用插件条目；`DSH_TUI_MEMORY=off` 让 TUI 不再写入该条目。同一 `DSH_HOME` 上的多个 Host 通过租约文件共用该目录，TUI 自己启动的 Host 等 10 分钟才开始第一轮。转录不足 1,000 个字符的会话，以及工作目录匹配 `excludeCwdPatterns`（默认为任意 `tmp` 目录）的会话，不调用模型，直接不进入记忆。提取回复中没有 JSON 对象时，`.state/failures/` 保留该回复和模型的结束原因；失败 4 次后，该会话等到有新活动才再提取，`/memory` 将其计为已放弃。`MEMORY.md` 超过 300,000 字节时，每 6 小时运行一轮裁剪，由 agent 精简或删除文件末尾的块，每轮最多 150,000 字节；`MEMORY.md` 没有变小时恢复原文件；整合失败时记忆同样保持原样。只有首行为 `v1` 的 `memory_summary.md` 才会提供给会话。插件条目的 `root` 设置必须是绝对路径或以 `~` 开头。整合会话在记忆目录中工作，使用默认目录时不出现在 `/resume` 中；
- `/swarm <任务>` 为当前会话开启 swarm 模式并发送任务：模型担任协调者，把每个请求拆给子 agent、写清各自的任务说明、安排验证并汇报，自己不动手做。这是给模型的指令，不是工具限制：指令禁止它自己修改文件、构建、测试、部署或写入其他系统，但工具都保留，以便它用少量快速的只读命令查询信息，用来做判断和核对结果。指令也禁止它在回合内等待，以免耗时的部署或测试拖住你的下一条消息。指令要求它并行启动互不依赖的工作，依赖未完成任务的工作则等该任务成功后再启动。该模式对之后的每个请求都有效，恢复会话或重启 Host 后仍保持，直到 `/swarm off`，之后模型恢复自己动手做；单独输入 `/swarm` 只开启模式，不发送任务。开启期间状态行显示 `swarm`，会话同时启用 Agent Teams 及其共享任务板；`/swarm off` 会把它一并关闭，除非它原本就是开启的。`/swarm board` 在面板中列出任务和子 agent，与 `/status` 一样按 Esc 关闭。每个任务带编号（如 `#3`）、负责人和它等待的任务编号，模型使用相同的编号，因此可以直接说“先做 #6”；未完成的任务排在前面，已完成的只列最近五个。每个子 agent 带序号、状态、工作时长和正在做的任务。子 agent 共用同一个工作目录；`/swarm off` 后仍在运行的子 agent 会把手头工作做完。指令要求模型以 `high` 推理强度启动子 agent；子 agent 的输出达到 token 上限时，让它继续做，不另起一个替换它。Host 停止或重启会中断正在运行的子 agent，它们不会自行继续：TUI 重新打开该会话或重新连上时，会列出被中断的子 agent，同时给模型发一条消息，让它检查这些子 agent 留下的内容并安排剩余工作。每次中断只提醒一次；如果中断之后模型已经运行过回合，则不再提醒。协调指令由 `tui-swarm` Host 插件提供，插件更新后需重启正在运行的 Host 才会加载；
- `/status` 是分页签面板（←/→ 或 Tab 切换，Esc 关闭）：Status 页显示会话标识和设置，Stats 页显示整个会话的对话统计，Context 页显示上下文窗口明细，`/context` 直接打开该页；
- `/export` 把会话保存为 Markdown，放在 `$DSH_HOME/exports/` 下并打印文件路径（`/export zip` 导出包含子代理和附件的原始日志 ZIP，`/export <path>` 指定文件）；
- `/agy`、`/codex`、`/claude <task>` 让模型把子任务委派给对应的编码 agent 并核对其报告，详见“委派给其他 agent”；
- 命令和 `@path` 补全；
- 当前显示会话的工具审批和 `ask_user_question`；其他会话发起的请求交给 Host 的下一个回答方。问题的布局参考 Claude Code：每个问题一个标签，选项带编号，说明显示在选项下方，最后一行是 `Type something.`。Enter 选中高亮行，`1`-`9` 直接选择对应行，Space 切换多选项，输入文本时按 Esc 回到选项列表；
- 连续工具调用分组显示数量、名称和 running/failed 状态，Ctrl+O 展开每个工具的完整参数与输出；
- 显示模型、reasoning effort、工作目录、上下文、缓存命中率、整个会话的轮数和步数、订阅额度和运行状态的紧凑状态栏；token 总量和权限模式在 `/status` 中查看。

状态栏在首次发送前显示 web profile 的默认模型，并跟随 host 实时更新的模型选择、token 用量和执行状态。已提交提示词的确认响应不会把已结束的轮次重新标为运行中。

轮数、步数和 Stats 页来自 Host 的 `sessionStats` projection，按完整的持久日志统计，翻页和压缩都不影响。Stats 页显示轮数和步数、每轮步数、模型用时、工具用时、首 token 平均用时、输出速度，以及各类 token 用量和缓存命中率，与 Web 输入框上方的活动和用量胶囊一致。Host 没有挂载 `session-stats` 插件时，状态栏不显示轮数和步数，Stats 页会给出说明。

主题、侧面板、会话树、工作树和其他 agent 后端暂不在功能范围内。

`Ctrl+U`、`Ctrl+K`、`Ctrl+W` 和 `Ctrl+Y` 采用 readline 的 kill/yank 操作。
`Shift+Enter` 插入换行。`Ctrl+V` 优先读取图片，未找到图片时回退到
剪贴板文本。

使用 `/<skill-name> [参数]` 调用允许用户触发的 skill。未匹配本地或 Host 命令的 slash 输入会作为提示词交给 web profile host，沿用 Web composer 的 skill 注入路径；自然语言中要求使用某个 skill 时，模型也可以通过 skill 工具加载。

输入 `/` 会打开补全菜单，合并 TUI 本地命令、Host 命令和允许用户触发的 skill。使用上下箭头选择，Tab 补全，Enter 执行选中项。在已有内容的草稿开头输入 `/` 也会打开菜单：按 `/` 与光标之间输入的内容匹配，补全的命令名之后保留草稿其余内容作为参数。

鼠标滚轮滚动上方会话记录；往上翻看时，输入框上方正中会出现 `↓ Back to bottom · esc` 按钮（和 codex 一样），点击它或按 Esc、Ctrl+End 即回到最新内容；上下箭头仍用于输入历史和消息窗口内导航。按住鼠标左键拖选会话文本，或 `/status` 等已打开面板中的行，松开即复制；按 `Ctrl+C`（终端会传递 `Cmd+C` 时也可用它）会再复制一次并取消高亮。在 SSH、tmux 或 Herdr 中，文本还会经终端转发（OSC 52，或 tmux 自己的缓冲区），因此能到达你面前那台机器的剪贴板；那边的终端需要允许写剪贴板，超过 100,000 字节的文本只留在运行 `dsh tui` 的机器上。

用户消息使用整行底色块，助手正文保持普通背景。界面不渲染可见角色标记，终端原生选择复制时只包含消息正文。

Enter 把消息交给正在运行的东西：运行中的回合会在下一个步骤边界读到它，空闲时它会开启新回合。Ctrl+Enter 会先中断该回合，Esc 只负责停止——有浮层时关闭浮层，否则中断回合，并把仍在等待步骤边界的 steer 消息立即作为新回合发出。输入框为空且空闲时连按两次 Esc 进入回溯：用 Esc/上/下选择更早的消息，按 Enter 从该消息分叉会话。Alt+Up 把交给运行中回合的那条消息召回，可在边界到来前修改；Shift+Enter 插入换行，Tab 用于补全斜杠菜单或草稿。右箭头（或 Tab）填入空输入框中显示的下一条输入建议。`/queue` 支持编辑和删除仍在等待该边界的消息。提示词在 Host 接受前保持可见并显示 `sending` 行；准入失败会保留草稿。在此期间按下的键会在接受后生效；如果发送失败，或先弹出了审批或提问，则只把其中的文字放进输入框，不会发送。Remote 失败会按 quota、rate limit、timeout、transport、stream 和 empty response 分类给出提示。

## 工单清单

勾选的是本分支已完成的工作，未勾选的是已知的后续事项。

- [x] 对话记录按 codex 风格的 history cell 绘制：Markdown、代码块高亮、表格中的 OSC 8 链接，以及着色的工具卡片。
- [x] 通过 cell grid 绘制 inline viewport，窗口尺寸变化后整屏重绘，并过滤不可信的控制字符和 OSC 序列。
- [x] 输入框按键：Enter 发送（运行中的轮次在下一个 step 读取），Ctrl+Enter 中断并发送，Esc 中断，Esc Esc 回溯，Alt+Up 召回，大段粘贴折叠为占位符。
- [x] 待发送区和 `/queue`；Host 自己排入的消息（例如后台任务完成）显示为 `notice:`，不再当成 steer。
- [x] `!` 开头的行作为一次性 shell 命令运行。
- [x] 斜杠补全覆盖本地命令、Host 命令和 skill，并支持 `@path` 补全；菜单把命令名和说明对齐成两列，选中行参考 Claude Code 用强调色加粗显示。
- [x] `/rename` 设置用户自定义的会话标题。
- [x] 在 TUI 中回答工具审批和 `ask_user_question`，问题提示采用 Claude Code 风格。
- [x] `/model` 同时选择模型和推理强度。
- [x] 状态行显示模型、cwd、上下文、缓存命中率、整个会话的轮数和步数，以及 magpie 订阅额度。
- [x] `/status` 改为分页签（Status、Stats、Context）；Stats 页包含模型和工具用时、首 token 平均用时、输出速度和 token 分项。
- [x] 轮次结束或等待输入时发送桌面通知并更新窗口标题。
- [x] Host 就绪前先打开界面，期间输入的消息在会话建立后发送。
- [x] `/exit` 先中断运行中的轮次再退出。
- [x] 可以通过 `DSH_URL` 复用常驻 Host；Host 重启后，TUI 通过 `DSH_URL_FILE` 重新登录并重新打开会话，草稿保留。
- [x] 下一条输入建议：空输入框中灰显模型的猜测，按右箭头或 Tab 填入；TUI 每次启动时幂等地在 Web profile patch 中维护其 Host 插件条目，`DSH_TUI_SUGGEST=off` 可关闭。
- [x] 标题和对话之间留一个空行。
- [x] 基于 Host Schedule 的 `/loop`：固定间隔对应一个周期性任务，自定节奏通过 `loop_wakeup` Host 插件实现，TUI 像维护建议插件那样维护它的 Web profile 条目。会话中已有相同提示词的固定间隔循环时，`loop_wakeup` 会拒绝再预约。
- [x] `/compact` 执行 Host 的手动压缩；`/export` 把会话保存为 Markdown、原始日志 ZIP 或指定文件。
- [x] `/resume` 接受会话 ID、ID 前缀或搜索词，每个会话显示为标题行加一行详情。
- [x] Markdown 表格按 codex 的方式排版，表格过窄时改为每行一条记录。
- [x] 回看对话记录时显示可点击的 `↓ Back to bottom` 控件。
- [x] `--model` 和 `--effort` 在命令行选择模型和推理强度。
- [x] 作为独立 npm 包 `@kowloonzh/dsh-tui` 发布；CI 跟进上游新版本并自动打 tag。
- [x] TUI 离开会话时暂停其循环、再次打开时恢复，`/loop` 的编号保持稳定。
- [x] 通过 `tui-memory` Host 插件提供跨会话记忆：后台提取并由 agent 整合进 `$DSH_HOME/memory/`，新会话带上摘要，导入 codex 记忆，并提供 `/memory`。
- [x] 通过 `tui-swarm` Host 插件提供 `/swarm`：会话级协调者模式，联动 Agent Teams，并提供 `/swarm board` 与 `/swarm off`，还会把因 Host 停止而中断的子 agent 告诉模型。
- [ ] Web 前端仍会显示 TUI 已隐藏的 `tui-next-prompt` 命令记录（不在 `apps/tui` 范围内）。
- [ ] 把建议插件移到 bundle 中的独立包，改用 Remote 服务或 projection 而不是 Host 命令。
- [ ] `loop_wakeup` 注册在 Host 根上，同一 Host 上的 Web 会话也能看到它；Host 通过远程 `DSH_URL` 提供时不会写入插件条目，只能使用固定间隔的循环。
- [ ] 记忆：插件每个 `DSH_HOME` 只维护一个目录，不按项目区分；整合会话留在会话存储中；整合 agent 使用默认 preset 的工具，沿用 Host 自身的 sandbox 与审批设置，而不是只授权写记忆目录；Host 通过远程 `DSH_URL` 提供时不写入插件条目。
- [ ] `/swarm`：协调者角色靠给模型的指令实现，不限制它的工具，模型仍可能自己动手；任务板是按需打印的快照；使用远程 `DSH_URL` Host 时不会写入插件条目。

## Herdr

在 Herdr pane 中，`dsh tui` 以 `dsh` 的名称上报 `idle`、`working` 或 `blocked` 状态；审批和用户提问上报 `blocked`。当 `HERDR_ENV=1` 时，上报使用继承的 `HERDR_BIN_PATH`、`HERDR_PANE_ID` 和 `HERDR_SOCKET_PATH`。上报异步执行并设有较短超时，退出时释放 pane 中的 agent 注册。Herdr 0.9.0 支持状态上报；对于本地启动的 host，0.9.2 及以上版本还会接收 `dsh tui --resume <session-id>`。通过 `DSH_URL` 建立的连接会上报状态和会话标识，但不会持久化带 token 的 URL 或恢复命令。参见 [Herdr agent 集成协议](https://herdr.dev/docs/add-herdr-support/)。

## 复用 Web profile

TUI 只启动或连接标准 web profile host。启动器
使用与 `dsh web` 相同的 profile 加载器解析 `web`；TUI
不自行组合 Cordis 插件。实现约定参见 `.agents/goals/2026-11-16-dsh-tui-profile.md`，
其中记录了实现要求。
