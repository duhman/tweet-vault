#!/bin/zsh
# Scheduled tweet-vault sync (bookmarks + likes -> Supabase canonical tables).
# Runs under launchd (net.adrianmarten.tweet-vault-sync). Logs to logs/sync.log.
# Auth: bird CLI + Keychain/env or Safari X cookies.
umask 077
typeset -F SECONDS
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin"

if [[ -r "$HOME/.config/agent-infra/tweet-vault-hc.env" ]]; then
  set -a
  source "$HOME/.config/agent-infra/tweet-vault-hc.env"
  set +a
fi

_hc_ping_url_line() {
  local suffix="$1"
  local url="${HC_PING_TWEET_VAULT_SYNC:-}"
  [[ "$url" == https://* ]] || return 1
  [[ "$url" != *$'\n'* && "$url" != *$'\r'* ]] || return 1
  url="${url%/}${suffix}"
  url="${url//\\/\\\\}"
  url="${url//\"/\\\"}"
  printf 'url = "%s"\n' "$url"
}

_hc_ping() {
  local suffix="$1"
  local body_file="${2:-}"
  local url_line
  url_line=$(_hc_ping_url_line "$suffix") || return 0
  if [[ -n "$body_file" && -f "$body_file" ]]; then
    printf '%s\n' "$url_line" | curl -fsS -m 10 -X POST -K - --data-binary @"$body_file" >/dev/null 2>&1 || true
  else
    printf '%s\n' "$url_line" | curl -fsS -m 8 -X POST -K - >/dev/null 2>&1 || true
  fi
}

_hc_ping_body() {
  local suffix="$1"
  local body="$2"
  local url_line
  url_line=$(_hc_ping_url_line "$suffix") || return 0
  body="${body//\\/\\\\}"
  body="${body//\"/\\\"}"
  body="${body//$'\n'/\\n}"
  body="${body//$'\r'/\\r}"
  printf '%s\ndata-binary = "%s"\n' "$url_line" "$body" | curl -fsS -m 10 -X POST -K - >/dev/null 2>&1 || true
}

_fail_init() {
  local reason="${1:-init_error}"
  echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') init failed: ${reason} ===" >> logs/sync.log 2>/dev/null || true
  _hc_ping_body "/fail" $'exit=1\nduration_s=0\nattempts=0\nSYNC_RESULT status=failed stage=init class=other retryable=false\n'
  exit 1
}

cd "$HOME/projects/tweet-vault" || _fail_init "cd_repo"
mkdir -p logs || _fail_init "mkdir_logs"

LOCK_FILE="logs/.sync.lock"
if command -v lockf >/dev/null 2>&1; then
  exec 9>>"$LOCK_FILE" || _fail_init "lock_open"
  lockf -s -t 0 9
  lock_rc=$?
  if [[ $lock_rc -ne 0 ]]; then
    if [[ $lock_rc -eq 75 ]]; then
      echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') skipped: sync already running ===" >> logs/sync.log 2>/dev/null || true
      exit 0
    fi
    _fail_init "lockf_${lock_rc}"
  fi
elif command -v flock >/dev/null 2>&1; then
  exec 9>>"$LOCK_FILE" || _fail_init "lock_open"
  flock -n -E 75 9
  lock_rc=$?
  if [[ $lock_rc -ne 0 ]]; then
    if [[ $lock_rc -eq 75 ]]; then
      echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') skipped: sync already running ===" >> logs/sync.log 2>/dev/null || true
      exit 0
    fi
    _fail_init "flock_${lock_rc}"
  fi
fi

RUN_LOG=""
ATTEMPT1_LOG=""
ATTEMPT2_LOG=""
SUMMARY_LOG=""
typeset -i NETWORK_WAIT_S=0

SYNC_OK_RE='^SYNC_RESULT status=ok tweets_added=[0-9]+ interactions=[0-9]+ links_inserted=[0-9]+ metadata_fetched=[0-9]+ metadata_failed=[0-9]+ tweets_embedded=[0-9]+ links_embedded=[0-9]+ embedding_failures=[0-9]+$'
_STAGES_NON_RECORD='init|twitter_auth|load_checkpoint|twitter_bookmarks|twitter_likes|upsert_tweets|upsert_interactions|extract_links|fetch_metadata|embeddings'
_RETRYABLE_CLASSES='econnreset|socket_closed|timeout|request_timeout|aborted|enotfound|eai_again|etimedout|econnrefused|epipe|enetunreach|ehostunreach|econnaborted|und_err_socket|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|failedtoopensocket|connectionrefused|network_error|transient_error|http_(408|429|50[234]|52[0-4])'
_NONRETRYABLE_CLASSES='pg_statement_timeout|twitter_auth|other|http_(1[0-9][0-9]|2[0-9][0-9]|3[0-9][0-9]|40[0-79]|41[0-9]|42[0-8]|4[3-9][0-9]|50[015-9]|51[0-9]|52[5-9]|5[3-9][0-9])'
SYNC_RETRYABLE_RE="^SYNC_RESULT status=failed stage=(${_STAGES_NON_RECORD}) class=(${_RETRYABLE_CLASSES}) retryable=true$"
SYNC_NONRETRYABLE_RE="^SYNC_RESULT status=failed (stage=record_sync class=(${_RETRYABLE_CLASSES}|${_NONRETRYABLE_CLASSES})|stage=(${_STAGES_NON_RECORD}) class=(${_NONRETRYABLE_CLASSES})) retryable=false$"

_cleanup() {
  [[ -n "$RUN_LOG" ]] && rm -f "$RUN_LOG"
  [[ -n "$ATTEMPT1_LOG" ]] && rm -f "$ATTEMPT1_LOG"
  [[ -n "$ATTEMPT2_LOG" ]] && rm -f "$ATTEMPT2_LOG"
  [[ -n "$SUMMARY_LOG" ]] && rm -f "$SUMMARY_LOG"
}
trap _cleanup EXIT

_alloc_temp() {
  local tmp
  tmp=$(mktemp 2>/dev/null) || return 1
  [[ -n "$tmp" && -f "$tmp" && -w "$tmp" ]] || return 1
  printf '%s\n' "$tmp"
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
      if printf '%s\n' "$sync_result" | grep -qE "$SYNC_RETRYABLE_RE" ||
        printf '%s\n' "$sync_result" | grep -qE "$SYNC_NONRETRYABLE_RE"; then
        printf '%s\n' "$sync_result"
      else
        printf 'SYNC_RESULT status=failed stage=unknown class=unclassified retryable=false\n'
      fi
    fi
  } | head -c 512 > "$out_file"
}

RUN_LOG=$(_alloc_temp) || _fail_init "mktemp_run_log"
ATTEMPT1_LOG=$(_alloc_temp) || _fail_init "mktemp_attempt1_log"
ATTEMPT2_LOG=$(_alloc_temp) || _fail_init "mktemp_attempt2_log"
SUMMARY_LOG=$(_alloc_temp) || _fail_init "mktemp_summary_log"
FINAL_ATTEMPT_LOG="$ATTEMPT1_LOG"
PROBE_URL=$(_resolve_probe_url)
attempts=1
typeset -i total_wait_s=0
typeset -i rc=1
typeset -i elapsed=0
_hc_ping "/start"

{
  start_ts=$SECONDS
  echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') scheduled sync start ==="
  _wait_for_network "$PROBE_URL"
  total_wait_s=$(( total_wait_s + NETWORK_WAIT_S ))
  bun run sync --continuous >"$ATTEMPT1_LOG" 2>&1
  rc=$?
  cat "$ATTEMPT1_LOG"

  if [[ $rc -ne 0 ]] && _is_terminal_transient_failure "$ATTEMPT1_LOG"; then
    attempts=2
    echo "=== transient failure detected (exit=$rc), waiting 15s and retrying once ==="
    sleep 15
    _wait_for_network "$PROBE_URL"
    total_wait_s=$(( total_wait_s + NETWORK_WAIT_S ))
    bun run sync --continuous >"$ATTEMPT2_LOG" 2>&1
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

cat "$RUN_LOG" >> logs/sync.log 2>/dev/null || true
if _build_hc_summary "$FINAL_ATTEMPT_LOG" "$rc" "$elapsed" "$attempts" "$total_wait_s" "$SUMMARY_LOG" && [[ -s "$SUMMARY_LOG" ]]; then
  if [[ $rc -eq 0 ]]; then
    _hc_ping "" "$SUMMARY_LOG"
  else
    _hc_ping "/fail" "$SUMMARY_LOG"
  fi
else
  if [[ $rc -eq 0 ]]; then
    _hc_ping_body "" "$(printf 'exit=0\nduration_s=%s\nattempts=%s\nSYNC_RESULT status=ok\n' "$elapsed" "$attempts")"
  else
    _hc_ping_body "/fail" "$(printf 'exit=%s\nduration_s=%s\nattempts=%s\nSYNC_RESULT status=failed stage=unknown class=unclassified retryable=false\n' "$rc" "$elapsed" "$attempts")"
  fi
fi
exit $rc
