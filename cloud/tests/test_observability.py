"""阶段 20G 云端测试：W3C traceparent 与请求级 Trace 中间件。

- traceparent 构建/解析（合法、非法、全零、采样位）；
- 中间件：无 traceparent 新起 trace 且响应回写；有 traceparent 继承 trace_id；
- 未配置端点走结构化日志（不发起网络请求）；配置端点时按 OTLP/HTTP 推送（mock 导出函数）。
"""

import asyncio

import pytest
from fastapi import FastAPI

from app.core.tracing import (
    OtlpExportSettings,
    RequestTracingMiddleware,
    build_otlp_json_payload,
    build_traceparent,
    parse_traceparent,
    random_span_id,
    random_trace_id,
)


def test_traceparent_roundtrip_and_validation():
    """合法头可往返解析；非法头返回 None。"""
    trace_id = random_trace_id()
    span_id = random_span_id()
    header = build_traceparent(trace_id, span_id)
    assert header == f"00-{trace_id}-{span_id}-01"
    parsed = parse_traceparent(header)
    assert parsed == {"trace_id": trace_id, "span_id": span_id, "sampled": True}
    # 非法输入
    assert parse_traceparent(None) is None
    assert parse_traceparent("") is None
    assert parse_traceparent("01-abc-def-00") is None
    assert parse_traceparent(f"00-{'0' * 32}-{span_id}-01") is None
    assert parse_traceparent(f"00-{trace_id}-{'0' * 16}-01") is None
    # 未采样标记
    unsampled = parse_traceparent(build_traceparent(trace_id, span_id, sampled=False))
    assert unsampled["sampled"] is False


def test_otlp_payload_structure():
    """OTLP JSON 载荷包含 32 位 traceId / 16 位 spanId 与服务名。"""
    trace_id = random_trace_id()
    span_id = random_span_id()
    payload = build_otlp_json_payload(
        "yunqi-agent-cloud",
        [
            {
                "trace_id": trace_id,
                "span_id": span_id,
                "parent_span_id": "",
                "name": "HTTP GET /health",
                "started_at": 1700000000.0,
                "ended_at": 1700000000.1,
                "status": "ok",
                "attributes": {"http.status_code": 200},
            }
        ],
    )
    span = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    assert span["traceId"] == trace_id
    assert span["spanId"] == span_id
    assert span["parentSpanId"] == ""
    assert span["startTimeUnixNano"] == str(int(1700000000.0 * 1_000_000_000))
    service_attr = payload["resourceSpans"][0]["resource"]["attributes"][0]
    assert service_attr["value"]["stringValue"] == "yunqi-agent-cloud"


def _build_app(export_settings: OtlpExportSettings) -> FastAPI:
    """构造带 Trace 中间件的极简应用。"""
    app = FastAPI()
    app.add_middleware(RequestTracingMiddleware, export_settings=export_settings)

    @app.get("/health")
    async def health() -> dict:
        return {"status": "ok"}

    return app


@pytest.mark.anyio
async def test_middleware_new_trace_and_propagation():
    """无 traceparent 新起 trace；响应带 traceparent 且可解析；入站 trace_id 被继承。"""
    app = _build_app(OtlpExportSettings(endpoint=""))
    # 直接调用中间件（绕过 TestClient 以精确控制 headers）
    from starlette.requests import Request
    from starlette.responses import JSONResponse
    from starlette.testclient import TestClient

    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    outgoing = response.headers.get("traceparent")
    assert outgoing is not None
    parsed = parse_traceparent(outgoing)
    assert parsed is not None
    # 带合法 traceparent 的请求应继承 trace_id
    trace_id = random_trace_id()
    span_id = random_span_id()
    response2 = client.get("/health", headers={"traceparent": build_traceparent(trace_id, span_id)})
    parsed2 = parse_traceparent(response2.headers.get("traceparent"))
    assert parsed2["trace_id"] == trace_id
    # 非法 traceparent 按新 trace 处理（不崩溃）
    response3 = client.get("/health", headers={"traceparent": "garbage"})
    assert response3.status_code == 200
    assert parse_traceparent(response3.headers.get("traceparent")) is not None


@pytest.mark.anyio
async def test_middleware_export_when_configured(monkeypatch):
    """配置端点时请求结束后推送 OTLP；mock 导出函数断言收到 span。"""
    captured = {}

    async def fake_export(service_name, endpoint, headers, spans, timeout):
        captured["service_name"] = service_name
        captured["endpoint"] = endpoint
        captured["spans"] = spans

    monkeypatch.setattr("app.core.tracing.export_spans_to_otlp", fake_export)
    settings = OtlpExportSettings(endpoint="http://collector:4318", headers={"Authorization": "Bearer x"})
    app = _build_app(settings)
    from starlette.testclient import TestClient

    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    # 等待后台导出任务执行
    await asyncio.sleep(0.05)
    assert captured.get("endpoint") == "http://collector:4318"
    assert captured.get("service_name") == "yunqi-agent-cloud"
    spans = captured.get("spans") or []
    assert len(spans) == 1
    assert spans[0]["name"] == "HTTP GET /health"
    assert spans[0]["attributes"]["http.status_code"] == 200
