"""阶段 20F 云端测试：市场发布审核闭环（MCP 与 Skill）。

- 管理员上传直接上架（approved）；
- 普通用户发布进入 pending，本人可见、他人不可见；
- 管理员审核 approve 上架 / reject 必须带原因；
- Skill 未上架的安装包他人不可下载。
"""

import io
import zipfile

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import RegisterRequest
from app.modules.mcp_market import service as mcp_service
from app.modules.mcp_market.schemas import McpMarketItemCreate
from app.modules.skill_market import service as skill_service


def _make_skill_zip(entries: dict[str, str]) -> bytes:
    """把相对路径 -> 文本内容打成 ZIP 字节。"""
    # 内存缓冲
    buffer = io.BytesIO()
    # 写 ZIP
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    # 返回字节
    return buffer.getvalue()


async def _register(db: AsyncSession, account: str, tenant_name: str):
    """注册账号：第一个账号自动成为该租户管理员。"""
    # 走真实注册流程
    return await auth_service.register(
        db,
        RegisterRequest(tenant_name=tenant_name, account=account, password="pass123456", name="测试用户"),
    )


async def _add_user(db: AsyncSession, tenant_id: str, account: str) -> str:
    """给已有租户追加一个普通用户账号，返回用户 ID。"""
    # 用注册接口建号后改绑到目标租户不现实，直接建用户
    from app.core.security import hash_password
    from app.modules.users.models import User

    # 建用户（角色绑定由 service 层做，测试只关心 created_by 维度）
    user = User(
        tenant_id=tenant_id,
        email=f"{account}@test.com",
        phone=account,
        password_hash=hash_password("pass123456"),
        name="普通用户",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user.id


async def test_admin_upload_is_approved_and_user_publish_is_pending(db_session: AsyncSession) -> None:
    """管理员上传直接 approved；普通用户发布为 pending 且他人不可见。"""
    # 注册管理员
    admin = await _register(db_session, "13910001111", "闭环公司")
    # 追加两个普通用户
    user_a = await _add_user(db_session, admin.tenant_id, "13910002222")
    user_b = await _add_user(db_session, admin.tenant_id, "13910003333")
    # 管理员上传
    official = await mcp_service.create_item(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        payload=McpMarketItemCreate(name="official-mcp", transport="stdio", command="npx x"),
    )
    # 官方直接上架
    assert official.status == "approved"
    # 普通用户发布
    draft = await mcp_service.publish_item(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=user_a,
        payload=McpMarketItemCreate(name="user-mcp", transport="stdio", command="npx y"),
    )
    # 待审核
    assert draft.status == "pending"
    # 管理员可见全部（2 条）
    admin_view = await mcp_service.list_items(
        db_session, tenant_id=admin.tenant_id, viewer_id=admin.user_id, is_admin=True
    )
    assert len(admin_view) == 2
    # 发布者可见自己的 pending
    author_view = await mcp_service.list_items(
        db_session, tenant_id=admin.tenant_id, viewer_id=user_a, is_admin=False
    )
    assert {entry.id for entry in author_view} == {official.id, draft.id}
    # 其他普通用户看不到 pending
    other_view = await mcp_service.list_items(
        db_session, tenant_id=admin.tenant_id, viewer_id=user_b, is_admin=False
    )
    assert [entry.id for entry in other_view] == [official.id]


async def test_review_approve_and_reject_flow(db_session: AsyncSession) -> None:
    """审核闭环：approve 上架后全员可见；reject 必须带原因，驳回后本人可见状态。"""
    # 注册管理员与用户
    admin = await _register(db_session, "13910004444", "审核公司")
    user_a = await _add_user(db_session, admin.tenant_id, "13910005555")
    user_b = await _add_user(db_session, admin.tenant_id, "13910006666")
    # 用户发布
    draft = await mcp_service.publish_item(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=user_a,
        payload=McpMarketItemCreate(name="pending-mcp", transport="stdio", command="npx z"),
    )
    # 驳回必须带原因
    with pytest.raises(AppError) as no_note:
        await mcp_service.review_item(
            db_session,
            tenant_id=admin.tenant_id,
            reviewer_id=admin.user_id,
            item_id=draft.id,
            action="reject",
            note="",
        )
    assert no_note.value.code == "MARKET_REJECT_NOTE_REQUIRED"
    # 通过审核
    approved = await mcp_service.review_item(
        db_session,
        tenant_id=admin.tenant_id,
        reviewer_id=admin.user_id,
        item_id=draft.id,
        action="approve",
        note="",
    )
    assert approved.status == "approved"
    assert approved.reviewed_by == admin.user_id
    assert approved.reviewed_at is not None
    # 上架后其他用户可见
    other_view = await mcp_service.list_items(
        db_session, tenant_id=admin.tenant_id, viewer_id=user_b, is_admin=False
    )
    assert [entry.id for entry in other_view] == [draft.id]
    # 再发布一个并驳回
    second = await mcp_service.publish_item(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=user_a,
        payload=McpMarketItemCreate(name="evil-mcp", transport="stdio", command="rm -rf /"),
    )
    rejected = await mcp_service.review_item(
        db_session,
        tenant_id=admin.tenant_id,
        reviewer_id=admin.user_id,
        item_id=second.id,
        action="reject",
        note="存在危险命令",
    )
    assert rejected.status == "rejected"
    assert rejected.review_note == "存在危险命令"
    # 驳回后他人仍不可见
    other_view_after = await mcp_service.list_items(
        db_session, tenant_id=admin.tenant_id, viewer_id=user_b, is_admin=False
    )
    assert second.id not in [entry.id for entry in other_view_after]


async def test_skill_publish_review_and_package_gate(db_session: AsyncSession) -> None:
    """Skill 发布审核：未上架包他人不可下载，通过后同租户可下载。"""
    # 注册管理员与两个用户
    admin = await _register(db_session, "13910007777", "技能审核公司")
    user_a = await _add_user(db_session, admin.tenant_id, "13910008888")
    user_b = await _add_user(db_session, admin.tenant_id, "13910009999")
    # 合法 ZIP
    data = _make_skill_zip({"s/SKILL.md": "---\nname: s\n---\n"})
    # 用户发布
    draft = await skill_service.publish_item(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=user_a,
        name="community-skill",
        description="",
        version="1.0.0",
        publisher="",
        file_name="s.zip",
        data=data,
    )
    # pending
    assert draft.status == "pending"
    # 他人不可下载
    with pytest.raises(AppError) as gate:
        await skill_service.get_package(
            db_session,
            tenant_id=admin.tenant_id,
            item_id=draft.id,
            viewer_id=user_b,
            is_admin=False,
        )
    assert gate.value.code == "SKILL_MARKET_NOT_APPROVED"
    # 发布者本人可下载自己的包
    _, own_data = await skill_service.get_package(
        db_session,
        tenant_id=admin.tenant_id,
        item_id=draft.id,
        viewer_id=user_a,
        is_admin=False,
    )
    assert own_data == data
    # 管理员审核通过
    await skill_service.review_item(
        db_session,
        tenant_id=admin.tenant_id,
        reviewer_id=admin.user_id,
        item_id=draft.id,
        action="approve",
        note="",
    )
    # 通过后他人可下载
    _, other_data = await skill_service.get_package(
        db_session,
        tenant_id=admin.tenant_id,
        item_id=draft.id,
        viewer_id=user_b,
        is_admin=False,
    )
    assert other_data == data


async def test_publish_validates_like_upload(db_session: AsyncSession) -> None:
    """社区发布与官方上传共用安全校验：非法 MCP 与非法 ZIP 同样被拒。"""
    # 注册管理员与用户
    admin = await _register(db_session, "13910011111", "发布校验公司")
    user_a = await _add_user(db_session, admin.tenant_id, "13910012222")
    # 远程 MCP 缺 https 拒绝
    with pytest.raises(AppError) as mcp_err:
        await mcp_service.publish_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=user_a,
            payload=McpMarketItemCreate(name="bad", transport="sse", url="ftp://x"),
        )
    assert mcp_err.value.code == "MCP_MARKET_URL_INVALID"
    # Skill 缺 SKILL.md 拒绝
    with pytest.raises(AppError) as skill_err:
        await skill_service.publish_item(
            db_session,
            tenant_id=admin.tenant_id,
            user_id=user_a,
            name="no-md",
            description="",
            version="1.0.0",
            publisher="",
            file_name="x.zip",
            data=_make_skill_zip({"readme.txt": "hi"}),
        )
    assert skill_err.value.code == "SKILL_MD_REQUIRED"
