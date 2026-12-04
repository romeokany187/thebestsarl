#!/usr/bin/env bash
# Injecte GOOGLE_SHEETS_* dans le .env Hostinger + redémarre l'app Node.
# Usage:
#   HOSTINGER_PASSWORD='...' bash scripts/push-sheets-env-hostinger.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env.hostinger"
HOST="${HOSTINGER_HOST:-82.29.194.219}"
PORT="${HOSTINGER_PORT:-65002}"
USER_NAME="${HOSTINGER_USER:-u697417861}"
APP_DIR="${HOSTINGER_APP_DIR:-/home/u697417861/domains/thebestsarlworkspace.com/nodejs}"
BUNDLE_DIR="${HOSTINGER_BUNDLE_DIR:-/home/u697417861/domains/thebestsarlworkspace.com/.deploy}"

if [[ -z "${HOSTINGER_PASSWORD:-}" ]]; then
  echo "Définis HOSTINGER_PASSWORD (mot de passe SSH hPanel) puis relance."
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Fichier manquant: $ENV_FILE"
  exit 1
fi

if ! command -v sshpass >/dev/null 2>&1; then
  echo "Installe sshpass (brew install sshpass / apt install sshpass)."
  exit 1
fi

echo "[sheets-env] Upload .env.hostinger → $APP_DIR/.env"
sshpass -p "$HOSTINGER_PASSWORD" scp -P "$PORT" -o StrictHostKeyChecking=no \
  "$ENV_FILE" "$USER_NAME@$HOST:$APP_DIR/.env"
sshpass -p "$HOSTINGER_PASSWORD" scp -P "$PORT" -o StrictHostKeyChecking=no \
  "$ENV_FILE" "$USER_NAME@$HOST:$BUNDLE_DIR/.env"

echo "[sheets-env] Restart Node (tmp/restart.txt)"
sshpass -p "$HOSTINGER_PASSWORD" ssh -o StrictHostKeyChecking=no -p "$PORT" "$USER_NAME@$HOST" \
  "mkdir -p '$APP_DIR/tmp' && touch '$APP_DIR/tmp/restart.txt' && grep -c '^GOOGLE_SHEETS_' '$APP_DIR/.env'"

echo "[sheets-env] OK — vérifie ensuite le webhook prod."
