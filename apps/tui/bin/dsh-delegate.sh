#!/usr/bin/env bash
# dsh-delegate: run one subtask with an external coding agent (agy, codex, claude) and print its
# final report. The TUI's /agy, /codex, and /claude commands ask the Session's model to call this
# script through its shell tool, so the report lands in the Session log.
#
#   bash dsh-delegate.sh --agent <agy|codex|claude> [--cwd DIR] [--prompt-file FILE] [--run-dir DIR]
#                        [--timeout SECS] [--agent-args ARGS]
#                        [--herdr-pane ID] [--herdr-bin PATH] [--herdr-socket PATH]
#
# The prompt comes from --prompt-file, or from stdin when that option is absent.
#
# With --herdr-pane, the agent runs headless in a new Herdr tab, opened without focus in that
# pane's workspace, so the run is visible without squeezing the caller's pane; the tab closes
# when the agent exits. Without it, or when the tab cannot be opened, the agent runs headless in
# this process.
#
# agy and claude run with --output-format stream-json (claude also with --verbose); the run shows
# their text and tool calls as they happen, keeps that feed in progress.log and the raw events in
# events.jsonl, and takes the final answer from the result event. Without node it falls back to
# their plain output, which appears only at the end.
#
# Each run keeps prompt.md, result.md, run.log, and exit-code in its own directory under
# ${XDG_STATE_HOME:-~/.local/state}/dsh-delegate/; the last line of output names that directory.
# --run-dir names a new directory instead, so the caller knows where the prompt is kept before the
# run starts; it must not exist yet.
#
# Agents run unattended, so the default arguments skip their permission prompts:
#   agy     -p --dangerously-skip-permissions
#   claude  -p --dangerously-skip-permissions
#   codex   exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check
# --agent-args replaces the arguments after the agent's mode flag (-p or exec); without it,
# DSH_DELEGATE_AGY_ARGS, DSH_DELEGATE_CLAUDE_ARGS, or DSH_DELEGATE_CODEX_ARGS does. The value is
# split on whitespace, with no quoting or expansion; an empty value means no arguments. The
# Host's shell tool drops DSH_* variables, so the TUI passes its own value as --agent-args.
#
# The script writes outside the working directory, and the agent writes its own state under the
# home directory, so both need a shell without a file sandbox. It runs with Bash 3.2 or later.
#
# Exit status: the agent's own status; 2 for usage errors; 124 on timeout; 125 when the Herdr
# tab closed before the agent finished.

set -uo pipefail

usage() {
  awk 'NR == 1 { next } !/^#/ { exit } { sub(/^# ?/, ""); print }' "$0"
}

die() {
  printf 'dsh-delegate: %s\n' "$1" >&2
  exit "${2:-2}"
}

agent=''
cwd="$PWD"
prompt_file=''
run_dir=''
timeout_secs=3600
herdr_pane=''
herdr_bin=''
herdr_socket=''
agent_args=''
has_agent_args=''

while (($# > 0)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --agent|--cwd|--prompt-file|--run-dir|--timeout|--agent-args|--herdr-pane|--herdr-bin|--herdr-socket)
      (($# > 1)) || die "$1 takes a value" ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  case "$1" in
    --agent) agent="$2" ;;
    --cwd) cwd="$2" ;;
    --prompt-file) prompt_file="$2" ;;
    --run-dir) run_dir="$2"; [[ -n "$run_dir" ]] || die '--run-dir takes a directory' ;;
    --timeout) timeout_secs="$2" ;;
    --agent-args) agent_args="$2"; has_agent_args=1 ;;
    --herdr-pane) herdr_pane="$2" ;;
    --herdr-bin) herdr_bin="$2" ;;
    --herdr-socket) herdr_socket="$2" ;;
  esac
  shift 2
done

case "$agent" in
  agy|codex|claude) ;;
  '') die '--agent is required: agy, codex, or claude' ;;
  *) die "unsupported agent: $agent (agy, codex, or claude)" ;;
esac
[[ "$timeout_secs" =~ ^[1-9][0-9]*$ ]] || die '--timeout takes a positive number of seconds'
[[ -d "$cwd" ]] || die "working directory does not exist: $cwd"
cwd="$(cd "$cwd" && pwd)"
command -v "$agent" >/dev/null 2>&1 || die "$agent is not on PATH" 127

if [[ -n "$run_dir" ]]; then
  [[ ! -e "$run_dir" ]] || die "run directory already exists: $run_dir"
  mkdir -p "$(dirname "$run_dir")" && mkdir -m 700 "$run_dir" || die "cannot create run directory $run_dir; in a file sandbox, run this command with full access" 1
  run_dir="$(cd "$run_dir" && pwd)"
else
  state_root="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-delegate"
  mkdir -p "$state_root" && chmod 700 "$state_root" || die "cannot create $state_root; in a file sandbox, run this command with full access" 1
  run_dir="$(mktemp -d "$state_root/$(date +%Y%m%d-%H%M%S)-$agent-XXXXXX")" || die "cannot create a run directory under $state_root" 1
