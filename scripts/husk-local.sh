#!/usr/bin/env bash
# Run the whole HUSK stack on this machine from the repo: server + web UI,
# and husk-collector shipping this machine's agent session logs to it.
#
# Everything lives in $HUSK_LOCAL_HOME (default ~/.husk/local), separate from
# ~/.husk, so an existing install or remote-server credentials are never used
# or changed. ~/.claude/settings.json is not touched either: `claude-env`
# prints the environment to point one Claude Code session at the relay.
#
#   scripts/husk-local.sh up [--since YYYY-MM-DD]   start (first run sets up an admin + key)
#   scripts/husk-local.sh status
#   scripts/husk-local.sh claude-env                 env lines for OTel through the relay
#   scripts/husk-local.sh down

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_HOME="${HUSK_LOCAL_HOME:-$HOME/.husk/local}"
PORT="${HUSK_LOCAL_PORT:-3210}"
RELAY_PORT="${HUSK_LOCAL_RELAY_PORT:-4318}"
URL="http://127.0.0.1:$PORT"
COLLECTOR="$REPO/target/release/husk-collector"

say() { printf '%s\n' "$*" >&2; }
die() { say "error: $*"; exit 1; }

port_in_use() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

is_running() {
	local pidfile="$LOCAL_HOME/$1.pid" expected command
	case "$1" in
	server) expected="src/index.ts" ;;
	collector) expected="husk-collector" ;;
	esac
	[[ -f "$pidfile" ]] || return 1
	command="$(ps -p "$(cat "$pidfile")" -o command= 2>/dev/null)" || return 1
	[[ "$command" == *"$expected"* ]]
}

json_field() { # json_field <field>  (reads JSON on stdin)
	bun -e "const d = await Bun.stdin.json(); const v = d[process.argv[1]]; if (v === undefined) process.exit(1); console.log(v);" "$1"
}

wait_for_health() {
	for _ in $(seq 1 60); do
		curl -sf "$URL/health" >/dev/null 2>&1 && return 0
		sleep 0.5
	done
	return 1
}

start_server() {
	if is_running server; then
		say "server already running on $URL"
		return
	fi
	port_in_use "$PORT" && die "port $PORT is taken; set HUSK_LOCAL_PORT"
	if [[ ! -f "$REPO/apps/web/dist/index.html" ]]; then
		say "building the web UI..."
		(cd "$REPO" && bun run build --filter=@husk/web >/dev/null)
	fi
	say "starting server on $URL (data in $LOCAL_HOME)"
	(
		cd "$REPO/apps/server"
		HUSK_HOST=127.0.0.1 \
			HUSK_PORT="$PORT" \
			HUSK_DB_PATH="$LOCAL_HOME/husk.db" \
			HUSK_RAW_DIR="$LOCAL_HOME/raw" \
			HUSK_STORAGE="${HUSK_STORAGE:-sqlite-vec}" \
			HUSK_EMBEDDINGS="${HUSK_EMBEDDINGS:-transformers}" \
			nohup bun run src/index.ts >>"$LOCAL_HOME/server.log" 2>&1 &
		echo $! >"$LOCAL_HOME/server.pid"
	)
	wait_for_health || die "server did not become healthy; see $LOCAL_HOME/server.log"
}

# First run only: admin account with a generated password, and an API key
# for the collector. Both are kept in $LOCAL_HOME with mode 0600.
setup_credentials() {
	[[ -f "$LOCAL_HOME/credentials.json" ]] && return
	local password login cookie key
	# Not `tr </dev/urandom | head`: with pipefail the SIGPIPE ends the script.
	password="$(bun -e 'console.log(crypto.randomUUID().replaceAll("-", ""))')"
	login="{\"username\":\"admin\",\"password\":\"$password\"}"
	printf '%s' "$login" | curl -sf -X POST "$URL/setup" -H 'Content-Type: application/json' \
		-d @- >/dev/null ||
		die "admin setup failed (does $LOCAL_HOME/husk.db already have users? remove $LOCAL_HOME to start over)"
	(umask 077 && printf 'username: admin\npassword: %s\n' "$password" >"$LOCAL_HOME/admin.txt")
	cookie="$(printf '%s' "$login" | curl -sf -D - -o /dev/null -X POST "$URL/api/auth/login" \
		-H 'Content-Type: application/json' -d @- | sed -n 's/.*\(husk_session=[^;]*\).*/\1/p')"
	[[ -n "$cookie" ]] || die "login failed"
	key="$(printf 'Cookie: %s\n' "$cookie" | curl -sf -X POST "$URL/api/keys" -H 'Content-Type: application/json' -H @- \
		-d '{"label":"husk-collector (local)"}' | json_field key)" || die "creating the collector key failed"
	(umask 077 && printf '{"url":"%s","apiKey":"%s"}\n' "$URL" "$key" >"$LOCAL_HOME/credentials.json")
	say "admin login saved to $LOCAL_HOME/admin.txt"
}

