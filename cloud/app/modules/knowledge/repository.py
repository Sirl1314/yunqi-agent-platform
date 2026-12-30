"""阶段 43 / Stage A：企业知识库 repository。

多租户隔离在这里强制落地：
- 读写本租户文档一律 `tenant_id == 当前租户`；
- 可见读取额外允许平台公共文档 `scope == 'platform'`（只读）；
- 平台文档的写操作只允许平台管理员（服务层校验权限后传 scope=platform 进入专门分支）。
"""

from __future__ import annotations

from datetime import date, datetime, timezone

from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.knowledge import constants as C
from app.modules.knowledge.models import KbChunk, KbDocument, KbDocumentVersion, KbIngestJob


def _visible_document_condition(tenant_id: str):
    """可见文档条件：本租户文档 OR 平台公共文档。"""
    # 平台文档所有租户只读可见
    return or_(KbDocument.scope == "platform", KbDocument.tenant_id == tenant_id)


def _escape_like(value: str) -> str:
    """阶段 68：转义 LIKE 通配符，避免用户关键词里的 %/_ 扩大匹配范围。"""
    # 先转义反斜杠，再转义通配符（escape 字符为反斜杠）
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _catalog_conditions(
    *,
    tenant_id: str,
    keyword: str | None = None,
    space: str | None = None,
    doc_type: str | None = None,
    jurisdiction: str | None = None,
    scope: str | None = None,
    status: str | None = None,
) -> list:
    """阶段 68：构建目录查询条件（可见范围 + 状态 + 元数据过滤 + 关键词模糊匹配）。"""
    # 基础可见范围：平台公共 + 本租户
    conditions = [_visible_document_condition(tenant_id)]
    # 可选状态过滤（调用方已归一化，空表示不过滤）
    if status:
        # 状态条件
        conditions.append(KbDocument.status == status)
    # 可选作用域过滤
    if scope:
        # 作用域条件
        conditions.append(KbDocument.scope == scope)
    # 可选知识空间过滤
    if space:
        # 空间条件
        conditions.append(KbDocument.space == space)
    # 可选文档类型过滤
    if doc_type:
        # 文档类型条件
        conditions.append(KbDocument.doc_type == doc_type)
    # 可选适用地域过滤
    if jurisdiction:
        # 地域条件
        conditions.append(KbDocument.jurisdiction == jurisdiction)
    # 可选关键词过滤：标题/摘要/文号/发布机构
    if keyword:
        # 构造转义后的模糊模式
        pattern = f"%{_escape_like(keyword)}%"
        # 任一字段命中即可
        conditions.append(
            or_(
                KbDocument.title.ilike(pattern, escape="\\"),
                KbDocument.summary.ilike(pattern, escape="\\"),
                KbDocument.doc_no.ilike(pattern, escape="\\"),
                KbDocument.issuer.ilike(pattern, escape="\\"),
            )
        )
    # 返回条件列表
    return conditions


async def list_catalog_documents(
    db: AsyncSession,
    *,
    tenant_id: str,
    keyword: str | None = None,
    space: str | None = None,
    doc_type: str | None = None,
    jurisdiction: str | None = None,
    scope: str | None = None,
    status: str | None = None,
    sort: str = C.CATALOG_SORT_UPDATED_DESC,
    limit: int = 20,
    offset: int = 0,
) -> tuple[list[KbDocument], int]:
    """阶段 68：目录分页查询（返回当前页文档与过滤后总数）。"""
    # 构建过滤条件
    conditions = _catalog_conditions(
        tenant_id=tenant_id,
        keyword=keyword,
        space=space,
        doc_type=doc_type,
        jurisdiction=jurisdiction,
        scope=scope,
        status=status,
    )
    # 统计过滤后总数（分页与 has_more 的唯一依据）
    count_result = await db.execute(select(func.count(KbDocument.id)).where(*conditions))
    # 总数转整数
    total = int(count_result.scalar_one() or 0)
    # 构造数据查询
    stmt = select(KbDocument).where(*conditions)
    # 排序：默认更新时间倒序，支持标题升序
    if sort == C.CATALOG_SORT_TITLE_ASC:
        # 标题升序（同标题按 ID 稳定排序）
        stmt = stmt.order_by(KbDocument.title.asc(), KbDocument.id.asc())
    else:
        # 更新时间倒序（同时间按 ID 稳定排序）
        stmt = stmt.order_by(KbDocument.updated_at.desc(), KbDocument.id.desc())
    # 分页
    stmt = stmt.limit(limit).offset(offset)
    # 执行查询
    result = await db.execute(stmt)
    # 返回当前页与总数
    return list(result.scalars().all()), total


