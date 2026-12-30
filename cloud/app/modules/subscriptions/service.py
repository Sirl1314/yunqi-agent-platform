"""subscriptions 业务规则：申请订阅、平台审批、任务预占与按任务完成结算。

计次口径（用户确认）：
- 免费订阅：申请即生效，不计次；
- 按时间订阅：审批通过后按天计算有效期，有效期内不限任务数；
- 按次订阅：每人独立总额度，任务成功完成才扣 1 次；同一任务内重复使用同一条目不重复扣；
  任务失败/取消/工具调用失败释放预占；
- MCP 与 Skill 使用同一套规则，按各自条目独立计次。
"""

from datetime import datetime, timedelta, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.mcp_market import repository as mcp_market_repo
from app.modules.skill_market import repository as skill_market_repo
from app.modules.subscriptions import repository as sub_repo
from app.modules.subscriptions.models import MarketSubscription, MarketSubscriptionUsage
from app.modules.subscriptions.policy import POLICY_FREE, POLICY_PER_TASK, POLICY_TIME

# 任务预占保留时长（秒）：桌面端异常退出未上报结算时兜底释放，避免额度被永久占用
TASK_RESERVATION_TTL_SECONDS = 2 * 3600
# 支持的条目类型
VALID_ITEM_TYPES = {"mcp", "skill"}
# 状态常量
STATUS_PENDING = "pending"
STATUS_ACTIVE = "active"
STATUS_REJECTED = "rejected"
STATUS_EXPIRED = "expired"
STATUS_EXHAUSTED = "exhausted"
STATUS_CANCELLED = "cancelled"
# 流水状态常量
USAGE_RESERVED = "reserved"
USAGE_COMMITTED = "committed"
USAGE_RELEASED = "released"


def _now() -> datetime:
    """统一取 UTC 当前时间。"""
    # 服务端时间基准
    return datetime.now(timezone.utc)


def _aware(dt: datetime | None) -> datetime | None:
    """SQLite 读回的 naive datetime 归一化为 UTC aware，避免比较报错。"""
    # 空值直接返回
    if dt is None:
        return None
    # 无时区补 UTC
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def _validate_item_type(item_type: str) -> str:
    """校验条目类型只能是 mcp 或 skill。"""
    # 非法类型拒绝
    if item_type not in VALID_ITEM_TYPES:
        raise AppError("SUBSCRIPTION_ITEM_TYPE_INVALID", "条目类型只能是 mcp 或 skill", 400)
    return item_type


async def _get_market_item(db: AsyncSession, *, tenant_id: str, item_type: str, item_id: str):
    """读取当前租户可见的市场条目（本租户条目或平台租户已上架官方条目）。"""
    # 按类型走对应市场仓储
    if item_type == "mcp":
        # 官方 MCP 允许读取平台已上架条目
        return await mcp_market_repo.get_item(
            db, tenant_id=tenant_id, item_id=item_id, include_platform_approved=True
        )
    # Skill 同样允许读取平台已上架条目
    return await skill_market_repo.get_item(
        db, tenant_id=tenant_id, item_id=item_id, include_platform_approved=True
    )


async def _sweep_stale_reservations(db: AsyncSession, *, now: datetime) -> None:
    """释放超时未结算的预占，防止桌面端异常退出导致额度永久占用。"""
    # 截止时间
    cutoff = now - timedelta(seconds=TASK_RESERVATION_TTL_SECONDS)
    # 查超时仍 reserved 的流水
    stale = await sub_repo.list_stale_reserved_usages(db, cutoff=cutoff)
    # 逐条释放
    for usage in stale:
        # 订阅加锁
        sub = await sub_repo.get_subscription_for_update(db, subscription_id=usage.subscription_id)
        # 只释放仍是 reserved 的
        if sub is not None:
            # 预占计数减一，不小于 0
            sub.reserved_calls = max(0, sub.reserved_calls - 1)
            # 若之前按次订阅已标 exhausted 但实际还有余量，恢复 active
            if (
                sub.status == STATUS_EXHAUSTED
                and sub.subscription_type == POLICY_PER_TASK
                and sub.total_calls is not None
                and sub.used_calls < sub.total_calls
            ):
                # 恢复生效
                sub.status = STATUS_ACTIVE
        # 流水标记为已释放
        usage.status = USAGE_RELEASED
        # 记录结算时间
        usage.settled_at = now
        # 记录更新时间
        usage.updated_at = now
    # 有改动时 flush
    if stale:
        await db.flush()


