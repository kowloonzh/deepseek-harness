# @deepseek-ai/dsh-tui-app

English | [中文](README.zh.md)

Minimal terminal frontend for the existing `web` profile. `dsh tui` connects to a
running `dsh web` process over the public Client Remote contract. When no
host URL is supplied, it starts `dsh web --no-open` and connects to the
tokenized URL printed by that process. The self-started host uses an available
loopback port, so an existing Web host on `3080` does not conflict.

The TUI does not own a profile, does not create `$DSH_HOME/profiles/tui`, and
does not copy or rewrite the web profile configuration. Sessions, models,
tools, approvals, credentials, and plugins remain owned by the web profile
host.

When the TUI starts its own host, it applies an internal host-only overlay that
disables the browser application, client module/HMR chain, browser-only
projections, and Remote controllers the TUI does not call. The overlay also
disables the browser UI modules, so the printed Web URL is an API host rather
than a usable replacement for `dsh web`.

## Usage

```sh
dsh tui
dsh tui --resume
dsh tui --resume <session-id>
dsh tui --prompt '<task text>'
dsh tui --model magpie-anthropic/fab/deepseek-v4-flash --effort high --prompt '<task text>'
DSH_URL='http://127.0.0.1:3080/?token=...' dsh tui
DSH_URL='http://127.0.0.1:3080/?token=...' dsh tui --running
```

`dsh tui --help` prints the TUI's own options.

`--prompt` submits the text directly through the Remote prompt call as soon as
the Session is open, then exits when that turn stops running. It does not depend
on a paste being submitted by Enter, and a single `Ctrl+C` or `Esc` aborts it,
so a launcher can start the TUI in a pane and inject one task without watching
the screen. The text is passed as one argument, so an interactive terminal is
still required.

`--model` (`-m`) and `--effort` (`-e`) select a model and reasoning depth for the new or
resumed Session before anything is sent, as `/model` would. The model is
`<provider>/<model>` as `/status` shows it, or the model id alone when only one provider
offers it; the depth is one `/model` lists for that model (`low`, `high`, `max`, ...).
`--effort` alone applies to the default model. With `--prompt`, a model or depth that cannot
be selected exits with status 1 before the task is sent, so a script never runs it on another
model; without `--prompt` the TUI reports it and keeps the Session's model. As with `/model`,
the Host also saves the choice as its default model for new Sessions.

`DSH_URL` connects to an existing host as-is; the internal lean overlay is not
applied to that host.

`--running` prints the Sessions of the `DSH_URL` host that have a running turn or running subagents, one line each with the Session id, title, and what runs, and exits without needing a terminal. No output with status 0 means that nothing runs; a host that cannot be asked gives status 1, and a missing `DSH_URL` status 2. A script that restarts the host can check it first, because a restart interrupts that work. Memory consolidation Sessions are left out.

A restarted host mints a fresh launch token, so the login a running TUI holds stops
working. When `DSH_URL_FILE` names a file the host's launcher rewrites with the new
tokenized URL at each start, a TUI whose connection drops reads that file every second
and logs in to the new host, then opens the same Session again; the draft and the
screen stay as they were. Without it the TUI keeps retrying the old URL. Either way the
status row says the connection is down, and the connection's retry log stays off the
screen.

On exit, the TUI prints `dsh tui --resume <session-id>` for the active Session.
`SIGTERM` takes the same path: the alternate screen, mouse tracking, and raw mode
are restored and the process exits with status 143, so a pane supervisor can stop
a worker without leaving a wedged terminal behind.

Before the Session exists the TUI paints one startup frame (`DeepSeek Harness`
and `Starting session...`) and only then the first full frame with
`Type a message or /help`. A launcher can treat that placeholder as stable proof
that input is accepted.

### Shell lines

A draft that starts with `!` runs in the frontend's own process, in the frontend's
working directory, and prints its captured output to the transcript. As in codex, the
composer then shows the `!` in red in place of its `❯` mark; Backspace at the start of the
command removes it:

```text
!pwd
!git log --oneline -5
```

