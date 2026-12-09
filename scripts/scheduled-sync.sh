#!/bin/zsh
# Scheduled tweet-vault sync (bookmarks + likes -> Supabase canonical tables).
# Runs under launchd (net.adrianmarten.tweet-vault-sync). Logs to logs/sync.log.
# Auth: bird CLI + Keychain/env or Safari X cookies.
umask 077
typeset -F SECONDS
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
typeset -i NETWORK_WAIT_S=0

SYNC_OK_RE='^SYNC_RESULT status=ok tweets_added=[0-9]+ interactions=[0-9]+ links_inserted=[0-9]+ metadata_fetched=[0-9]+ metadata_failed=[0-9]+ tweets_embedded=[0-9]+ links_embedded=[0-9]+ embedding_failures=[0-9]+$'
SYNC_FAIL_RE='^SYNC_RESULT status=failed stage=(init|twitter_auth|twitter_bookmarks|twitter_likes|upsert_tweets|upsert_interactions|extract_links|fetch_metadata|embeddings|record_sync) class=(econnreset|socket_closed|timeout|request_timeout|aborted|enotfound|eai_again|etimedout|econnrefused|epipe|enetunreach|ehostunreach|econnaborted|und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|failedtoopensocket|connectionrefused|network_error|transient_error|pg_statement_timeout|twitter_auth|http_[1-5][0-9][0-9]|other) retryable=(true|false)$'
SYNC_RETRYABLE_RE='^SYNC_RESULT status=failed stage=(init|twitter_auth|twitter_bookmarks|twitter_likes|upsert_tweets|upsert_interactions|extract_links|fetch_metadata|embeddings) class=(econnreset|socket_closed|timeout|request_timeout|aborted|enotfound|eai_again|etimedout|econnrefused|epipe|enetunreach|ehostunreach|econnaborted|und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|failedtoopensocket|connectionrefused|network_error|transient_error|http_(408|429|50[234]|52[0-4])) retryable=true$'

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
  local max_wait=${2:-30}
  local start_s=$SECONDS
  local deadline=$(( start_s + max_wait - 0.15 ))
  while true; do
    local remaining=$(( deadline - SECONDS ))
    if (( remaining <= 0.15 )); then
      typeset -i waited_int=$(( SECONDS - start_s ))
      NETWORK_WAIT_S=$waited_int
      echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
      return 0
    fi
    local curl_budget=$(( remaining - 0.08 ))
    local curl_timeout=$(( curl_budget < 3.0 ? curl_budget : 3.0 ))
    local curl_timeout_str
    curl_timeout_str=$(LC_ALL=C printf '%.3f' "$curl_timeout")
    if curl -sS -m "$curl_timeout_str" -o /dev/null "$probe_url" >/dev/null 2>&1; then
      typeset -i waited_int=$(( SECONDS - start_s ))
      NETWORK_WAIT_S=$waited_int
      if (( waited_int > 0 )); then
        echo "  network ready after ${waited_int}s"
      fi
      return 0
    fi
    remaining=$(( deadline - SECONDS ))
    if (( remaining <= 0.15 )); then
      typeset -i waited_int=$(( SECONDS - start_s ))
      NETWORK_WAIT_S=$waited_int
      echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
      return 0
    fi
    local sleep_val=$(( remaining < 2.0 ? remaining : 2.0 ))
    local sleep_str
    sleep_str=$(LC_ALL=C printf '%.3f' "$sleep_val")
    sleep "$sleep_str"
  done
}

_extract_sync_result() {
  local log_file="$1"
  grep -E '^SYNC_RESULT ' "$log_file" 2>/dev/null | tail -n 1 || true
}

_is_terminal_transient_failure() {
  local sync_result
  sync_result=$(_extract_sync_result "$1")
  printf '%s\n' "$sync_result" | grep -qE "$SYNC_RETRYABLE_RE"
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
    if [[ "$exit_code" -eq 0 ]]; then
      if printf '%s\n' "$sync_result" | grep -qE "$SYNC_OK_RE"; then
        printf '%s\n' "$sync_result"
      else
        printf 'SYNC_RESULT status=ok\n'
      fi
    else
      if printf '%s\n' "$sync_result" | grep -qE "$SYNC_FAIL_RE"; then
        printf '%s\n' "$sync_result"
      else
        printf 'SYNC_RESULT status=failed stage=unknown class=unclassified retryable=false\n'
      fi
    fi
  } | head -c 512 > "$out_file"
}

RUN_LOG=$(mktemp)
ATTEMPT1_LOG=$(mktemp)
ATTEMPT2_LOG=$(mktemp)
FINAL_ATTEMPT_LOG="$ATTEMPT1_LOG"
PROBE_URL=$(_resolve_probe_url)
attempts=1
typeset -i total_wait_s=0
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

  typeset -i elapsed=$(( SECONDS - start_ts ))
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
