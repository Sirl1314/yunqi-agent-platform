"""阶段 43 / Stage A：检索层抽象接口（业务代码只依赖本文件，不直接 import LangChain）。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import date

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.knowledge.models import KbChunk, KbDocument, KbDocumentVersion


@dataclass
class RetrievalFilters:
    """检索元数据过滤条件（在 SQL 召回前生效）。"""

    # 知识空间过滤
    space: str | None = None
    # 文档类型过滤
    doc_type: str | None = None
    # 适用地域过滤
    jurisdiction: str | None = None
    # 生效日期（默认当天）
    effective_at: date | None = None
    # 阶段 68：限定检索的文档 ID 列表（空表示全库检索）
    document_ids: list[str] | None = None


@dataclass
class RetrievedCandidate:
    """召回并排序后的一个候选块（携带文档与版本元数据）。"""

    # 块
    chunk: KbChunk
    # 文档
    document: KbDocument
    # 版本
    version: KbDocumentVersion
    # 最终得分（重排分或 RRF 分）
    score: float = 0.0
    # 召回来源说明（bm25+dense+rrf / rerank）
    source: str = ""


@dataclass
class RetrievalResult:
    """一次检索的结果与降级信息。"""

    # 排序后的候选列表
    candidates: list[RetrievedCandidate] = field(default_factory=list)
    # 是否降级（无向量 / 无重排 / 重排超时或异常）
    degraded: bool = False
    # 降级原因
    degraded_reasons: list[str] = field(default_factory=list)
    # 各阶段耗时（毫秒）
    timings_ms: dict[str, float] = field(default_factory=dict)


class KnowledgeRetriever(ABC):
    """知识检索器抽象：LangChain 实现与测试替身都实现该接口。"""

    @abstractmethod
    async def retrieve(
        self,
        db: AsyncSession,
        *,
        tenant_id: str,
        query: str,
        filters: RetrievalFilters,
        top_k: int,
    ) -> RetrievalResult:
        """执行混合检索 + 融合 + 重排，返回候选块与降级信息。"""
        # 抽象方法由子类实现
        raise NotImplementedError