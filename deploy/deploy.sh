#!/usr/bin/env bash
# Обновление приложения на своём сервере одной командой.
# Использование: bash deploy/deploy.sh root@185.42.10.7 [путь-на-сервере]
# Скрипт копирует файлы (кроме .env, .git, node_modules, out) и перезапускает службу.

set -euo pipefail

TARGET="${1:-}"
REMOTE_DIR="${2:-/opt/deals-analytics-v2}"

if [ -z "$TARGET" ]; then
  echo "Использование: bash deploy/deploy.sh user@host [папка-на-сервере]"
  exit 1
fi

LOCAL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
echo "Копирую $LOCAL_DIR -> $TARGET:$REMOTE_DIR"

if command -v rsync >/dev/null 2>&1; then
  rsync -az --delete \
    --exclude '.git' --exclude '.env' --exclude 'node_modules' --exclude 'out' \
    "$LOCAL_DIR"/ "$TARGET:$REMOTE_DIR"/
else
  echo "rsync не найден, использую tar по ssh"
  tar -czf - -C "$LOCAL_DIR" \
    --exclude '.git' --exclude '.env' --exclude 'node_modules' --exclude 'out' . \
    | ssh "$TARGET" "mkdir -p '$REMOTE_DIR' && tar -xzf - -C '$REMOTE_DIR'"
fi

echo "Перезапускаю службу"
ssh "$TARGET" "chown -R deals:deals '$REMOTE_DIR' && systemctl restart deals-analytics && systemctl is-active deals-analytics"

echo "Готово. Проверка: curl -s https://<ваш-домен>/api/health"
