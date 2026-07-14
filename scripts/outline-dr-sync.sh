#!/bin/bash
#
# Outline 灾备同步脚本（在从机 192.168.42.163 上运行）
#
# 不修改 docker-compose / .env，通过 SSH + docker exec 同步：
#   - Outline Postgres
#   - MinIO bucket (outline)
#
# 不包含 IdP（Casdoor / Authentik）——认证侧两边各自维护。
#
# 用法:
#   ./outline-dr-sync.sh              # 执行同步（自动 stop/start outline）
#   ./outline-dr-sync.sh --dry-run    # 只检查，不写入
#   ./outline-dr-sync.sh --backup-only # 只备份到 BACKUP_DIR，不灌库
#
# 建议 cron（standby 上）:
#   */10 * * * * /opt/outline-sync/outline-dr-sync.sh >> /var/log/outline-dr-sync.log 2>&1

case "${1:-}" in
  -h|--help)
    sed -n '2,17p' "$0"
    exit 0
    ;;
esac

set -euo pipefail

# ─────────────────────────────────────────────
# 配置（按实际环境修改）
# ─────────────────────────────────────────────

# 主库宿主机
PRIMARY_HOST="192.168.41.109"
PRIMARY_SSH_USER="root"
PRIMARY_SSH_PORT="22"

# 从库宿主机（本机，用于 MinIO mirror 目标；一般不用改）
STANDBY_HOST="192.168.42.163"

# Docker 容器名（与 docker-compose 里 container_name 一致）
PRIMARY_OUTLINE_PG_CONTAINER="outline-postgres"
STANDBY_OUTLINE_PG_CONTAINER="outline-postgres"
STANDBY_OUTLINE_CONTAINER="outline"

# 同步前自动 stop outline、结束后 start（避免占库连接）
MANAGE_OUTLINE_CONTAINER=true

# Outline 数据库
OUTLINE_PG_USER="user"
OUTLINE_PG_DB="outline"

# MinIO（bucket 名与 AWS_S3_UPLOAD_BUCKET_NAME 一致）
MINIO_ACCESS_KEY="admin"
MINIO_SECRET_KEY="password123"
MINIO_BUCKET="outline"
MINIO_PRIMARY_URL="http://${PRIMARY_HOST}:9005"
MINIO_STANDBY_URL="http://${STANDBY_HOST}:9005"

# 可选：同步前把 SQL 落到单独挂载盘（留空则跳过）
# 例: BACKUP_DIR="/mnt/dr-backup"
BACKUP_DIR=""

# 日志与锁
LOG_TAG="outline-dr-sync"
LOCK_FILE="/var/run/outline-dr-sync.lock"
KEEP_BACKUP_DAYS=7

# MinIO mirror 是否删除从库上主库没有的文件（灾备建议 true，与 109 完全一致）
MINIO_MIRROR_REMOVE=true

# mc 镜像（与 compose 里 minio/mc 版本接近即可）
MC_IMAGE="minio/mc:RELEASE.2022-10-20T23-26-33Z"

# ─────────────────────────────────────────────
# 内部变量
# ─────────────────────────────────────────────

DRY_RUN=false
BACKUP_ONLY=false
OUTLINE_WAS_STOPPED=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --backup-only) BACKUP_ONLY=true ;;
    -h|--help) ;;
    *)
      echo "未知参数: $arg（支持 --dry-run / --backup-only / --help）" >&2
      exit 1
      ;;
  esac
done

# ─────────────────────────────────────────────
# 工具函数
# ─────────────────────────────────────────────

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$LOG_TAG] $*"
}

log_err() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$LOG_TAG] ERROR: $*" >&2
}

ssh_primary() {
  ssh -p "$PRIMARY_SSH_PORT" -o BatchMode=yes -o ConnectTimeout=15 \
    "${PRIMARY_SSH_USER}@${PRIMARY_HOST}" "$@"
}

remote_pg_dump() {
  local container="$1"
  local pg_user="$2"
  local pg_db="$3"
  # 不用 --clean：灌库前会先 DROP SCHEMA CASCADE，避免外键依赖导致
  # 「cannot drop constraint users_pkey … access_requests depends on it」
  ssh_primary "docker exec ${container} pg_dump -U ${pg_user} -d ${pg_db} --no-owner --no-acl"
}

# PostgreSQL 标识符加引号（Outline 默认用户名为 user，是保留字）
pg_sql_ident() {
  local ident="${1//\"/\"\"}"
  echo "\"${ident}\""
}