fi

if [[ -n "$prompt_file" ]]; then
  [[ -f "$prompt_file" ]] || die "prompt file does not exist: $prompt_file"
  cp "$prompt_file" "$run_dir/prompt.md"
else
  cat >"$run_dir/prompt.md"
fi
[[ -n "$(tr -d '[:space:]' <"$run_dir/prompt.md")" ]] || die 'the prompt is empty'

# The runner is what actually starts the agent, in this process or in a Herdr pane. It records
# the exit status last, so a present exit-code file means result.md and run.log are complete.
agent_path="$(command -v "$agent")"
# agy and claude print nothing until they finish in plain print mode, so their stream-json events
# go through dsh-delegate-progress.mjs, which shows text and tool calls as they happen.
progress_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/dsh-delegate-progress.mjs"
node_path=''
[[ -f "$progress_script" ]] && node_path="$(command -v node || true)"
q() { printf '%q' "$1"; }

if [[ -z "$has_agent_args" ]]; then
  case "$agent" in
    agy) agent_args="${DSH_DELEGATE_AGY_ARGS---dangerously-skip-permissions}" ;;
    claude) agent_args="${DSH_DELEGATE_CLAUDE_ARGS---dangerously-skip-permissions}" ;;
    codex) agent_args="${DSH_DELEGATE_CODEX_ARGS---dangerously-bypass-approvals-and-sandbox --skip-git-repo-check}" ;;
  esac
fi
args_source=''
# read returns non-zero at the end of input, after filling the array.
IFS=$' \t\n' read -r -d '' -a agent_words <<<"$agent_args" || true
for word in ${agent_words[@]+"${agent_words[@]}"}; do
  args_source+="${args_source:+ }$(q "$word")"
done

# Linux refuses a single argument of 128 KiB, so a longer prompt stays in its file.
prompt_source='"$(cat "$run_dir/prompt.md")"'
if (($(wc -c <"$run_dir/prompt.md") > 120000)); then
  prompt_source="$(q "Read the whole file $run_dir/prompt.md first. It is your complete task, too long to pass here; carry it out.")"
fi

{
  printf '#!/usr/bin/env bash\n'
  printf 'cd %s || exit 1\n' "$(q "$cwd")"
  printf 'run_dir=%s\n' "$(q "$run_dir")"
  printf 'ps -o pgid= -p "$$" | tr -d " " >"$run_dir/pgid"\n'
  printf 'args=(%s)\n' "$args_source"
  case "$agent" in
    claude|agy)
      if [[ -n "$node_path" ]]; then
        stream=(--output-format stream-json)
        [[ "$agent" == claude ]] && stream+=(--verbose)
        printf '%s -p %s %s "${args[@]}" </dev/null 2>"$run_dir/run.log"' "$(q "$agent_path")" "$prompt_source" "${stream[*]}"
        printf ' | %s %s --agent %s --result "$run_dir/result.md" --events "$run_dir/events.jsonl"' \
          "$(q "$node_path")" "$(q "$progress_script")" "$agent"
        printf ' | tee "$run_dir/progress.log"\n'
      else
        printf '%s -p %s "${args[@]}" </dev/null 2>"$run_dir/run.log" | tee "$run_dir/result.md"\n' "$(q "$agent_path")" "$prompt_source"
      fi
      ;;
    codex)
      printf '%s exec "${args[@]}" -C %s -o "$run_dir/result.md" - <"$run_dir/prompt.md" 2>&1 | tee "$run_dir/run.log"\n' "$(q "$agent_path")" "$(q "$cwd")"
      ;;
  esac
  printf 'status=${PIPESTATUS[0]}\n'
  printf 'printf "%%s\\n" "$status" >"$run_dir/exit-code"\n'
  printf 'exit "$status"\n'
} >"$run_dir/run.sh"
chmod 700 "$run_dir/run.sh"

report() {
  local status="$1"
  printf '\n===== %s report (exit %s) =====\n' "$agent" "$status"
  if [[ -s "$run_dir/result.md" ]]; then
    cat "$run_dir/result.md"
  else
    printf '(no final report; the last lines of its output follow)\n'
    [[ -s "$run_dir/progress.log" ]] && tail -n 40 "$run_dir/progress.log"
    tail -n 40 "$run_dir/run.log" 2>/dev/null
  fi
  printf '\n===== run directory: %s =====\n' "$run_dir"
}

herdr_cmd() {
  if [[ -n "$herdr_socket" ]]; then
    HERDR_SOCKET_PATH="$herdr_socket" "$herdr_bin" "$@"
  else
    "$herdr_bin" "$@"
  fi
}

# Whether the process group of the tab's run.sh, which holds the agent and its children, is alive.
tab_run_alive() {
  [[ -s "$run_dir/pgid" ]] && kill -0 -- "-$(cat "$run_dir/pgid")" 2>/dev/null
}

