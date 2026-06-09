#!/bin/bash
#
# Outline 灾备同步脚本（在从机 221 上运行）
#
# 不修改 docker-compose / .env，通过 SSH + docker exec 同步：
#   - Outline Postgres
#   - Authentik Postgres（可选，可保留 221 本地 Provider/Outpost URL）
#   - MinIO bucket (outline)
#
# 用法:
#   ./outline-dr-sync.sh              # 执行同步（自动 stop/start outline）
#   ./outline-dr-sync.sh --dry-run    # 只检查，不写入
#   ./outline-dr-sync.sh --backup-only # 只备份到 BACKUP_DIR，不灌库
#
# 建议 cron（221 上）:
#   */10 * * * * /opt/outline-sync/outline-dr-sync.sh >> /var/log/outline-dr-sync.log 2>&1

case "${1:-}" in
  -h|--help)
    sed -n '2,16p' "$0"
    echo ""
    echo "Authentik 相关配置见脚本内:"
    echo "  SYNC_AUTHENTIK / AUTHENTIK_PRESERVE_STANDBY_CONFIG / AUTHENTIK_PRESERVE_MODE"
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
STANDBY_HOST="192.168.13.221"

# Docker 容器名（与 docker-compose 里 container_name 一致）
PRIMARY_OUTLINE_PG_CONTAINER="outline-postgres"
PRIMARY_AUTHENTIK_PG_CONTAINER="authentik-db"
STANDBY_OUTLINE_PG_CONTAINER="outline-postgres"
STANDBY_AUTHENTIK_PG_CONTAINER="authentik-db"
STANDBY_OUTLINE_CONTAINER="outline"

# 同步前自动 stop outline、结束后 start（避免占库连接）
MANAGE_OUTLINE_CONTAINER=true

# Outline 数据库
OUTLINE_PG_USER="user"
OUTLINE_PG_DB="outline"

# Authentik 数据库
AUTHENTIK_PG_USER="authentik_user"
AUTHENTIK_PG_DB="authentik"

# 是否同步 Authentik（用户/组等）；false 则完全跳过
SYNC_AUTHENTIK=true

# 同步 Authentik 后，是否保留 221 本地的 Provider/Outpost URL 配置
AUTHENTIK_PRESERVE_STANDBY_CONFIG=true

# 保留方式:
#   rewrite    - 灌库后把主库 IP 批量替换成从库 IP（默认，适合 109/41.206 -> 221）
#   keep_local - 灌库前备份 221 本地 Outline Provider + Outpost 配置，灌库后写回
AUTHENTIK_PRESERVE_MODE="rewrite"

# rewrite 模式：主库 IP/域名，逗号分隔，灌库后统一替换为 STANDBY_HOST (221)
PRIMARY_URL_HOSTS="192.168.41.109"

# Authentik 2024.2: authentik_core_provider 主键是 id，oauth2 子表用 provider_ptr_id 关联
AUTHENTIK_PROVIDER_JOIN="p.id = o.provider_ptr_id"

# keep_local / rewrite 模式都会用到的 Provider 名称
AUTHENTIK_PROVIDER_NAME="Outline"

# keep_local 模式：本地配置缓存目录
AUTHENTIK_PRESERVE_DIR="/var/run/outline-dr-authentik-preserve"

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

standby_psql() {
  docker exec -i "$STANDBY_AUTHENTIK_PG_CONTAINER" \
    psql -U "$AUTHENTIK_PG_USER" -d "$AUTHENTIK_PG_DB" "$@"
}

# 在从库执行 SQL 文件（必须通过 stdin 传入，不能用 psql -f -）
standby_psql_run_file() {
  local sql_file="$1"
  shift
  docker exec -i "$STANDBY_AUTHENTIK_PG_CONTAINER" \
    psql -U "$AUTHENTIK_PG_USER" -d "$AUTHENTIK_PG_DB" "$@" \
    < "$sql_file"
}

