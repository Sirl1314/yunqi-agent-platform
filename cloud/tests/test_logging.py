"""阶段 70 云端测试：JSON 结构化日志、脱敏、请求上下文与访问日志中间件。

- 脱敏：文本（Bearer/内联密钥/URL 凭据/厂商 Key）与结构化字段（敏感键递归替换）；
- JsonLogFormatter：输出合法单行 JSON，含上下文变量、extra 字段与脱敏结果；
- setup_logging：重复调用幂等，只保留一个控制台 handler；
- RequestTracingMiddleware：X-Request-ID 透传/生成/非法重建，访问日志带 request_id/trace_id/状态码/耗时。
"""

import json
import logging

import pytest
from fastapi import FastAPI, Request
from starlette.testclient import TestClient

from app.core.logging import (
    JsonLogFormatter,
    redact_text,
    redact_value,
    request_id_var,
    setup_logging,
    trace_id_var,
    user_id_var,
    tenant_id_var,
)
from app.core.tracing import (
    OtlpExportSettings,
    RequestTracingMiddleware,
    resolve_request_id,
)


def test_redact_text_covers_common_secret_shapes():
    """文本脱敏：Bearer、内联密钥、URL 凭据与厂商 Key 都不应原文出现。"""
    # Bearer 令牌
    bearer = redact_text("Authorization: Bearer abcdef1234567890")
    assert "abcdef1234567890" not in bearer
    assert "REDACTED" in bearer
    # 内联 key=value
    inline = redact_text("request failed: api_key=sk-1234567890abcdef status=500")
    assert "sk-1234567890abcdef" not in inline
    assert "status=500" in inline
    # URL 中的密码
    url = redact_text("connect postgresql://fang:supersecret@db:5432/fang")
    assert "supersecret" not in url
    assert "fang" in url
    # 厂商前缀 key
    provider = redact_text("using key sk-abcdefghijklmnop end")
    assert "sk-abcdefghijklmnop" not in provider
    # 普通文本保持不变
    assert redact_text("hello world") == "hello world"


def test_redact_value_recurses_and_keeps_stat_fields():
    """结构化脱敏：敏感键替换，tokens 这类统计字段不被误伤，嵌套结构递归处理。"""
    payload = {
        # 敏感键应直接替换
        "api_key": "plain-key",
        # 嵌套对象里的 token 同样替换
        "nested": {"token": "abc123", "tokens": 100},
        # 列表元素递归
        "items": ["Bearer abcdefghijkl", {"password": "p@ssw0rd"}],
        # 普通统计字段保持原值
        "duration_ms": 12.5,
        "ok": True,
    }
    sanitized = redact_value(payload)
    assert sanitized["api_key"] == "[REDACTED]"
    assert sanitized["nested"]["token"] == "[REDACTED]"
    assert sanitized["nested"]["tokens"] == 100
    assert sanitized["items"][0] == "Bearer [REDACTED]"
    assert sanitized["items"][1]["password"] == "[REDACTED]"
    assert sanitized["duration_ms"] == 12.5
    assert sanitized["ok"] is True


def test_json_formatter_includes_context_and_extra():
    """JsonLogFormatter：上下文变量 + extra 字段 + 敏感字段脱敏一起进 JSON。"""
    # 绑定请求上下文
    request_token = request_id_var.set("req-001")
    trace_token = trace_id_var.set("trace-001")
    tenant_token = tenant_id_var.set("tenant-001")
    user_token = user_id_var.set("user-001")
    try:
        # 构造带 extra 的日志记录（模拟业务日志调用）
        logger = logging.getLogger("yunqi.test.logging")
        record = logger.makeRecord(
            "yunqi.test.logging",
            logging.INFO,
            __file__,
            1,
            "model call %s",
            ("ok",),
            None,
            extra={"duration_ms": 33.5, "span_name": "chat", "api_key": "leak-me"},
        )
        # 格式化并解析 JSON
        line = JsonLogFormatter().format(record)
        parsed = json.loads(line)
        assert parsed["level"] == "INFO"
        assert parsed["logger"] == "yunqi.test.logging"
        assert parsed["message"] == "model call ok"
        assert parsed["request_id"] == "req-001"
        assert parsed["trace_id"] == "trace-001"
        assert parsed["tenant_id"] == "tenant-001"
        assert parsed["user_id"] == "user-001"
        assert parsed["duration_ms"] == 33.5
        assert parsed["span_name"] == "chat"
        # 敏感 extra 已被脱敏
        assert parsed["api_key"] == "[REDACTED]"
    finally:
        request_id_var.reset(request_token)
        trace_id_var.reset(trace_token)
        tenant_id_var.reset(tenant_token)
        user_id_var.reset(user_token)


