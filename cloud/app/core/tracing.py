"""阶段 20G：云端可观测性（W3C Trace Context + OTLP HTTP 导出）。

设计参考：
- W3C Trace Context Level 2（traceparent: 00-trace_id-span_id-flags，trace-id 32 位十六进制、span-id 16 位十六进制）；
- OTLP/HTTP 规范（POST {endpoint}/v1/traces，Content-Type: application/json）；
- OpenAI Agents SDK / Codex 的 tracing 实践：一次请求一条 span，跨服务用 traceparent 传播。

取舍：云端控制面不引入 OpenTelemetry SDK（依赖重、离线测试复杂），自研轻量 span 记录
+ 标准 OTLP JSON 结构，未配置采集端点时用结构化日志输出 span 信息（本地可观测）。
"""
import asyncio
import json
import logging
import re
import secrets
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

import httpx
from starlette.middleware.base import BaseHTTPMiddleware

from app.core.logging import request_id_var, trace_id_var

logger = logging.getLogger("yunqi.trace")
# 阶段 70：访问日志专用 logger（JSON 格式下与业务日志同一管线输出，便于按 request_id 检索）
access_logger = logging.getLogger("yunqi.access")

# traceparent 正则：version-trace_id-parent_id-flags，全部小写十六进制
_TRACEPARENT_RE = re.compile(r"^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
# 合法 X-Request-ID 字符集与长度（防止日志注入与超长头）
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def resolve_request_id(incoming: Optional[str]) -> str:
    """解析入站 X-Request-ID；合法则透传（跨服务串联），缺失或非法生成新的 32 位十六进制 ID。"""
    # 有值且满足安全字符集才复用
    if incoming and _REQUEST_ID_RE.match(incoming.strip()):
        return incoming.strip()
    # 其余情况新生成
    return uuid.uuid4().hex


def random_trace_id() -> str:
    """生成 16 字节十六进制 trace ID（W3C 格式）。"""
    return secrets.token_hex(16)


def random_span_id() -> str:
    """生成 8 字节十六进制 span ID（W3C 格式）。"""
    return secrets.token_hex(8)


def build_traceparent(trace_id: str, span_id: str, sampled: bool = True) -> str:
    """构建 W3C traceparent 头（version 00，sampled 位 01）。"""
    return f"00-{trace_id}-{span_id}-{'01' if sampled else '00'}"


def parse_traceparent(value: Optional[str]) -> Optional[dict]:
    """解析 traceparent 头；非法或全零 ID 返回 None（调用方按新 trace 处理）。"""
    if not value:
        return None
    match = _TRACEPARENT_RE.match(value.strip().lower())
    if not match:
        return None
    trace_id, span_id = match.group(2), match.group(3)
    # 全零 trace-id / span-id 非法
    if set(trace_id) == {"0"} or set(span_id) == {"0"}:
        return None
    return {"trace_id": trace_id, "span_id": span_id, "sampled": (int(match.group(4), 16) & 1) == 1}


@dataclass
class SpanRecord:
    """单次请求的 span 记录（请求结束时落日志或推送）。"""

    trace_id: str
    span_id: str
    parent_span_id: str
    name: str
    started_at: float
    attributes: dict = field(default_factory=dict)


def build_otlp_json_payload(service_name: str, spans: list[dict]) -> dict:
    """把 span 列表组装为 OTLP JSON 结构（与桌面端结构一致，方便同一采集器归集）。"""

    def to_unix_nano(ts: float) -> str:
        return str(int(ts * 1_000_000_000))

    def to_status_code(status: str) -> int:
        return {"ok": 1, "error": 2}.get(status, 0)

    def to_attribute_value(value: Any) -> dict:
        if isinstance(value, bool):
            return {"boolValue": value}
        if isinstance(value, (int, float)):
            return {"doubleValue": float(value)}
        return {"stringValue": str(value)}

    payload_spans = []
    for span in spans:
        payload_spans.append(
            {
                "traceId": span["trace_id"],
                "spanId": span["span_id"],
                "parentSpanId": span.get("parent_span_id", ""),
                "name": span["name"],
                "kind": 3,
                "startTimeUnixNano": to_unix_nano(span["started_at"]),
                "endTimeUnixNano": to_unix_nano(span.get("ended_at", span["started_at"])),
                "attributes": [
                    {"key": key, "value": to_attribute_value(value)} for key, value in span.get("attributes", {}).items()
                ],
                "status": {"code": to_status_code(span.get("status", "unset"))},
            }
        )
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": service_name}}]},
                "scopeSpans": [{"scope": {"name": "yunqi-cloud-trace", "version": "1"}, "spans": payload_spans}],
            }
        ]
    }