# Close the tab, and stop the agent directly when that did not.
stop_tab_run() {
  local waited=0
  herdr_cmd pane close "$1" >/dev/null 2>&1
  while tab_run_alive && ((waited < 10)); do
    sleep 0.5
    waited=$((waited + 1))
  done
  tab_run_alive || return 0
  kill -TERM -- "-$(cat "$run_dir/pgid")" 2>/dev/null
  sleep 2
  tab_run_alive && kill -KILL -- "-$(cat "$run_dir/pgid")" 2>/dev/null
  return 0
}

run_in_herdr() {
  local workspace created pane deadline state unreachable=0
  workspace="$(herdr_cmd pane get "$herdr_pane" 2>/dev/null | sed -n 's/.*"workspace_id":"\([^"]*\)".*/\1/p' | head -n 1)"
  created="$(herdr_cmd tab create ${workspace:+--workspace "$workspace"} --cwd "$cwd" --label "$agent:$(basename "$cwd")" --no-focus 2>&1)" || {
    printf 'dsh-delegate: Herdr tab create failed, running headless: %s\n' "$created" >&2
    return 1
  }
  # The new tab's only pane: when it exits, Herdr closes the tab too.
  pane="$(printf '%s' "$created" | sed -n 's/.*"root_pane":{[^}]*"pane_id":"\([^"]*\)".*/\1/p' | head -n 1)"
  if [[ -z "$pane" ]]; then
    printf 'dsh-delegate: Herdr tab create returned no pane, running headless\n' >&2
    return 1
  fi
  herdr_cmd pane rename "$pane" "delegate:$agent" >/dev/null 2>&1 || true
  # `exit` closes the pane, and with it the tab, once the run finishes.
  herdr_cmd pane run "$pane" "bash $(q "$run_dir/run.sh"); exit" >/dev/null || {
    herdr_cmd pane close "$pane" >/dev/null 2>&1
    printf 'dsh-delegate: Herdr run failed, running headless\n' >&2
    return 1
  }
  # Closing the pane stops the agent when this script is cancelled.
  trap 'stop_tab_run "$pane"; exit 130' INT TERM HUP
  printf 'dsh-delegate: %s is running in a new Herdr tab (pane %s)\n' "$agent" "$pane"
  deadline=$((SECONDS + timeout_secs))
  while [[ ! -s "$run_dir/exit-code" ]]; do
    if ((SECONDS >= deadline)); then
      stop_tab_run "$pane"
      report 124
      die "timed out after ${timeout_secs}s; the agent was stopped" 124
    fi
    if state="$(herdr_cmd pane get "$pane" 2>&1)"; then
      unreachable=0
    elif [[ "$state" == *'"pane_not_found"'* ]]; then
      sleep 1
      [[ -s "$run_dir/exit-code" ]] && break
      stop_tab_run "$pane"
      report 125
      die "the Herdr tab of $agent (pane $pane) closed before it finished" 125
    elif tab_run_alive; then
      # Herdr did not answer, but the agent is still at work.
      unreachable=0
    else
      unreachable=$((unreachable + 1))
      if ((unreachable >= 5)); then
        [[ -s "$run_dir/exit-code" ]] && break
        report 125
        die "Herdr stopped answering and $agent is not running: $state" 125
      fi
    fi
    sleep 2
  done
  local status
  status="$(cat "$run_dir/exit-code")"
  report "$status"
  exit "$status"
}

if [[ -n "$herdr_pane" ]]; then
  [[ -n "$herdr_bin" ]] || herdr_bin="$(command -v herdr || true)"
  if [[ -n "$herdr_bin" && -x "$herdr_bin" ]]; then
    run_in_herdr
  else
    printf 'dsh-delegate: herdr is not available, running headless\n' >&2
  fi
fi

printf 'dsh-delegate: %s is running headless in %s\n' "$agent" "$cwd"
# Its own process group, so a timeout or an interrupt also stops the agent's children. Job
# control gives a background job that where setsid is missing, as on macOS.
if command -v setsid >/dev/null 2>&1; then
  setsid bash "$run_dir/run.sh" >/dev/null 2>&1 </dev/null &
  runner=$!
else
  set -m
  bash "$run_dir/run.sh" >/dev/null 2>&1 </dev/null &
  runner=$!
  set +m
fi
stop_runner() {
  local waited=0
  kill -TERM -- "-$runner" 2>/dev/null
  while kill -0 -- "-$runner" 2>/dev/null && ((waited < 10)); do
    sleep 0.5
    waited=$((waited + 1))
  done
  kill -KILL -- "-$runner" 2>/dev/null
}
trap 'stop_runner; exit 130' INT TERM HUP
deadline=$((SECONDS + timeout_secs))
while kill -0 "$runner" 2>/dev/null && ((SECONDS < deadline)); do
  sleep 1
done
if kill -0 "$runner" 2>/dev/null; then
  stop_runner
  wait "$runner" 2>/dev/null
  status=124
else
  wait "$runner"
  status=$?
fi
trap - INT TERM HUP
[[ -s "$run_dir/exit-code" ]] || printf '%s\n' "$status" >"$run_dir/exit-code"
report "$status"
((status == 124)) && die "timed out after ${timeout_secs}s" 124
exit "$status"