local_psql_restore() {
  local container="$1"
  local pg_user="$2"
  local pg_db="$3"
  docker exec -i "$container" psql -U "$pg_user" -d "$pg_db" -v ON_ERROR_STOP=1 -q \
    > /dev/null
}

local_psql_run_file() {
  local container="$1"
  local pg_user="$2"
  local pg_db="$3"
  local sql_file="$4"
  docker exec -i "$container" psql -U "$pg_user" -d "$pg_db" -v ON_ERROR_STOP=1 -q \
    < "$sql_file"
}

# 灌库前清空从库（删除所有非系统 schema）
local_pg_reset_db() {
  local label="$1"
  local container="$2"
  local pg_user="$3"
  local pg_db="$4"

  log "${label} 清空从库 (${pg_db})..."

  local pg_user_sql sql_file
  pg_user_sql="$(pg_sql_ident "$pg_user")"
  sql_file="$(mktemp /tmp/outline-dr-reset-${pg_db}.XXXXXX.sql)"

  cat > "$sql_file" <<EOSQL
SET client_min_messages TO WARNING;

SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid();

DO \$drop\$
DECLARE
  r RECORD;
BEGIN
  FOR r IN (
    SELECT nspname
    FROM pg_namespace
    WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND nspname NOT LIKE 'pg_temp_%'
      AND nspname NOT LIKE 'pg_toast_temp_%'
  ) LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname);
  END LOOP;
END
\$drop\$;

CREATE SCHEMA IF NOT EXISTS public;
GRANT ALL ON SCHEMA public TO ${pg_user_sql};
GRANT ALL ON SCHEMA public TO public;
EOSQL

  if ! local_psql_run_file "$container" "$pg_user" "$pg_db" "$sql_file" > /dev/null 2>&1; then
    rm -f "$sql_file"
    log_err "${label} 清空失败（请先 stop 占用该库的服务，如 outline）"
    return 1
  fi

  rm -f "$sql_file"
}

acquire_lock() {
  if ! mkdir "$LOCK_FILE" 2>/dev/null; then
    log_err "另一个同步任务正在运行（${LOCK_FILE}），跳过"
    exit 0
  fi
  trap 'start_outline_standby; rm -rf "$LOCK_FILE"' EXIT
}

stop_outline_standby() {
  if [[ "$MANAGE_OUTLINE_CONTAINER" != true ]]; then
    return 0
  fi

  if [[ "$DRY_RUN" == true || "$BACKUP_ONLY" == true ]]; then
    log "[dry-run/backup-only] 跳过停止 ${STANDBY_OUTLINE_CONTAINER}"
    return 0
  fi

  if docker ps --format '{{.Names}}' | grep -qx "$STANDBY_OUTLINE_CONTAINER"; then
    log "停止 ${STANDBY_OUTLINE_CONTAINER}..."
    docker stop "$STANDBY_OUTLINE_CONTAINER" > /dev/null
    OUTLINE_WAS_STOPPED=true
  else
    log "${STANDBY_OUTLINE_CONTAINER} 未运行，跳过停止"
  fi
}

start_outline_standby() {
  if [[ "$OUTLINE_WAS_STOPPED" != true ]]; then
    return 0
  fi

  log "启动 ${STANDBY_OUTLINE_CONTAINER}..."
  if docker start "$STANDBY_OUTLINE_CONTAINER" > /dev/null 2>&1; then
    OUTLINE_WAS_STOPPED=false
  else
    log_err "启动 ${STANDBY_OUTLINE_CONTAINER} 失败，请手动检查"
  fi
}

check_prerequisites() {
  log "检查前置条件..."

  command -v docker >/dev/null || { log_err "未找到 docker"; exit 1; }
  command -v ssh >/dev/null || { log_err "未找到 ssh"; exit 1; }

  if ! ssh_primary "echo ok" >/dev/null 2>&1; then
    log_err "无法 SSH 到主库 ${PRIMARY_SSH_USER}@${PRIMARY_HOST}:${PRIMARY_SSH_PORT}"
    log_err "请配置 standby -> 109 免密: ssh-copy-id ${PRIMARY_SSH_USER}@${PRIMARY_HOST}"
    exit 1
  fi

  if ! ssh_primary "docker ps --format '{{.Names}}' | grep -qx '${PRIMARY_OUTLINE_PG_CONTAINER}'"; then
    log_err "主库容器未运行: ${PRIMARY_OUTLINE_PG_CONTAINER}"
    exit 1
  fi

  if ! docker ps --format '{{.Names}}' | grep -qx "$STANDBY_OUTLINE_PG_CONTAINER"; then
    log_err "从库容器未运行: ${STANDBY_OUTLINE_PG_CONTAINER}"
    exit 1
  fi

  log "前置检查通过"
}

