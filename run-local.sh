#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "${BASH_SOURCE[0]%/*}" && pwd)"
cd "$SCRIPT_DIR"

ENV_FILE="${ENV_FILE:-.env}"
COMMAND=""
PROMPT=true
REMOVE_VOLUMES=false
BASE_URL=""

die() {
  printf '%s\n' "Lỗi: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Cách dùng: ./run-local.sh [lệnh] [tùy chọn]

Lệnh:
  (mặc định) | up     Dựng cụm Docker Compose và kiểm tra /healthz
  status              Xem trạng thái các container
  logs                Xem log các container
  stop                Dừng các container
  down [--volumes]    Gỡ cụm; chỉ xóa volume dữ liệu khi có --volumes
  help                Hiển thị trợ giúp

Tùy chọn:
  --no-prompt         Không hỏi tạo tài khoản admin, in lệnh hướng dẫn
  --env-file <path>   Dùng file env khác (mặc định: .env, hoặc biến ENV_FILE)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    up|status|logs|stop|down|help)
      [ -z "$COMMAND" ] || die "Chỉ dùng được một lệnh"
      COMMAND="$1"
      shift
      ;;
    -h|--help)
      COMMAND="help"
      shift
      ;;
    --no-prompt)
      PROMPT=false
      shift
      ;;
    --volumes)
      REMOVE_VOLUMES=true
      shift
      ;;
    --env-file)
      [ $# -ge 2 ] || die "--env-file cần một đường dẫn"
      ENV_FILE="$2"
      shift 2
      ;;
    --env-file=*)
      ENV_FILE="${1#*=}"
      shift
      ;;
    *)
      die "Không hiểu đối số: $1 (xem ./run-local.sh help)"
      ;;
  esac
done
COMMAND="${COMMAND:-up}"

if [ "$REMOVE_VOLUMES" = true ] && [ "$COMMAND" != "down" ]; then
  die "--volumes chỉ dùng với lệnh down"
fi

if [ "$COMMAND" = "help" ]; then
  usage
  exit 0
fi

check_docker() {
  command -v docker >/dev/null 2>&1 || die "Không tìm thấy docker. Hãy cài Docker rồi chạy lại."
  docker compose version >/dev/null 2>&1 || die "Không tìm thấy 'docker compose' (Docker Compose v2). Hãy cài rồi chạy lại."
  docker info >/dev/null 2>&1 || die "Docker daemon chưa chạy. Hãy bật Docker rồi chạy lại."
}

compose() {
  docker compose --env-file "$ENV_FILE" "$@"
}

generate_secret() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

env_has_jwt_secret() {
  local line value
  line="$(grep -E '^JWT_SECRET=' "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || return 1
  value="${line#JWT_SECRET=}"
  value="${value%$'\r'}"
  [ -n "${value//[[:space:]]/}" ]
}

write_env_with_secret() {
  local source_file="$1"
  local secret="$2"
  local dir tmp wrote=0 line
  dir="$(dirname "$ENV_FILE")"
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/.env.tmp.XXXXXX")"
  chmod 600 "$tmp"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      case "$line" in
        JWT_SECRET=*)
          if [ "$wrote" -eq 0 ]; then
            printf 'JWT_SECRET=%s\n' "$secret"
            wrote=1
          fi
          ;;
        *)
          printf '%s\n' "$line"
          ;;
      esac
    done < "$source_file"
    if [ "$wrote" -eq 0 ]; then
      printf 'JWT_SECRET=%s\n' "$secret"
    fi
  } > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

