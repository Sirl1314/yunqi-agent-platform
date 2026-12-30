"""阶段 70：云端结构化日志（JSON Lines + 请求上下文 + 脱敏）。

设计参考：
- 12-Factor App：应用只把日志打到 stdout，不自己写文件，由 Docker/采集器统一收集；
- 主流 FastAPI 生产实践：每条日志一行 JSON，带 request_id / trace_id / tenant_id / user_id，
  便于 ELK/Loki 检索与按请求串联；
- 企业安全：日志写入前统一脱敏（Bearer、API Key、密码、URL 凭据），避免密钥进入日志平台。

取舍：复用标准库 logging + 自研 Formatter，不引入额外日志框架（项目已有 structlog 依赖但未启用）。
"""

import json
import logging
import re
import sys
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, Optional

from app.core.config import settings

# 请求级上下文变量：由 RequestTracingMiddleware 写入，同一请求内的业务日志自动带上
request_id_var: ContextVar[str] = ContextVar("yunqi_request_id", default="")
# 当前请求的 W3C trace_id（32 位十六进制）
trace_id_var: ContextVar[str] = ContextVar("yunqi_trace_id", default="")
# 当前登录租户 ID（鉴权依赖通过后写入）
tenant_id_var: ContextVar[str] = ContextVar("yunqi_tenant_id", default="")
# 当前登录用户 ID（鉴权依赖通过后写入）
user_id_var: ContextVar[str] = ContextVar("yunqi_user_id", default="")

# 脱敏占位符
REDACTED = "[REDACTED]"

# 敏感字段名精确匹配：覆盖常见密钥、令牌、密码、Cookie 字段，不误伤 tokens 等统计字段
_SENSITIVE_KEY_RE = re.compile(
    r"^(?:authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|"
    r"secret|client[_-]?secret|password|passwd|pwd|cookie|set-cookie|private[_-]?key|"
    r"session[_-]?id|encryption[_-]?key)$",
    re.IGNORECASE,
)
# Bearer 令牌：保留前缀，替换令牌本体
_BEARER_RE = re.compile(r"\b(bearer\s+)[A-Za-z0-9._~+/=-]{6,}", re.IGNORECASE)
# key=value / key: value 形式的内联密钥（错误信息、连接串里常见）
_INLINE_SECRET_RE = re.compile(
    r"\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|"
    r"authorization|cookie)\b(\s*[:=]\s*[\"']?)([^\s\"',;&]{3,})",
    re.IGNORECASE,
)
# URL 中的用户凭据：scheme://user:pass@host 只保留用户名并隐藏密码
_URL_CREDENTIAL_RE = re.compile(r"(//[^/\s:@]+:)[^/\s@]+@")
# 常见厂商密钥前缀：sk-xxx、ghp_xxx 等直接整段替换
_PROVIDER_KEY_RE = re.compile(
    r"\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b"
)

# 附加数据最大递归深度：防止深层结构拖慢日志输出
_MAX_REDACT_DEPTH = 4
# 日志消息最大字符数：单条过长的业务日志在这里统一截断
_MAX_MESSAGE_CHARS = 8000

# 日志上下文变量名集合：作为顶层字段输出，不再重复放进 extras
_CONTEXT_FIELDS = ("request_id", "trace_id", "tenant_id", "user_id")

# 标准 LogRecord 属性集合：用于区分「标准字段」与调用方通过 extra 传入的业务字段
_STANDARD_RECORD_ATTRS = set(
    logging.LogRecord("", 0, "", 0, "", (), None).__dict__.keys()
) | {"message", "asctime", "taskName"}


def is_sensitive_key(key: str) -> bool:
    """判断字段名是否属于敏感字段（命中后值不落日志）。"""
    # 使用集中定义的正则判定，避免各处手写字段名单
    return bool(_SENSITIVE_KEY_RE.match(key))


def redact_text(value: str) -> str:
    """对任意文本做脱敏：替换 Bearer、内联密钥、URL 凭据与厂商密钥。"""
    # 依次替换四类密钥形态
    text = _BEARER_RE.sub(lambda m: f"{m.group(1)}{REDACTED}", value)
    # 替换 key=value / key: value 中的密钥值
    text = _INLINE_SECRET_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}{REDACTED}", text)
    # 替换 URL 密码段
    text = _URL_CREDENTIAL_RE.sub(lambda m: f"{m.group(1)}{REDACTED}@", text)
    # 替换厂商前缀密钥整段
    return _PROVIDER_KEY_RE.sub(REDACTED, text)