def _expire_if_needed(sub: MarketSubscription, *, now: datetime) -> bool:
    """按时间订阅到期时把状态改为 expired，返回是否发生了变更。"""
    # 非生效中的按时间订阅不处理
    if sub.status != STATUS_ACTIVE or sub.subscription_type != POLICY_TIME:
        return False
    # 没有到期时间不处理
    expires_at = _aware(sub.expires_at)
    if expires_at is None:
        return False
    # 到期则置 expired
    if expires_at <= now:
        sub.status = STATUS_EXPIRED
        sub.updated_at = now
        return True
    return False


async def _refresh_statuses(db: AsyncSession, subs: list[MarketSubscription], *, now: datetime) -> None:
    """批量刷新到期状态，保证列表与校验看到一致结果。"""
    # 标记是否有改动
    changed = False
    # 逐条检查
    for sub in subs:
        if _expire_if_needed(sub, now=now):
            changed = True
    # 统一 flush
    if changed:
        await db.flush()


def _remaining_calls(sub: MarketSubscription) -> int | None:
    """计算按次订阅剩余可用次数；非按次订阅返回 None。"""
    # 非按次订阅不展示次数
    if sub.subscription_type != POLICY_PER_TASK or sub.total_calls is None:
        return None
    # 生效中才扣掉已用与预占
    if sub.status != STATUS_ACTIVE:
        return 0
    # 剩余 = 总数 - 已用 - 预占
    return max(0, sub.total_calls - sub.used_calls - sub.reserved_calls)


async def request_subscription(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    item_type: str,
    item_id: str,
) -> MarketSubscription:
    """用户申请订阅条目：免费直接生效；按时间/按次生成待审批申请。"""
    # 校验条目类型
    _validate_item_type(item_type)
    # 查询市场条目
    item = await _get_market_item(db, tenant_id=tenant_id, item_type=item_type, item_id=item_id)
    # 不存在或未上架不可订阅
    if item is None:
        raise AppError("MARKET_ITEM_NOT_FOUND", "订阅的条目不存在", 404)
    # 未通过审核的条目不开放订阅
    if item.status != "approved":
        raise AppError("MARKET_ITEM_NOT_APPROVED", "该条目尚未上架，暂不可订阅", 403)
    # 当前时间
    now = _now()
    # 查用户对该条目的历史订阅
    existing = await sub_repo.list_user_item_subscriptions(
        db, tenant_id=tenant_id, user_id=user_id, item_type=item_type, item_id=item_id
    )
    # 先刷新到期状态
    await _refresh_statuses(db, existing, now=now)
    # 是否有待审批申请
    pending = next((sub for sub in existing if sub.status == STATUS_PENDING), None)
    # 已有待审批时阻止重复提交
    if pending is not None:
        raise AppError("SUBSCRIPTION_PENDING_EXISTS", "你已提交该条目的订阅申请，请等待平台管理员审批", 409)
    # 生效中的订阅
    active = next((sub for sub in existing if sub.status == STATUS_ACTIVE), None)
    # 条目当前订阅策略
    policy_type = item.subscription_type or POLICY_FREE
    # 免费订阅：已有生效免费订阅则直接返回，否则创建即生效
    if policy_type == POLICY_FREE:
        # 已有生效免费订阅幂等返回
        if active is not None and active.subscription_type == POLICY_FREE:
            return active
        # 新建生效中的免费订阅
        sub = MarketSubscription(
            tenant_id=tenant_id,
            user_id=user_id,
            item_type=item_type,
            item_id=item_id,
            item_name=item.name,
            item_publisher=item.publisher or "",
            subscription_type=POLICY_FREE,
            duration_days=None,
            total_calls=None,
            reference_price=0.0,
            status=STATUS_ACTIVE,
            reviewed_at=now,
        )
        # 落库
        saved = await sub_repo.create_subscription(db, subscription=sub)
        # 留痕
        await audit_service.record(
            db,
            action="market.subscription.activated_free",
            tenant_id=tenant_id,
            user_id=user_id,
            detail={"subscription_id": saved.id, "item_type": item_type, "item_id": item_id},
        )
        return saved
    # 按时间订阅：已有生效中且未过期则不能重复申请
    if policy_type == POLICY_TIME and active is not None:
        raise AppError("SUBSCRIPTION_ALREADY_ACTIVE", "该条目已有生效中的按时间订阅，到期后可重新申请", 409)
    # 按次订阅：已有生效中且仍有剩余额度则不能重复申请
    if policy_type == POLICY_PER_TASK and active is not None:
        # 计算剩余额度
        remaining = _remaining_calls(active)
        if remaining is not None and remaining > 0:
            raise AppError("SUBSCRIPTION_ALREADY_ACTIVE", "该条目按次订阅仍有剩余次数，用完后再重新申请", 409)
        # 已经没有可用次数则置为 exhausted，允许重新申请
        active.status = STATUS_EXHAUSTED
        active.updated_at = now
        await db.flush()
    # 新建待审批订阅，策略字段从条目快照复制
    pending_sub = MarketSubscription(
        tenant_id=tenant_id,
        user_id=user_id,
        item_type=item_type,
        item_id=item_id,
        item_name=item.name,
        item_publisher=item.publisher or "",
        subscription_type=policy_type,
        duration_days=item.duration_days,
        total_calls=item.total_calls,
        reference_price=float(item.reference_price or 0.0),
        status=STATUS_PENDING,
    )
    # 落库
    saved = await sub_repo.create_subscription(db, subscription=pending_sub)
    # 留痕
    await audit_service.record(
        db,
        action="market.subscription.requested",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "subscription_id": saved.id,
            "item_type": item_type,
            "item_id": item_id,
            "subscription_type": policy_type,
            "total_calls": saved.total_calls,
            "duration_days": saved.duration_days,
        },
    )
    return saved