async def catalog_facets(
    db: AsyncSession,
    *,
    tenant_id: str,
    keyword: str | None = None,
    space: str | None = None,
    doc_type: str | None = None,
    jurisdiction: str | None = None,
    scope: str | None = None,
    status: str | None = None,
) -> dict[str, dict[str, int]]:
    """阶段 68：目录分类计数（空间/文档类型/作用域；每项计数忽略该维度自身过滤）。"""
    # 通用基础条件：不含空间与文档类型，供各维度分别叠加
    base_conditions = _catalog_conditions(
        tenant_id=tenant_id,
        keyword=keyword,
        jurisdiction=jurisdiction,
        scope=scope,
        status=status,
    )
    # 空间分布条件：叠加文档类型过滤
    space_conditions = list(base_conditions)
    # 文档类型过滤存在时叠加
    if doc_type:
        # 文档类型条件
        space_conditions.append(KbDocument.doc_type == doc_type)
    # 查询空间分组计数
    space_rows = await db.execute(
        select(KbDocument.space, func.count(KbDocument.id))
        .where(*space_conditions)
        .group_by(KbDocument.space)
    )
    # 文档类型分布条件：叠加空间过滤
    doc_type_conditions = list(base_conditions)
    # 空间过滤存在时叠加
    if space:
        # 空间条件
        doc_type_conditions.append(KbDocument.space == space)
    # 查询文档类型分组计数
    doc_type_rows = await db.execute(
        select(KbDocument.doc_type, func.count(KbDocument.id))
        .where(*doc_type_conditions)
        .group_by(KbDocument.doc_type)
    )
    # 作用域分布条件：叠加空间与文档类型过滤
    scope_conditions = list(doc_type_conditions)
    # 文档类型过滤存在时叠加
    if doc_type:
        # 文档类型条件
        scope_conditions.append(KbDocument.doc_type == doc_type)
    # 查询作用域分组计数
    scope_rows = await db.execute(
        select(KbDocument.scope, func.count(KbDocument.id))
        .where(*scope_conditions)
        .group_by(KbDocument.scope)
    )
    # 转成 value -> count 映射
    return {
        "spaces": {str(value or ""): int(count or 0) for value, count in space_rows.all()},
        "doc_types": {str(value or ""): int(count or 0) for value, count in doc_type_rows.all()},
        "scopes": {str(value or ""): int(count or 0) for value, count in scope_rows.all()},
    }


async def list_document_outline_chunks(
    db: AsyncSession, *, document_id: str, version_id: str
) -> list[KbChunk]:
    """阶段 68：按版本取文档全部子块（按 chunk_index 升序，供大纲聚合）。"""
    # 只取子块（父块用于回填正文，不属于大纲条目）
    result = await db.execute(
        select(KbChunk)
        .where(
            KbChunk.document_id == document_id,
            KbChunk.version_id == version_id,
            KbChunk.chunk_role == C.CHUNK_ROLE_CHILD,
        )
        .order_by(KbChunk.chunk_index.asc())
    )
    # 返回子块列表
    return list(result.scalars().all())


