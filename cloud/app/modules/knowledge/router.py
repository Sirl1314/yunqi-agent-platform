"""阶段 43 / Stage A：企业知识库 HTTP 接口（管理端 + 检索测试台 + MCP 服务身份接口）。"""

from __future__ import annotations

import hmac

from fastapi import APIRouter, Depends, Header, Query
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.auth import repository as auth_repo
from app.modules.knowledge import constants as C
from app.modules.knowledge import service
from app.modules.knowledge.schemas import (
    CatalogResponse,
    ChunkFetchResponse,
    CitationValidateRequest,
    CitationValidateResponse,
    DocumentContentResponse,
    DocumentCreateRequest,
    DocumentOutlineResponse,
    DocumentUpdateRequest,
    DocumentView,
    IngestJobView,
    SearchRequest,
    SearchResponse,
    UrlImportRequest,
    VersionCreateRequest,
    VersionIngestView,
)
from app.modules.tenants import repository as tenants_repo

router = APIRouter(prefix="/knowledge", tags=["knowledge"])


class ChunkFetchRequest(BaseModel):
    """MCP 取块请求：知识块 ID。"""

    # 目标块 ID
    chunk_id: str = Field(min_length=1, max_length=36)


def _require_tenant(claims: dict) -> str:
    """从登录令牌取租户 ID，缺失直接 403。"""
    # 取 tenant_id
    tenant_id = claims.get("tenant_id")
    # 缺失拒绝
    if not tenant_id:
        # 抛错
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


def _require_user(claims: dict) -> str:
    """从登录令牌取账号 ID，缺失直接 403。"""
    # 取 sub
    user_id = claims.get("sub")
    # 缺失拒绝
    if not user_id:
        # 抛错
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回字符串
    return str(user_id)


async def _is_platform_admin(db: AsyncSession, *, tenant_id: str, user_id: str) -> bool:
    """判断当前账号是否拥有平台公共知识库管理权限。"""
    # 查当前用户在租户内的权限集合
    perms = await auth_repo.get_user_permissions(db, user_id=user_id, tenant_id=tenant_id)
    # 是否包含平台知识管理权限
    return Permissions.PLATFORM_KNOWLEDGE_MANAGE in perms


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    # 返回模块名与状态
    return {"module": "knowledge", "status": "ok"}


@router.get("/options")
async def get_options(
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
) -> dict:
    """阶段 52：返回知识空间、文档类型与降级原因的可选值与中文标签（前端下拉与提示的唯一事实来源）。"""
    # 校验登录身份（权限依赖已校验，这里取租户确保令牌有效）
    _require_tenant(claims)
    # 按白名单顺序返回可选项，避免前端写死枚举与数据不一致
    return {
        "spaces": [{"value": key, "label": C.SPACE_LABELS.get(key, key)} for key in sorted(C.SPACES)],
        "doc_types": [{"value": key, "label": label} for key, label in C.DOC_TYPE_LABELS.items()],
        "degraded_reasons": C.DEGRADED_REASON_LABELS,
    }


@router.get("/catalog", response_model=CatalogResponse)
async def get_catalog(
    keyword: str | None = Query(default=None, max_length=500),
    space: str | None = Query(default=None),
    doc_type: str | None = Query(default=None),
    jurisdiction: str | None = Query(default=None),
    scope: str | None = Query(default=None),
    status: str | None = Query(default=None),
    sort: str | None = Query(default=None),
    limit: int | None = Query(default=None, ge=1),
    offset: int = Query(default=0, ge=0),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> CatalogResponse:
    """阶段 68：企业知识库目录（分页文档清单 + 分类计数，默认只列已发布可检索文档）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 调目录服务
    return await service.list_catalog(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        keyword=keyword,
        space=space,
        doc_type=doc_type,
        jurisdiction=jurisdiction,
        scope=scope,
        status=status,
        sort=sort,
        limit=limit,
        offset=offset,
    )


@router.get("/documents", response_model=list[DocumentView])
async def list_documents(
    space: str | None = Query(default=None),
    status: str | None = Query(default=None),
    scope: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=300),
    offset: int = Query(default=0, ge=0),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> list[DocumentView]:
    """列出当前租户可见的知识文档（平台公共 + 本租户）。"""
    # 调服务
    return await service.list_documents(
        db,
        tenant_id=_require_tenant(claims),
        space=space,
        status=status,
        scope=scope,
        limit=limit,
        offset=offset,
    )


@router.post("/documents", response_model=DocumentView)
async def create_document(
    payload: DocumentCreateRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """创建知识文档元数据（草稿）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.create_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        payload=payload,
        is_platform_admin=is_platform_admin,
    )