async def export_spans_to_otlp(service_name: str, endpoint: str, headers: dict, spans: list[dict], timeout: float) -> None:
    """把 span 列表推送 OTLP HTTP 端点；失败仅记日志不重试（不阻塞业务响应）。"""
    url = f"{endpoint.rstrip('/')}/v1/traces"
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(url, json=build_otlp_json_payload(service_name, spans), headers=headers)
        if response.status_code >= 300:
            logger.warning("OTLP 导出失败：HTTP %s %s", response.status_code, url)
    except Exception as exc:  # noqa: BLE001 - 导出失败不允许影响业务
        logger.warning("OTLP 导出异常：%s", exc)


def log_spans_to_structlog(spans: list[dict]) -> None:
    """未配置采集端点时，把 span 信息用结构化日志输出（本地可观测）。"""
    for span in spans:
        logger.info(
            "trace span",
            extra={
                "trace_id": span["trace_id"],
                "span_id": span["span_id"],
                "parent_span_id": span.get("parent_span_id", ""),
                # 注意：不能用 name 键——LogRecord 保留字段，覆盖会抛 KeyError，用 span_name
                "span_name": span["name"],
                "duration_ms": round((span.get("ended_at", span["started_at"]) - span["started_at"]) * 1000, 2),
                "status": span.get("status", "unset"),
            },
        )


class OtlpExportSettings:
    """OTLP 导出集中配置（与 Settings 解耦，便于测试注入）。"""

    def __init__(self, endpoint: str = "", headers: dict | None = None, service_name: str = "yunqi-agent-cloud", timeout_seconds: float = 5.0):
        self.endpoint = endpoint
        self.headers = headers or {}
        self.service_name = service_name
        self.timeout_seconds = timeout_seconds

    @property
    def enabled(self) -> bool:
        """端点非空才导出。"""
        return bool(self.endpoint)