async def list_documents(
    db: AsyncSession,
    *,
    tenant_id: str,
    space: str | None = None,
    status: str | None = None,
    scope: str | None = None,
    limit: int = 100,
    offset: int = 0,
) -> list[KbDocument]:
    """列出当前租户可见的知识文档（平台公共 + 本租户）。"""
    # 基础查询：强制可见范围
    stmt = select(KbDocument).where(_visible_document_condition(tenant_id))
    # 可选按空间过滤
    if space:
        # 加空间条件
        stmt = stmt.where(KbDocument.space == space)
    # 可选按状态过滤
    if status:
        # 加状态条件
        stmt = stmt.where(KbDocument.status == status)
    # 可选按作用域过滤
    if scope:
        # 加作用域条件
        stmt = stmt.where(KbDocument.scope == scope)
    # 按更新时间倒序并分页
    stmt = stmt.order_by(KbDocument.updated_at.desc()).limit(limit).offset(offset)
    # 执行查询
    result = await db.execute(stmt)
    # 返回文档列表
    return list(result.scalars().all())


async def get_visible_document(db: AsyncSession, *, tenant_id: str, document_id: str) -> KbDocument | None:
    """取当前租户可见的单个文档（平台公共或本租户）。"""
    # 组合可见条件与主键
    result = await db.execute(
        select(KbDocument).where(KbDocument.id == document_id, _visible_document_condition(tenant_id))
    )
    # 返回单条或空
    return result.scalar_one_or_none()


async def get_document_by_source_key(
    db: AsyncSession, *, tenant_id: str | None, scope: str, source_key: str
) -> KbDocument | None:
    """按种子幂等键查文档（平台文档 tenant_id 为空）。"""
    # 幂等键为空不查
    if not source_key:
        # 直接返回空
        return None
    # 平台与租户按各自归属精确匹配
    if scope == "platform":
        # 平台文档不归属租户
        owner_cond = KbDocument.tenant_id.is_(None)
    else:
        # 租户文档必须匹配租户
        owner_cond = KbDocument.tenant_id == tenant_id
    # 查询
    result = await db.execute(
        select(KbDocument).where(
            KbDocument.scope == scope,
            owner_cond,
            KbDocument.source_key == source_key,
        )
    )
    # 返回单条或空
    return result.scalar_one_or_none()


async def add_document(db: AsyncSession, doc: KbDocument) -> KbDocument:
    """插入文档并 flush 拿到 ID。"""
    # 加入会话
    db.add(doc)
    # 刷新拿到数据库生成字段
    await db.flush()
    # 返回文档
    return doc