def redact_value(value: Any, depth: int = 0) -> Any:
    """对任意结构化数据递归脱敏并转成可 JSON 序列化的值。"""
    # 基础空值原样返回
    if value is None or isinstance(value, (bool, int, float)):
        return value
    # 字符串按文本规则脱敏
    if isinstance(value, str):
        return redact_text(value)
    # 深度超限统一截断
    if depth >= _MAX_REDACT_DEPTH:
        return "[Truncated]"
    # 字典逐键处理：敏感键直接替换占位符
    if isinstance(value, dict):
        return {
            str(key): REDACTED if is_sensitive_key(str(key)) else redact_value(item, depth + 1)
            for key, item in value.items()
        }
    # 列表 / 元组逐项递归
    if isinstance(value, (list, tuple, set)):
        return [redact_value(item, depth + 1) for item in value]
    # 异常对象保留类型、消息与堆栈并脱敏
    if isinstance(value, BaseException):
        return {
            "type": type(value).__name__,
            "message": redact_text(str(value)),
        }
    # 其余对象转字符串后脱敏
    return redact_text(str(value))


class JsonLogFormatter(logging.Formatter):
    """单行 JSON 日志格式器：时间、级别、logger、消息、请求上下文与 extra 字段统一输出。"""

    def format(self, record: logging.LogRecord) -> str:
        """把一条 LogRecord 转成 JSON 字符串（包含异常堆栈与脱敏后的 extras）。"""
        # 基础字段：时间统一用 UTC ISO 8601，便于跨时区检索
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            # 消息正文按统一规则脱敏并截断
            "message": redact_text(record.getMessage())[:_MAX_MESSAGE_CHARS],
        }
        # 请求上下文字段：优先取记录上的显式 extra，其次取当前请求的 contextvar
        payload["request_id"] = getattr(record, "request_id", "") or request_id_var.get()
        payload["trace_id"] = getattr(record, "trace_id", "") or trace_id_var.get()
        payload["tenant_id"] = getattr(record, "tenant_id", "") or tenant_id_var.get()
        payload["user_id"] = getattr(record, "user_id", "") or user_id_var.get()
        # 业务 extra 字段：非标准属性且非上下文变量，脱敏后平铺到顶层
        for key, value in record.__dict__.items():
            if key in _STANDARD_RECORD_ATTRS or key in _CONTEXT_FIELDS:
                continue
            # 下划线开头的内部字段跳过
            if key.startswith("_"):
                continue
            # 敏感字段名（如 api_key/token/password）直接替换占位符，其余按值递归脱敏
            payload[key] = REDACTED if is_sensitive_key(key) else redact_value(value)
        # 异常堆栈：格式化后同样脱敏，避免堆栈里带出连接串密钥
        if record.exc_info:
            payload["exc"] = redact_text(self.formatException(record.exc_info))
        # 序列化为单行 JSON（中文不转义，便于直接可读）
        return json.dumps(payload, ensure_ascii=False, default=str)


# 合法日志级别集合（集中校验，非法配置回退 INFO）
_VALID_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}


def setup_logging(level: Optional[str] = None, fmt: Optional[str] = None) -> None:
    """初始化根日志：输出到 stdout，默认 JSON 结构化；重复调用幂等。"""
    # 级别优先取参数，其次取配置，统一大写后校验合法性
    resolved_level = (level or settings.log_level or "INFO").strip().upper()
    # 非法级别回退 INFO，避免 logging.setLevel 抛异常导致启动失败
    if resolved_level not in _VALID_LEVELS:
        resolved_level = "INFO"
    # 格式优先取参数，其次取配置；仅显式 text 时用文本格式，其余按 json
    resolved_format = (fmt or settings.log_format or "json").strip().lower()
    # 构造 stdout handler（12-Factor：日志只写标准输出）
    handler = logging.StreamHandler(sys.stdout)
    # 按配置选择格式器
    if resolved_format == "text":
        # 文本格式仅供本地调试阅读
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    else:
        # 默认 JSON Lines 结构化日志
        handler.setFormatter(JsonLogFormatter())
    # 打标记：用于幂等移除上一次本函数添加的 handler
    handler._yunqi_console = True  # type: ignore[attr-defined]
    # 取根日志器
    root = logging.getLogger()
    # 移除旧的同名 handler，避免重复调用后每条日志输出多份
    for existing in list(root.handlers):
        if getattr(existing, "_yunqi_console", False):
            root.removeHandler(existing)
    # 挂载新 handler
    root.addHandler(handler)
    # 设置根级别
    root.setLevel(resolved_level)