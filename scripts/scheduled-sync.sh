#!/bin/zsh
# Scheduled tweet-vault sync (bookmarks + likes -> Supabase canonical tables).
# Runs under launchd (net.adrianmarten.tweet-vault-sync). Logs to logs/sync.log.
# Auth: bird CLI + Keychain/env or Safari X cookies.
umask 077
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin"
cd "$HOME/projects/tweet-vault" || exit 1
mkdir -p logs

if [[ -r "$HOME/.config/agent-infra/tweet-vault-hc.env" ]]; then
  set -a
  source "$HOME/.config/agent-infra/tweet-vault-hc.env"
  set +a
fi

LOCK_FILE="logs/.sync.lock"
if command -v lockf >/dev/null 2>&1; then
  exec 9>>"$LOCK_FILE" || exit 1
  lockf -s -t 0 9
  lock_rc=$?
  if [[ $lock_rc -ne 0 ]]; then
    if [[ $lock_rc -eq 75 ]]; then
      echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') skipped: sync already running ===" >> logs/sync.log
      exit 0
    fi
    exit $lock_rc
  fi
elif command -v flock >/dev/null 2>&1; then
  exec 9>>"$LOCK_FILE" || exit 1
  if ! flock -n 9; then
    echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') skipped: sync already running ===" >> logs/sync.log
    exit 0
  fi
fi

RUN_LOG=""
ATTEMPT1_LOG=""
ATTEMPT2_LOG=""
NETWORK_WAIT_S=0

_cleanup() {
  rm -f "$RUN_LOG" "${RUN_LOG}.summary" "$ATTEMPT1_LOG" "$ATTEMPT2_LOG"
}
trap _cleanup EXIT

_hc_ping() {
  local suffix="$1"
  local body_file="${2:-}"
  local url="${HC_PING_TWEET_VAULT_SYNC:-}"
  [[ "$url" == https://* ]] || return 0
  url="${url%/}${suffix}"
  if [[ -n "$body_file" && -f "$body_file" ]]; then
    curl -fsS -m 10 -X POST --data-binary @"$body_file" "$url" >/dev/null 2>&1 || true
  else
    curl -fsS -m 8 -X POST "$url" >/dev/null 2>&1 || true
  fi
}

_resolve_probe_url() {
  local url=""
  if [[ -r ".env" ]]; then
    url=$(awk -F= '/^SUPABASE_URL=/{v=$2; gsub(/["'\'' \r]/, "", v); print v; exit}' .env)
  fi
  if [[ "$url" == https://* ]]; then
    printf '%s/rest/v1/\n' "${url%/}"
  else
    printf 'https://x.com/robots.txt\n'
  fi
}

_wait_for_network() {
  local probe_url="$1"
  local max_wait=30
  local start_s=$SECONDS
  local deadline=$(( start_s + max_wait ))
  while true; do
    local remaining=$(( deadline - SECONDS ))
    if (( remaining <= 0 )); then
      NETWORK_WAIT_S=$(( SECONDS - start_s ))
      echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
      return 0
    fi
    local curl_timeout=$(( remaining < 3 ? remaining : 3 ))
    if curl -sS -m "$curl_timeout" -o /dev/null "$probe_url" >/dev/null 2>&1; then
      local waited=$(( SECONDS - start_s ))
      NETWORK_WAIT_S=$waited
      if (( waited > 0 )); then
        echo "  network ready after ${waited}s"
      fi
      return 0
    fi
    remaining=$(( deadline - SECONDS ))
    if (( remaining <= 0 )); then
      NETWORK_WAIT_S=$(( SECONDS - start_s ))
      echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
      return 0
    fi
    sleep $(( remaining < 2 ? remaining : 2 ))
  done
}

_extract_sync_result() {
  local log_file="$1"
  grep -E '^SYNC_RESULT ' "$log_file" 2>/dev/null | tail -n 1 || true
}

_is_terminal_transient_failure() {
  local sync_result
  sync_result=$(_extract_sync_result "$1")
  printf '%s\n' "$sync_result" | grep -qE '^SYNC_RESULT status=failed stage=[a-z_]+ class=[a-z0-9_]+ retryable=true$'
}

_build_hc_summary() {
  local failure_log="$1"
  local exit_code="$2"
  local duration_s="$3"
  local attempts="$4"
  local network_wait_s="$5"
  local out_file="$6"
  local sync_result
  sync_result=$(_extract_sync_result "$failure_log")

  {
    printf 'exit=%s\n' "$exit_code"
    printf 'duration_s=%s\n' "$duration_s"
    printf 'attempts=%s\n' "$attempts"
    if [[ "$network_wait_s" -gt 0 ]]; then
      printf 'network_wait_s=%s\n' "$network_wait_s"
    fi
    if printf '%s\n' "$sync_result" | grep -qE '^SYNC_RESULT status=(ok|failed)( [a-z_]+=[a-z0-9_]+)+$'; then
      printf '%s\n' "$sync_result"
    elif [[ "$exit_code" -eq 0 ]]; then
      printf 'SYNC_RESULT status=ok\n'
    else
      printf 'SYNC_RESULT status=failed stage=unknown class=unclassified retryable=false\n'
    fi
  } | head -c 512 > "$out_file"
}

RUN_LOG=$(mktemp)
ATTEMPT1_LOG=$(mktemp)
ATTEMPT2_LOG=$(mktemp)
FINAL_ATTEMPT_LOG="$ATTEMPT1_LOG"
PROBE_URL=$(_resolve_probe_url)
attempts=1
total_wait_s=0
_hc_ping "/start"

{
  start_ts=$SECONDS
  echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') scheduled sync start ==="
  _wait_for_network "$PROBE_URL"
  total_wait_s=$(( total_wait_s + NETWORK_WAIT_S ))
  bun run sync >"$ATTEMPT1_LOG" 2>&1
  rc=$?
  cat "$ATTEMPT1_LOG"

  if [[ $rc -ne 0 ]] && _is_terminal_transient_failure "$ATTEMPT1_LOG"; then
    attempts=2
    echo "=== transient failure detected (exit=$rc), waiting 15s and retrying once ==="
    sleep 15
    _wait_for_network "$PROBE_URL"
    total_wait_s=$(( total_wait_s + NETWORK_WAIT_S ))
    bun run sync >"$ATTEMPT2_LOG" 2>&1
    rc=$?
    cat "$ATTEMPT2_LOG"
    FINAL_ATTEMPT_LOG="$ATTEMPT2_LOG"
  fi

  elapsed=$(( SECONDS - start_ts ))
  echo "=== duration=${elapsed}s ==="
  echo "=== exit=$rc ==="
} >"$RUN_LOG" 2>&1

if [[ -f logs/sync.log ]]; then
  log_size=$(wc -c < logs/sync.log 2>/dev/null | tr -d '[:space:]')
  if [[ "${log_size:-0}" -ge 2097152 ]]; then
    mv -f logs/sync.log logs/sync.log.1
  fi
fi

cat "$RUN_LOG" >> logs/sync.log
_build_hc_summary "$FINAL_ATTEMPT_LOG" "$rc" "$elapsed" "$attempts" "$total_wait_s" "${RUN_LOG}.summary"
if [[ $rc -eq 0 ]]; then
  _hc_ping "" "${RUN_LOG}.summary"
else
  _hc_ping "/fail" "${RUN_LOG}.summary"
fi
exit $rc