# Only on first run: after that the file is yours (e.g. extra targets).
write_collector_config() {
	[[ -f "$LOCAL_HOME/husk.toml" ]] && return
	cat >"$LOCAL_HOME/husk.toml" <<EOF
[collector]
server_url = "$URL"
relay_listen = "127.0.0.1:$RELAY_PORT"
EOF
}

start_collector() {
	local since="$1"
	if is_running collector; then
		say "collector already running"
		return
	fi
	port_in_use "$RELAY_PORT" && die "relay port $RELAY_PORT is taken; set HUSK_LOCAL_RELAY_PORT"
	if [[ ! -x "$COLLECTOR" ]]; then
		say "building husk-collector (release)..."
		(cd "$REPO" && cargo build --release -p husk-collector >/dev/null)
	fi
	local args=(run)
	[[ -n "$since" ]] && args+=(--since "$since")
	say "starting collector (relay on 127.0.0.1:$RELAY_PORT${since:+, logs since $since})"
	# HUSK_HOME pins config, credentials and cursors to $LOCAL_HOME; without it
	# the collector would read ~/.husk/credentials.json.
	HUSK_HOME="$LOCAL_HOME" HUSK_URL="$URL" nohup "$COLLECTOR" "${args[@]}" >>"$LOCAL_HOME/collector.log" 2>&1 &
	echo $! >"$LOCAL_HOME/collector.pid"
}

stop() {
	local name="$1" pidfile="$LOCAL_HOME/$1.pid"
	if is_running "$name"; then
		local pid
		pid="$(cat "$pidfile")"
		kill "$pid"
		for _ in $(seq 1 20); do
			kill -0 "$pid" 2>/dev/null || break
			sleep 0.25
		done
		if kill -0 "$pid" 2>/dev/null; then
			say "warning: $name (pid $pid) did not stop within 5 s"
		else
			say "stopped $name"
		fi
	fi
	rm -f -- "$pidfile"
}

cmd_up() {
	local since=""
	if [[ "${1:-}" == "--since" ]]; then
		since="${2:?--since needs a date (YYYY-MM-DD)}"
	fi
	mkdir -p "$LOCAL_HOME"
	chmod 700 "$LOCAL_HOME"
	start_server
	setup_credentials
	write_collector_config
	start_collector "$since"
	say ""
	say "dashboard:  $URL  (login in $LOCAL_HOME/admin.txt)"
	say "logs:       $LOCAL_HOME/server.log, $LOCAL_HOME/collector.log"
	say "OTel:       eval \"\$($0 claude-env)\" && claude"
}

cmd_status() {
	if curl -sf "$URL/health" >/dev/null 2>&1; then say "server:    up on $URL"; else say "server:    down"; fi
	if is_running collector; then say "collector: running"; else say "collector: stopped"; fi
	[[ -x "$COLLECTOR" && -f "$LOCAL_HOME/credentials.json" ]] && HUSK_HOME="$LOCAL_HOME" HUSK_URL="$URL" "$COLLECTOR" status
}

cmd_claude_env() {
	cat <<EOF
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_METRICS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:$RELAY_PORT
export OTEL_LOG_USER_PROMPTS=1
EOF
}

case "${1:-}" in
up) shift; cmd_up "$@" ;;
down) stop collector; stop server ;;
status) cmd_status ;;
claude-env) cmd_claude_env ;;
*) say "usage: $0 up [--since YYYY-MM-DD] | status | claude-env | down"; exit 2 ;;
esac