class RequestTracingMiddleware(BaseHTTPMiddleware):
    """请求级 Trace 中间件：解析/生成 traceparent 与 X-Request-ID、绑定日志上下文、记录访问日志、收尾导出。"""

    def __init__(self, app, export_settings: OtlpExportSettings):
        # 基类保存 app 引用；导出配置集中注入
        super().__init__(app)
        self._settings = export_settings

    def _emit_access_log(
        self,
        request,
        *,
        request_id: str,
        trace_id: str,
        started_at: float,
        ended_at: float,
        status_code: int,
        tenant_id: str,
        user_id: str,
    ) -> None:
        """输出一条结构化访问日志：方法、路径、状态码、耗时与归属，5xx 用 error 级、4xx 用 warning 级。"""
        # 耗时毫秒，保留两位小数
        duration_ms = round((ended_at - started_at) * 1000, 2)
        # 按状态码选级别
        level = logging.ERROR if status_code >= 500 else logging.WARNING if status_code >= 400 else logging.INFO
        # 客户端地址（无 client 时留空）
        client_ip = request.client.host if request.client else ""
        # 通过 extra 传业务字段，JsonLogFormatter 会把它们平铺到 JSON 顶层
        access_logger.log(
            level,
            "http request",
            extra={
                "request_id": request_id,
                "trace_id": trace_id,
                "tenant_id": tenant_id,
                "user_id": user_id,
                "method": request.method,
                "path": request.url.path,
                "status": status_code,
                "duration_ms": duration_ms,
                "client_ip": client_ip,
            },
        )

    async def dispatch(self, request, call_next):
        """处理单个请求：绑定上下文，执行下游，记录 span 与访问日志，回写 traceparent / X-Request-ID。"""
        # 解析入站 traceparent；非法/缺失则新起 trace
        incoming = parse_traceparent(request.headers.get("traceparent"))
        trace_id = incoming["trace_id"] if incoming else random_trace_id()
        parent_span_id = incoming["span_id"] if incoming else ""
        # 本服务 span ID 始终新生成
        span_id = random_span_id()
        # 阶段 70：解析或生成请求 ID，并绑定到日志上下文（下游业务日志自动携带）
        request_id = resolve_request_id(request.headers.get("x-request-id"))
        request_id_token = request_id_var.set(request_id)
        trace_id_token = trace_id_var.set(trace_id)
        # 记录开始时间
        started_at = time.time()
        try:
            # 执行下游；未捕获异常在这里记录 error 访问日志后继续向上抛
            try:
                response = await call_next(request)
            except Exception:
                # 异常结束时间
                ended_at = time.time()
                # 记一条 500 访问日志（归属从 request.state 取，可能为空）
                self._emit_access_log(
                    request,
                    request_id=request_id,
                    trace_id=trace_id,
                    started_at=started_at,
                    ended_at=ended_at,
                    status_code=500,
                    tenant_id=str(getattr(request.state, "tenant_id", "") or ""),
                    user_id=str(getattr(request.state, "user_id", "") or ""),
                )
                # 继续向上抛给框架异常处理
                raise
            # 正常结束时间
            ended_at = time.time()
            # 阶段 70：鉴权依赖通过后会把用户/租户写入 request.state，这里读取用于日志与 span
            tenant_id = str(getattr(request.state, "tenant_id", "") or "") or request.headers.get("x-tenant-id", "")
            # 用户 ID 来自鉴权依赖，未登录接口为空
            user_id = str(getattr(request.state, "user_id", "") or "")
            # 组装 span 记录
            span = {
                "trace_id": trace_id,
                "span_id": span_id,
                "parent_span_id": parent_span_id,
                "name": f"HTTP {request.method} {request.url.path}",
                "started_at": started_at,
                "ended_at": ended_at,
                "status": "ok" if response.status_code < 500 else "error",
                "attributes": {
                    "http.method": request.method,
                    "http.path": request.url.path,
                    "http.status_code": response.status_code,
                    "tenant.id": tenant_id,
                    "user.id": user_id,
                    "request.id": request_id,
                },
            }
            # 响应回写 traceparent（下游可继续传播）
            response.headers["traceparent"] = build_traceparent(trace_id, span_id)
            # 阶段 70：响应回写 X-Request-ID，客户端/网关可用它到云端日志精确检索
            response.headers["X-Request-ID"] = request_id
            # 收尾：配置端点时异步推送，否则结构化日志
            if self._settings.enabled:
                asyncio.create_task(
                    export_spans_to_otlp(
                        self._settings.service_name,
                        self._settings.endpoint,
                        self._settings.headers,
                        [span],
                        self._settings.timeout_seconds,
                    )
                )
            else:
                log_spans_to_structlog([span])
            # 阶段 70：输出结构化访问日志（含耗时、状态码与请求上下文）
            self._emit_access_log(
                request,
                request_id=request_id,
                trace_id=trace_id,
                started_at=started_at,
                ended_at=ended_at,
                status_code=response.status_code,
                tenant_id=tenant_id,
                user_id=user_id,
            )
            # 返回下游响应
            return response
        finally:
            # 请求结束重置上下文变量，避免请求间串味
            trace_id_var.reset(trace_id_token)
            request_id_var.reset(request_id_token)
