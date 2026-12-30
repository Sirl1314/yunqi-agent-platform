"""阶段 46 / Stage B：培训模块种子数据 CLI。

用法：
    python tools/seed_training.py --tenant-id <tenant_id> [--operator-id <user_id>]
    python tools/seed_training.py --tenant-id <tenant_id> --seed-agents --operator-id <platform_user_id> [--mcp-item-id ...]
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

# 允许以 tools/seed_training.py 方式直接运行
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select

from app.db.models import TrainingHour  # noqa: F401  # 触发 metadata 注册
from app.db.session import async_session_factory
from app.modules.official_agents.models import OfficialAgent
from app.modules.tenants.models import Tenant
from app.modules.training.seed import seed_official_agents, seed_training_content


async def _run(args: argparse.Namespace) -> None:
    """在单事务内执行种子写入。"""
    # 打开数据库会话
    async with async_session_factory() as db:
        # 校验目标租户
        tenant = await db.get(Tenant, args.tenant_id)
        if tenant is None:
            raise SystemExit(f"租户不存在: {args.tenant_id}")
        # 写入培训内容
        stats = await seed_training_content(db, tenant_id=args.tenant_id, operator_id=args.operator_id)
        # 打印统计
        print("training seed:", stats)
        # 可选写入官方智能体
        if args.seed_agents:
            # 校验操作人
            if not args.operator_id:
                raise SystemExit("--seed-agents 需要提供 --operator-id")
            # 平台租户：显式传入或自动查找 is_platform=True
            platform_id = args.platform_tenant_id
            if not platform_id:
                # 查询平台租户
                rows = await db.execute(select(Tenant).where(Tenant.is_platform.is_(True)).limit(1))
                platform = rows.scalar_one_or_none()
                if platform is None:
                    raise SystemExit("未找到平台租户，请传 --platform-tenant-id")
                # 取平台租户 ID
                platform_id = platform.id
            # 能力条目 ID
            item_ids = [x.strip() for x in (args.mcp_item_ids or "").split(",") if x.strip()]
            # 写入官方智能体
            created = await seed_official_agents(
                db, platform_tenant_id=platform_id, operator_id=args.operator_id, mcp_item_ids=item_ids
            )
            # 打印新建智能体
            print("official agents created:", created)
        # 提交事务
        await db.commit()


def main() -> None:
    """解析命令行参数并执行。"""
    # 参数解析器
    parser = argparse.ArgumentParser(description="写入企业培训演示种子数据")
    # 目标业务租户
    parser.add_argument("--tenant-id", required=True)
    # 操作人账号
    parser.add_argument("--operator-id", default=None)
    # 是否创建官方智能体
    parser.add_argument("--seed-agents", action="store_true")
    # 平台租户 ID
    parser.add_argument("--platform-tenant-id", default=None)
    # MCP 官方市场条目 ID（逗号分隔）
    parser.add_argument("--mcp-item-ids", default="")
    # 运行
    asyncio.run(_run(parser.parse_args()))


if __name__ == "__main__":
    # 入口
    main()