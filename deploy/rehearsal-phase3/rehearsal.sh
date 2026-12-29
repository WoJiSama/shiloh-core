#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077

root=/opt/shiloh-phase3-rehearsal
project=shiloh-phase3-rehearsal
target_instance=shiloh-production
tenant=shiloh
disk_limit_kib=19922944

die() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
  printf '%s\n' '用法 rehearsal.sh [prepare|start pg|start mysql|stop|status|contract pg|contract mysql|contract redis|migrate-pg dry-run|migrate-pg apply|migrate-pg verify|host-check pg|host-run pg]'
}

[[ $# -gt 0 ]] || { usage; exit 2; }
action=$1
variant=${2:-}
[[ $# -le 2 ]] || die '参数过多'
case "$action:$variant" in
  prepare:|start:pg|start:mysql|stop:|status:|contract:pg|contract:mysql|contract:redis|migrate-pg:dry-run|migrate-pg:apply|migrate-pg:verify|host-check:pg|host-run:pg) ;;
  *) usage; exit 2 ;;
esac

[[ -d "$root" && ! -L "$root" && "$(realpath -e "$root")" == "$root" ]] || die '演练根目录不存在或为链接'
[[ "$(stat -c %u "$root")" == "$(id -u)" && "$(stat -c %a "$root")" == 700 ]] || die '演练根目录须归当前用户且为 0700'
[[ "$(realpath -e "${BASH_SOURCE[0]}")" == "$root/rehearsal.sh" ]] || die '请从隔离根目录执行已审阅的脚本'
cd -- "$root"
mkdir -p -- "$root/.secrets" "$root/results" "$root/state"
for directory in "$root/.secrets" "$root/results" "$root/state"; do
  [[ -d "$directory" && ! -L "$directory" && "$(stat -c %u "$directory")" == "$(id -u)" &&
     "$(stat -c %a "$directory")" == 700 ]] || die '演练私有子目录须归当前用户且为 0700'
done
unset DATABASE_URL SQL_DSN REDIS_URL LOG_DATABASE_URL SQL_MYSQL_PUBLIC_KEY_FILE COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES
unset DOCKER_HOST DOCKER_CONTEXT SHILOH_PHASE3_BACKEND_DIR NODE_OPTIONS NODE_PATH
unset SHILOH_PUBLIC_ORIGIN SHILOH_TRUSTED_PROXY_ORIGIN SHILOH_TRUSTED_PROXY_IP SHILOH_CONTRACT_PG_URL SQL_MYSQL_CA_FILE
unset SHILOH_CHANNEL_NODES SHILOH_WORKFLOW_DEVICES_CONFIG SHILOH_POOL_KEY_BINDINGS SHILOH_QUOTA_OBSERVER_KEY
unset SHILOH_HOST_CLI_CONFIG SHILOH_WORKFLOW_GITHUB SHILOH_WORKFLOW_IDLE_QUOTA SHILOH_WORKFLOW_UNIT_BUDGET
unset SHILOH_MODEL_CALL_BUDGET SHILOH_CONSOLE_URL SHILOH_APPROVED_WORKSPACE SHILOH_WORKFLOW_TOKEN
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE PGSERVICE PGSERVICEFILE
[[ ! -L "$root/.lock" ]] || die '演练锁路径不能是链接'
exec 9>"$root/.lock"
flock -n 9 || die '已有演练操作执行中'

private_file() {
  [[ -f "$1" && ! -L "$1" && "$(stat -c %h "$1")" == 1 && "$(stat -c %u "$1")" == "$(id -u)" &&
     "$(stat -c %a "$1")" == 600 ]] || die '演练私有文件无效'
}
compose() {
  if docker --context default compose version >/dev/null 2>&1; then
    docker --context default compose --project-name "$project" --project-directory "$root" --env-file /dev/null --file "$root/compose.yaml" "$@"
  elif command -v docker-compose >/dev/null 2>&1 && [[ "$(docker-compose version --short 2>/dev/null || true)" == 2.* ]]; then
    DOCKER_CONTEXT=default docker-compose --project-name "$project" --project-directory "$root" --env-file /dev/null --file "$root/compose.yaml" "$@"
  else
    die '未找到 Docker Compose v2'
  fi
}
labelled_containers() {
  docker --context default ps --filter "label=com.docker.compose.project=$project" --format '{{.Label "com.docker.compose.service"}}'
}
check_project() {
  local cid existing workdir network endpoint
  endpoint=$(docker context inspect default --format '{{.Endpoints.docker.Host}}')
  [[ "$endpoint" == unix:///var/run/docker.sock ]] || die 'Rehearsal isolation check failed'
  existing=$(docker --context default ps --all --quiet --filter "label=com.docker.compose.project=$project")
  for cid in $existing; do
    workdir=$(docker --context default inspect --type container --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid")
    [[ "$workdir" == "$root" ]] || die 'Rehearsal isolation check failed'
  done
  network=$(docker --context default network ls --filter "name=^${project}_isolated$" --format '{{.ID}}')
  if [[ -n "$network" ]]; then
    [[ "$(docker --context default network inspect --format '{{index .Labels "com.docker.compose.project"}}' "$network")" == "$project" ]] ||
      die 'Rehearsal isolation check failed'
  fi
}
check_assets() {
  for name in compose.yaml redis.conf postgres-init.sql loopback-only.mjs; do
    [[ -f "$root/$name" && ! -L "$root/$name" && "$(stat -c %u "$root/$name")" == "$(id -u)" ]] || die '演练配置文件无效'
  done
}
check_budget() {
  local memory available used needed=1024
  if [[ "$action" == start ]]; then
    if [[ "$variant" == mysql ]]; then needed=2600; else needed=2048; fi
    needed=$((needed + 512 + 768))
  fi
  memory=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)
  available=$(df -Pk -- "$root" | awk 'END { print $4 }')
  if ! used=$(du -skx -- "$root" 2>/dev/null | awk 'END {print $1}'); then
    printf '%s\n' '部分容器目录不可读，须结合 Docker 占用复核磁盘预算。' >&2
  fi
  [[ "$memory" =~ ^[0-9]+$ && "$memory" -ge "$needed" ]] || die "可用内存不足 $needed MiB"
  [[ "$available" =~ ^[0-9]+$ && "$used" =~ ^[0-9]+$ && "$available" -ge 2097152 &&
     "$used" -lt "$disk_limit_kib" ]] || die '演练目录超出磁盘预算或可用磁盘不足'
}

check_assets
if [[ "$action" == prepare ]]; then
  for name in pg mysql mysql-root redis; do
    file="$root/.secrets/$name"
    [[ ! -L "$file" ]] || die '密钥路径不能是链接'
    if [[ ! -e "$file" ]]; then
      (set -o noclobber; openssl rand -hex 32 > "$file")
    fi
    private_file "$file"
    [[ $(wc -c < "$file") -eq 65 ]] && grep -Eq '^[0-9a-f]{64}$' "$file" || die '密钥文件格式不正确'
  done
  file="$root/.secrets/redis-acl"
  [[ ! -L "$file" ]] || die 'Redis ACL 路径不能是链接'
  if [[ ! -e "$file" ]]; then
    (set -o noclobber; printf 'user default off\nuser rehearsal on >%s ~shiloh:* -@all +hello +ping +get +set +pttl +scan +unlink\n' "$(< "$root/.secrets/redis")" > "$file")
  fi
  private_file "$file"
  printf '%s\n' '隔离配置准备完成。'
  exit 0
fi

for name in pg mysql mysql-root redis redis-acl; do private_file "$root/.secrets/$name"; done

case "$action" in start|stop|status|contract|migrate-pg|host-check|host-run) check_project ;; esac
case "$action" in
  start)
    running=$(labelled_containers)
    case "$variant:$running" in pg:*mysql*|mysql:*postgres*) die '先停止当前数据库，再切换演练引擎' ;; esac
    check_budget
    if [[ "$variant" == pg ]]; then service=postgres; else service=mysql; fi
    for directory in "$root/state/postgres" "$root/state/mysql"; do
      [[ ! -L "$directory" ]] || die 'Rehearsal isolation check failed'
      mkdir -m 700 -p -- "$directory"
      [[ "$(realpath -e "$directory")" == "$directory" ]] || die 'Rehearsal isolation check failed'
    done
    compose --profile "$variant" up --detach --no-build --pull never --wait "$service" redis
    ;;
  stop)
    compose --profile pg --profile mysql stop --timeout 20 postgres mysql redis
    ;;
  status)
    compose --profile pg --profile mysql ps --all
    df -h -- "$root"
    ;;
  contract)
    repo="$root/source"
    [[ -d "$repo" && ! -L "$repo" && "$(realpath -e "$repo")" == "$repo" ]] || die '演练代码目录无效'
    case "$variant" in
      pg) service=postgres; export DATABASE_URL="postgresql://rehearsal:$(< "$root/.secrets/pg")@127.0.0.1:35432/shiloh_p3"; flag=--sql ;;
      mysql) service=mysql; export DATABASE_URL="mysql://rehearsal:$(< "$root/.secrets/mysql")@127.0.0.1:33306/shiloh_p3"; flag=--sql ;;
      redis) service=redis; export REDIS_URL="redis://rehearsal:$(< "$root/.secrets/redis")@127.0.0.1:36379/0"; flag=--redis ;;
    esac
    [[ "$(labelled_containers | grep -Fx "$service")" == "$service" ]] || die 'Rehearsal isolation check failed'
    if [[ "$variant" == redis ]] && labelled_containers | grep -Fxq postgres; then
      export SHILOH_CONTRACT_PG_URL="postgresql://rehearsal:$(< "$root/.secrets/pg")@127.0.0.1:35432/shiloh_p3"
    fi
    if [[ "$variant" == mysql ]]; then
      mysql_key_dir=$(mktemp -d -- "$root/results/mysql-key.XXXXXXXX")
      trap 'rm -f -- "$mysql_key_dir/public_key.pem"; rmdir -- "$mysql_key_dir"' EXIT
      compose --profile mysql cp mysql:/var/lib/mysql/public_key.pem "$mysql_key_dir/public_key.pem"
      [[ -f "$mysql_key_dir/public_key.pem" && ! -L "$mysql_key_dir/public_key.pem" ]] ||
        die 'Could not read dedicated MySQL public key'
      chmod 600 "$mysql_key_dir/public_key.pem"
      export SQL_MYSQL_PUBLIC_KEY_FILE="$mysql_key_dir/public_key.pem"
    fi
    cd -- "$repo"
    export TMPDIR="$root/results"
    node scripts/phase3-services.mjs "$flag"
    ;;
  migrate-pg)
    repo="$root/source"
    snapshot="$root/offline-snapshot"
    target="$root/private-target"
    [[ ${REHEARSAL_OWNER_USER_ID:-} =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$ ]] || die '请提供演练使用的 owner ID'
    [[ -d "$repo" && ! -L "$repo" && "$(realpath -e "$repo")" == "$repo" ]] || die '演练代码目录无效'
    [[ -d "$snapshot" && ! -L "$snapshot" && "$(realpath -e "$snapshot")" == "$snapshot" ]] || die '离线快照目录无效'
    mount_source=$(findmnt -n -o SOURCE --target "$snapshot")
    [[ "$mount_source" != *"/opt/shiloh-agent"* ]] || die '禁止直接绑定旧服务目录'
    if ! findmnt -n -o OPTIONS --target "$snapshot" | grep -Eq '(^|,)ro(,|$)'; then
      writable=$(find "$snapshot" -xdev -perm /222 -print -quit)
      [[ -z "$writable" ]] || die '请使用只读挂载或已取消所有写权限的离线副本'
    fi
    unsafe=$(find "$snapshot" -xdev \( -type l -o \( -type f -links +1 \) -o -name '*-wal' -o -name '*-shm' -o -name '*-journal' \) -print -quit)
    [[ -z "$unsafe" ]] ||
      die '快照含链接或未完成 checkpoint 的状态'
    [[ -f "$snapshot/config/agent-config.sqlite" && -f "$snapshot/data/production/jarvis-unified.sqlite" ]] || die '缺少离线统一数据库'
    for file in config/agent-config.sqlite data/production/jarvis-unified.sqlite data/production/.shiloh-model-key; do
      [[ "$(findmnt -n -o TARGET --target "$snapshot/$file")" == "$(findmnt -n -o TARGET --target "$snapshot")" ]] || die '拒绝快照内嵌套挂载'
    done
    check_budget
    [[ "$(labelled_containers | grep -Fx postgres)" == postgres ]] || die 'Rehearsal isolation check failed'
    [[ ! -L "$target" ]] || die 'Rehearsal isolation check failed'
    if [[ "$variant" == apply ]]; then
      [[ ! -e "$target" ]] || die 'Rehearsal isolation check failed'
    elif [[ "$variant" == verify ]]; then
      [[ -d "$target" && "$(realpath -e "$target")" == "$target" ]] || die 'Rehearsal isolation check failed'
    fi
    # Keep pristine migration tables separate from SQL contract migrations.
    export DATABASE_URL="postgresql://rehearsal:$(< "$root/.secrets/pg")@127.0.0.1:35432/shiloh_phase3_migration"
    export TMPDIR="$root/results"
    cd -- "$repo"
    node scripts/migrate-legacy-to-standard.mjs --source-dir "$snapshot" --target-dir "$target" \
      --source-instance qq-production --target-instance "$target_instance" --tenant-id "$tenant" \
      --owner-user-id "$REHEARSAL_OWNER_USER_ID" --offline --rehearsal --re-seal "--$variant"
    ;;
  host-check|host-run)
    repo="$root/source"
    target="$root/private-target"
    [[ -d "$repo" && ! -L "$repo" && "$(realpath -e "$repo")" == "$repo" ]] || die 'Rehearsal isolation check failed'
    [[ -d "$target" && ! -L "$target" && "$(realpath -e "$target")" == "$target" ]] || die 'Rehearsal isolation check failed'
    [[ "$(labelled_containers | grep -Fx postgres)" == postgres ]] || die 'Rehearsal isolation check failed'
    [[ -f "$target/config/agent-config.sqlite" && ! -L "$target/config/agent-config.sqlite" ]] || die 'Rehearsal isolation check failed'
    [[ -f "$repo/dist/backend/manifest.json" ]] || die 'Rehearsal isolation check failed'
    export DATABASE_URL="postgresql://rehearsal:$(< "$root/.secrets/pg")@127.0.0.1:35432/shiloh_phase3_migration"
    export REDIS_URL="redis://rehearsal:$(< "$root/.secrets/redis")@127.0.0.1:36379/0"
    export SHILOH_CONSOLE_URL=http://127.0.0.1:38787
    cd -- "$repo"
    node --input-type=module - "$target/config/agent-config.sqlite" "$target" <<'NODE'
import path from 'node:path'
import { readStandardConfig } from './dist/backend/bootstrap/standaloneStandardHost.js'
try {
  const config = readStandardConfig(process.argv[2])
  const root = process.argv[3]
  const inside = candidate => {
    if (!candidate) return true
    const relative = path.relative(root, path.resolve(candidate))
    return !!relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)
  }
  if (config.console.host !== '127.0.0.1' || config.console.port !== 38787 || !inside(config.dataDir) ||
      !inside(config.console.userFile) || !inside(config.console.legacyUserFile)) process.exitCode = 1
} catch { process.exitCode = 1 }
NODE
    if [[ "$action" == host-check ]]; then
      npm run standard:start -- --config "$target/config/agent-config.sqlite" --check
    else
      [[ ${REHEARSAL_APPROVED_HOST_CONFIG:-} == local-only ]] || die 'Rehearsal isolation check failed'
      flock -u 9
      exec node --import "$root/loopback-only.mjs" scripts/start-standard.mjs --config "$target/config/agent-config.sqlite"
    fi
    ;;
esac