# 检测 Authentik OAuth2 Provider 重定向 URI 字段（旧版 redirect_uris 文本，新版 _redirect_uris JSON）
authentik_redirect_uri_column() {
  standby_psql -t -A -q -c "
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'authentik_providers_oauth2_oauth2provider'
      AND column_name IN ('_redirect_uris', 'redirect_uris')
    ORDER BY CASE column_name WHEN '_redirect_uris' THEN 0 ELSE 1 END
    LIMIT 1;
  " 2>/dev/null || true
}

# 按 Provider 名称读取重定向 URI（name 在 authentik_core_provider 表）
authentik_select_provider_redirect_uris() {
  local col="$1"
  standby_psql -t -A -q -c "
    SELECT o.${col}
    FROM authentik_providers_oauth2_oauth2provider o
    INNER JOIN authentik_core_provider p ON ${AUTHENTIK_PROVIDER_JOIN}
    WHERE p.name = '${AUTHENTIK_PROVIDER_NAME}';
  " 2>/dev/null || true
}

# 按 Provider 名称写回/替换重定向 URI
authentik_update_provider_redirect_uris() {
  local col="$1"
  local new_value="$2"
  local sql_file
  sql_file="$(mktemp /tmp/authentik-update-redirect.XXXXXX.sql)"

  if [[ "$col" == "_redirect_uris" ]]; then
    {
      echo "UPDATE authentik_providers_oauth2_oauth2provider AS o"
      echo "SET ${col} = \$\$${new_value}\$\$::jsonb"
      echo "FROM authentik_core_provider AS p"
      echo "WHERE ${AUTHENTIK_PROVIDER_JOIN}"
      echo "  AND p.name = '${AUTHENTIK_PROVIDER_NAME}';"
    } > "$sql_file"
  else
    {
      echo "UPDATE authentik_providers_oauth2_oauth2provider AS o"
      echo "SET ${col} = \$\$${new_value}\$\$"
      echo "FROM authentik_core_provider AS p"
      echo "WHERE ${AUTHENTIK_PROVIDER_JOIN}"
      echo "  AND p.name = '${AUTHENTIK_PROVIDER_NAME}';"
    } > "$sql_file"
  fi

  standby_psql_run_file "$sql_file" -v ON_ERROR_STOP=1 -q > /dev/null
  rm -f "$sql_file"
}

# 执行单条 Authentik 更新 SQL，失败时写日志
authentik_run_update_sql() {
  local label="$1"
  local sql="$2"

  if ! standby_psql -v ON_ERROR_STOP=1 -q -c "$sql" > /dev/null 2>>/tmp/outline-dr-authentik.err; then
    log_err "${label} 更新失败: $(tail -1 /tmp/outline-dr-authentik.err 2>/dev/null || echo unknown)"
    return 1
  fi
  return 0
}

# 将主库 IP 替换为从库 IP（兼容 redirect_uris / _redirect_uris）
authentik_replace_provider_redirect_hosts() {
  local col="$1"
  local host="$2"

  if [[ "$col" == "_redirect_uris" ]]; then
    authentik_run_update_sql "Provider ${col}" "
      UPDATE authentik_providers_oauth2_oauth2provider AS o
      SET ${col} = replace(o.${col}::text, '${host}', '${STANDBY_HOST}')::jsonb
      FROM authentik_core_provider AS p
      WHERE ${AUTHENTIK_PROVIDER_JOIN}
        AND p.name = '${AUTHENTIK_PROVIDER_NAME}'
        AND o.${col}::text LIKE '%${host}%';
    "
  else
    authentik_run_update_sql "Provider ${col}" "
      UPDATE authentik_providers_oauth2_oauth2provider AS o
      SET ${col} = replace(o.${col}, '${host}', '${STANDBY_HOST}')
      FROM authentik_core_provider AS p
      WHERE ${AUTHENTIK_PROVIDER_JOIN}
        AND p.name = '${AUTHENTIK_PROVIDER_NAME}'
        AND o.${col} LIKE '%${host}%';
    "
  fi
}

authentik_outpost_config_column() {
  standby_psql -t -A -q -c "
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'authentik_outposts_outpost'
      AND column_name IN ('_config', 'config')
    ORDER BY CASE column_name WHEN '_config' THEN 0 ELSE 1 END
    LIMIT 1;
  " 2>/dev/null || true
}

