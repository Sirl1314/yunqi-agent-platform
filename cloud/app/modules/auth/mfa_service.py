"""阶段 20E：MFA TOTP 服务（RFC 6238 标准实现，基于 pyotp）。

- 绑定流程：登录态 begin 生成密钥（密文入库）→ 用户扫码后 confirm 校验一次通过即启用；
- 登录流程：密码通过且已启用 MFA 时，签发短期挑战令牌，客户端凭令牌 + TOTP 完成登录；
- 密钥使用 Fernet 加密存储，审计绑定/解绑/验证失败。
"""

from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
import pyotp

from app.core.config import settings
from app.core.crypto import decrypt_secret, encrypt_secret
from app.core.errors import AppError
from app.core.security import decode_token


def generate_totp_secret() -> str:
    """生成随机 base32 TOTP 密钥。"""
    # pyotp 标准随机密钥
    return pyotp.random_base32()


def build_otpauth_uri(secret: str, account: str) -> str:
    """生成 otpauth:// 协议 URI，供前端生成二维码与用户手工输入。"""
    # 构造 TOTP 对象并按签发者/账号生成 URI
    return pyotp.TOTP(secret).provisioning_uri(name=account, issuer_name=settings.mfa_issuer)


def verify_totp(secret: str, code: str) -> bool:
    """校验一次性验证码，±1 时间窗容错，防止客户端与服务器时间轻微偏移。"""
    # 校验并返回是否通过
    return pyotp.TOTP(secret).verify(code, valid_window=1)


def create_mfa_challenge_token(user_id: str) -> tuple[str, int]:
    """签发短期 MFA 挑战令牌：只用于换取访问令牌，不能当作访问令牌。"""
    # 过期时间
    expire = datetime.now(timezone.utc) + timedelta(minutes=settings.mfa_challenge_expire_minutes)
    # 挑战令牌声明
    payload: dict[str, Any] = {
        "sub": user_id,
        "type": "mfa_challenge",
        "exp": expire,
    }
    # 签发
    token = jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)
    # 返回令牌与有效期秒数
    return token, settings.mfa_challenge_expire_minutes * 60


def decode_mfa_challenge(token: str) -> str:
    """校验挑战令牌类型与有效期，返回用户 ID；非法令牌统一抛可读错误。"""
    # 解码失败或类型不符直接拒绝
    try:
        # 解码声明
        payload = decode_token(token)
        # 类型必须是 mfa_challenge
        if payload.get("type") != "mfa_challenge":
            # 类型不符
            raise AppError("INVALID_MFA_TOKEN", "验证会话无效，请重新登录", 401)
        # 取出用户 ID
        user_id = str(payload.get("sub", ""))
        # 空用户拒绝
        if not user_id:
            # 缺少主体
            raise AppError("INVALID_MFA_TOKEN", "验证会话无效，请重新登录", 401)
        # 返回用户 ID
        return user_id
    except AppError:
        # 继续向上抛
        raise
    except Exception:
        # 签名或过期错误统一提示
        raise AppError("INVALID_MFA_TOKEN", "验证会话无效或已过期，请重新登录", 401) from None


def store_mfa_secret(user) -> str:
    """生成新密钥并密文写入用户记录（不落明文），返回明文供本次绑定使用。"""
    # 生成随机密钥
    secret = generate_totp_secret()
    # 加密存储
    user.mfa_secret_encrypted = encrypt_secret(secret)
    # 尚未启用，绑定成功后才置位
    user.mfa_enabled = False
    # 返回明文
    return secret


def load_mfa_secret(user) -> str:
    """读取用户 MFA 密钥明文；未绑定或密文损坏抛可读错误。"""
    # 未绑定密钥
    if not user.mfa_secret_encrypted:
        # 明确报错
        raise AppError("MFA_NOT_SETUP", "尚未绑定 MFA", 400)
    # 解密
    try:
        # 返回明文密钥
        return decrypt_secret(user.mfa_secret_encrypted)
    except Exception:
        # 密文损坏统一提示重新绑定
        raise AppError("MFA_SECRET_INVALID", "MFA 密钥损坏，请重新绑定", 400) from None
