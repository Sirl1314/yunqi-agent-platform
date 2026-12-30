"""市场订阅策略：免费 / 按时间 / 按次 三种模式的统一校验与归一化。

官方 MCP 与 Skill 共用同一套策略规则，避免两个市场各自维护校验逻辑。
"""

from dataclasses import dataclass

from app.core.errors import AppError

# 订阅策略类型：免费订阅
POLICY_FREE = "free"
# 订阅策略类型：按时间订阅（审批通过后按天计算有效期）
POLICY_TIME = "time"
# 订阅策略类型：按次订阅（审批通过后按「完成任务数」计次）
POLICY_PER_TASK = "per_task"
# 支持的策略类型集合
VALID_POLICIES = {POLICY_FREE, POLICY_TIME, POLICY_PER_TASK}

# 按时间订阅最长天数（10 年）
MAX_DURATION_DAYS = 3650
# 按次订阅单人最大总次数
MAX_TOTAL_CALLS = 1_000_000
# 参考价上限（仅展示参考，首期不走在线支付）
MAX_REFERENCE_PRICE = 99_999_999.0


@dataclass(frozen=True)
class SubscriptionPolicy:
    """归一化后的订阅策略快照，写入市场条目并复制到订阅记录。"""

    # 策略类型
    subscription_type: str
    # 按时间订阅天数（非 time 为空）
    duration_days: int | None
    # 按次订阅总次数（非 per_task 为空）
    total_calls: int | None
    # 参考价（人民币，首期仅展示）
    reference_price: float


def normalize_policy(
    *,
    subscription_type: str | None,
    duration_days: int | None = None,
    total_calls: int | None = None,
    reference_price: float | None = None,
) -> SubscriptionPolicy:
    """校验并归一化订阅策略，不合法时抛出可读业务错误。"""
    # 缺省按免费订阅处理
    policy = (subscription_type or POLICY_FREE).strip()
    # 只接受三种策略
    if policy not in VALID_POLICIES:
        raise AppError("MARKET_SUBSCRIPTION_POLICY_INVALID", "订阅方式只能是免费订阅、按时间订阅或按次订阅", 400)
    # 参考价校验：不能为负，也不能超过上限
    price = float(reference_price or 0.0)
    if price < 0 or price > MAX_REFERENCE_PRICE:
        raise AppError("MARKET_REFERENCE_PRICE_INVALID", "参考价必须在 0 到 99999999 之间", 400)
    # 免费订阅：不带天数与次数，参考价归零
    if policy == POLICY_FREE:
        return SubscriptionPolicy(POLICY_FREE, None, None, 0.0)
    # 按时间订阅：必须填合法天数，次数清空
    if policy == POLICY_TIME:
        if duration_days is None or duration_days < 1 or duration_days > MAX_DURATION_DAYS:
            raise AppError("MARKET_DURATION_DAYS_INVALID", f"按时间订阅天数必须在 1 到 {MAX_DURATION_DAYS} 之间", 400)
        return SubscriptionPolicy(POLICY_TIME, int(duration_days), None, price)
    # 按次订阅：必须填合法总次数，天数清空
    if total_calls is None or total_calls < 1 or total_calls > MAX_TOTAL_CALLS:
        raise AppError("MARKET_TOTAL_CALLS_INVALID", f"按次订阅总次数必须在 1 到 {MAX_TOTAL_CALLS} 之间", 400)
    return SubscriptionPolicy(POLICY_PER_TASK, None, int(total_calls), price)