prepare_env() {
  local secret
  if [ ! -e "$ENV_FILE" ]; then
    [ -f "$SCRIPT_DIR/.env.example" ] || die "Không tìm thấy .env.example"
    secret="$(generate_secret)"
    [ "${#secret}" -eq 64 ] || die "Không sinh được JWT_SECRET ngẫu nhiên"
    write_env_with_secret "$SCRIPT_DIR/.env.example" "$secret"
    printf 'Đã tạo %s với quyền 0600 và JWT_SECRET ngẫu nhiên.\n' "$ENV_FILE"
    return 0
  fi
  [ -f "$ENV_FILE" ] || die "$ENV_FILE không phải là file"
  if env_has_jwt_secret; then
    return 0
  fi
  secret="$(generate_secret)"
  [ "${#secret}" -eq 64 ] || die "Không sinh được JWT_SECRET ngẫu nhiên"
  write_env_with_secret "$ENV_FILE" "$secret"
  printf 'Đã bổ sung JWT_SECRET vào %s, giữ nguyên các biến khác.\n' "$ENV_FILE"
}

effective_env_value() {
  local key="$1" line
  if [ -n "${!key:-}" ]; then
    printf '%s' "${!key}"
    return 0
  fi
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  printf '%s' "$line"
}

wait_for_health() {
  local base_url port url code attempt
  base_url="$(effective_env_value PUBLIC_BASE_URL)"
  if [ -z "$base_url" ]; then
    port="$(effective_env_value APP_PORT)"
    port="${port:-8787}"
    base_url="http://localhost:${port}"
  fi
  BASE_URL="$base_url"
  url="${base_url%/}/healthz"
  for ((attempt = 1; attempt <= 15; attempt++)); do
    if command -v curl >/dev/null 2>&1; then
      code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true)"
    elif command -v wget >/dev/null 2>&1; then
      code="$(wget -qO /dev/null --server-response --timeout=5 "$url" 2>&1 | awk '/HTTP\//{c=$2} END{print c}' || true)"
    else
      die "Cần curl hoặc wget để kiểm tra $url"
    fi
    if [ "$code" = "200" ]; then
      return 0
    fi
    sleep 1
  done
  die "Máy chủ chưa trả 200 tại $url (mã gần nhất: ${code:-không kết nối được})"
}

print_summary() {
  local base="${BASE_URL%/}"
  cat <<EOF

Cụm OpenDolphin đang chạy khỏe.
Máy chủ: $base
Đăng nhập: $base/connect/login

Cấu hình Antigravity cho Worker (.agents/mcp_config.json):
{ "mcpServers": { "dolphin-worker": {
    "serverUrl": "$base/worker/mcp" } } }

Cấu hình Antigravity cho Reviewer (.agents/mcp_config.json):
{ "mcpServers": { "dolphin-reviewer": {
    "serverUrl": "$base/reviewer/mcp" } } }

Không commit .agents/mcp_config.json; thêm vào .git/info/exclude của từng checkout.
EOF
}

database_has_users() {
  local count
  count="$(compose exec -T server node --input-type=module -e '
import Database from "better-sqlite3";
const db = new Database("/data/opendolphin.db", { readonly: true, fileMustExist: true });
const row = db.prepare("SELECT count(*) AS count FROM User").get();
console.log(row.count);
' | tr -d '\r\n')"
  case "$count" in
    ''|*[!0-9]*) die "Không đọc được số người dùng trong database" ;;
  esac
  [ "$count" -gt 0 ]
}

up_command() {
  prepare_env
  compose up -d --build --wait
  wait_for_health
  print_summary
  if database_has_users; then
    return 0
  fi
  if [ "$PROMPT" = true ] && [ -t 0 ]; then
    printf '\nChưa có tài khoản nào. Nhập mật khẩu (tối thiểu 12 ký tự) cho tài khoản admin:\n'
    compose exec server node dist/cli.js user:set admin
  else
    printf '\nChưa có tài khoản nào. Tạo tài khoản admin bằng lệnh:\n'
    printf '  docker compose --env-file %q exec server node dist/cli.js user:set admin\n' "$ENV_FILE"
  fi
}

check_docker

case "$COMMAND" in
  up)
    up_command
    ;;
  status)
    compose ps
    ;;
  logs)
    compose logs -f --tail=200
    ;;
  stop)
    compose stop
    ;;
  down)
    if [ "$REMOVE_VOLUMES" = true ]; then
      compose down --volumes
    else
      compose down
    fi
    ;;
esac
