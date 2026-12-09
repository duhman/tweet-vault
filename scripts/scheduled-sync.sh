#!/bin/zsh
# Scheduled tweet-vault sync (bookmarks + likes -> Supabase canonical tables).
# Runs under launchd (net.adrianmarten.tweet-vault-sync). Logs to logs/sync.log.
# Auth: bird CLI + Keychain/env or Safari X cookies.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin"
cd "$HOME/projects/tweet-vault" || exit 1
mkdir -p logs

if [[ -r "$HOME/.config/agent-infra/tweet-vault-hc.env" ]]; then
  set -a
  source "$HOME/.config/agent-infra/tweet-vault-hc.env"
  set +a
fi

LOCK_DIR="logs/.sync.lock"
LOCK_ACQUIRED=0
RUN_LOG=""

_cleanup() {
  if [[ -n "$RUN_LOG" ]]; then
    rm -f "$RUN_LOG" "${RUN_LOG}.tail"
  fi
  if [[ "$LOCK_ACQUIRED" -eq 1 ]]; then
    rm -rf "$LOCK_DIR"
  fi
}
trap _cleanup EXIT

_acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_ACQUIRED=1
    return 0
  fi

  local existing_pid=""
  if [[ ! -r "$LOCK_DIR/pid" ]]; then
    sleep 1
  fi
  if [[ -r "$LOCK_DIR/pid" ]]; then
    existing_pid=$(<"$LOCK_DIR/pid")
  fi

  if [[ "$existing_pid" == <-> ]] && kill -0 "$existing_pid" 2>/dev/null; then
    echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') skipped: sync already running (pid=$existing_pid) ===" >> logs/sync.log
    return 1
  fi

  rm -rf "$LOCK_DIR"
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_ACQUIRED=1
    return 0
  fi
  return 1
}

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
  local waited=0
  while (( waited < max_wait )); do
    if curl -sS -m 3 -o /dev/null "$probe_url" >/dev/null 2>&1; then
      if (( waited > 0 )); then
        echo "  network ready after ${waited}s"
      fi
      return 0
    fi
    sleep 2
    (( waited += 2 ))
  done
  echo "  warning: network probe did not respond within ${max_wait}s; proceeding anyway"
  return 0
}

_is_transient_failure() {
  grep -qiE 'ECONNRESET|socket connection was closed|ETIMEDOUT|TimeoutError|AbortError|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|fetch failed|HTTP 50[234]|HTTP 52[0-4]|HTTP 429' "$1"
}

if ! _acquire_lock; then
  exit 0
fi

RUN_LOG=$(mktemp)
PROBE_URL=$(_resolve_probe_url)
_hc_ping "/start"

{
  start_ts=$SECONDS
  echo "=== $(date '+%Y-%m-%d %H:%M:%S %z') scheduled sync start ==="
  _wait_for_network "$PROBE_URL"
  bun run sync
  rc=$?

  if [[ $rc -ne 0 ]] && _is_transient_failure "$RUN_LOG"; then
    echo "=== transient failure detected (exit=$rc), waiting 15s and retrying once ==="
    sleep 15
    _wait_for_network "$PROBE_URL"
    bun run sync
    rc=$?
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
if [[ $rc -eq 0 ]]; then
  tail -c 4096 "$RUN_LOG" > "${RUN_LOG}.tail" 2>/dev/null || : > "${RUN_LOG}.tail"
  _hc_ping "" "${RUN_LOG}.tail"
else
  {
    printf 'exit=%s\n' "$rc"
    tail -c 8192 "$RUN_LOG" 2>/dev/null || true
  } > "${RUN_LOG}.tail"
  _hc_ping "/fail" "${RUN_LOG}.tail"
fi
exit $rc
