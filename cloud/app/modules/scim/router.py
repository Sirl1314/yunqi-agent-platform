"""阶段 20E：SCIM v2 路由（企业目录同步，Bearer SCIM Token 鉴权）。"""

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db
from app.modules.scim import service

router = APIRouter(prefix="/scim/v2", tags=["scim"])


async def _require_scim(authorization: str | None = Header(default=None)) -> None:
    """校验 SCIM Bearer Token：与用户访问令牌完全隔离，配置缺失直接 404。"""
    # 读取配置（service 内延迟导入，避免循环依赖）
    token = service.settings_scim_token()
    # 未配置令牌视为端点不存在
    if not token:
        # 返回 404
        raise HTTPException(status_code=404, detail="Not Found")
    # 未带 Bearer 或令牌不匹配
    if not authorization or not authorization.startswith("Bearer "):
        # 401
        raise HTTPException(status_code=401, detail="Unauthorized")
    # 比较令牌（常量时间比较避免时序侧信道）
    import hmac

    # 常量时间比较
    if not hmac.compare_digest(authorization.removeprefix("Bearer ").strip(), token):
        # 401
        raise HTTPException(status_code=401, detail="Unauthorized")


@router.get("/Users")
async def list_users(
    request: Request,
    filter: str | None = None,
    startIndex: int = 1,
    count: int = 100,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """列出同步租户用户，支持 externalId/userName 简式过滤。"""
    # 鉴权
    await _require_scim(authorization)
    # 调用服务
    return await service.list_users(db, filter, startIndex, count)


@router.get("/Users/{user_id}")
async def get_user(
    user_id: str,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """单查 SCIM 用户。"""
    # 鉴权
    await _require_scim(authorization)
    # 调用服务
    return await service.get_user(db, user_id)


@router.post("/Users", status_code=201)
async def create_user(
    request: Request,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """SCIM 建号（externalId 幂等）。"""
    # 鉴权
    await _require_scim(authorization)
    # 解析请求体
    payload = await request.json()
    # 调用服务
    return await service.create_user(db, payload)


@router.put("/Users/{user_id}")
async def replace_user(
    user_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """SCIM 全量替换用户属性。"""
    # 鉴权
    await _require_scim(authorization)
    # 解析请求体
    payload = await request.json()
    # 调用服务
    return await service.replace_user(db, user_id, payload)


@router.patch("/Users/{user_id}")
async def patch_user(
    user_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """SCIM PATCH（JSON Patch 子集：active/displayName）。"""
    # 鉴权
    await _require_scim(authorization)
    # 解析请求体
    payload = await request.json()
    # 提取操作列表
    operations = payload.get("Operations", []) if isinstance(payload, dict) else []
    # 调用服务
    return await service.patch_user(db, user_id, operations)


@router.delete("/Users/{user_id}", status_code=204)
async def delete_user(
    user_id: str,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
):
    """SCIM 删除（停用保留数据）。"""
    # 鉴权
    await _require_scim(authorization)
    # 调用服务
    await service.deactivate_user(db, user_id)
