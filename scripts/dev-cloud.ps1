# 启动云端依赖
docker compose -f deploy/docker-compose.dev.yml up -d

# 启动 FastAPI
Set-Location cloud
if (-not (Test-Path ".venv")) { uv sync }
uv run alembic upgrade head
uv run fastapi dev app/main.py