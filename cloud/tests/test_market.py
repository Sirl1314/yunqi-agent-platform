"""官方市场管理员上传与管理接口测试：MCP / Skill 落库、权限与租户隔离。"""

import io
import zipfile

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, Permissions
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import RegisterRequest
from app.modules.mcp_market import service as mcp_service
from app.modules.mcp_market.schemas import McpMarketItemCreate
from app.modules.skill_market import service as skill_service
from app.modules.users import service as users_service


def _make_skill_zip(entries: dict[str, str]) -> bytes:
    """把相对路径 -> 文本内容打成 ZIP 字节。"""
    # 内存缓冲
    buffer = io.BytesIO()
    # 写入 ZIP
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    # 返回二进制
    return buffer.getvalue()


async def _register_admin(db: AsyncSession, account: str, tenant_name: str):
    """注册一个租户管理员并返回登录/注册响应。"""
    # 走真实注册流程，自动创建管理员角色与权限
    return await auth_service.register(
        db,
        RegisterRequest(tenant_name=tenant_name, account=account, password="pass123456", name="管理员"),
    )


async def test_register_returns_admin_role_and_permissions(db_session: AsyncSession) -> None:
    """登录/注册响应带管理员角色和 6 个权限点，个人资料接口保持同源。"""
    # 注册管理员
    resp = await _register_admin(db_session, "13900001111", "云栖测试公司")
    # 角色为管理员
    assert resp.role == ROLE_ADMIN
    # 包含官方市场管理权限
    assert Permissions.MCP_MANAGE in resp.permissions
    assert Permissions.SKILL_MANAGE in resp.permissions
    # 个人资料同样返回角色权限
    profile = await users_service.get_me(db_session, resp.user_id, resp.tenant_id)
    assert profile.role == ROLE_ADMIN
    assert profile.permissions == resp.permissions


async def test_admin_uploads_mcp_and_tenant_lists_it(db_session: AsyncSession) -> None:
    """管理员上传官方 MCP 后同租户列表可见，其他租户不可见。"""
    # 注册租户 A 与租户 B 管理员
    admin_a = await _register_admin(db_session, "13900002222", "A 公司")
    admin_b = await _register_admin(db_session, "13900003333", "B 公司")
    # 上传远程 MCP
    item = await mcp_service.create_item(
        db_session,
        tenant_id=admin_a.tenant_id,
        user_id=admin_a.user_id,
        payload=McpMarketItemCreate(
            name="crm-remote",
            description="客户关系管理 MCP",
            version="1.0.0",
            publisher="信息部",
            transport="streamable-http",
            url="https://crm.example.com/mcp",
            header_keys=["Authorization"],
            tools=["crm.search"],
        ),
    )
    # 字段正确落库
    assert item.name == "crm-remote"
    assert item.header_keys_json == ["Authorization"]
    # 同租户可列出（管理员看全部）
    items_a = await mcp_service.list_items(
        db_session, tenant_id=admin_a.tenant_id, viewer_id=admin_a.user_id, is_admin=True
    )
    assert [entry.id for entry in items_a] == [item.id]
    # 其他租户看不到
    items_b = await mcp_service.list_items(
        db_session, tenant_id=admin_b.tenant_id, viewer_id=admin_b.user_id, is_admin=True
    )
    assert items_b == []


async def test_admin_upload_mcp_validates_transport(db_session: AsyncSession) -> None:
    """stdio 缺命令、远程缺 https 地址时拒绝上传。"""
    admin = await _register_admin(db_session, "13900004444", "校验公司")
    with pytest.raises(AppError) as stdio_err:
        await mcp_service.create_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=admin.user_id,
            payload=McpMarketItemCreate(name="bad-stdio", transport="stdio"),
        )
    assert stdio_err.value.code == "MCP_MARKET_COMMAND_REQUIRED"
    with pytest.raises(AppError) as url_err:
        await mcp_service.create_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=admin.user_id,
            payload=McpMarketItemCreate(name="bad-url", transport="sse", url="ftp://bad"),
        )
    assert url_err.value.code == "MCP_MARKET_URL_INVALID"


async def test_admin_uploads_skill_and_downloads_package(db_session: AsyncSession) -> None:
    """管理员上传合法 ZIP 后可列出并下载原包，跨租户下载返回 404。"""
    admin_a = await _register_admin(db_session, "13900005555", "技能 A 公司")
    admin_b = await _register_admin(db_session, "13900006666", "技能 B 公司")
    # 构造含 SKILL.md 的合法 ZIP
    data = _make_skill_zip(
        {
            "loan-helper/SKILL.md": "---\nname: loan-helper\ndescription: 按揭计算\nauthor: 信息部\n---\n\n# 按揭计算\n",
            "loan-helper/scripts/calc.py": "print(1)\n",
        }
    )
    # 上传
    item = await skill_service.create_item(
        db_session,
        tenant_id=admin_a.tenant_id,
        user_id=admin_a.user_id,
        name="loan-helper",
        description="按揭计算 Skill",
        version="1.2.0",
        publisher="信息部",
        file_name="loan-helper.zip",
        data=data,
    )
    assert item.package_size == len(data)
    # 列表可见（管理员看全部）
    items = await skill_service.list_items(
        db_session, tenant_id=admin_a.tenant_id, viewer_id=admin_a.user_id, is_admin=True
    )
    assert [entry.id for entry in items] == [item.id]
    # 同租户下载拿到原始二进制
    downloaded_item, downloaded = await skill_service.get_package(
        db_session,
        tenant_id=admin_a.tenant_id,
        item_id=item.id,
        viewer_id=admin_a.user_id,
        is_admin=True,
    )
    assert downloaded_item.id == item.id
    assert downloaded == data
    # 跨租户下载拒绝
    with pytest.raises(AppError) as exc_info:
        await skill_service.get_package(
            db_session,
            tenant_id=admin_b.tenant_id,
            item_id=item.id,
            viewer_id=admin_b.user_id,
            is_admin=True,
        )
    assert exc_info.value.code == "SKILL_MARKET_ITEM_NOT_FOUND"


async def test_upload_skill_rejects_invalid_zip_and_traversal(db_session: AsyncSession) -> None:
    """非法 ZIP、缺少 SKILL.md、路径穿越包都会被拒绝。"""
    admin = await _register_admin(db_session, "13900007777", "安全校验公司")
    # 非 ZIP 数据
    with pytest.raises(AppError) as bad_zip:
        await skill_service.create_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=admin.user_id,
            name="bad-zip",
            description="",
            version="1.0.0",
            publisher="",
            file_name="bad.zip",
            data=b"not a zip",
        )
    assert bad_zip.value.code == "SKILL_PACKAGE_INVALID"
    # 缺 SKILL.md
    with pytest.raises(AppError) as no_md:
        await skill_service.create_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=admin.user_id,
            name="no-md",
            description="",
            version="1.0.0",
            publisher="",
            file_name="no-md.zip",
            data=_make_skill_zip({"demo/readme.txt": "hello"}),
        )
    assert no_md.value.code == "SKILL_MD_REQUIRED"
    # 路径穿越
    with pytest.raises(AppError) as traversal:
        await skill_service.create_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=admin.user_id,
            name="evil",
            description="",
            version="1.0.0",
            publisher="",
            file_name="evil.zip",
            data=_make_skill_zip({"../evil.txt": "x", "SKILL.md": "---\nname: evil\n---\n"}),
        )
    assert traversal.value.code == "SKILL_PACKAGE_PATH_TRAVERSAL"