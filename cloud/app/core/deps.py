from collections.abc import AsyncGenerator, Callable

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import tenant_id_var, user_id_var
from app.core.security import decode_token
from app.db.session import async_session_factory
from app.modules.auth import repository as auth_repo
from app.modules.tenants import repository as tenants_repo


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    # 打开一次请求级数据库会话
    async with async_session_factory() as session:
        try:
            # 把会话交给路由和服务使用
            yield session
            # 请求成功后统一提交事务，确保刷新令牌等写入真正落库
            await session.commit()
        except Exception:
            # 请求出错时回滚，避免留下半截数据
            await session.rollback()
            # 继续向上抛出，交给全局异常处理
            raise


def get_current_claims(authorization: str | None = Header(default=None)) -> dict:
    """阶段 2 完善：校验 Bearer Token、解析 tenant_id / user_id / role。"""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="未登录")
    token = authorization.removeprefix("Bearer ").strip()
    try:
        return decode_token(token)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=401, detail="Token 无效或过期") from exc


def require_permission(permission: str) -> Callable:
    """依赖工厂：校验当前用户是否拥有指定权限点，通过则返回 claims。

    用法：`@router.get("/x", dependencies=[Depends(require_permission(Permissions.X))])`
    或注入 `claims: dict = Depends(require_permission(Permissions.X))`。
    """

    async def _dependency(
        authorization: str | None = Header(default=None),
        db: AsyncSession = Depends(get_db),
        request: Request = None,  # type: ignore[assignment]
    ) -> dict:
        # 先解析并校验 token，未登录或失效抛 401
        claims = get_current_claims(authorization)
        # 从 claims 拿用户与租户，查该租户内用户角色授予的权限点集合
        user_id = claims["sub"]
        tenant_id = claims.get("tenant_id")
        # 阶段 70：把当前用户/租户写入 request.state（访问日志读取）与日志上下文（业务日志自动携带）
        # 说明：白盒单测直接调用依赖函数时不会传 request，这里判空兼容
        if request is not None:
            request.state.user_id = user_id
            request.state.tenant_id = str(tenant_id or "")
        # 日志上下文变量：同一请求内的业务日志自动携带用户与租户
        user_id_var.set(str(user_id))
        tenant_id_var.set(str(tenant_id or ""))
        # 阶段 21G：激活租户已停用则全部受保护接口统一拒绝（租户级开关）
        tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
        if tenant is None or tenant.status == "suspended":
            raise HTTPException(status_code=403, detail="所在租户已停用，请联系管理员")
        permissions = await auth_repo.get_user_permissions(
            db, user_id=user_id, tenant_id=tenant_id
        )
        # 没有目标权限点就拒绝
        if permission not in permissions:
            raise HTTPException(status_code=403, detail="无权限执行此操作")
        return claims

    return _dependency