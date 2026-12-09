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
    if curl -sS -m 3 -o /dev/null "$probe_url" >/dev/null 2>&1; then
      local waited=$(( SECONDS - start_s ))
      if (( waited > 0 )); then
        echo "  network ready after ${waited}s"
      fi
      return 0
    fi
    local remaining=$(( deadline - SECONDS ))
    if (( remaining <= 0 )); then
      echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
      return 0
    fi
    sleep $(( remaining < 2 ? remaining : 2 ))
  done
}

_is_terminal_transient_failure() {
  local log_file="$1"
  if grep -qiE 'Could not authenticate with Twitter|Both authToken and ct0 cookies are required|(^|[^[:alnum:]_])HTTP (40[0134]|422)([^[:alnum:]_]|$)' "$log_file"; then
    return 1
  fi
  grep -v 'retrying (' "$log_file" \
    | tail -n 20 \
    | grep -qiE 'ECONNRESET|socket connection was closed|ETIMEDOUT|TimeoutError|AbortError|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|fetch failed|HTTP 50[234]|HTTP 52[0-4]|HTTP 429'
}

_classify_failure_summary() {
  local log_file="$1"
  if grep -qiE 'Could not authenticate with Twitter|Both authToken and ct0 cookies are required' "$log_file"; then
    echo "failure_class=twitter_auth"
  elif grep -q '57014' "$log_file"; then
    echo "failure_class=pg_statement_timeout"
  elif grep -qiE 'ECONNRESET|socket connection was closed' "$log_file"; then
    echo "failure_class=socket_closed"
  elif grep -qiE 'ETIMEDOUT|TimeoutError|AbortError|timed out' "$log_file"; then
    echo "failure_class=timeout"
  elif grep -qiE 'ENOTFOUND|EAI_AGAIN' "$log_file"; then
    echo "failure_class=dns_error"
  elif grep -qiE 'HTTP 50[234]|HTTP 52[0-4]|HTTP 429' "$log_file"; then
    echo "failure_class=upstream_http"
  else
    echo "failure_class=other"
  fi
}

_build_hc_summary() {
  local run_log="$1"
  local failure_log="$2"
  local exit_code="$3"
  local out_file="$4"
  {
    printf 'exit=%s\n' "$exit_code"
    if [[ "$exit_code" -ne 0 ]]; then
      _classify_failure_summary "$failure_log"
    fi
    grep -E '^(=== |Step [0-9]|  ✅ |  ⏭️  |  ❌ |  ⚠️  (supabase|supabase-public|twitter-|tweets|links|tweet_interactions)|  network ready after |  warning: network probe |🎉 Sync complete!|   Added )' "$run_log" || true
  } | head -c 2048 > "$out_file"
}

RUN_LOG=$(mktemp)
ATTEMPT1_LOG=$(mktemp)
ATTEMPT2_LOG=$(mktemp)
FINAL_ATTEMPT_LOG="$ATTEMPT1_LOG"
PROBE_URL=$(_resolve_probe_url)
_hc_ping "/start"

{
  start_ts=$SECONDS
  echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') scheduled sync start ==="
  _wait_for_network "$PROBE_URL"
  bun run sync >"$ATTEMPT1_LOG" 2>&1
  rc=$?
  cat "$ATTEMPT1_LOG"

  if [[ $rc -ne 0 ]] && _is_terminal_transient_failure "$ATTEMPT1_LOG"; then
    echo "=== transient failure detected (exit=$rc), waiting 15s and retrying once ==="
    sleep 15
    _wait_for_network "$PROBE_URL"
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
_build_hc_summary "$RUN_LOG" "$FINAL_ATTEMPT_LOG" "$rc" "${RUN_LOG}.summary"
if [[ $rc -eq 0 ]]; then
  _hc_ping "" "${RUN_LOG}.summary"
else
  _hc_ping "/fail" "${RUN_LOG}.summary"
fi
exit $rc
