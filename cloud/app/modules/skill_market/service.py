"""skill_market 业务规则：官方 Skill 上传、社区发布与管理员审核闭环。"""

from datetime import datetime, timezone
from io import BytesIO
from pathlib import PurePosixPath
from zipfile import BadZipFile, ZipFile

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.official_agents import repository as official_agent_repo
from app.modules.skill_market import repository as skill_market_repo
from app.modules.skill_market.models import SkillMarketItem
from app.modules.skill_market.schemas import SkillMarketDeleteResult
from app.modules.subscriptions import service as subscription_service
from app.modules.subscriptions.policy import normalize_policy

# 官方 Skill ZIP 包大小上限 20MB，避免单条市场记录过大
MAX_SKILL_PACKAGE_BYTES = 20 * 1024 * 1024
# ZIP 内文件数上限
MAX_SKILL_ZIP_FILES = 1000
# ZIP 解压后总大小上限 100MB
MAX_SKILL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024


def _validate_skill_zip(data: bytes) -> None:
    """校验上传的 ZIP 是合法 Skill 包：无路径穿越、大小受限、必须含 SKILL.md。"""
    # 空包拒绝
    if not data:
        raise AppError("SKILL_PACKAGE_EMPTY", "上传的 Skill 压缩包为空", 400)
    # 大小上限
    if len(data) > MAX_SKILL_PACKAGE_BYTES:
        raise AppError(
            "SKILL_PACKAGE_TOO_LARGE",
            f"Skill 压缩包不能超过 {MAX_SKILL_PACKAGE_BYTES // (1024 * 1024)}MB",
            400,
        )
    # 尝试按 ZIP 打开
    try:
        with ZipFile(BytesIO(data)) as archive:
            names = archive.namelist()
            # 条目数量限制
            if len(names) > MAX_SKILL_ZIP_FILES:
                raise AppError("SKILL_PACKAGE_TOO_MANY_FILES", "Skill 压缩包文件数量超过上限", 400)
            # 逐项检查路径安全与解压大小
            has_skill_md = False
            total_uncompressed = 0
            for info in archive.infolist():
                name = info.filename.replace("\\", "/")
                # 拒绝绝对路径、盘符与路径穿越
                parts = PurePosixPath(name).parts
                if name.startswith("/") or ".." in parts or (parts and ":" in parts[0]):
                    raise AppError("SKILL_PACKAGE_PATH_TRAVERSAL", "Skill 压缩包包含非法路径", 400)
                # 累计解压大小，防止 ZIP 炸弹
                total_uncompressed += info.file_size
                if total_uncompressed > MAX_SKILL_UNCOMPRESSED_BYTES:
                    raise AppError("SKILL_PACKAGE_TOO_LARGE", "Skill 压缩包解压后体积超过上限", 400)
                # 记录是否包含 SKILL.md
                if not info.is_dir() and name.rstrip("/").split("/")[-1] == "SKILL.md":
                    has_skill_md = True
            # 必须包含 SKILL.md
            if not has_skill_md:
                raise AppError("SKILL_MD_REQUIRED", "Skill 压缩包内未找到 SKILL.md", 400)
    except BadZipFile as exc:
        # 非法 ZIP 直接给可读错误
        raise AppError("SKILL_PACKAGE_INVALID", "上传文件不是有效的 ZIP 压缩包", 400) from exc


async def list_items(
    db: AsyncSession, *, tenant_id: str, viewer_id: str, is_admin: bool
) -> list[SkillMarketItem]:
    """列出市场条目：管理员看全部，普通账号看已上架 + 本人发布。"""
    # 管理员全量
    if is_admin:
        # 全量列表
        return await skill_market_repo.list_items(db, tenant_id=tenant_id)
    # 普通账号按可见规则过滤
    return await skill_market_repo.list_visible_items(db, tenant_id=tenant_id, viewer_id=viewer_id)


