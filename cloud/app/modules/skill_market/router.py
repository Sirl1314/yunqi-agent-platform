"""skill_market 路由：市场浏览、官方上传、社区发布、审核闭环与安装包下载。"""

from typing import Any

from fastapi import APIRouter, Depends, File, Form, UploadFile
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, Permissions
from app.modules.auth import repository as auth_repo
from app.modules.skill_market import service as skill_market_service
from app.modules.skill_market.models import SkillMarketItem
from app.modules.skill_market.schemas import (
    SkillMarketDeleteResult,
    SkillMarketItemView,
    SkillReviewRequest,
)

router = APIRouter(prefix="/market/skills", tags=["skill_market"])


def _tenant_id(claims: dict[str, Any]) -> str:
    """从 claims 取租户 ID，缺失直接拒绝。"""
    # 市场条目按租户隔离
    tenant_id = claims.get("tenant_id")
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    return str(tenant_id)


async def _build_views(db: AsyncSession, items: list[SkillMarketItem]) -> list[SkillMarketItemView]:
    """阶段 21G：批量组装视图并补上传者署名（开发者账号名），避免 N+1。"""
    # 收集全部上传者 ID
    creator_ids = {item.created_by for item in items}
    # 批量查用户
    users_by_id = {user.id: user for user in await auth_repo.list_users_by_ids(db, creator_ids)}
    # 逐条组装
    views: list[SkillMarketItemView] = []
    for item in items:
        view = SkillMarketItemView.model_validate(item)
        uploader = users_by_id.get(item.created_by)
        if uploader is not None:
            view.uploader_name = uploader.name
            view.uploader_account = uploader.email or uploader.phone or ""
        views.append(view)
    return views


@router.get("/ping")
async def ping() -> dict:
    return {"module": "skill_market", "status": "ok"}


@router.get("/items", response_model=list[SkillMarketItemView])
async def list_items(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> list[SkillMarketItemView]:
    """列出市场条目：管理员看全部，普通账号看已上架 + 本人发布。"""
    # 按角色判断管理员
    is_admin = claims.get("role") == ROLE_ADMIN
    # 按租户 + 可见规则过滤
    items = await skill_market_service.list_items(
        db, tenant_id=_tenant_id(claims), viewer_id=str(claims["sub"]), is_admin=is_admin
    )
    # 批量补上传者署名后返回
    return await _build_views(db, items)


@router.post("/items", response_model=SkillMarketItemView, status_code=201)
async def upload_item(
    name: str = Form(...),
    description: str = Form(default=""),
    version: str = Form(default="1.0.0"),
    publisher: str = Form(default=""),
    subscription_type: str = Form(default="free"),
    duration_days: int | None = Form(default=None),
    total_calls: int | None = Form(default=None),
    reference_price: float = Form(default=0.0),
    file: UploadFile = File(...),
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> SkillMarketItemView:
    """平台管理员/开发者上传官方 Skill ZIP（校验 platform.market.upload），直接上架并全平台可见。"""
    # 多读 1 字节用于触发服务层大小上限校验
    data = await file.read(skill_market_service.MAX_SKILL_PACKAGE_BYTES + 1)
    item = await skill_market_service.create_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        name=name,
        description=description,
        version=version,
        publisher=publisher,
        file_name=file.filename or "skill.zip",
        data=data,
        subscription_type=subscription_type,
        duration_days=duration_days,
        total_calls=total_calls,
        reference_price=reference_price,
    )
    # 补上传者署名
    return (await _build_views(db, [item]))[0]


@router.post("/items/publish", response_model=SkillMarketItemView, status_code=201)
async def publish_item(
    name: str = Form(...),
    description: str = Form(default=""),
    version: str = Form(default="1.0.0"),
    publisher: str = Form(default=""),
    file: UploadFile = File(...),
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> SkillMarketItemView:
    """普通用户发布 Skill：登录即可提交，状态 pending 待管理员审核。"""
    # 多读 1 字节用于触发服务层大小上限校验
    data = await file.read(skill_market_service.MAX_SKILL_PACKAGE_BYTES + 1)
    # 社区发布走审核流程
    item = await skill_market_service.publish_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        name=name,
        description=description,
        version=version,
        publisher=publisher,
        file_name=file.filename or "skill.zip",
        data=data,
    )
    # 补上传者署名
    return (await _build_views(db, [item]))[0]


@router.post("/items/{item_id}/review", response_model=SkillMarketItemView)
async def review_item(
    item_id: str,
    payload: SkillReviewRequest,
    claims: dict = Depends(require_permission(Permissions.SKILL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> SkillMarketItemView:
    """管理员审核社区发布：approve 上架 / reject 驳回（必须带原因）。"""
    # 调用审核服务
    item = await skill_market_service.review_item(
        db,
        tenant_id=_tenant_id(claims),
        reviewer_id=str(claims["sub"]),
        item_id=item_id,
        action=payload.action,
        note=payload.note,
    )
    # 补上传者署名
    return (await _build_views(db, [item]))[0]


@router.get("/items/{item_id}/package")
async def download_package(
    item_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """下载 Skill ZIP 安装包：仅已上架或本人发布可下载。"""
    # 按角色判断管理员
    is_admin = claims.get("role") == ROLE_ADMIN
    # 按租户查询并取二进制（带可见性校验）
    item, data = await skill_market_service.get_package(
        db,
        tenant_id=_tenant_id(claims),
        item_id=item_id,
        viewer_id=str(claims["sub"]),
        is_admin=is_admin,
    )
    # 用 ASCII 文件名回传，避免响应头中文编码问题
    headers = {"Content-Disposition": f'attachment; filename="skill-{item.id}.zip"'}
    return Response(content=data, media_type="application/zip", headers=headers)


@router.delete("/items/{item_id}", response_model=SkillMarketDeleteResult)
async def delete_item(
    item_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> SkillMarketDeleteResult:
    """平台管理员/开发者删除官方 Skill 条目，并自动取消该条目所有未结束订阅。"""
    # 复用官方内容管理权限，客户租户管理员无法调用
    return await skill_market_service.delete_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        item_id=item_id,
    )