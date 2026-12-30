#!/usr/bin/env bash
set -euo pipefail

docker compose -f deploy/docker-compose.dev.yml up -d
cd cloud
uv sync
uv run alembic upgrade head
uv run fastapi dev app/main.py --host 0.0.0.0 --port 8000