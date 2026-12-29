#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
root=/opt/shiloh-phase3-rehearsal
unset NODE_OPTIONS NODE_PATH DOCKER_HOST DOCKER_CONTEXT COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES
[[ "$(realpath -e "${BASH_SOURCE[0]}")" == "$root/run.sh" ]] || exit 2
cd "$root"
[[ $# -eq 0 || ( $# -eq 1 && "$1" == --apply ) ]] || exit 2
[[ -n "${REHEARSAL_OWNER_USER_ID:-}" ]] || { echo '请先指定演练主人标识。' >&2; exit 2; }
step() { bash "$root/rehearsal.sh" "$@"; }
step prepare
[[ ! -L results/.runner ]] || exit 2
exec 8>>results/.runner
flock -n 8 || exit 2
[[ -z "$(docker --context default ps -q --filter label=com.docker.compose.project=shiloh-phase3-rehearsal)" ]] ||
  { echo '演练项目已有运行中的服务，请先核对状态。' >&2; exit 1; }
receipt=$(mktemp -d "$root/results/replay.XXXXXXXX")
trap 'step stop' EXIT
step start pg
step contract pg | tee "$receipt/pg.json"
step contract redis | tee "$receipt/redis.json"
step stop
step start mysql
step contract mysql | tee "$receipt/mysql.json"
step stop
step start pg
step migrate-pg dry-run | tee "$receipt/dry-run.json"
node -e 'const r=require(process.argv[1]);if (!r.ok || r.unresolvedCount !== 0) process.exit(1)' "$receipt/dry-run.json"
if [[ ${1:-} == --apply ]]; then
  step migrate-pg apply | tee "$receipt/apply.json"
  step migrate-pg verify | tee "$receipt/verify.json"
  step migrate-pg verify | tee "$receipt/recheck.json"
  step host-check pg
fi
printf '%s\n' "本轮汇总已写入 results/${receipt##*/}，实机与渠道验收另行执行。"