The line never reaches the host command executor or the model, so the output is
transcript text a person reads rather than prompt content a model acts on. The
shell comes from `$SHELL` (or `/bin/sh`, `cmd.exe` on Windows). Output is capped at
256 KB per stream and the command is stopped after 120 seconds; truncation, a
timeout, a signal, and a non-zero exit are each named in the result block. A `!`
line cannot carry composer images, and `!` alone or `!=`/`!==` stays an ordinary
draft.

### Delegating to other agents

`/agy <task>`, `/codex <task>`, and `/claude <task>` hand a subtask to that coding agent. The TUI sends the Session's model an instruction to write a self-contained prompt for the agent and run it with `bin/dsh-delegate.sh` through its shell tool, in the background; the model ends its turn once the job starts, so the Session takes other messages while the agent runs. In that reply the model gives the path of the prompt file and summarizes the prompt it wrote, and the transcript shows the message as the command typed rather than the instruction. When the job finishes, its completion notice (tool-jobs `completionDelivery: wakeup`, the default) opens a new turn that brings the agent's final report into the Session, and the model checks it against the actual changes before answering.

```text
/codex add unit tests for parseInterval in apps/tui/src/loop.ts
```

Inside a Herdr pane the agent runs in a new tab of the same workspace, opened without taking focus, so the run is visible without squeezing the TUI's pane, and the tab closes when the agent exits; outside Herdr, or when the tab cannot be opened, it runs headless. Either way the agent runs in print mode (`agy -p`, `claude -p`, `codex exec`) with permission prompts skipped, because nobody answers them; agy and claude run with stream-json output, which `bin/dsh-delegate-progress.mjs` turns into a feed of the agent's text and tool calls while it works, kept as `progress.log` with the raw events in `events.jsonl`; `DSH_DELEGATE_AGY_ARGS`, `DSH_DELEGATE_CLAUDE_ARGS`, and `DSH_DELEGATE_CODEX_ARGS` in the TUI's environment replace those default arguments; they are split on whitespace, and an empty value passes none. A run stops after one hour unless the model passes `--timeout`, and each run keeps `prompt.md`, `result.md`, and `run.log` in a directory the TUI names under `$XDG_STATE_HOME/dsh-delegate/` (default `~/.local/state/dsh-delegate/`) and passes as `--run-dir`. The commands need the agent on the Host's `PATH`; they are hidden when `DSH_URL` names a Host on another machine, because the Host's shell runs the script. They also need a Linux or macOS Host. The script and the agent write outside the working directory, so the model asks for full access on that shell call, which shows an approval prompt unless the Session already runs with full access. The Host keeps credential variables such as `*_API_KEY` out of its shell, so a headless agent needs its own stored login. A prompt over 120,000 bytes is not passed on the command line; the agent is told to read `prompt.md` instead. The agent works in the Session's working directory, so the model should not edit the same files while it runs.

## Working in a fork

This branch lives in a fork of `deepseek-ai/deepseek-harness`. Name the fork
`origin` and the official repository `upstream`, then keep the TUI work on its own
branch rather than on `master`:

```sh
git remote add origin   git@github.com:<you>/deepseek-harness.git
git remote add upstream git@github.com:deepseek-ai/deepseek-harness.git
git config rerere.enabled true
git config pull.rebase true
```

Track the synced baseline with a movable tag so the next sync can list what
changed since the last one:

```sh
git fetch upstream --tags
git log --oneline my-last-sync..upstream/master        # commits since the last sync
git diff --stat my-last-sync..upstream/master -- apps/tui  # empty means no TUI conflict
```

### Upgrading to a new upstream tag

On the fork, `.github/workflows/dsh-tui-publish.yml` does this every day: when upstream has
tagged a newer `dsh-v<version>` that npm carries, it rebases the branch onto the tag, follows
the version, builds, runs the TUI suite, pushes, and tags `dsh-tui-v…`, which publishes the
standalone package. A conflict or failing test pushes nothing and fails the run; then sync by
hand as below. After an automatic sync, `git pull --rebase` before continuing locally. A manual
run with `sync` and `rehearse` rehearses on the current release without pushing.


Every upstream sync needs all three steps in this order. Skipping either build
step makes the TUI integration tests fail against the new upstream code.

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