async def create_item(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    name: str,
    description: str,
    version: str,
    publisher: str,
    file_name: str,
    data: bytes,
    status: str = "approved",
    subscription_type: str = "free",
    duration_days: int | None = None,
    total_calls: int | None = None,
    reference_price: float = 0.0,
) -> SkillMarketItem:
    """上传官方 Skill ZIP（管理员，直接上架），校验通过后存库并写审计。"""
    # 名称去空白
    clean_name = name.strip()
    if not clean_name:
        raise AppError("SKILL_MARKET_NAME_REQUIRED", "Skill 名称不能为空", 400)
    # 校验 ZIP 内容
    _validate_skill_zip(data)
    # 校验并归一化订阅策略
    policy = normalize_policy(
        subscription_type=subscription_type,
        duration_days=duration_days,
        total_calls=total_calls,
        reference_price=reference_price,
    )
    # 组装数据库记录
    item = SkillMarketItem(
        tenant_id=tenant_id,
        name=clean_name,
        description=description.strip(),
        version=version.strip() or "1.0.0",
        publisher=publisher.strip(),
        file_name=(file_name or "skill.zip").strip()[:255] or "skill.zip",
        package_size=len(data),
        package_data=data,
        created_by=user_id,
        # 官方上传直接上架
        status=status,
        # 落库订阅策略快照
        subscription_type=policy.subscription_type,
        duration_days=policy.duration_days,
        total_calls=policy.total_calls,
        reference_price=policy.reference_price,
    )
    # 入库
    saved = await skill_market_repo.create_item(db, item=item)
    # 写审计，不记录包内容
    await audit_service.record(
        db,
        action="market.skill.uploaded",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "item_id": saved.id,
            "name": saved.name,
            "version": saved.version,
            "size": saved.package_size,
            "subscription_type": saved.subscription_type,
        },
    )
    return saved


async def publish_item(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    name: str,
    description: str,
    version: str,
    publisher: str,
    file_name: str,
    data: bytes,
) -> SkillMarketItem:
    """普通用户发布 Skill 到社区市场：状态 pending，待管理员审核后上架。"""
    # 名称去空白
    clean_name = name.strip()
    if not clean_name:
        raise AppError("SKILL_MARKET_NAME_REQUIRED", "Skill 名称不能为空", 400)
    # 校验 ZIP 内容（社区发布同样走安全校验）
    _validate_skill_zip(data)
    # 组装记录：pending 待审核
    item = SkillMarketItem(
        tenant_id=tenant_id,
        name=clean_name,
        description=description.strip(),
        version=version.strip() or "1.0.0",
        publisher=publisher.strip(),
        file_name=(file_name or "skill.zip").strip()[:255] or "skill.zip",
        package_size=len(data),
        package_data=data,
        created_by=user_id,
        # 社区发布必须审核
        status="pending",
        # 社区发布固定免费订阅
        subscription_type="free",
        duration_days=None,
        total_calls=None,
        reference_price=0.0,
    )
    # 入库
    saved = await skill_market_repo.create_item(db, item=item)
    # 审计发布行为
    await audit_service.record(
        db,
        action="market.skill.published",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={"item_id": saved.id, "name": saved.name, "version": saved.version, "size": saved.package_size},
    )
    return saved


