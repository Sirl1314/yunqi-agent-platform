"""阶段 45：旧 SaaS 平台统一登录内部接口。"""

# 导入常量时间比较避免令牌时序攻击
import secrets

# 导入 Header 读取内部共享令牌
from fastapi import APIRouter, Depends, Header
# 导入 Pydantic 基类与字段约束
from pydantic import BaseModel, Field
# 导入 AsyncSession
from sqlalchemy.ext.asyncio import AsyncSession

# 导入集中配置
from app.core.config import settings
# 导入获取数据库会话依赖
from app.core.deps import get_db
# 导入错误类型
from app.core.errors import AppError
# 导入认证服务
from app.modules.auth import service as auth_service
# 导入平台已有的登录验证码请求与登录模型，保证校验规则单一事实来源
from app.modules.auth.schemas import LoginCodeLoginRequest, LoginCodeRequest

# 内部桥接路由前缀（仅内网服务调用，不暴露给桌面端）
router = APIRouter(prefix="/saas-bridge", tags=["saas_bridge"])


class SaasPlatformLoginRequest(BaseModel):
    """旧 SaaS 转发来的平台账号密码。"""

    # 平台账号（邮箱或手机号）
    account: str = Field(min_length=3, max_length=320)
    # 平台登录密码
    password: str = Field(min_length=1, max_length=200)


def _verify_bridge_request(token: str | None) -> None:
    """校验桥接开关与内部共享令牌，失败直接抛业务异常。"""
    # 桥接关闭时拒绝，避免未启用环境被当作登录代理
    if not settings.saas_bridge_enabled:
        raise AppError("SAAS_BRIDGE_DISABLED", "旧 SaaS 身份桥接未启用", 503)
    # 读取配置的共享令牌
    expected = (settings.saas_bridge_provisioning_token or "").strip()
    # 未配置令牌或请求未带令牌都拒绝
    if not expected or not token:
        raise AppError("FORBIDDEN", "内部接入令牌无效", 403)
    # 常量时间比较，防止时序侧信道
    if not secrets.compare_digest(token, expected):
        raise AppError("FORBIDDEN", "内部接入令牌无效", 403)


@router.post("/platform-login")
async def platform_login(
    payload: SaasPlatformLoginRequest,
    x_saas_provisioning_token: str | None = Header(default=None, alias="X-Saas-Provisioning-Token"),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """校验云栖平台账号密码并返回旧 SaaS 影子身份快照，供旧 SaaS 签发本地会话。"""
    # 先校验内部接入令牌
    _verify_bridge_request(x_saas_provisioning_token)
    # 复用平台登录校验与身份映射
    return await auth_service.authenticate_for_saas(db, payload.account, payload.password)


@router.post("/platform-login/code/request")
async def platform_login_code_request(
    payload: LoginCodeRequest,
    x_saas_provisioning_token: str | None = Header(default=None, alias="X-Saas-Provisioning-Token"),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """旧 SaaS Web 申请 QQ 邮箱登录验证码，复用平台发信与冷却防刷规则。"""
    # 先校验内部接入令牌
    _verify_bridge_request(x_saas_provisioning_token)
    # 复用平台登录验证码发送逻辑，统一文案与邮件模板
    return await auth_service.request_login_code(db, payload.email)


@router.post("/platform-login/code/login")
async def platform_login_code_login(
    payload: LoginCodeLoginRequest,
    x_saas_provisioning_token: str | None = Header(default=None, alias="X-Saas-Provisioning-Token"),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """旧 SaaS Web 凭邮箱验证码登录，返回旧 SaaS 影子身份快照。"""
    # 先校验内部接入令牌
    _verify_bridge_request(x_saas_provisioning_token)
    # 复用平台验证码校验并返回统一身份映射
    return await auth_service.authenticate_for_saas_with_code(db, payload.email, payload.code)