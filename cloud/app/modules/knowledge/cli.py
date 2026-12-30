"""阶段 43 / Stage A：企业知识库入库 CLI。

用法（在 cloud 目录、配置好数据库环境后）：
- 导入平台种子文档并发布：`python -m app.modules.knowledge.cli seed`
- 导入本地文件（租户私有）：`python -m app.modules.knowledge.cli ingest --file x.pdf --scope tenant --tenant-id <id> --title 标题 --space manual --publish`
- 重索引：`python -m app.modules.knowledge.cli reindex --document-id <id> [--tenant-id <id>]`

CLI 直接调用服务层，权限校验按「平台种子由系统账号执行」简化，其余租户导入需要显式 tenant_id，
不会信任任何客户端传入的租户归属（由运维在本机命令行指定）。
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import sys
from datetime import date

from app.core.config import settings
# 阶段 43 踩坑：独立 CLI 运行时必须显式注册全部 ORM 模型，否则 kb_documents 指向 tenants 的外键找不到目标表
from app.db import models as _db_models  # noqa: F401
from app.db.session import async_session_factory
from app.modules.knowledge import repository, service
from app.modules.knowledge.schemas import DocumentCreateRequest, VersionCreateRequest
from app.modules.knowledge.seed_docs import SEED_DOCUMENTS


def _parse_date(value: str | None) -> date | None:
    """把 YYYY-MM-DD 字符串转成日期，空值返回 None。"""
    # 空值直接返回
    if not value:
        # 返回空
        return None
    # 解析日期
    return date.fromisoformat(value)


async def _seed() -> int:
    """幂等导入并发布平台种子文档。"""
    # 打开数据库会话
    async with async_session_factory() as db:
        # 成功条数
        ok = 0
        # 遍历种子
        for item in SEED_DOCUMENTS:
            # 幂等创建平台文档
            doc = await service.create_document(
                db,
                # 系统租户 ID 仅用于审计归属
                tenant_id="system",
                # 系统账号 ID
                user_id="system",
                # 文档元数据
                payload=DocumentCreateRequest(
                    scope="platform",
                    space=item["space"],
                    doc_type=item["doc_type"],
                    title=item["title"],
                    doc_no=item["doc_no"],
                    issuer=item["issuer"],
                    jurisdiction=item["jurisdiction"],
                    effective_from=item["effective_from"],
                    source_key=item["source_key"],
                ),
                # 系统导入视为平台管理员
                is_platform_admin=True,
            )
            # 已有发布版本时：内容一致跳过，内容变化则新增版本并重新发布（阶段 54）
            if doc.status == "published" and doc.current_version_id:
                # 查最新版本
                latest = await repository.get_latest_version(db, document_id=doc.id)
                # 用 SHA256 判断语料是否更新
                latest_hash = hashlib.sha256((latest.content_md if latest else "").encode("utf-8")).hexdigest()
                # 正文哈希一致则跳过
                if latest is not None and latest_hash == hashlib.sha256(item["content_md"].encode("utf-8")).hexdigest():
                    # 输出跳过信息
                    print(f"[skip] {item['source_key']} 已是最新（{doc.id}）")
                    # 继续下一篇
                    continue
                # 内容有更新，打印更新提示
                print(f"[update] {item['source_key']} 语料已更新，新增版本重新入库")
            # 新增版本并入库
            result = await service.create_version_and_ingest(
                db,
                tenant_id="system",
                user_id="system",
                document_id=doc.id,
                payload=VersionCreateRequest(
                    content_md=item["content_md"],
                    filename=f"{item['source_key'].replace(':', '_')}.md",
                    source_url=item["source_url"],
                    source_name=item["source_name"],
                    verified_at=item["verified_at"],
                ),
                is_platform_admin=True,
            )
            # 入库失败打印错误并返回失败
            if result.job.status != "succeeded":
                # 输出失败
                print(f"[fail] {item['source_key']} 入库失败：{result.job.error}", file=sys.stderr)
                # 返回错误码
                return 1
            # 发布版本
            await service.publish_version(
                db,
                tenant_id="system",
                user_id="system",
                document_id=doc.id,
                version_id=result.version.id,
                is_platform_admin=True,
            )
            # 提交事务
            await db.commit()
            # 计数
            ok += 1
            # 输出成功
            print(
                f"[ok] {item['source_key']} -> document={doc.id} chunks={result.job.stats.get('children')} "
                f"embedding_degraded={result.job.stats.get('embedding_degraded')}"
            )
        # 返回成功
        return 0 if ok >= 0 else 1


async def _ingest_file(args: argparse.Namespace) -> int:
    """导入本地文件为租户或平台文档版本并可选发布。"""
    # 校验租户 ID
    if args.scope == "tenant" and not args.tenant_id:
        # 明确报错
        print("scope=tenant 必须提供 --tenant-id", file=sys.stderr)
        # 返回错误码
        return 2
    # 读取文件字节
    with open(args.file, "rb") as handle:
        # 读取内容
        raw = handle.read()
    # 延迟导入 base64
    import base64

    # 打开数据库会话
    async with async_session_factory() as db:
        # 当前租户（平台文档用 system 记账）
        tenant_id = args.tenant_id or "system"
        # 创建文档
        doc = await service.create_document(
            db,
            tenant_id=tenant_id,
            user_id="cli",
            payload=DocumentCreateRequest(
                scope=args.scope,
                space=args.space,
                doc_type=args.doc_type,
                title=args.title,
                doc_no=args.doc_no or "",
                issuer=args.issuer or "",
                jurisdiction=args.jurisdiction,
                effective_from=_parse_date(args.effective_from),
                effective_to=_parse_date(args.effective_to),
                source_key=args.source_key or "",
            ),
            is_platform_admin=args.scope == "platform",
        )
        # 新增版本并入库
        result = await service.create_version_and_ingest(
            db,
            tenant_id=tenant_id,
            user_id="cli",
            document_id=doc.id,
            payload=VersionCreateRequest(
                content_base64=base64.b64encode(raw).decode("ascii"),
                filename=args.file,
                source_url=args.source_url or "",
                source_name=args.source_name or "",
                verified_at=_parse_date(args.verified_at),
            ),
            is_platform_admin=args.scope == "platform",
        )
        # 入库失败返回错误
        if result.job.status != "succeeded":
            # 打印错误
            print(f"入库失败：{result.job.error}", file=sys.stderr)
            # 返回错误码
            return 1
        # 需要发布则发布
        if args.publish:
            # 发布版本
            await service.publish_version(
                db,
                tenant_id=tenant_id,
                user_id="cli",
                document_id=doc.id,
                version_id=result.version.id,
                is_platform_admin=args.scope == "platform",
            )
        # 提交事务
        await db.commit()
        # 打印结果
        print(f"document={doc.id} version={result.version.id} children={result.job.stats.get('children')}")
        # 成功
        return 0


async def _reindex(args: argparse.Namespace) -> int:
    """重索引指定文档。"""
    # 打开会话
    async with async_session_factory() as db:
        # 租户 ID
        tenant_id = args.tenant_id or "system"
        # 执行重索引
        job = await service.reindex_document(
            db,
            tenant_id=tenant_id,
            user_id="cli",
            document_id=args.document_id,
            is_platform_admin=args.scope == "platform",
        )
        # 提交
        await db.commit()
        # 输出结果
        print(f"job={job.id} status={job.status} stats={job.stats}")
        # 按状态返回
        return 0 if job.status == "succeeded" else 1


def build_parser() -> argparse.ArgumentParser:
    """构造命令行参数解析器。"""
    # 主解析器
    parser = argparse.ArgumentParser(prog="knowledge-cli", description="企业知识库入库与重索引工具")
    # 子命令
    sub = parser.add_subparsers(dest="command", required=True)
    # seed 子命令
    sub.add_parser("seed", help="导入并发布平台种子文档")
    # ingest 子命令
    ingest = sub.add_parser("ingest", help="导入本地文件")
    # 文件路径
    ingest.add_argument("--file", required=True)
    # 作用域
    ingest.add_argument("--scope", choices=["tenant", "platform"], default="tenant")
    # 租户 ID
    ingest.add_argument("--tenant-id", default="")
    # 标题
    ingest.add_argument("--title", required=True)
    # 空间
    ingest.add_argument("--space", default="manual")
    # 文档类型
    ingest.add_argument("--doc-type", default="")
    # 文号
    ingest.add_argument("--doc-no", default="")
    # 机构
    ingest.add_argument("--issuer", default="")
    # 地域
    ingest.add_argument("--jurisdiction", default="全国")
    # 生效/失效日期
    ingest.add_argument("--effective-from", default=None)
    # 失效日期
    ingest.add_argument("--effective-to", default=None)
    # 来源 URL
    ingest.add_argument("--source-url", default="")
    # 来源名称
    ingest.add_argument("--source-name", default="")
    # 核对日期
    ingest.add_argument("--verified-at", default=None)
    # 幂等键
    ingest.add_argument("--source-key", default="")
    # 是否发布
    ingest.add_argument("--publish", action="store_true")
    # reindex 子命令
    reindex = sub.add_parser("reindex", help="重索引文档当前版本")
    # 文档 ID
    reindex.add_argument("--document-id", required=True)
    # 租户 ID
    reindex.add_argument("--tenant-id", default="")
    # 作用域
    reindex.add_argument("--scope", choices=["tenant", "platform"], default="platform")
    # 返回解析器
    return parser


def main() -> None:
    """CLI 入口：按子命令分发并退出。"""
    # 解析参数
    args = build_parser().parse_args()
    # 关闭知识库时直接退出
    if not settings.knowledge_enabled:
        # 提示
        print("knowledge_enabled=False，知识库功能未启用", file=sys.stderr)
        # 退出
        sys.exit(2)
    # 分发子命令
    if args.command == "seed":
        # 执行种子导入
        code = asyncio.run(_seed())
    elif args.command == "ingest":
        # 执行文件导入
        code = asyncio.run(_ingest_file(args))
    else:
        # 执行重索引
        code = asyncio.run(_reindex(args))
    # 按结果退出
    sys.exit(code)


if __name__ == "__main__":
    # 直接运行入口
    main()