Step 1 is required even when the rebase is clean: a missing `pnpm install` fails
the suite with `Cannot find package '@deepseek-ai/<new-package>/remote'`, and a
missing `build:artifacts` fails it with the same error for a package that exists
but has no built `lib/`. A rebase that stops on a conflict means a change outside
the TUI's declared files — `apps/tui/tests/fork-boundary.spec.ts` fails exactly
then, which is what keeps this branch rebasable.

### Running local TUI changes

`dsh tui` executes the bundled `apps/tui/lib/index.js`, never `src/`. A source
edit therefore has no visible effect until the bundle is rebuilt:

```sh
pnpm --filter @deepseek-ai/dsh-tui-app run bundle
```

The tests read `src/` through tsconfig paths and pass without this step, so a
green suite does not mean a running terminal picked the change up.

### Standalone npm package

The same build also ships as `@kowloonzh/dsh-tui` on the public npm registry, for people
who only want to run the TUI. It installs a `dsh-tui` command and depends on an exact
release of `@deepseek-ai/dsh`, whose Host it starts:

```sh
npm install -g @kowloonzh/dsh-tui
dsh-tui
```

The workspace package stays `@deepseek-ai/dsh-tui-app` behind `dsh tui`, so this branch
still rebases onto upstream. `apps/tui/standalone/` holds the published package's own
`package.json` and `README.md`; `scripts/pack-standalone.ts` stages it from the build:

```sh
pnpm --filter @deepseek-ai/dsh-tui-app run pack:standalone   # dist/standalone/kowloonzh-dsh-tui-<version>.tgz
```

The script derives the dependencies instead of copying them: each bare import left in the
bundle becomes one, a workspace package pinned to its exact checked-out version, and
`@deepseek-ai/dsh` is pinned to the version of `apps/cli`. A package bundled through
`alwaysBundle` is not a dependency, so an upstream package that npm does not carry yet
(such as `@deepseek-ai/dsh-typert-registry`) is safe to use that way. The packing fails
on an import `apps/tui/package.json` does not declare, or on a private workspace package.

Release only from a commit whose upstream base is a published `@deepseek-ai/dsh` version.
`.github/workflows/dsh-tui-publish.yml` publishes from GitHub Actions through npm Trusted
Publishing, so no npm login, 2FA prompt, or token is involved:

```sh
# after the suite passes: bump `release` in apps/tui/standalone/package.json, commit, push
pnpm --filter @deepseek-ai/dsh-tui-app run pack:standalone
v=$(jq -r .version dist/standalone/package/package.json)
git tag "dsh-tui-v$v" && git push origin "dsh-tui-v$v"
```

The job compiles the workspace (`pnpm run typecheck`), packs, refuses a tag that does not name
the packed version, installs the tarball into an empty directory and starts `dsh-tui` there
(`verify:standalone`), and only then publishes with a provenance attestation. Running the
workflow by hand packs and verifies without publishing.

The version is the pinned Host version followed by `tui.<release>`: a stable `0.2.3` gives
`0.2.3-tui.<release>`, and a prerelease `0.2.3-alpha.2`, which already has its `-`, gives
`0.2.3-alpha.2.tui.<release>`. Both sort right after their Host version and before the next
one; `0.2.3-alpha.2-tui.1` would not, because semver reads `2-tui` as one identifier that
sorts after `alpha.3`. `release` in `standalone/package.json` is the only part
kept by hand: bump it for a TUI-only release on the same Host, reset it to 1 when the Host
version changes. Every such version is a semver prerelease, so publish with `--tag latest`
explicitly, and a range like `^0.2.3` never selects one.

### Registering `dsh` for a Node version

A globally linked `dsh` belongs to one Node version directory. After installing
another Node with `nvm`, that version has no `dsh` until the same link is added,
and a shell that silently keeps the older `dsh` runs the older bundle:

```sh
N="$HOME/.nvm/versions/node/<version>"
mkdir -p "$N/lib/node_modules/@deepseek-ai"
ln -sfn <repo>/apps/cli "$N/lib/node_modules/@deepseek-ai/dsh"
ln -sfn ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js "$N/bin/dsh"
```