def test_setup_logging_is_idempotent_and_emits_json(capsys):
    """setup_logging 重复调用不叠加 handler，输出可直接按行解析为 JSON。"""
    root = logging.getLogger()
    # 保存原状态以便测试结束恢复
    original_handlers = list(root.handlers)
    original_level = root.level
    try:
        # 连续调用两次验证幂等
        setup_logging(level="DEBUG", fmt="json")
        setup_logging(level="DEBUG", fmt="json")
        # 只应存在一个本模块添加的 handler
        managed = [h for h in root.handlers if getattr(h, "_yunqi_console", False)]
        assert len(managed) == 1
        # 发一条日志并从 capsys 读出
        logging.getLogger("yunqi.test.setup").info("boot %s", "ok")
        captured = capsys.readouterr().out.strip().splitlines()
        # 找到本次日志行（其他输出可能来自其他 logger）
        lines = [line for line in captured if "boot ok" in line]
        assert len(lines) == 1
        payload = json.loads(lines[0])
        assert payload["message"] == "boot ok"
        assert payload["level"] == "INFO"
        assert "ts" in payload
    finally:
        # 恢复根 logger 原状态，避免污染其他测试
        root.handlers = original_handlers
        root.setLevel(original_level)


def test_resolve_request_id_validation():
    """resolve_request_id：合法透传，空/非法/超长重新生成 32 位十六进制。"""
    # 合法外部 ID 透传
    assert resolve_request_id("trace-abc_123.4") == "trace-abc_123.4"
    # 空值生成新 ID
    generated = resolve_request_id(None)
    assert len(generated) == 32
    assert all(ch in "0123456789abcdef" for ch in generated)
    # 含空格非法
    assert resolve_request_id("bad id") != "bad id"
    # 超长非法
    assert len(resolve_request_id("x" * 65)) == 32


def _build_app() -> FastAPI:
    """构造带 Trace 中间件的极简应用，并提供一个写入 request.state 的鉴权模拟端点。"""
    app = FastAPI()
    # export_settings 不配端点，span 走结构化日志、不发网络请求
    app.add_middleware(RequestTracingMiddleware, export_settings=OtlpExportSettings(endpoint=""))

    @app.get("/health")
    async def health() -> dict:
        return {"status": "ok"}

    @app.get("/whoami")
    async def whoami(request: Request) -> dict:
        # 模拟鉴权依赖通过后写入 request.state 的用户/租户
        request.state.user_id = "user-9"
        request.state.tenant_id = "tenant-9"
        # 业务日志应自动带上 request_id/trace_id 上下文
        logging.getLogger("yunqi.test.biz").info("whoami called")
        return {"ok": True}

    return app


def test_middleware_request_id_and_access_log(caplog):
    """中间件：X-Request-ID 回写、访问日志字段齐全、request.state 归属被带入访问日志。"""
    app = _build_app()
    client = TestClient(app)
    # 捕获 yunqi.access 的 INFO 日志
    with caplog.at_level(logging.INFO, logger="yunqi.access"):
        # 带合法 X-Request-ID 的请求透传
        response = client.get("/whoami", headers={"X-Request-ID": "req-front-1"})
        assert response.status_code == 200
        assert response.headers.get("X-Request-ID") == "req-front-1"
        # 从捕获记录中找本次访问日志
        records = [r for r in caplog.records if r.name == "yunqi.access"]
        assert len(records) == 1
        record = records[0]
        assert record.request_id == "req-front-1"
        # trace_id 为 32 位十六进制且与响应头一致
        assert len(record.trace_id) == 32
        assert record.trace_id in response.headers.get("traceparent", "")
        assert record.status == 200
        assert record.duration_ms >= 0
        # 来自 request.state 的归属字段
        assert record.tenant_id == "tenant-9"
        assert record.user_id == "user-9"
        assert record.path == "/whoami"
        # 不带 X-Request-ID 时自动生成并回写
        response2 = client.get("/health")
        generated = response2.headers.get("X-Request-ID")
        assert generated is not None and len(generated) == 32
        # 非法 X-Request-ID 不能原样回写
        response3 = client.get("/health", headers={"X-Request-ID": "bad id with space"})
        invalid_fallback = response3.headers.get("X-Request-ID")
        assert invalid_fallback != "bad id with space"
        assert invalid_fallback is not None and len(invalid_fallback) == 32