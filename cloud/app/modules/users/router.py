from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db
from app.modules.users import service as users_service
from app.modules.users.schemas import UpdateProfileRequest, UserProfile

router = APIRouter(prefix="/users", tags=["users"])


@router.get("/me", response_model=UserProfile)
async def get_me(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> UserProfile:
    """取当前用户资料，从 token 解析用户与租户。"""
    # 用 token 里的 sub（用户 ID）和 tenant_id 查询，杜绝跨租户越权
    return await users_service.get_me(
        db, user_id=claims["sub"], tenant_id=claims.get("tenant_id")
    )


@router.patch("/me", response_model=UserProfile)
async def update_me(
    payload: UpdateProfileRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> UserProfile:
    """更新当前用户显示名。"""
    # 只允许改自己的资料，范围限定在当前 token 对应的租户内
    return await users_service.update_me(
        db,
        user_id=claims["sub"],
        tenant_id=claims.get("tenant_id"),
        payload=payload,
    )


@router.get("/ping")
async def ping() -> dict:
    return {"module": "users", "status": "ok"}