Confirm the resolved entrypoint before trusting a local build:

```sh
node -v; command -v dsh; readlink -f "$(command -v dsh)"
```

## Scope

The first version implements:

- streaming assistant text and compact tool cards;
- assistant Markdown rendered as terminal headings, emphasis, lists, code blocks, and tables; tables follow codex's layout, with bold headers over a heavy rule, a light rule between rows, no vertical bars, and cells that wrap in their column, and a table too cramped to read becomes one `header  value` record per row;
- multiline input with readline-style kill/yank editing, history, cancellation,
  and transcript scrolling;
- text and PNG/JPEG/WebP/GIF image capture from the system clipboard;
- a growing composer with plain borders and the status line underneath;
- `/help`, `/new`, `/resume`, `/model`, `/status`, and `/exit` (alias `/quit`);
- `/resume [session ID or search term]` opens the Session a full ID, or an ID prefix of at least four characters that names only one Session, points at; other text lists the Sessions whose title, directory, or ID holds every word (title matches first), and when none does, the titles holding each word's letters in order. While the composer holds only a command name, the argument syntax of `/resume`, `/rename`, `/loop`, and `/export` shows dim after it;
- `/resume` lists each Session as its title over a dim line of when it last changed, its directory, and whether it is the open or a running one, with a blank row between Sessions and the highlight's position when the list scrolls;
- `/compact` runs the Host's manual compaction while the agent is idle; the status row shows it running, and the transcript reports what it compacted or why it could not;
- `/rename <name>` to give the current Session a user-owned title, which the Host keeps instead of generating one; it shows in the header and in `/resume`;
- queue/steer delivery, pending-message management, and Alt+Up recall;
- `/queue`, `/retry`, and `/context` for pending input, failed-turn continuation, and context details;
- `/loop [interval] <prompt>` repeats a prompt in the current Session: with an interval (`5m`, `2h`, or a trailing `every 10 minutes`) it is a recurring Host Schedule task rounded up to whole minutes that runs at once; without one the model books each next run between 1 minute and 1 hour away through the `loop_wakeup` tool. The model is told to end the loop only when an end the prompt names has come (a condition reached, an event that happened) or when you ask; a prompt that names no end keeps repeating. Either kind ends 7 days after it starts. `/loop` lists every active or paused scheduled task of the Session in the order they started, so a number keeps naming the same task, marking each `[loop]` or `[schedule]` (one the model created with `schedule_create`) with the pace its timing has, and `/loop stop [n]` stops one or all of them, telling a self-paced run still in flight not to book another. A loop follows its Session: when the TUI exits or switches to another Session, it pauses that Session's loops (a self-paced run still in flight books its next run paused), and opening the Session again resumes them and deletes the ones past their 7-day end; a self-paced run that came due meanwhile runs a minute later, and a loop that cannot be resumed is reported and stays paused. This covers loops the model retitled; other scheduled tasks keep running. The TUI makes these task writes through the `tui-loop` Host command of its `loop_wakeup` plugin, which acts as the Session, so Schedule adds no `[SCHEDULE CHANGE]` notice to the Session for them; a Host still running an older plugin gets the writes over the Remote, and the Session then receives the notices. Loops repeat prompts, not slash commands;
- `/memory` shows the cross-Session memory: the `tui-memory` Host plugin, whose Web profile entry the TUI keeps current, reads idle Sessions of the last 10 days in the background (with `deepseek-v4-flash` when a provider serves it), consolidates them with an agent into `$DSH_HOME/memory/` (`MEMORY.md`, `memory_summary.md`, `skills/`, a git history of each consolidation), and adds the summary to the first step of each new Session. The first run imports `~/.codex/memories`. `/memory run` starts a pass now, `/memory note <text>` leaves a note for the next consolidation, and `/memory off` / `/memory on` disable or enable the plugin entry in the profile patch; `DSH_TUI_MEMORY=off` stops the TUI from writing the entry. Several Hosts on one `DSH_HOME` share the folder through lease files, and a Host the TUI started waits 10 minutes before its first pass. Sessions whose transcript is under 1,000 characters, or whose working directory matches `excludeCwdPatterns` (by default any `tmp` folder), stay out of memory without a model call. When an extraction reply holds no JSON object, `.state/failures/` keeps the reply and the model's finish reason; after 4 failed attempts the Session waits for new activity, and `/memory` counts it as given up. While `MEMORY.md` is over 300,000 bytes, a trim pass every 6 hours has an agent condense or remove its last blocks, at most 150,000 bytes at a time, and puts the files back when `MEMORY.md` does not shrink; a consolidation that fails also leaves the memory as it was. Only a `memory_summary.md` whose first line is `v1` is given to Sessions. The `root` setting of the plugin entry must be absolute or start with `~`. Consolidation Sessions work in the memory folder and stay out of `/resume` while that is the default one;
- `/swarm <task>` turns on swarm mode for the current Session and sends the task: the model coordinates, splitting each request among subagents, briefing them, having the work verified, and reporting, instead of doing the work itself. This is an instruction, not a restriction: the model is told never to change files, build, test, deploy, or write to other systems itself, but it keeps its tools, so that it can look things up with a few quick read-only commands to decide and to check results. It is also told never to wait inside a turn, so that a long deployment or test run does not hold up your next message. It is told to start independent work in parallel and to hold work that depends on an unfinished task until that task succeeds. The mode stays on for every later request, across resume and Host restarts, until `/swarm off`, after which the model does the work itself again; `/swarm` alone turns it on without a task. While it is on the status row shows `swarm`, and the Session has Agent Teams and its shared task board, which `/swarm off` turns off again unless it was on before. `/swarm board` lists the tasks and the subagents in a panel that Esc closes, as `/status` does. Each task has its number, such as `#3`, its owner, and the numbers of the tasks it waits for, and the model uses the same numbers, so you can write "do #6 first"; open tasks come first and only the last five completed ones are listed. Each subagent has a number, its state, its working time, and the task it works on. Subagents share one working directory, and `/swarm off` lets running ones finish. The model is told to start subagents at `high` reasoning effort and to continue one that reached the output token limit instead of replacing it. A Host stop or restart cuts off running subagents, and they do not continue by themselves: when a TUI opens the Session again or reconnects to it, it names them and the model gets a message to check what they left and arrange the remaining work. This happens once per interruption, and not when the model already had a turn since. The `tui-swarm` Host plugin supplies the instructions; a running Host needs a restart to load an updated plugin;
- `/status` as a tabbed panel (←/→ or Tab switch, Esc closes): Status for the Session's identity and settings, Stats for whole-Session conversation figures, and Context for the context-window breakdown, which `/context` opens directly;
- `/export` to save the Session as Markdown under `$DSH_HOME/exports/` and print the file path (`/export zip` for the raw log ZIP with subagents and attachments, `/export <path>` to choose the file);
- `/agy`, `/codex`, and `/claude <task>` to have the model delegate a subtask to that coding agent and check its report, described under Delegating to other agents;
- command and `@path` completion;
- tool approvals and `ask_user_question` for the Session on screen; a prompt raised by another Session goes on to the Host's next answerer. A question is laid out as in Claude Code: a chip per question, numbered options with their descriptions beneath, and a closing `Type something.` row. Enter picks the highlighted row, `1`-`9` pick a row directly, Space toggles a multi-select option, and Esc while typing goes back to the options;
- grouped tool runs showing counts, names, and running/failed status, with each tool's arguments and output under Ctrl+O;
- a compact status line with model, reasoning effort, cwd, context, cache share, whole-Session turns and steps, subscription allowance, and run state; token totals and the permission mode are in `/status`.

