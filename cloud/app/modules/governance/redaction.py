"""敏感数据脱敏：递归处理审计详情中的密钥、令牌、手机号、邮箱、身份证与银行卡号。"""

import re
from typing import Any

# 敏感字段键名片段：命中后整值替换为脱敏占位符
SENSITIVE_KEY_MARKERS: tuple[str, ...] = (
    "password",
    "passwd",
    "pwd",
    "secret",
    "token",
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "private_key",
    "credential",
)

# 脱敏占位符
REDACTED_VALUE = "[已脱敏]"

# 18 位身份证号（含 X 结尾）
ID_CARD_PATTERN = re.compile(r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)")
# 邮箱地址
EMAIL_PATTERN = re.compile(r"([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})")
# 中国大陆手机号
PHONE_PATTERN = re.compile(r"(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)")
# 16-19 位连续数字银行卡号（先经身份证/手机号替换后执行，降低误伤）
BANK_CARD_PATTERN = re.compile(r"(?<!\d)(\d{4})\d{8,11}(\d{4})(?!\d)")


def is_sensitive_key(key: str) -> bool:
    """判断字段名是否属于敏感凭证字段。"""
    lowered = str(key or "").lower()
    return any(marker in lowered for marker in SENSITIVE_KEY_MARKERS)


def redact_text(text: str) -> str:
    """对自由文本执行身份证、邮箱、手机号、银行卡号脱敏。"""
    if not text:
        return text
    # 先替换身份证号，避免被银行卡规则二次误伤
    result = ID_CARD_PATTERN.sub("[身份证已脱敏]", text)
    # 邮箱保留首字符与域名
    result = EMAIL_PATTERN.sub(lambda m: f"{m.group(1)}***@{m.group(2)}", result)
    # 手机号保留前 3 后 4 位
    result = PHONE_PATTERN.sub(lambda m: f"{m.group(1)}****{m.group(2)}", result)
    # 银行卡号保留前 4 后 4 位
    result = BANK_CARD_PATTERN.sub(lambda m: f"{m.group(1)}********{m.group(2)}", result)
    return result


def redact_value(value: Any) -> Any:
    """递归脱敏任意 JSON 兼容值，返回新对象不修改入参。"""
    if isinstance(value, dict):
        redacted: dict[Any, Any] = {}
        for key, item in value.items():
            # 敏感键整值替换
            if isinstance(key, str) and is_sensitive_key(key):
                redacted[key] = REDACTED_VALUE
            else:
                redacted[key] = redact_value(item)
        return redacted
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    if isinstance(value, tuple):
        return [redact_value(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    return value