authentik_outpost_config_cast() {
  local col udt
  col="$(authentik_outpost_config_column)"
  [[ -z "$col" ]] && { echo "json"; return; }
  udt="$(standby_psql -t -A -q -c "
    SELECT udt_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'authentik_outposts_outpost'
      AND column_name = '${col}'
    LIMIT 1;
  " 2>/dev/null || true)"
  if [[ "$udt" == "jsonb" ]]; then
    echo "jsonb"
  else
    echo "json"
  fi
}

# 将主库 IP 替换为从库 IP（Outpost _config / config 里的 authentik_host 等）
authentik_replace_outpost_hosts() {
  local host="$1"
  local config_col config_cast
  config_col="$(authentik_outpost_config_column)"
  [[ -z "$config_col" ]] && return 0
  config_cast="$(authentik_outpost_config_cast)"

  authentik_run_update_sql "Outpost ${config_col}" "
    UPDATE authentik_outposts_outpost
    SET ${config_col} = replace(${config_col}::text, '${host}', '${STANDBY_HOST}')::${config_cast}
    WHERE ${config_col}::text LIKE '%${host}%';
  "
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

local_psql_exec() {
  local container="$1"
  local pg_user="$2"
  local pg_db="$3"
  docker exec -i "$container" psql -U "$pg_user" -d "$pg_db" -v ON_ERROR_STOP=1 -q "$@"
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

# 灌库前清空从库（删除所有非系统 schema，含 Authentik 的 template 等）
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
    log_err "${label} 清空失败（请先 stop 占用该库的服务，如 outline / authentik-server）"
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
    log_err "请配置 221 -> 109 免密: ssh-copy-id ${PRIMARY_SSH_USER}@${PRIMARY_HOST}"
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

  if [[ "$SYNC_AUTHENTIK" == true ]]; then
    if ! ssh_primary "docker ps --format '{{.Names}}' | grep -qx '${PRIMARY_AUTHENTIK_PG_CONTAINER}'"; then
      log_err "主库 Authentik 容器未运行: ${PRIMARY_AUTHENTIK_PG_CONTAINER}"
      exit 1
    fi

    if ! docker ps --format '{{.Names}}' | grep -qx "$STANDBY_AUTHENTIK_PG_CONTAINER"; then
      log_err "从库 Authentik 容器未运行: ${STANDBY_AUTHENTIK_PG_CONTAINER}"
      exit 1
    fi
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

# 灌库前：备份 221 本地 Authentik Provider/Outpost 配置（keep_local 模式）
backup_authentik_local_config() {
  if [[ "$AUTHENTIK_PRESERVE_STANDBY_CONFIG" != true || "$AUTHENTIK_PRESERVE_MODE" != "keep_local" ]]; then
    return 0
  fi

  log "备份 221 本地 Authentik 配置 (${AUTHENTIK_PRESERVE_DIR})..."

  mkdir -p "$AUTHENTIK_PRESERVE_DIR/outposts"

  local redirect_col
  redirect_col="$(authentik_redirect_uri_column)"
  if [[ -n "$redirect_col" ]]; then
    authentik_select_provider_redirect_uris "$redirect_col" \
      > "${AUTHENTIK_PRESERVE_DIR}/provider_redirect_uris.bak" || true
  fi

  local outpost_names
  outpost_names="$(standby_psql -t -A -q -c "SELECT name FROM authentik_outposts_outpost ORDER BY name;" || true)"

  while IFS= read -r outpost_name; do
    [[ -z "$outpost_name" ]] && continue
    local safe_name outpost_config_col
    outpost_config_col="$(authentik_outpost_config_column)"
    [[ -z "$outpost_config_col" ]] && continue
    safe_name="$(echo "$outpost_name" | tr -c 'A-Za-z0-9._-' '_')"
    standby_psql -t -A -q -c \
      "SELECT ${outpost_config_col}::text FROM authentik_outposts_outpost WHERE name = '${outpost_name//\'/''}';" \
      > "${AUTHENTIK_PRESERVE_DIR}/outposts/${safe_name}.json" || true
    echo "$outpost_name" > "${AUTHENTIK_PRESERVE_DIR}/outposts/${safe_name}.name"
  done <<< "$outpost_names"

  log "本地 Authentik 配置已备份"
}

# 灌库后：把 221 本地 Provider/Outpost URL 写回（keep_local 模式）
restore_authentik_local_config() {
  if [[ "$AUTHENTIK_PRESERVE_STANDBY_CONFIG" != true || "$AUTHENTIK_PRESERVE_MODE" != "keep_local" ]]; then
    return 0
  fi

  if [[ ! -d "$AUTHENTIK_PRESERVE_DIR" ]]; then
    log "未找到 Authentik 本地配置缓存，跳过写回"
    return 0
  fi

  log "写回 221 本地 Authentik Provider/Outpost 配置..."

  if [[ -s "${AUTHENTIK_PRESERVE_DIR}/provider_redirect_uris.bak" ]]; then
    local redirect_col
    redirect_col="$(authentik_redirect_uri_column)"
    if [[ -n "$redirect_col" ]]; then
      authentik_update_provider_redirect_uris "$redirect_col" \
        "$(cat "${AUTHENTIK_PRESERVE_DIR}/provider_redirect_uris.bak")"
      log "已写回 Provider「${AUTHENTIK_PROVIDER_NAME}」重定向 URI"
    fi
  fi

  local outpost_file
  for outpost_file in "$AUTHENTIK_PRESERVE_DIR"/outposts/*.json; do
    [[ -f "$outpost_file" ]] || continue
    local base safe_name outpost_name sql_file outpost_config_col outpost_config_cast
    base="$(basename "$outpost_file" .json)"
    safe_name="$base"
    outpost_name="$(cat "${AUTHENTIK_PRESERVE_DIR}/outposts/${safe_name}.name" 2>/dev/null || echo "$base")"
    [[ ! -s "$outpost_file" ]] && continue

    outpost_config_col="$(authentik_outpost_config_column)"
    outpost_config_cast="$(authentik_outpost_config_cast)"
    [[ -z "$outpost_config_col" ]] && continue

    sql_file="$(mktemp /tmp/authentik-restore-outpost.XXXXXX.sql)"
    {
      echo "UPDATE authentik_outposts_outpost"
      echo "SET ${outpost_config_col} = \$\$$(cat "$outpost_file")$\$::${outpost_config_cast}"
      echo "WHERE name = '${outpost_name//\'/''}';"
    } > "$sql_file"
    standby_psql_run_file "$sql_file" -v ON_ERROR_STOP=1 -q > /dev/null || \
      log_err "Outpost「${outpost_name}」写回失败（可忽略若名称已变）"
    rm -f "$sql_file"
  done

  log "本地 Authentik 配置写回完成"
}

# 灌库后：把主库 IP 替换成从库 IP（rewrite 模式）
rewrite_authentik_standby_urls() {
  if [[ "$AUTHENTIK_PRESERVE_STANDBY_CONFIG" != true || "$AUTHENTIK_PRESERVE_MODE" != "rewrite" ]]; then
    return 0
  fi

  log "将 Authentik 中主库地址替换为从库 ${STANDBY_HOST}..."

  local host redirect_col updated_count outpost_config_col
  redirect_col="$(authentik_redirect_uri_column)"
  outpost_config_col="$(authentik_outpost_config_column)"

  log "检测到字段: redirect=${redirect_col:-none}, outpost=${outpost_config_col:-none}"

  IFS=',' read -ra hosts <<< "$PRIMARY_URL_HOSTS"
  for host in "${hosts[@]}"; do
    host="$(echo "$host" | xargs)"
    [[ -z "$host" ]] && continue

    if [[ -n "$redirect_col" ]]; then
      authentik_replace_provider_redirect_hosts "$redirect_col" "$host" || true
    fi

    authentik_replace_outpost_hosts "$host" || true

    authentik_run_update_sql "Brand domain" "
      UPDATE authentik_brands_brand
      SET domain = replace(domain, '${host}', '${STANDBY_HOST}')
      WHERE domain LIKE '%${host}%';
    " || true
  done

  if [[ -n "$redirect_col" ]]; then
    if [[ "$redirect_col" == "_redirect_uris" ]]; then
      updated_count="$(standby_psql -t -A -q -c "
        SELECT count(*)
        FROM authentik_providers_oauth2_oauth2provider o
        INNER JOIN authentik_core_provider p ON ${AUTHENTIK_PROVIDER_JOIN}
        WHERE p.name = '${AUTHENTIK_PROVIDER_NAME}'
          AND o.${redirect_col}::text LIKE '%${STANDBY_HOST}%';
      " 2>/dev/null || echo "?")"
    else
      updated_count="$(standby_psql -t -A -q -c "
        SELECT count(*)
        FROM authentik_providers_oauth2_oauth2provider o
        INNER JOIN authentik_core_provider p ON ${AUTHENTIK_PROVIDER_JOIN}
        WHERE p.name = '${AUTHENTIK_PROVIDER_NAME}'
          AND o.${redirect_col} LIKE '%${STANDBY_HOST}%';
      " 2>/dev/null || echo "?")"
    fi
    log "Authentik URL 已替换为 ${STANDBY_HOST}（字段 ${redirect_col}，Provider 命中 ${updated_count} 条）"
  else
    log_err "未找到 OAuth2 redirect_uris 字段，跳过重定向 URI 替换"
  fi

  local outpost_hosts outpost_config_col
  outpost_config_col="$(authentik_outpost_config_column)"
  if [[ -n "$outpost_config_col" ]]; then
    outpost_hosts="$(standby_psql -t -A -q -c "
      SELECT coalesce(string_agg(name || '=' || substring(${outpost_config_col}::text from 'authentik_host[^,}]*'), ', '), 'none')
      FROM authentik_outposts_outpost
      WHERE ${outpost_config_col}::text LIKE '%authentik_host%';
    " 2>/dev/null || echo "unknown")"
    log "Outpost authentik_host (${outpost_config_col}): ${outpost_hosts}"
  fi
  log "若界面仍显示 ${PRIMARY_HOST}，请重启: docker restart authentik-server authentik-worker"
}

apply_authentik_standby_config() {
  if [[ "$SYNC_AUTHENTIK" != true || "$AUTHENTIK_PRESERVE_STANDBY_CONFIG" != true ]]; then
    return 0
  fi

  if [[ "$DRY_RUN" == true || "$BACKUP_ONLY" == true ]]; then
    log "[dry-run] 跳过 Authentik 本地配置保留"
    return 0
  fi

  case "$AUTHENTIK_PRESERVE_MODE" in
    keep_local) restore_authentik_local_config ;;
    rewrite) rewrite_authentik_standby_urls ;;
    *)
      log_err "未知 AUTHENTIK_PRESERVE_MODE: ${AUTHENTIK_PRESERVE_MODE}"
      return 1
      ;;
  esac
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

sync_authentik() {
  if [[ "$SYNC_AUTHENTIK" != true ]]; then
    log "跳过 Authentik 同步 (SYNC_AUTHENTIK=false)"
    return 0
  fi

  if [[ "$BACKUP_ONLY" != true && "$DRY_RUN" != true ]]; then
    backup_authentik_local_config
  fi

  sync_postgres_db "Authentik" \
    "$PRIMARY_AUTHENTIK_PG_CONTAINER" \
    "$STANDBY_AUTHENTIK_PG_CONTAINER" \
    "$AUTHENTIK_PG_USER" \
    "$AUTHENTIK_PG_DB"

  apply_authentik_standby_config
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
  log "  Authentik: sync=${SYNC_AUTHENTIK}, preserve=${AUTHENTIK_PRESERVE_STANDBY_CONFIG}, mode=${AUTHENTIK_PRESERVE_MODE}"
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

  sync_authentik

  sync_minio

  print_summary
}

main "$@"