The status line shows the web profile's default model before the first prompt and follows live model-selection, token-usage, and execution-state updates from the host. A submitted prompt's acknowledgement does not mark a completed turn as running.

The turn and step counts and the Stats tab come from the Host's `sessionStats` projection, counted over the whole durable log, so paging and compaction leave them alone. The Stats tab shows turns and steps, steps per turn, model time, tool time, average first-token latency, output speed, and the token buckets with the cache hit share — the figures of the Web composer's activity and usage pills. A Host without the `session-stats` plugin leaves the counts off the row, and the tab says so.

Themes, side panels, session trees, worktrees, and alternate agent backends are
intentionally out of scope.

`Ctrl+U`, `Ctrl+K`, `Ctrl+W`, and `Ctrl+Y` follow readline kill/yank behavior.
`Shift+Enter` inserts a newline. `Ctrl+V` reads an image first, then falls back to
clipboard text.

Invoke a user-invocable skill with `/<skill-name> [arguments]`. Unmatched slash commands are submitted as prompt text through the web profile host, matching the Web composer's skill-injection path; natural-language requests that name a skill also work through the model's skill tool.

Typing `/` opens completion for local TUI commands, Host commands, and user-invocable skills. Use Up/Down to choose, Tab to complete, or Enter to run the selected item. A `/` typed at the start of a draft that already has text opens the menu too: it matches what is typed between the `/` and the cursor, and the completed name keeps the rest of the draft after it as arguments.

