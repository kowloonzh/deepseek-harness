#!/usr/bin/env bash
# dsh-delegate: run one subtask with an external coding agent (agy, codex, claude) and print its
# final report. The TUI's /agy, /codex, and /claude commands ask the Session's model to call this
# script through its shell tool, so the report lands in the Session log.
#
#   bash dsh-delegate.sh --agent <agy|codex|claude> [--cwd DIR] [--prompt-file FILE] [--run-dir DIR]
#                        [--timeout SECS] [--herdr-pane ID] [--herdr-bin PATH] [--herdr-socket PATH]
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
# DSH_DELEGATE_AGY_ARGS, DSH_DELEGATE_CLAUDE_ARGS, and DSH_DELEGATE_CODEX_ARGS replace the
# arguments after the agent's mode flag (-p or exec), split on whitespace.
#
# Exit status: the agent's own status; 2 for usage errors; 124 on timeout; 125 when the Herdr
# tab closed before the agent finished.

set -uo pipefail

usage() {
  sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'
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

while (($# > 0)); do
  case "$1" in
    --agent) agent="${2:-}"; shift 2 ;;
    --cwd) cwd="${2:-}"; shift 2 ;;
    --prompt-file) prompt_file="${2:-}"; shift 2 ;;
    --run-dir) run_dir="${2:-}"; [[ -n "$run_dir" ]] || die '--run-dir takes a directory'; shift 2 ;;
    --timeout) timeout_secs="${2:-}"; shift 2 ;;
    --herdr-pane) herdr_pane="${2:-}"; shift 2 ;;
    --herdr-bin) herdr_bin="${2:-}"; shift 2 ;;
    --herdr-socket) herdr_socket="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

case "$agent" in
  agy|codex|claude) ;;
  '') die '--agent is required: agy, codex, or claude' ;;
  *) die "unsupported agent: $agent (agy, codex, or claude)" ;;
esac
[[ "$timeout_secs" =~ ^[0-9]+$ ]] && ((timeout_secs > 0)) || die '--timeout takes a positive number of seconds'
[[ -d "$cwd" ]] || die "working directory does not exist: $cwd"
cwd="$(cd "$cwd" && pwd)"
command -v "$agent" >/dev/null 2>&1 || die "$agent is not on PATH" 127

if [[ -n "$run_dir" ]]; then
  [[ ! -e "$run_dir" ]] || die "run directory already exists: $run_dir"
  mkdir -p "$(dirname "$run_dir")" && mkdir -m 700 "$run_dir" || die "cannot create run directory $run_dir" 1
  run_dir="$(cd "$run_dir" && pwd)"
else
  state_root="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-delegate"
  mkdir -p "$state_root" && chmod 700 "$state_root" || die "cannot create $state_root" 1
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
{
  printf '#!/usr/bin/env bash\n'
  printf 'cd %s || exit 1\n' "$(q "$cwd")"
  printf 'run_dir=%s\n' "$(q "$run_dir")"
  case "$agent" in
    claude|agy)
      env_name="DSH_DELEGATE_$(printf '%s' "$agent" | tr '[:lower:]' '[:upper:]')_ARGS"
      printf 'args=(%s)\n' "${!env_name:---dangerously-skip-permissions}"
      if [[ -n "$node_path" ]]; then
        stream=(--output-format stream-json)
        [[ "$agent" == claude ]] && stream+=(--verbose)
        printf '%s -p "$(cat "$run_dir/prompt.md")" %s "${args[@]}" </dev/null 2>"$run_dir/run.log"' "$(q "$agent_path")" "${stream[*]}"
        printf ' | %s %s --agent %s --result "$run_dir/result.md" --events "$run_dir/events.jsonl"' \
          "$(q "$node_path")" "$(q "$progress_script")" "$agent"
        printf ' | tee "$run_dir/progress.log"\n'
      else
        printf '%s -p "$(cat "$run_dir/prompt.md")" "${args[@]}" </dev/null 2>"$run_dir/run.log" | tee "$run_dir/result.md"\n' "$(q "$agent_path")"
      fi
      ;;
    codex)
      printf 'args=(%s)\n' "${DSH_DELEGATE_CODEX_ARGS:---dangerously-bypass-approvals-and-sandbox --skip-git-repo-check}"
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

run_in_herdr() {
  local workspace created pane deadline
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
  trap 'herdr_cmd pane close "$pane" >/dev/null 2>&1; exit 130' INT TERM HUP
  printf 'dsh-delegate: %s is running in a new Herdr tab (pane %s)\n' "$agent" "$pane"
  deadline=$((SECONDS + timeout_secs))
  while [[ ! -s "$run_dir/exit-code" ]]; do
    if ((SECONDS >= deadline)); then
      herdr_cmd pane close "$pane" >/dev/null 2>&1
      report 124
      die "timed out after ${timeout_secs}s; the tab was closed" 124
    fi
    if ! herdr_cmd pane get "$pane" >/dev/null 2>&1; then
      sleep 1
      [[ -s "$run_dir/exit-code" ]] && break
      report 125
      die "the Herdr tab of $agent (pane $pane) closed before it finished" 125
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
# Its own process group, so a timeout or an interrupt also stops the agent's children.
setsid bash "$run_dir/run.sh" >/dev/null 2>&1 </dev/null &
runner=$!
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