async def review_item(
    db: AsyncSession,
    *,
    tenant_id: str,
    reviewer_id: str,
    item_id: str,
    action: str,
    note: str,
) -> SkillMarketItem:
    """管理员审核 Skill 条目：approve 上架 / reject 驳回（必须带原因）。"""
    # 驳回必须说明原因
    if action == "reject" and not note.strip():
        # 明确报错
        raise AppError("MARKET_REJECT_NOTE_REQUIRED", "驳回必须填写原因", 400)
    # 按租户 + ID 查条目
    item = await skill_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
    # 不存在
    if item is None:
        # 未找到
        raise AppError("SKILL_MARKET_ITEM_NOT_FOUND", "Skill 条目不存在", 404)
    # 更新状态
    item.status = "approved" if action == "approve" else "rejected"
    # 更新备注
    item.review_note = note.strip()
    # 审核人
    item.reviewed_by = reviewer_id
    # 审核时间
    item.reviewed_at = datetime.now(timezone.utc)
    # 驳回等同下架：清理该条目的订阅与官方智能体引用，保持与删除条目一致的联动清理
    cancelled = 0
    # 受影响的官方智能体 ID 列表
    affected_agents: list[str] = []
    # 仅驳回动作需要连锁清理
    if action == "reject":
        # 清空该条目的订阅与计次流水
        cancelled = await subscription_service.purge_subscriptions_for_deleted_item(
            db, item_type="skill", item_id=item.id
        )
        # 从官方智能体引用中移除该条目
        affected_agents = await official_agent_repo.remove_market_reference(
            db, item_type="skill", item_id=item.id
        )
    # 审计审核动作
    await audit_service.record(
        db,
        action="market.skill.reviewed",
        tenant_id=tenant_id,
        user_id=reviewer_id,
        # 附带连锁清理结果，便于追溯
        detail={
            "item_id": item.id,
            "name": item.name,
            "action": action,
            "note": item.review_note,
            "cancelled_subscriptions": cancelled,
            "cleaned_official_agents": affected_agents,
        },
    )
    return item


async def get_package(
    db: AsyncSession, *, tenant_id: str, item_id: str, viewer_id: str, is_admin: bool
) -> tuple[SkillMarketItem, bytes]:
    """按租户查 Skill 并返回 ZIP 二进制：本租户内容或平台已上架官方内容，仅已上架或本人发布可下载。"""
    # 查询条目：安装下载允许读取平台租户已上架的官方 Skill
    item = await skill_market_repo.get_item(
        db, tenant_id=tenant_id, item_id=item_id, include_platform_approved=True
    )
    if item is None:
        raise AppError("SKILL_MARKET_ITEM_NOT_FOUND", "官方 Skill 条目不存在", 404)
    # 未上架且不是本人（管理员除外）不可下载
    if item.status != "approved" and item.created_by != viewer_id and not is_admin:
        # 拒绝
        raise AppError("SKILL_MARKET_NOT_APPROVED", "该 Skill 尚未通过审核，不可安装", 403)
    # 返回元数据与包内容
    return item, bytes(item.package_data)


async def delete_item(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_id: str
) -> SkillMarketDeleteResult:
    """删除平台官方 Skill 条目，并自动取消该条目所有未结束订阅。"""
    # 按租户 + 条目 ID 查询，越权或不存在都返回空
    item = await skill_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
    # 不存在或不属于当前平台租户
    if item is None:
        # 明确 404
        raise AppError("SKILL_MARKET_ITEM_NOT_FOUND", "官方 Skill 条目不存在或已被删除", 404)
    # 先记录名称，删除后对象属性仍可用于审计
    item_name = item.name
    # 彻底清空该条目下全部订阅记录与计次流水，避免残留孤儿订阅
    cancelled = await subscription_service.purge_subscriptions_for_deleted_item(
        db, item_type="skill", item_id=item.id
    )
    # 先清理引用该 Skill 的官方智能体，避免删除后官方智能体残留失效 ID 导致无法保存
    affected_agents = await official_agent_repo.remove_market_reference(
        db, item_type="skill", item_id=item.id
    )
    # 删除条目本身（含包二进制）
    await skill_market_repo.delete_item(db, item=item)
    # 写审计，记录删除人、影响的订阅数量与官方智能体引用清理结果
    await audit_service.record(
        db,
        action="market.skill.deleted",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "item_id": item_id,
            "name": item_name,
            "cancelled_subscriptions": cancelled,
            "cleaned_official_agents": affected_agents,
        },
    )
    # 返回删除结果
    return SkillMarketDeleteResult(item_id=item_id, name=item_name, cancelled_subscriptions=cancelled)