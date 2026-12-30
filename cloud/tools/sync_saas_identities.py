"""阶段 45：把平台租户成员身份同步/回填到旧 SaaS（幂等）。

用法（在 cloud 容器内）：
    python -m tools.sync_saas_identities --all       # 全量刷新并投递当前活跃成员
    python -m tools.sync_saas_identities --pending   # 重试历史 pending/failed 事件
"""

# 导入 argparse 解析命令行参数
import argparse
# 导入 asyncio 运行异步入口
import asyncio

# 导入 SQLAlchemy 查询
from sqlalchemy import select
# 导入 ORM 模型注册
from app.db import models as _db_models  # noqa: F401
# 导入数据库会话工厂
from app.db.session import async_session_factory
# 导入租户成员关系模型
from app.modules.tenants.models import TenantMembership
# 导入身份桥接服务
from app.modules.saas_bridge import service as saas_bridge_service
# 导入用户模型
from app.modules.users.models import User


async def sync_all_identities() -> None:
    """为全部活跃成员登记并投递一次身份同步事件。"""
    # 打开数据库会话
    async with async_session_factory() as db:
        # 联表查询活跃成员关系与活跃用户
        rows = (
            await db.execute(
                select(TenantMembership.tenant_id, TenantMembership.user_id)
                .join(User, User.id == TenantMembership.user_id)
                .where(TenantMembership.status == "active", User.status == "active")
            )
        ).all()
        # 统计已处理数量
        count = 0
        # 逐个成员同步
        for tenant_id, user_id in rows:
            # 登记并尽力投递
            event = await saas_bridge_service.notify_identity_changed(
                db, tenant_id=tenant_id, user_id=user_id
            )
            # 有事件才计数
            if event is not None:
                # 数量 +1
                count += 1
        # 提交全部事件
        await db.commit()
        # 输出统计
        print(f"identities_synced={count}")


async def sync_pending_events() -> None:
    """重试数据库中的历史未同步事件。"""
    # 打开数据库会话
    async with async_session_factory() as db:
        # 执行重试并取统计
        result = await saas_bridge_service.process_pending_events(db)
        # 输出统计
        print(f"pending_result={result}")


def main() -> None:
    """命令行入口。"""
    # 创建参数解析器
    parser = argparse.ArgumentParser(description="同步云栖平台身份到旧 SaaS")
    # 添加全量模式参数
    parser.add_argument("--all", action="store_true", help="全量同步当前活跃成员")
    # 添加待处理重试参数
    parser.add_argument("--pending", action="store_true", help="重试未完成事件")
    # 解析参数
    args = parser.parse_args()
    # 全量模式
    if args.all:
        # 运行全量同步
        asyncio.run(sync_all_identities())
        # 结束
        return
    # 默认/显式 pending 模式
    asyncio.run(sync_pending_events())


# 脚本入口
if __name__ == "__main__":
    # 执行主函数
    main()