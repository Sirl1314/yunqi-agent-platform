from contextlib import asynccontextmanager
import asyncio
import json
import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import app.db.models  # noqa: F401  # 注册所有 ORM 表到 Base.metadata，供外键解析与迁移
from app.api.v1 import api_router
from app.core.config import settings
from app.core.errors import AppError, app_error_handler
from app.core.logging import setup_logging
from app.core.tracing import OtlpExportSettings, RequestTracingMiddleware
from app.modules.scim.router import router as scim_router


@asynccontextmanager
async def lifespan(_: FastAPI):
    """应用生命周期：启动后台阅卷扫描任务，关闭时优雅停止。"""
    # 初始化日志
    setup_logging()
    # 导入异步阅卷 worker，避免模块循环依赖
    from app.modules.training.grading_worker import run_grading_worker
    # 创建停止信号
    stop_event = asyncio.Event()
    # 启动后台阅卷扫描任务（重启后自动恢复遗留 grading 答卷）
    grading_task = asyncio.create_task(run_grading_worker(stop_event))
    # 延迟导入工作流 checkpointer 初始化/释放方法
    from app.modules.workflows.checkpointer import get_checkpointer, reset_checkpointer
    # 在接收入站请求前预热 LangGraph checkpointer，避免首次请求持有业务事务时执行 CREATE INDEX CONCURRENTLY 死锁
    if settings.workflow_checkpointer.strip().lower() != "memory":
        try:
            # 初始化连接池并建表/迁移（幂等）
            await get_checkpointer()
        except Exception:
            # 初始化失败仅记录告警，不阻断其他模块启动
            logging.getLogger(__name__).exception("workflow checkpointer startup init failed")
    try:
        # 交出应用控制权
        yield
    finally:
        # 通知 worker 停止
        stop_event.set()
        # 等待 worker 退出
        await grading_task
        # 释放工作流 checkpointer 连接池
        await reset_checkpointer()


def _build_otlp_settings() -> OtlpExportSettings:
    """从集中配置组装 OTLP 导出配置（附加头为 JSON 字符串，非法回退空头）。"""
    headers: dict = {}
    raw = settings.otel_otlp_headers_json.strip()
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                headers = {str(k): str(v) for k, v in parsed.items()}
        except json.JSONDecodeError:
            # 配置非法不阻断启动，按无附加头处理
            headers = {}
    return OtlpExportSettings(
        endpoint=settings.otel_otlp_endpoint,
        headers=headers,
        service_name=settings.otel_service_name,
        timeout_seconds=settings.otel_export_timeout_seconds,
    )


def create_app() -> FastAPI:
    app = FastAPI(
        title="云栖云端控制面",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    # 阶段 20G：请求级 Trace 采集（traceparent 传播 + OTLP 导出/结构化日志）
    app.add_middleware(RequestTracingMiddleware, export_settings=_build_otlp_settings())
    app.add_exception_handler(AppError, app_error_handler)
    app.include_router(api_router, prefix="/api/v1")
    # 阶段 20E：SCIM 端点按协议惯例挂在根路径 /scim/v2，供企业 IdP 目录同步
    app.include_router(scim_router)

    @app.get("/health")
    async def health() -> dict:
        return {"status": "ok", "service": settings.app_name}

    return app


app = create_app()