async def list_versions(db: AsyncSession, *, document_id: str) -> list[KbDocumentVersion]:
    """列出某文档全部版本（按版本号倒序）。"""
    # 查询版本
    result = await db.execute(
        select(KbDocumentVersion)
        .where(KbDocumentVersion.document_id == document_id)
        .order_by(KbDocumentVersion.version_no.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def get_version(db: AsyncSession, *, tenant_id: str, version_id: str) -> KbDocumentVersion | None:
    """取当前租户可见文档下的某个版本。"""
    # 连接文档校验可见性
    result = await db.execute(
        select(KbDocumentVersion)
        .join(KbDocument, KbDocument.id == KbDocumentVersion.document_id)
        .where(KbDocumentVersion.id == version_id, _visible_document_condition(tenant_id))
    )
    # 返回单条或空
    return result.scalar_one_or_none()


async def get_latest_version(db: AsyncSession, *, document_id: str) -> KbDocumentVersion | None:
    """取文档最新版本（版本号最大）。"""
    # 按版本号倒序取第一条
    result = await db.execute(
        select(KbDocumentVersion)
        .where(KbDocumentVersion.document_id == document_id)
        .order_by(KbDocumentVersion.version_no.desc())
        .limit(1)
    )
    # 返回或空
    return result.scalar_one_or_none()


async def add_version(db: AsyncSession, version: KbDocumentVersion) -> KbDocumentVersion:
    """插入版本文档并 flush。"""
    # 加入会话
    db.add(version)
    # 刷新
    await db.flush()
    # 返回版本
    return version


async def delete_chunks_for_version(db: AsyncSession, *, version_id: str) -> int:
    """删除某版本下的全部旧块（重入库/重索引前清理）。"""
    # 查出该版本全部块
    result = await db.execute(select(KbChunk).where(KbChunk.version_id == version_id))
    # 转为列表
    rows = list(result.scalars().all())
    # 逐条删除
    for row in rows:
        # 删除块
        await db.delete(row)
    # 刷新会话
    await db.flush()
    # 返回删除条数
    return len(rows)


async def add_chunks(db: AsyncSession, chunks: list[KbChunk]) -> list[KbChunk]:
    """批量插入块（由调用方保证顺序与父块 ID 已回填）。"""
    # 批量加入会话
    db.add_all(chunks)
    # 刷新拿到数据库生成字段
    await db.flush()
    # 返回块列表
    return chunks


async def create_ingest_job(db: AsyncSession, job: KbIngestJob) -> KbIngestJob:
    """创建入库任务。"""
    # 加入会话
    db.add(job)
    # 刷新
    await db.flush()
    # 返回任务
    return job


async def get_ingest_job(db: AsyncSession, *, tenant_id: str, job_id: str) -> KbIngestJob | None:
    """按 ID 取入库任务（同时校验所属版本对租户可见）。"""
    # 连接版本与文档做可见性校验
    result = await db.execute(
        select(KbIngestJob)
        .join(KbDocumentVersion, KbDocumentVersion.id == KbIngestJob.version_id)
        .join(KbDocument, KbDocument.id == KbDocumentVersion.document_id)
        .where(KbIngestJob.id == job_id, _visible_document_condition(tenant_id))
    )
    # 返回单条或空
    return result.scalar_one_or_none()


async def list_ingest_jobs(
    db: AsyncSession, *, tenant_id: str, document_id: str | None = None, limit: int = 50
) -> list[KbIngestJob]:
    """列出当前租户可见的入库任务（可按文档过滤）。"""
    # 连接版本与文档
    stmt = (
        select(KbIngestJob)
        .join(KbDocumentVersion, KbDocumentVersion.id == KbIngestJob.version_id)
        .join(KbDocument, KbDocument.id == KbDocumentVersion.document_id)
        .where(_visible_document_condition(tenant_id))
    )
    # 可选按文档过滤
    if document_id:
        # 加文档条件
        stmt = stmt.where(KbDocumentVersion.document_id == document_id)
    # 按创建时间倒序限制条数
    stmt = stmt.order_by(KbIngestJob.created_at.desc()).limit(limit)
    # 执行查询
    result = await db.execute(stmt)
    # 返回任务列表
    return list(result.scalars().all())


def _published_chunk_condition(tenant_id: str):
    """已发布可检索块条件：文档与当前版本都已发布、且属于平台公共或本租户。"""
    # 组合发布状态、当前版本与可见性条件
    return and_(
        KbDocument.status == C.DOC_STATUS_PUBLISHED,
        KbDocument.current_version_id == KbChunk.version_id,
        KbDocumentVersion.publish_status == C.VERSION_STATUS_PUBLISHED,
        _visible_document_condition(tenant_id),
    )


async def list_retrieval_candidates(
    db: AsyncSession,
    *,
    tenant_id: str,
    space: str | None = None,
    doc_type: str | None = None,
    jurisdiction: str | None = None,
    effective_at: date | None = None,
    document_ids: list[str] | None = None,
    limit: int = 2000,
) -> list[tuple[KbChunk, KbDocument, KbDocumentVersion]]:
    """按元数据预过滤取候选子块（tenant/发布/生效日期/地域/文档作用域在 SQL 召回前完成）。"""
    # 只召回已发布文档当前版本的子块
    stmt = (
        select(KbChunk, KbDocument, KbDocumentVersion)
        .join(KbDocument, KbDocument.id == KbChunk.document_id)
        .join(KbDocumentVersion, KbDocumentVersion.id == KbChunk.version_id)
        .where(KbChunk.chunk_role == C.CHUNK_ROLE_CHILD, _published_chunk_condition(tenant_id))
    )
    # 阶段 68：可选按文档 ID 限定检索作用域（目录/大纲定位后的定向检索）
    if document_ids:
        # 文档 ID 集合条件（SQL 层过滤，先于向量/BM25 计算）
        stmt = stmt.where(KbDocument.id.in_(document_ids))
    # 可选空间过滤
    if space:
        # 加空间条件
        stmt = stmt.where(KbDocument.space == space)
    # 可选文档类型过滤
    if doc_type:
        # 加类型条件
        stmt = stmt.where(KbDocument.doc_type == doc_type)
    # 可选地域过滤（精确匹配；空表示不过滤）
    if jurisdiction:
        # 加地域条件
        stmt = stmt.where(KbDocument.jurisdiction == jurisdiction)
    # 可选生效日期过滤：生效日 <= 目标日 或 未填；失效日为空或 >= 目标日
    if effective_at is not None:
        # 加生效区间条件
        stmt = stmt.where(
            or_(KbDocument.effective_from.is_(None), KbDocument.effective_from <= effective_at),
            or_(KbDocument.effective_to.is_(None), KbDocument.effective_to >= effective_at),
        )
    # 按文档与块序号稳定排序并限制候选规模
    stmt = stmt.order_by(KbChunk.document_id, KbChunk.chunk_index).limit(limit)
    # 执行查询
    result = await db.execute(stmt)
    # 返回 (chunk, doc, version) 三元组列表
    return [(chunk, doc, version) for chunk, doc, version in result.all()]


async def get_chunk_bundle(
    db: AsyncSession, *, tenant_id: str, chunk_id: str, require_published: bool = True
) -> tuple[KbChunk, KbDocument, KbDocumentVersion] | None:
    """取单个块及其文档、版本（校验租户可见；默认只允许已发布文档）。"""
    # 连接文档与版本
    stmt = (
        select(KbChunk, KbDocument, KbDocumentVersion)
        .join(KbDocument, KbDocument.id == KbChunk.document_id)
        .join(KbDocumentVersion, KbDocumentVersion.id == KbChunk.version_id)
        .where(KbChunk.id == chunk_id, _visible_document_condition(tenant_id))
    )
    # 需要时限定已发布
    if require_published:
        # 加发布条件
        stmt = stmt.where(_published_chunk_condition(tenant_id))
    # 执行查询
    result = await db.execute(stmt)
    # 取第一行
    row = result.first()
    # 无结果返回空
    if row is None:
        # 返回空
        return None
    # 拆三元组返回
    return row[0], row[1], row[2]


async def get_chunks_by_ids(db: AsyncSession, *, chunk_ids: list[str]) -> dict[str, KbChunk]:
    """按 ID 批量取块（供父块回填）。"""
    # 空列表直接返回
    if not chunk_ids:
        # 返回空映射
        return {}
    # 批量查询
    result = await db.execute(select(KbChunk).where(KbChunk.id.in_(chunk_ids)))
    # 建 ID 到块的映射
    return {chunk.id: chunk for chunk in result.scalars().all()}


async def list_adjacent_chunks(
    db: AsyncSession, *, version_id: str, chunk_index: int
) -> list[KbChunk]:
    """取同版本相邻上下各一个子块（供 knowledge_fetch 展示上下文）。"""
    # 查询前后相邻序号
    result = await db.execute(
        select(KbChunk)
        .where(
            KbChunk.version_id == version_id,
            KbChunk.chunk_role == C.CHUNK_ROLE_CHILD,
            KbChunk.chunk_index.in_([chunk_index - 1, chunk_index + 1]),
        )
        .order_by(KbChunk.chunk_index)
    )
    # 返回相邻块
    return list(result.scalars().all())


async def mark_running(db: AsyncSession, job: KbIngestJob) -> None:
    """把入库任务标记为运行中并记录开始时间。"""
    # 更新状态
    job.status = C.JOB_STATUS_RUNNING
    # 记录开始时间（UTC）
    job.started_at = datetime.now(timezone.utc)
    # 刷新
    await db.flush()


async def mark_finished(
    db: AsyncSession, job: KbIngestJob, *, status: str, stats: dict | None = None, error: str = ""
) -> None:
    """把入库任务标记为终态并写入统计/错误。"""
    # 更新状态
    job.status = status
    # 更新统计（保留原有键合并）
    job.stats = {**(job.stats or {}), **(stats or {})}
    # 记录错误信息
    job.error = error
    # 记录结束时间（UTC）
    job.finished_at = datetime.now(timezone.utc)
    # 刷新
    await db.flush()