async def cancel_subscription(
    db: AsyncSession, *, tenant_id: str, user_id: str, subscription_id: str
) -> MarketSubscription:
    """用户取消自己待审批的订阅申请。"""
    # 只能查本人 + 本租户记录
    sub = await sub_repo.get_subscription(
        db, subscription_id=subscription_id, tenant_id=tenant_id, user_id=user_id
    )
    # 不存在
    if sub is None:
        raise AppError("SUBSCRIPTION_NOT_FOUND", "订阅记录不存在", 404)
    # 只有待审批可取消
    if sub.status != STATUS_PENDING:
        raise AppError("SUBSCRIPTION_NOT_CANCELLABLE", "只有待审批的订阅申请可以取消", 409)
    # 标记取消
    sub.status = STATUS_CANCELLED
    sub.updated_at = _now()
    await db.flush()
    return sub


async def review_subscription(
    db: AsyncSession,
    *,
    reviewer_id: str,
    reviewer_tenant_id: str,
    subscription_id: str,
    action: str,
    note: str,
) -> MarketSubscription:
    """平台管理员审批按时间/按次订阅申请。"""
    # 驳回必须填写原因
    if action == "reject" and not note.strip():
        raise AppError("SUBSCRIPTION_REJECT_NOTE_REQUIRED", "驳回必须填写原因", 400)
    # 按 ID 跨租户查申请（平台管理员审批所有客户申请）
    sub = await sub_repo.get_subscription(db, subscription_id=subscription_id)
    # 不存在
    if sub is None:
        raise AppError("SUBSCRIPTION_NOT_FOUND", "订阅申请不存在", 404)
    # 只允许审批待审批状态
    if sub.status != STATUS_PENDING:
        raise AppError("SUBSCRIPTION_NOT_PENDING", "该订阅申请已处理，不能重复审批", 409)
    # 当前时间
    now = _now()
    # 驳回分支
    if action == "reject":
        # 置驳回状态
        sub.status = STATUS_REJECTED
    else:
        # 通过：置生效
        sub.status = STATUS_ACTIVE
        # 按时间订阅计算到期时间
        if sub.subscription_type == POLICY_TIME:
            # 天数快照缺失时兜底 1 天
            days = sub.duration_days or 1
            sub.expires_at = now + timedelta(days=days)
    # 审批信息
    sub.review_note = note.strip()
    sub.reviewed_by = reviewer_id
    sub.reviewed_at = now
    sub.updated_at = now
    await db.flush()
    # 留痕到申请人租户的审计中，detail 记录平台审批人
    await audit_service.record(
        db,
        action="market.subscription.reviewed",
        tenant_id=sub.tenant_id,
        user_id=reviewer_id,
        detail={
            "subscription_id": sub.id,
            "item_type": sub.item_type,
            "item_id": sub.item_id,
            "action": action,
            "note": sub.review_note,
            "reviewer_tenant_id": reviewer_tenant_id,
        },
    )
    # 延迟导入信息中心服务，避免模块循环依赖
    from app.modules.notifications import service as notif_service
    # 给申请人写到账/驳回通知
    if action == "reject":
        await notif_service.create_user_notification(
            db,
            tenant_id=sub.tenant_id,
            user_id=sub.user_id,
            kind="subscription",
            title="订阅申请未通过",
            content=f"你对「{sub.item_name}」的订阅申请未通过" + (f"：{sub.review_note}" if sub.review_note else ""),
        )
    else:
        await notif_service.create_user_notification(
            db,
            tenant_id=sub.tenant_id,
            user_id=sub.user_id,
            kind="subscription",
            title="订阅申请已通过",
            content=f"你对「{sub.item_name}」的订阅申请已通过，现在可以使用该官方条目。",
        )
    return sub