@router.get("/documents/{document_id}", response_model=DocumentView)
async def get_document(
    document_id: str,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """查看知识文档详情（含版本列表）。"""
    # 调服务
    return await service.get_document_detail(
        db, tenant_id=_require_tenant(claims), document_id=document_id
    )


@router.post("/documents/import-url", response_model=DocumentView)
async def import_url_document(
    payload: UrlImportRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """阶段 57：从公开网页链接抓取正文并入库发布。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.import_url_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        url=payload.url,
        title=payload.title,
        scope=payload.scope,
        space=payload.space,
        doc_type=payload.doc_type,
        doc_no=payload.doc_no,
        issuer=payload.issuer,
        jurisdiction=payload.jurisdiction,
        effective_from=payload.effective_from,
        source_name=payload.source_name,
        publish=payload.publish,
        is_platform_admin=is_platform_admin,
    )


@router.get("/documents/{document_id}/content", response_model=DocumentContentResponse)
async def get_document_content(
    document_id: str,
    version_id: str | None = Query(default=None),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> DocumentContentResponse:
    """阶段 57：读取文档指定/最新版本正文（资料库详情预览）。"""
    # 调服务
    data = await service.get_document_content(
        db, tenant_id=_require_tenant(claims), document_id=document_id, version_id=version_id
    )
    # 包装响应模型
    return DocumentContentResponse(**data)


@router.get("/documents/{document_id}/outline", response_model=DocumentOutlineResponse)
async def get_document_outline(
    document_id: str,
    offset: int = Query(default=0, ge=0),
    limit: int | None = Query(default=None, ge=1),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> DocumentOutlineResponse:
    """阶段 68：读取已发布文档当前版本的章节目录（大纲，支持分页）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 调大纲服务
    return await service.get_document_outline(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        offset=offset,
        limit=limit,
    )


@router.patch("/documents/{document_id}", response_model=DocumentView)
async def update_document(
    document_id: str,
    payload: DocumentUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """更新知识文档元数据。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.update_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        payload=payload,
        is_platform_admin=is_platform_admin,
    )


@router.delete("/documents/{document_id}")
async def delete_document(
    document_id: str,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """删除知识文档。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    await service.delete_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        is_platform_admin=is_platform_admin,
    )
    # 返回成功标记
    return {"deleted": True}


@router.post("/documents/{document_id}/versions", response_model=VersionIngestView)
async def create_version(
    document_id: str,
    payload: VersionCreateRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> VersionIngestView:
    """新增文档版本并同步入库（解析/切分/向量化）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.create_version_and_ingest(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        payload=payload,
        is_platform_admin=is_platform_admin,
    )


@router.post("/documents/{document_id}/publish", response_model=DocumentView)
async def publish_document(
    document_id: str,
    version_id: str | None = Query(default=None),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """发布文档指定版本（缺省最新版本）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.publish_version(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        version_id=version_id,
        is_platform_admin=is_platform_admin,
    )


@router.post("/documents/{document_id}/archive", response_model=DocumentView)
async def archive_document(
    document_id: str,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> DocumentView:
    """归档知识文档（不再参与检索）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.archive_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        is_platform_admin=is_platform_admin,
    )


@router.post("/documents/{document_id}/reindex", response_model=IngestJobView)
async def reindex_document(
    document_id: str,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> IngestJobView:
    """重索引文档当前版本（重新切分与向量化）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 判断平台管理员
    is_platform_admin = await _is_platform_admin(db, tenant_id=tenant_id, user_id=user_id)
    # 调服务
    return await service.reindex_document(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        document_id=document_id,
        is_platform_admin=is_platform_admin,
    )


@router.get("/ingest-jobs", response_model=list[IngestJobView])
async def list_ingest_jobs(
    document_id: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> list[IngestJobView]:
    """查看入库任务列表。"""
    # 调服务
    return await service.list_ingest_jobs(
        db, tenant_id=_require_tenant(claims), document_id=document_id, limit=limit
    )


@router.post("/search", response_model=SearchResponse)
async def search_knowledge(
    payload: SearchRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> SearchResponse:
    """知识检索测试台（运营/管理侧）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 调服务
    return await service.search_knowledge(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        query=payload.query,
        space=payload.space,
        doc_type=payload.doc_type,
        jurisdiction=payload.jurisdiction,
        effective_at=payload.effective_at,
        top_k=payload.top_k,
        document_ids=payload.document_ids,
    )


@router.get("/chunks/{chunk_id}", response_model=ChunkFetchResponse)
async def fetch_chunk(
    chunk_id: str,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> ChunkFetchResponse:
    """按块 ID 取父条款、相邻条款与来源元数据。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 调服务
    return await service.fetch_chunk(
        db, tenant_id=tenant_id, user_id=user_id, chunk_id=chunk_id
    )


@router.post("/citations/validate", response_model=CitationValidateResponse)
async def validate_citation(
    payload: CitationValidateRequest,
    claims: dict = Depends(require_permission(Permissions.KNOWLEDGE_READ)),
    db: AsyncSession = Depends(get_db),
) -> CitationValidateResponse:
    """确定性校验引用（chunk 存在、版本/条款号/引文一致）。"""
    # 取租户与账号
    tenant_id = _require_tenant(claims)
    # 账号
    user_id = _require_user(claims)
    # 调服务
    return await service.validate_citation(
        db, tenant_id=tenant_id, user_id=user_id, payload=payload
    )


async def _authenticate_mcp_service(
    db: AsyncSession,
    *,
    service_token: str | None,
    tenant_id: str | None,
    user_id: str | None,
) -> tuple[str, str]:
    """校验 MCP 服务身份：共享令牌 + 网关透传的租户/账号 + 账号知识检索权限。"""
    # 配置了共享令牌才允许 MCP 服务接口
    expected = settings.knowledge_mcp_service_token or ""
    # 令牌为空或请求未带令牌
    if not expected or not service_token:
        # 401 拒绝
        raise AppError("MCP_SERVICE_UNAUTHORIZED", "MCP 服务身份校验失败", 401)
    # 常量时间比较，避免时序侧信道
    if not hmac.compare_digest(service_token, expected):
        # 401 拒绝
        raise AppError("MCP_SERVICE_UNAUTHORIZED", "MCP 服务身份校验失败", 401)
    # 身份头必须齐全
    if not tenant_id or not user_id:
        # 401 拒绝
        raise AppError("MCP_IDENTITY_REQUIRED", "缺少网关透传的租户或账号身份", 401)
    # 校验租户状态
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    # 租户不存在或停用
    if tenant is None or tenant.status == "suspended":
        # 403 拒绝
        raise AppError("TENANT_UNAVAILABLE", "所在租户不存在或已停用", 403)
    # 校验账号权限：必须拥有知识检索权限
    perms = await auth_repo.get_user_permissions(db, user_id=user_id, tenant_id=tenant_id)
    # 无权限拒绝
    if Permissions.KNOWLEDGE_READ not in perms:
        # 403
        raise AppError("MCP_FORBIDDEN", "当前账号没有知识库检索权限", 403)
    # 返回身份
    return tenant_id, user_id


@router.post("/mcp/search", response_model=SearchResponse)
async def mcp_search(
    payload: SearchRequest,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> SearchResponse:
    """供 yunqi_mcp knowledge_search 调用的服务身份检索接口。"""
    # 校验服务身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db,
        service_token=x_yunqi_service_token,
        tenant_id=x_yunqi_tenant_id,
        user_id=x_yunqi_user_id,
    )
    # 调检索服务
    return await service.search_knowledge(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        query=payload.query,
        space=payload.space,
        doc_type=payload.doc_type,
        jurisdiction=payload.jurisdiction,
        effective_at=payload.effective_at,
        top_k=payload.top_k,
        document_ids=payload.document_ids,
    )


@router.post("/mcp/fetch", response_model=ChunkFetchResponse)
async def mcp_fetch(
    payload: ChunkFetchRequest,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ChunkFetchResponse:
    """供 yunqi_mcp knowledge_fetch 调用的服务身份取块接口。"""
    # 校验服务身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db,
        service_token=x_yunqi_service_token,
        tenant_id=x_yunqi_tenant_id,
        user_id=x_yunqi_user_id,
    )
    # 调取块服务
    return await service.fetch_chunk(db, tenant_id=tenant_id, user_id=user_id, chunk_id=payload.chunk_id)