save_backup_file() {
  local name="$1"
  local sql_file="$2"

  if [[ -z "$BACKUP_DIR" ]]; then
    return 0
  fi

  mkdir -p "$BACKUP_DIR"
  local dest="${BACKUP_DIR}/${name}-$(date '+%Y%m%d-%H%M%S').sql.gz"
  gzip -c "$sql_file" > "$dest"
  log "已备份: ${dest}"

  find "$BACKUP_DIR" -name "${name}-*.sql.gz" -mtime +"${KEEP_BACKUP_DAYS}" -delete 2>/dev/null || true
}

sync_postgres_db() {
  local label="$1"
  local primary_container="$2"
  local standby_container="$3"
  local pg_user="$4"
  local pg_db="$5"
  local tmp_sql=""

  log "开始同步 ${label} (${pg_db})..."

  cleanup_tmp_sql() {
    if [[ -n "$tmp_sql" && -f "$tmp_sql" ]]; then
      rm -f "$tmp_sql"
    fi
    tmp_sql=""
  }

  tmp_sql="$(mktemp /tmp/outline-dr-${pg_db}.XXXXXX.sql)"

  if ! remote_pg_dump "$primary_container" "$pg_user" "$pg_db" > "$tmp_sql"; then
    log_err "${label} pg_dump 失败"
    cleanup_tmp_sql
    return 1
  fi

  if [[ ! -s "$tmp_sql" ]]; then
    log_err "${label} pg_dump 输出为空"
    cleanup_tmp_sql
    return 1
  fi

  save_backup_file "$pg_db" "$tmp_sql"

  if [[ "$BACKUP_ONLY" == true ]]; then
    log "${label} 仅备份模式，跳过灌库"
    cleanup_tmp_sql
    return 0
  fi

  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] ${label} 将写入 ${standby_container}（跳过）"
    cleanup_tmp_sql
    return 0
  fi

  if ! local_pg_reset_db "$label" "$standby_container" "$pg_user" "$pg_db"; then
    cleanup_tmp_sql
    return 1
  fi

  if ! local_psql_restore "$standby_container" "$pg_user" "$pg_db" < "$tmp_sql"; then
    log_err "${label} 灌库失败"
    cleanup_tmp_sql
    return 1
  fi

  cleanup_tmp_sql
  log "${label} 同步完成"
}

sync_minio() {
  log "开始同步 MinIO bucket: ${MINIO_BUCKET}..."

  if [[ "$BACKUP_ONLY" == true ]]; then
    log "仅备份模式，跳过 MinIO"
    return 0
  fi

  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] MinIO mirror ${MINIO_PRIMARY_URL} -> ${MINIO_STANDBY_URL}（跳过）"
    return 0
  fi

  local remove_flag=""
  if [[ "$MINIO_MIRROR_REMOVE" == true ]]; then
    remove_flag="--remove"
  fi

  docker run --rm --entrypoint /bin/sh "$MC_IMAGE" -c "
    set -e
    mc alias set primary '${MINIO_PRIMARY_URL}' '${MINIO_ACCESS_KEY}' '${MINIO_SECRET_KEY}'
    mc alias set standby '${MINIO_STANDBY_URL}' '${MINIO_ACCESS_KEY}' '${MINIO_SECRET_KEY}'
    mc mirror --overwrite ${remove_flag} 'primary/${MINIO_BUCKET}' 'standby/${MINIO_BUCKET}'
  "

  log "MinIO 同步完成"
}

print_summary() {
  log "────────────────────────────────────────"
  log "同步任务结束"
  log "  主库: ${PRIMARY_HOST}"
  log "  从库: ${STANDBY_HOST}"
  log "  范围: Outline Postgres + MinIO（不同步 Casdoor）"
  log "  模式: dry_run=${DRY_RUN}, backup_only=${BACKUP_ONLY}"
  log "────────────────────────────────────────"
}

main() {
  acquire_lock
  log "========== 开始灾备同步 =========="

  check_prerequisites

  stop_outline_standby

  sync_postgres_db "Outline" \
    "$PRIMARY_OUTLINE_PG_CONTAINER" \
    "$STANDBY_OUTLINE_PG_CONTAINER" \
    "$OUTLINE_PG_USER" \
    "$OUTLINE_PG_DB"

  sync_minio

  print_summary
}

main "$@"