async def list_my_subscriptions(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> list[MarketSubscription]:
    """列出当前用户订阅并刷新到期状态；源头条目已被删除的订阅不在用户列表中展示。"""
    # 查本人订阅
    subs = await sub_repo.list_my_subscriptions(db, tenant_id=tenant_id, user_id=user_id)
    # 按条目类型收集订阅引用的市场条目 ID
    mcp_ids = [sub.item_id for sub in subs if sub.item_type == "mcp"]
    skill_ids = [sub.item_id for sub in subs if sub.item_type == "skill"]
    # 查云端仍存在的官方条目 ID（硬删除后的条目不会再返回）
    existing_mcp_ids = await mcp_market_repo.list_existing_ids(db, item_ids=mcp_ids)
    # Skill 同理
    existing_skill_ids = await skill_market_repo.list_existing_ids(db, item_ids=skill_ids)
    # 只保留源头条目仍存在的订阅，等价于官方条目删除后同步清空所有用户的该条目订阅展示（数据库仍保留取消记录便于审计）
    subs = [
        sub
        for sub in subs
        if (sub.item_type == "mcp" and sub.item_id in existing_mcp_ids)
        or (sub.item_type == "skill" and sub.item_id in existing_skill_ids)
    ]
    # 刷新到期
    await _refresh_statuses(db, subs, now=_now())
    return subs


async def list_pending_subscriptions(db: AsyncSession) -> list[MarketSubscription]:
    """列出全部待审批订阅（平台管理员）。"""
    # 查待审批列表
    return await sub_repo.list_pending_subscriptions(db)


async def check_access(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_type: str, item_id: str
) -> tuple[bool, MarketSubscription | None, str]:
    """检查用户当前对条目是否有可用订阅，返回 (是否可用, 订阅, 不可用原因码)。"""
    # 校验类型
    _validate_item_type(item_type)
    # 当前时间
    now = _now()
    # 清理超时预占
    await _sweep_stale_reservations(db, now=now)
    # 取生效订阅（加锁）
    sub = await sub_repo.get_active_subscription(
        db, tenant_id=tenant_id, user_id=user_id, item_type=item_type, item_id=item_id
    )
    # 没有生效订阅
    if sub is None:
        # 查询是否有待审批申请用于提示
        history = await sub_repo.list_user_item_subscriptions(
            db, tenant_id=tenant_id, user_id=user_id, item_type=item_type, item_id=item_id
        )
        # 待审批提示
        if any(item.status == STATUS_PENDING for item in history):
            return False, None, "SUBSCRIPTION_PENDING"
        # 通用未订阅提示
        return False, None, "SUBSCRIPTION_REQUIRED"
    # 到期校验
    if _expire_if_needed(sub, now=now):
        await db.flush()
        return False, sub, "SUBSCRIPTION_EXPIRED"
    # 按次额度校验
    remaining = _remaining_calls(sub)
    if sub.subscription_type == POLICY_PER_TASK and remaining is not None and remaining <= 0:
        # 已用完则置 exhausted
        if sub.used_calls >= (sub.total_calls or 0) and sub.reserved_calls == 0:
            sub.status = STATUS_EXHAUSTED
            sub.updated_at = now
            await db.flush()
            return False, sub, "SUBSCRIPTION_QUOTA_EXHAUSTED"
        # 仍有其他任务预占占用
        return False, sub, "SUBSCRIPTION_QUOTA_BUSY"
    # 可用
    return True, sub, ""


async def reserve_task_usage(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    item_type: str,
    item_id: str,
    task_id: str,
) -> tuple[MarketSubscription, bool]:
    """任务使用条目前预占一次；返回 (订阅, 是否新建预占)。"""
    # 校验类型
    _validate_item_type(item_type)
    # 当前时间
    now = _now()
    # 清理超时预占
    await _sweep_stale_reservations(db, now=now)
    # 生效订阅加锁
    sub = await sub_repo.get_active_subscription(
        db, tenant_id=tenant_id, user_id=user_id, item_type=item_type, item_id=item_id
    )
    # 没有生效订阅按错误码区分待审批/未订阅/到期
    if sub is None:
        history = await sub_repo.list_user_item_subscriptions(
            db, tenant_id=tenant_id, user_id=user_id, item_type=item_type, item_id=item_id
        )
        # 有待审批
        if any(item.status == STATUS_PENDING for item in history):
            raise AppError("SUBSCRIPTION_PENDING", "该条目的订阅申请正在等待平台管理员审批", 403)
        # 有已到期
        if any(item.status == STATUS_EXPIRED for item in history):
            raise AppError("SUBSCRIPTION_EXPIRED", "该条目的按时间订阅已到期，请重新申请订阅", 403)
        # 有已用完
        if any(item.status == STATUS_EXHAUSTED for item in history):
            raise AppError("SUBSCRIPTION_QUOTA_EXHAUSTED", "该条目的按次订阅次数已用完，请重新申请订阅", 403)
        # 未订阅
        raise AppError("SUBSCRIPTION_REQUIRED", "尚未订阅该条目，请先在市场中申请订阅", 403)
    # 到期检查
    if _expire_if_needed(sub, now=now):
        # flush 过期状态
        await db.flush()
        raise AppError("SUBSCRIPTION_EXPIRED", "该条目的按时间订阅已到期，请重新申请订阅", 403)
    # 按次额度检查
    if sub.subscription_type == POLICY_PER_TASK:
        # 剩余额度
        remaining = _remaining_calls(sub)
        # 没有剩余额度
        if remaining is not None and remaining <= 0:
            # 全部已用完则标记 exhausted
            if sub.used_calls >= (sub.total_calls or 0) and sub.reserved_calls == 0:
                sub.status = STATUS_EXHAUSTED
                sub.updated_at = now
                await db.flush()
                raise AppError("SUBSCRIPTION_QUOTA_EXHAUSTED", "该条目的按次订阅次数已用完，请重新申请订阅", 403)
            # 额度正被其他任务预占
            raise AppError("SUBSCRIPTION_QUOTA_BUSY", "该条目按次额度正被其他任务占用，请稍后再试", 409)
    # 查同任务同订阅是否已有流水
    existing = await sub_repo.get_usage_for_task_item(db, subscription_id=sub.id, task_id=task_id)
    # 已预占则幂等返回
    if existing is not None and existing.status == USAGE_RESERVED:
        return sub, False
    # 已扣次则幂等返回
    if existing is not None and existing.status == USAGE_COMMITTED:
        return sub, False
    # 已有释放记录则复用它重新预占
    if existing is not None:
        # 重新置为预占
        existing.status = USAGE_RESERVED
        existing.settled_at = None
        existing.updated_at = now
    else:
        # 新建任务预占流水
        usage = MarketSubscriptionUsage(
            subscription_id=sub.id,
            tenant_id=tenant_id,
            user_id=user_id,
            item_type=item_type,
            item_id=item_id,
            task_id=task_id,
            status=USAGE_RESERVED,
        )
        # 落库
        await sub_repo.create_usage(db, usage=usage)
    # 预占计数加一（免费/按时间也记录，便于任务流水审计）
    sub.reserved_calls += 1
    # 按次订阅若因此无剩余额度，不立刻标 exhausted，等任务成功提交后再判断
    sub.updated_at = now
    await db.flush()
    return sub, True


async def release_item_usage(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_type: str, item_id: str, task_id: str
) -> bool:
    """单条目调用失败时释放预占；若同任务已成功使用过该条目则保留。返回是否释放。"""
    # 校验类型
    _validate_item_type(item_type)
    # 查最近流水
    usage = await sub_repo.get_task_item_usage(
        db, tenant_id=tenant_id, user_id=user_id, task_id=task_id, item_type=item_type, item_id=item_id
    )
    # 没有流水或不是预占状态则不处理
    if usage is None or usage.status != USAGE_RESERVED:
        return False
    # 当前时间
    now = _now()
    # 订阅加锁
    sub = await sub_repo.get_subscription_for_update(db, subscription_id=usage.subscription_id)
    # 预占计数减一
    if sub is not None:
        sub.reserved_calls = max(0, sub.reserved_calls - 1)
        sub.updated_at = now
    # 流水置释放
    usage.status = USAGE_RELEASED
    usage.settled_at = now
    usage.updated_at = now
    await db.flush()
    return True


async def settle_task_usage(
    db: AsyncSession, *, tenant_id: str, user_id: str, task_id: str, success: bool
) -> tuple[int, int]:
    """任务收尾结算：成功提交扣次，失败/取消释放；返回 (提交数, 释放数)。"""
    # 当前时间
    now = _now()
    # 清理超时预占
    await _sweep_stale_reservations(db, now=now)
    # 查该任务所有仍预占的流水
    usages = await sub_repo.list_reserved_usages_for_task(
        db, tenant_id=tenant_id, user_id=user_id, task_id=task_id
    )
    # 统计
    committed = 0
    released = 0
    # 逐条结算
    for usage in usages:
        # 订阅加锁
        sub = await sub_repo.get_subscription_for_update(db, subscription_id=usage.subscription_id)
        # 订阅已不存在则直接释放流水
        if sub is None:
            usage.status = USAGE_RELEASED
            usage.settled_at = now
            usage.updated_at = now
            released += 1
            continue
        # 预占计数先减一
        sub.reserved_calls = max(0, sub.reserved_calls - 1)
        # 任务成功则提交扣次
        if success:
            usage.status = USAGE_COMMITTED
            usage.settled_at = now
            usage.updated_at = now
            sub.used_calls += 1
            committed += 1
            # 按次订阅扣满后置 exhausted
            if (
                sub.subscription_type == POLICY_PER_TASK
                and sub.total_calls is not None
                and sub.used_calls >= sub.total_calls
            ):
                sub.status = STATUS_EXHAUSTED
        else:
            # 任务失败/取消则释放
            usage.status = USAGE_RELEASED
            usage.settled_at = now
            usage.updated_at = now
            released += 1
        # 更新订阅时间
        sub.updated_at = now
    # 统一 flush
    if usages:
        await db.flush()
    return committed, released


async def purge_subscriptions_for_deleted_item(
    db: AsyncSession, *, item_type: str, item_id: str
) -> int:
    """官方条目被彻底删除时，跨租户清空该条目的全部订阅记录与计次流水，返回删除的订阅数量。"""
    # 校验条目类型
    _validate_item_type(item_type)
    # 先删除该条目全部计次流水（避免残留孤儿台账）
    await sub_repo.delete_usages_for_item(db, item_type=item_type, item_id=item_id)
    # 再删除该条目全部订阅记录（含 active / pending / cancelled 等全部状态）
    removed = await sub_repo.delete_subscriptions_for_item(db, item_type=item_type, item_id=item_id)
    # flush 保证事务内后续查询看到删除结果
    await db.flush()
    # 返回被删除的订阅数量
    return removed