The mouse wheel scrolls the conversation transcript. While reading back, a `↓ Back to bottom · esc` control sits centred above the composer, as in codex: click it, or press Esc or Ctrl+End, to return to the latest rows. Up/Down remain prompt history and multiline navigation. Drag-select transcript text, or the rows of an open panel such as `/status`, with the left mouse button: releasing the button copies the selection, and `Ctrl+C`, or `Cmd+C` where the terminal passes it on, copies it again and clears the highlight. Under SSH, tmux, or Herdr the text also goes through the terminal (OSC 52, or tmux's own buffer), so it reaches the clipboard of the machine you are sitting at; the terminal there has to allow clipboard writes, and text over 100,000 bytes stays on the machine running `dsh tui`.

User messages render as a full-width shaded block while assistant text stays on the normal background. No visible role markers are added, so terminal-native selection copies only the message text.

Enter sends the message to whatever is running: a running turn reads it at its next step boundary, and an idle one starts a turn with it. Ctrl+Enter interrupts that turn first, and Esc only stops things — it closes the open overlay, and otherwise interrupts the turn, sending at once as a new turn any steer messages still waiting for a step boundary. On an idle, empty composer, Esc twice opens backtrack: pick an earlier message with Esc/Up/Down and press Enter to fork the Session from it. Alt+Up recalls the message handed to the running turn so it can be edited before that boundary, Shift+Enter inserts a newline, and Tab completes the slash menu or the draft. Right (or Tab) takes the suggested next message shown in an empty composer. `/queue` provides edit and remove actions for the messages awaiting that boundary. A prompt stays visible with a `sending` row until the Host accepts it; admission failure restores the draft. Keys pressed meanwhile take effect once it is accepted; if sending fails, or an approval or question opens first, their text goes to the composer and nothing is sent. Remote failures are classified into quota, rate-limit, timeout, transport, stream, and empty-response guidance.

## Work items

Checked items are done on this branch; unchecked ones are known follow-ups.

- [x] Transcript drawn as codex-style history cells: Markdown, highlighted code fences, OSC 8 links in tables, and colored tool cards.
- [x] Inline viewport painted through a cell grid, repainted whole after a resize, with untrusted control and OSC sequences stripped.
- [x] Composer keys: Enter sends (a running turn reads it at its next step), Ctrl+Enter interrupts and sends, Esc interrupts, Esc Esc backtracks, Alt+Up recalls, and large pastes fold into placeholders.
- [x] Queue dock and `/queue`; messages the Host queues itself, such as a finished background job, show as `notice:` instead of a steer.
- [x] `!` lines run as one-shot shell commands.
- [x] Slash completion for local commands, Host commands, and skills, plus `@path` completion; the menu aligns names and descriptions in two columns and draws the highlighted row bold in an accent color, as Claude Code does.
- [x] `/rename` for user-owned Session titles.
- [x] Approvals and `ask_user_question` answered from the TUI, with a Claude Code-style question prompt.
- [x] `/model` chooses the model together with its reasoning effort.
- [x] Status row with model, cwd, context, cache share, whole-Session turns and steps, and the magpie subscription allowance.
- [x] `/status` as tabs (Status, Stats, Context); Stats carries model and tool time, average first-token latency, output speed, and token buckets.
- [x] Desktop notification and window title when a turn ends or waits for input.
- [x] The screen opens before the Host is ready, and a prompt typed meanwhile is sent once the Session exists.
- [x] `/exit` interrupts a running turn before leaving.
- [x] A resident Host can be reused through `DSH_URL`; after the Host restarts, the TUI logs in to it again through `DSH_URL_FILE` and reopens the Session, keeping the draft.
- [x] Next-prompt suggestion: a dim guess in the empty composer that Right or Tab takes; the TUI keeps its Host plugin entry in the Web profile patch at each launch, idempotently, and `DSH_TUI_SUGGEST=off` turns it off.
- [x] A blank row between the title and the conversation.
- [x] `/loop` on Host Schedule: fixed intervals as one recurring task, and self-paced loops through the `loop_wakeup` Host plugin, whose Web profile entry the TUI keeps current like the suggestion plugin's. `loop_wakeup` refuses to book runs for a prompt the Session already repeats on a fixed interval.
- [x] `/compact` runs the Host's manual compaction, and `/export` saves the Session as Markdown, as a raw-log ZIP, or to a chosen file.
- [x] `/resume` takes a Session ID, an ID prefix, or search words, and lists each Session as a title row over a details row.
- [x] Markdown tables laid out as codex does, falling back to one record per row when the table is too cramped.
- [x] A clickable `↓ Back to bottom` control while reading back the transcript.
- [x] `--model` and `--effort` select the model and reasoning depth from the command line.
- [x] Released as the standalone npm package `@kowloonzh/dsh-tui`; CI syncs it onto new upstream releases and tags them.
- [x] Loops pause when the TUI leaves their Session and resume when it is opened again, and `/loop` numbers stay stable.
- [x] Cross-Session memory through the `tui-memory` Host plugin: background extraction and agent consolidation into `$DSH_HOME/memory/`, the summary in each new Session, codex memory import, and `/memory`.
- [x] `/swarm` through the `tui-swarm` Host plugin: a per-Session coordinator mode with Agent Teams, `/swarm board`, `/swarm off`, and a message to the model about subagents that a Host stop interrupted.
- [ ] The Web frontend still lists the `tui-next-prompt` command records the TUI hides (outside `apps/tui`).
- [ ] Move the suggestion plugin into its own package in a bundle, reached through a Remote service or a projection instead of a Host command.
- [ ] `loop_wakeup` is registered at the Host root, so Web sessions on the same Host see it too; with a remote `DSH_URL` Host the plugin entry is not written, so only fixed loops work there.
- [ ] Memory: the plugin keeps one folder per `DSH_HOME` with no per-project split, consolidation Sessions stay in the Session store, the consolidation agent works with the default preset's tools under the Host's own sandbox and approval settings rather than a write grant limited to the memory folder, and with a remote `DSH_URL` Host the plugin entry is not written.
- [ ] `/swarm`: the coordinator role is an instruction to the model, not a restriction on its tools, so the model can still do work itself; the board is a snapshot printed on request, and with a remote `DSH_URL` Host the plugin entry is not written.

## Herdr

Inside a Herdr pane, `dsh tui` reports itself as `dsh` with `idle`, `working`, or `blocked` status; approvals and user questions report `blocked`. Reports use the inherited `HERDR_BIN_PATH`, `HERDR_PANE_ID`, and `HERDR_SOCKET_PATH` when `HERDR_ENV=1`. They run asynchronously with a short timeout, and exiting releases the pane's agent registration. Herdr 0.9.0 supports status reporting; 0.9.2 or later also receives `dsh tui --resume <session-id>` for locally started hosts. Connections supplied through `DSH_URL` report status and session identity without persisting a tokenized URL or a restore command. See [Herdr's agent integration protocol](https://herdr.dev/docs/add-herdr-support/).

## Web profile reuse

The TUI only starts or connects to the normal web profile host. The launcher
resolves `web` through the same profile loader as `dsh web`; the TUI performs
no Cordis composition of its own. See `.agents/goals/2026-11-16-dsh-tui-profile.md`
for the implementation contract.
