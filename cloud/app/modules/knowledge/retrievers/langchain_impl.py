"""阶段 43 / Stage A：LangChain 检索适配层（唯一允许 import LangChain 的文件）。

真实使用点（docs/16 §4.3）：
- langchain_core.documents.Document 作为检索文档载体；
- 自定义 BaseRetriever：DenseVectorRetriever（SQL 预过滤后按余弦相似度）+ BM25Retriever（jieba + bm25s）；
- langchain_classic.retrievers.EnsembleRetriever：RRF(k=60) 融合 Dense 与 BM25（LangChain 1.x 已将组合检索器迁移到 langchain-classic）；
- langchain_classic.retrievers.ContextualCompressionRetriever + 自定义 BaseDocumentCompressor（ONNX Reranker，
  超时/异常 fail-open 回退 RRF 顺序）；
- langchain_text_splitters.RecursiveCharacterTextSplitter：入库超长条款兜底切分。

明确不使用：AgentExecutor / create_retrieval_chain / langchain-openai / LangSmith 上报。
向量召回直接用 SQLAlchemy 走已做过元数据预过滤的候选（pgvector 距离运算或 SQLite 余弦），
不在 LangChain 向量库里做二次过滤，避免「先 TopK 后过滤」把废止/越权文档召回进来。
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Any

# LangChain 1.x 将 EnsembleRetriever / ContextualCompressionRetriever 迁移到 langchain_classic.retrievers
from langchain_classic.retrievers import ContextualCompressionRetriever, EnsembleRetriever
from langchain_core.callbacks import CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.documents.compressor import BaseDocumentCompressor
from langchain_core.retrievers import BaseRetriever
from pydantic import ConfigDict
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.modules.knowledge import repository as knowledge_repo
from app.modules.knowledge.embeddings import get_embedding_provider
from app.modules.knowledge.reranker import get_reranker
from app.modules.knowledge.retrievers.base import (
    KnowledgeRetriever,
    RetrievalFilters,
    RetrievalResult,
    RetrievedCandidate,
)
from app.modules.knowledge.text_utils import tokenize_for_search

logger = logging.getLogger("yunqi.knowledge.retriever")


def split_text_recursive(text: str, chunk_size: int, chunk_overlap: int) -> list[str]:
    """LangChain RecursiveCharacterTextSplitter 兜底切分（供自研条款切分器调用）。"""
    # 惰性导入切分器，避免影响无需切分的路径
    from langchain_text_splitters import RecursiveCharacterTextSplitter

    # 中文优先按段落/句号/分号递归切分
    splitter = RecursiveCharacterTextSplitter(
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        # 中文标点作为分隔符，保留在句尾
        separators=["\n\n", "\n", "。", "；", "！", "？", "，", " ", ""],
        keep_separator="end",
    )
    # 切分并去空白
    return [piece.strip() for piece in splitter.split_text(text) if piece and piece.strip()]


def _cosine(left: list[float], right: list[float]) -> float:
    """纯 Python 余弦相似度（向量已 L2 归一化时等价于点积，仍做长度保护）。"""
    # 维度不一致返回 0
    if not left or not right or len(left) != len(right):
        # 返回 0
        return 0.0
    # 累加点积
    dot = sum(a * b for a, b in zip(left, right))
    # 返回点积即余弦（两端都已归一化）
    return float(dot)


class _DenseVectorRetriever(BaseRetriever):
    """Dense 向量召回：对预过滤候选按与查询向量的余弦相似度排序取 TopK。"""

    # 允许持有任意 Python 对象列表
    model_config = ConfigDict(arbitrary_types_allowed=True)

    # 候选文档
    documents: list[Document]
    # 候选向量（与 documents 对齐；None 表示该块无向量）
    vectors: list[list[float] | None]
    # 查询向量
    query_vector: list[float]
    # 召回条数
    k: int
    # 阶段 52：最低余弦分阈值，低于阈值不返回（过滤与查询毫不相关的块）
    min_score: float = 0.0

    def _score_docs(self) -> list[Document]:
        """计算余弦并返回带分数的 TopK 文档副本。"""
        # 收集有向量的文档
        scored: list[tuple[float, Document]] = []
        # 逐条计算
        for doc, vector in zip(self.documents, self.vectors):
            # 跳过无向量块
            if vector is None:
                # 继续
                continue
            # 计算余弦分
            score = _cosine(self.query_vector, vector)
            # 阶段 52：低于最低分阈值的候选直接丢弃，避免无关查询也返回内容
            if self.min_score > 0 and score < self.min_score:
                # 跳过低相关候选
                continue
            # 记录分数与文档
            scored.append((score, doc))
        # 按分数倒序
        scored.sort(key=lambda item: item[0], reverse=True)
        # 组装结果
        results: list[Document] = []
        # 取 TopK
        for score, doc in scored[: self.k]:
            # 复制文档避免污染共享元数据
            copied = doc.model_copy()
            # 写入召回分数
            copied.metadata = {**doc.metadata, "dense_score": float(score), "score": float(score)}
            # 加入结果
            results.append(copied)
        # 返回结果
        return results

    def _get_relevant_documents(
        self, query: str, *, run_manager: CallbackManagerForRetrieverRun
    ) -> list[Document]:
        """同步入口（数据已在内存，无阻塞 I/O）。"""
        # 忽略 query 参数，直接用预计算查询向量
        _ = (query, run_manager)
        # 返回排序结果
        return self._score_docs()

    async def _aget_relevant_documents(
        self, query: str, *, run_manager: CallbackManagerForRetrieverRun
    ) -> list[Document]:
        """异步入口：复用同步内存计算。"""
        # 委托同步方法
        return self._get_relevant_documents(query, run_manager=run_manager)


class _BM25Retriever(BaseRetriever):
    """BM25 词法召回：对预过滤候选构建 bm25s 内存索引并取 TopK。"""

    # 允许任意类型
    model_config = ConfigDict(arbitrary_types_allowed=True)

    # 候选文档
    documents: list[Document]
    # 候选分词列表（与 documents 对齐）
    token_lists: list[list[str]]
    # 召回条数
    k: int

    def _bm25_search(self, query: str) -> list[Document]:
        """同步执行 BM25 检索。"""
        # 查询分词
        query_tokens = tokenize_for_search(query)
        # 无有效查询词返回空
        if not query_tokens:
            # 返回空
            return []
        # 空语料返回空
        if not self.documents:
            # 返回空
            return []
        # 生成 BM25 索引前的预处理：空分词列表补占位符防止索引异常
        corpus = [tokens if tokens else ["__empty__"] for tokens in self.token_lists]
        # 尝试构建并检索（bm25s 异常时降级返回空，不阻塞主流程）
        try:
            # 惰性导入 bm25s
            import bm25s

            # 创建 BM25 索引
            retriever = bm25s.BM25()
            # 建索引（关闭进度条）
            retriever.index(corpus, show_progress=False)
            # 召回条数不超过语料规模
            k = min(self.k, len(corpus))
            # 执行检索
            returned = retriever.retrieve([query_tokens], k=k, show_progress=False)
            # 兼容 bm25s 不同版本返回结构
            if hasattr(returned, "documents"):
                # 新版本 Results 对象
                indices = returned.documents[0]
                # 分数数组
                scores = returned.scores[0]
            else:
                # 旧版本 tuple
                indices, scores = returned[0][0], returned[1][0]
            # 转成 Python list
            indices_list = indices.tolist() if hasattr(indices, "tolist") else list(indices)
            # 分数转 float list
            scores_list = scores.tolist() if hasattr(scores, "tolist") else list(scores)
        except Exception:
            # 记录异常并返回空，由上层走 Dense 或空结果
            logger.exception("bm25s retrieve failed")
            # 返回空
            return []
        # 组装结果
        results: list[Document] = []
        # 逐条映射
        for idx, score in zip(indices_list, scores_list):
            # 越界保护
            if idx < 0 or idx >= len(self.documents):
                # 跳过
                continue
            # 零分不返回
            if float(score) <= 0:
                # 跳过
                continue
            # 取文档并复制
            copied = self.documents[int(idx)].model_copy()
            # 写入 BM25 分数
            copied.metadata = {
                **self.documents[int(idx)].metadata,
                "bm25_score": float(score),
                "score": float(score),
            }
            # 加入结果
            results.append(copied)
        # 返回结果
        return results

    def _get_relevant_documents(
        self, query: str, *, run_manager: CallbackManagerForRetrieverRun
    ) -> list[Document]:
        """同步检索入口。"""
        # 忽略回调管理器
        _ = run_manager
        # 执行 BM25
        return self._bm25_search(query)

    async def _aget_relevant_documents(
        self, query: str, *, run_manager: CallbackManagerForRetrieverRun
    ) -> list[Document]:
        """异步检索入口：放到线程池执行避免阻塞事件循环。"""
        # 忽略回调管理器
        _ = run_manager
        # 线程池执行
        return await asyncio.to_thread(self._bm25_search, query)


# 阶段 52：重排推理进程级并发闸门与熔断状态
# 保护下列状态变量的互斥锁
_rerank_state_lock = threading.Lock()
# 当前正在执行重排推理的任务数（超时线程未结束时仍占用名额，防止线程堆积）
_rerank_inflight = 0
# 连续重排失败次数
_rerank_failures = 0
# 熔断截止时间（monotonic 时钟）
_rerank_open_until = 0.0


def reset_rerank_circuit() -> None:
    """重置重排并发闸门与熔断状态（测试与运维恢复用）。"""
    # 声明全局状态
    global _rerank_inflight, _rerank_failures, _rerank_open_until
    # 加锁清理
    with _rerank_state_lock:
        # 并发计数清零
        _rerank_inflight = 0
        # 失败次数清零
        _rerank_failures = 0
        # 熔断关闭
        _rerank_open_until = 0.0


def _acquire_rerank_slot() -> str:
    """尝试占用重排名额；成功返回空串，失败返回降级原因。"""
    # 声明全局状态
    global _rerank_inflight
    # 加锁判断
    with _rerank_state_lock:
        # 当前时间
        now = time.monotonic()
        # 熔断期内直接跳过重排
        if _rerank_open_until > now:
            # 熔断降级
            return "rerank_circuit_open"
        # 并发已满则跳过，避免超时线程堆积把 CPU 打满
        if _rerank_inflight >= max(1, settings.knowledge_reranker_max_concurrency):
            # 繁忙降级
            return "rerank_busy"
        # 占用一个名额
        _rerank_inflight += 1
        # 成功
        return ""


def _release_rerank_slot() -> None:
    """释放重排名额（在真正执行推理的线程结束时调用）。"""
    # 声明全局状态
    global _rerank_inflight
    # 加锁扣减
    with _rerank_state_lock:
        # 至少为 0
        _rerank_inflight = max(0, _rerank_inflight - 1)


def _record_rerank_failure() -> None:
    """记录一次重排失败，达到阈值后打开熔断。"""
    # 声明全局状态
    global _rerank_failures, _rerank_open_until
    # 加锁更新
    with _rerank_state_lock:
        # 失败次数 +1
        _rerank_failures += 1
        # 达到阈值则开启熔断
        if _rerank_failures >= max(1, settings.knowledge_reranker_circuit_failures):
            # 写入熔断截止时间
            _rerank_open_until = time.monotonic() + max(
                1, settings.knowledge_reranker_circuit_cooldown_seconds
            )
            # 重置连续失败计数，冷却结束后重新尝试
            _rerank_failures = 0
            # 记录日志
            logger.warning("knowledge reranker circuit opened for cooldown")


def _record_rerank_success() -> None:
    """记录一次重排成功，清零连续失败计数。"""
    # 声明全局状态
    global _rerank_failures
    # 加锁清零
    with _rerank_state_lock:
        # 清零
        _rerank_failures = 0


class _OnnxRerankCompressor(BaseDocumentCompressor):
    """ONNX Cross-Encoder 重排压缩器：超时/异常 fail-open 回退 RRF 顺序，带并发闸门与熔断。"""

    # 允许持有 reranker 对象
    model_config = ConfigDict(arbitrary_types_allowed=True)

    # 重排器（实现 rerank(query, docs) -> scores）
    reranker: Any
    # 保留条数
    top_k: int = 6
    # 进入重排的候选上限（先截断 RRF 结果，控制小内存机器推理耗时）
    max_candidates: int = 8
    # 超时时间（秒）
    timeout_seconds: float = 3.0
    # 阶段 52：重排分数最低阈值（0–1），低于阈值的候选直接过滤
    min_score: float = 0.0
    # 降级原因（超时/异常时写入）
    degraded_reason: str = ""

    def _apply_scores(self, documents: list[Document], scores: list[float]) -> list[Document]:
        """把分数排序、按最低阈值过滤并截取 TopK。"""
        # 分数长度不匹配视为失败回退原顺序
        if len(scores) != len(documents):
            # 记录降级原因
            self.degraded_reason = "rerank_failed"
            # 返回原顺序 TopK
            return list(documents[: self.top_k])
        # 组合分数与文档
        paired = list(zip(scores, documents))
        # 按分数倒序
        paired.sort(key=lambda item: item[0], reverse=True)
        # 组装结果
        results: list[Document] = []
        # 取 TopK
        for score, doc in paired[: self.top_k]:
            # 阶段 52：低于最低分阈值的候选直接过滤
            if self.min_score > 0 and float(score) < self.min_score:
                # 跳过低相关候选
                continue
            # 复制文档
            copied = doc.model_copy()
            # 写入重排分作为最终 score
            copied.metadata = {**doc.metadata, "rerank_score": float(score), "score": float(score)}
            # 加入结果
            results.append(copied)
        # 返回结果
        return results

    def compress_documents(
        self,
        documents: Any,
        query: str,
        callbacks: Any = None,
    ) -> list[Document]:
        """同步压缩入口（兼容 LangChain 基类签名）。"""
        # 忽略 callbacks
        _ = callbacks
        # 文档列表拷贝并按候选上限截断（RRF 排名靠前的优先参与重排）
        docs = list(documents)[: max(1, self.max_candidates)]
        # 空列表直接返回
        if not docs:
            # 返回空
            return []
        # 阶段 52：先尝试占用并发名额，熔断/繁忙时直接回退
        reason = _acquire_rerank_slot()
        if reason:
            # 记录降级原因
            self.degraded_reason = reason
            # fail-open 返回原顺序 TopK
            return list(docs[: self.top_k])
        # 尝试重排
        try:
            # 调用重排器
            scores = self.reranker.rerank(query, [doc.page_content for doc in docs])
        except Exception:
            # 记录降级原因
            self.degraded_reason = "rerank_failed"
            # 记录失败用于熔断
            _record_rerank_failure()
            # fail-open 返回原顺序 TopK
            return list(docs[: self.top_k])
        finally:
            # 同步执行结束释放名额
            _release_rerank_slot()
        # 记录成功
        _record_rerank_success()
        # 应用分数
        return self._apply_scores(docs, list(scores))

    async def acompress_documents(
        self,
        documents: Any,
        query: str,
        callbacks: Any = None,
    ) -> list[Document]:
        """异步压缩入口：带超时的线程池重排，超时 fail-open。"""
        # 忽略 callbacks
        _ = callbacks
        # 拷贝文档列表并按候选上限截断（RRF 排名靠前的优先参与重排）
        docs = list(documents)[: max(1, self.max_candidates)]
        # 空列表返回
        if not docs:
            # 返回空
            return []
        # 阶段 52：先尝试占用并发名额，熔断/繁忙时直接回退
        reason = _acquire_rerank_slot()
        if reason:
            # 记录降级原因
            self.degraded_reason = reason
            # fail-open 返回原顺序 TopK
            return list(docs[: self.top_k])

        def _run() -> list[float]:
            """线程池里执行的同步重排：结束时才释放名额，超时后线程仍在跑也不会被新请求叠加。"""
            try:
                # 调重排器
                return list(self.reranker.rerank(query, [doc.page_content for doc in docs]))
            finally:
                # 真正结束时释放并发名额
                _release_rerank_slot()

        # 带超时执行
        try:
            # 超时时间读取配置（默认 3 秒）
            scores = await asyncio.wait_for(
                asyncio.to_thread(_run), timeout=max(0.05, self.timeout_seconds)
            )
        except asyncio.TimeoutError:
            # 超时降级
            self.degraded_reason = "rerank_timeout"
            # 记录失败用于熔断
            _record_rerank_failure()
            # 记得日志
            logger.warning("knowledge rerank timeout, fallback to RRF order")
            # fail-open 回退 RRF 顺序
            return list(docs[: self.top_k])
        except Exception:
            # 异常降级
            self.degraded_reason = "rerank_failed"
            # 记录失败用于熔断
            _record_rerank_failure()
            # 记录异常
            logger.exception("knowledge rerank failed, fallback to RRF order")
            # fail-open 回退 RRF 顺序
            return list(docs[: self.top_k])
        # 记录成功
        _record_rerank_success()
        # 应用分数
        return self._apply_scores(docs, scores)


class LangChainKnowledgeRetriever(KnowledgeRetriever):
    """基于 LangChain Ensemble + ContextualCompression 的知识检索器。"""

    async def retrieve(
        self,
        db: AsyncSession,
        *,
        tenant_id: str,
        query: str,
        filters: RetrievalFilters,
        top_k: int,
    ) -> RetrievalResult:
        """执行「SQL 元数据预过滤 → Dense/BM25 召回 → RRF 融合 → ONNX 重排」管线。"""
        # 开始计时
        started = time.perf_counter()
        # 降级原因列表
        reasons: list[str] = []
        # 阶段一：元数据预过滤召回候选
        rows = await knowledge_repo.list_retrieval_candidates(
            db,
            tenant_id=tenant_id,
            space=filters.space,
            doc_type=filters.doc_type,
            jurisdiction=filters.jurisdiction,
            effective_at=filters.effective_at,
            document_ids=filters.document_ids,
        )
        # 过滤阶段耗时
        load_ms = (time.perf_counter() - started) * 1000.0
        # 无候选直接返回
        if not rows:
            # 返回空结果（不算降级）
            return RetrievalResult(
                candidates=[],
                degraded=False,
                degraded_reasons=[],
                timings_ms={"load": round(load_ms, 2), "total": round(load_ms, 2)},
            )
        # 建立 chunk_id 到三元组的映射
        bundle_map: dict[str, RetrievedCandidate] = {}
        # 文档与向量、分词列表
        documents: list[Document] = []
        # 向量列表
        vectors: list[list[float] | None] = []
        # 分词列表
        token_lists: list[list[str]] = []
        # 逐候选构造
        for chunk, doc, version in rows:
            # 存入映射
            bundle_map[chunk.id] = RetrievedCandidate(chunk=chunk, document=doc, version=version)
            # 拼接上下文头与正文作为检索文本
            page_content = f"{chunk.context_prefix}\n{chunk.content}" if chunk.context_prefix else chunk.content
            # 构造 LangChain Document（metadata 只放轻量标量）
            documents.append(
                Document(
                    page_content=page_content,
                    metadata={
                        "chunk_id": chunk.id,
                        "document_id": doc.id,
                        "version_id": version.id,
                        "space": doc.space,
                        "article_no": chunk.article_no,
                        "heading_path": chunk.heading_path,
                    },
                )
            )
            # 收集向量
            vectors.append(chunk.embedding)
            # 收集分词（优先用入库时落库的词法串，避免每次重新分词）
            token_lists.append(chunk.search_tokens.split() if chunk.search_tokens else tokenize_for_search(chunk.content))
        # 阶段二：查询向量
        embedding_started = time.perf_counter()
        # 取 Embedding 提供者
        provider = get_embedding_provider()
        # 查询向量
        query_vector: list[float] | None = None
        # 有可用模型才编码
        if provider.is_available():
            # 尝试编码
            try:
                # 编码查询
                encoded = await provider.embed_texts([query])
                # 取第一条
                query_vector = encoded[0] if encoded else None
            except Exception:
                # 编码失败记录降级
                reasons.append("embedding_failed")
                # 记录日志
                logger.exception("knowledge query embedding failed")
        else:
            # 模型未配置
            reasons.append("embedding_unavailable")
        # 判断是否有任意块带向量
        has_vectors = any(vector is not None for vector in vectors)
        # Dense 是否可用
        dense_available = query_vector is not None and has_vectors
        # 无 Dense 时说明原因
        if not dense_available and query_vector is not None and not has_vectors:
            # 所有块都没有向量（入库时降级）
            reasons.append("no_chunk_vectors")
        # 编码阶段耗时
        embed_ms = (time.perf_counter() - embedding_started) * 1000.0
        # 组装检索器列表与权重（顺序：Dense 在前、BM25 在后，与 RRF 展示一致）
        retrievers: list[BaseRetriever] = []
        # 权重列表
        weights: list[float] = []
        # Dense 可用则加入
        if dense_available:
            # 加入 Dense 召回
            retrievers.append(
                _DenseVectorRetriever(
                    documents=documents,
                    vectors=vectors,
                    query_vector=query_vector,
                    k=max(1, settings.knowledge_dense_recall_k),
                    # 阶段 52：低于最低余弦相似度的候选不进入融合
                    min_score=max(0.0, settings.knowledge_min_dense_score),
                )
            )
            # Dense 权重
            weights.append(max(0.0, settings.knowledge_dense_weight))
        # BM25 总是加入（词法兜底）
        retrievers.append(
            _BM25Retriever(
                documents=documents,
                token_lists=token_lists,
                k=max(1, settings.knowledge_bm25_recall_k),
            )
        )
        # BM25 权重（Dense 不可用时给 1.0）
        weights.append(max(0.0, settings.knowledge_bm25_weight) if dense_available else 1.0)
        # 阶段三：EnsembleRetriever 做 RRF 融合
        ensemble = EnsembleRetriever(
            retrievers=retrievers,
            weights=weights,
            c=max(1, settings.knowledge_rrf_k),
        )
        # 融合基础检索器
        compressed_retriever: Any = ensemble
        # 重排压缩器（可选）
        compressor: _OnnxRerankCompressor | None = None
        # 取重排器
        reranker = get_reranker()
        # 模型可用且候选不为空才启用重排
        if reranker.is_available():
            # 构造压缩器
            compressor = _OnnxRerankCompressor(
                reranker=reranker,
                top_k=top_k,
                max_candidates=max(1, settings.knowledge_rerank_candidates),
                timeout_seconds=settings.knowledge_reranker_timeout_seconds,
                # 阶段 52：重排分低于阈值的候选直接过滤
                min_score=max(0.0, settings.knowledge_min_rerank_score),
            )
            # 用 ContextualCompressionRetriever 包装 Ensemble
            compressed_retriever = ContextualCompressionRetriever(
                base_compressor=compressor,
                base_retriever=ensemble,
            )
        else:
            # 无重排模型标记降级
            reasons.append("reranker_unavailable")
        # 阶段四：执行检索（融合 + 重排）
        retrieve_started = time.perf_counter()
        # 调用 LangChain 检索链（异步）
        docs = await compressed_retriever.ainvoke(query)
        # 无重排时由这里截断到 top_k；有重排时压缩器已截断
        if compressor is None:
            # 截取前 top_k
            docs = list(docs)[:top_k]
        # 重排降级原因写入
        if compressor is not None and compressor.degraded_reason:
            # 去重后加入原因
            if compressor.degraded_reason not in reasons:
                # 追加原因
                reasons.append(compressor.degraded_reason)
        # 检索耗时
        retrieve_ms = (time.perf_counter() - retrieve_started) * 1000.0
        # 组装最终候选并保持顺序去重
        final: list[RetrievedCandidate] = []
        # 已见 chunk_id
        seen: set[str] = set()
        # RRF 常数
        rrf_k = max(1, settings.knowledge_rrf_k)
        # 遍历结果
        for rank, doc in enumerate(docs):
            # 取块 ID
            chunk_id = str(doc.metadata.get("chunk_id", ""))
            # 找不到映射或重复则跳过
            if chunk_id not in bundle_map or chunk_id in seen:
                # 跳过
                continue
            # 标记已见
            seen.add(chunk_id)
            # 取对应候选
            candidate = bundle_map[chunk_id]
            # 取分数：重排分优先，其次召回分，最后按 RRF 名次折算
            score = doc.metadata.get("rerank_score")
            # 无重排分用召回分
            if score is None:
                # 召回分
                score = doc.metadata.get("score", 1.0 / (rrf_k + rank + 1))
            # 写入最终分数
            candidate.score = float(score)
            # 写入召回来源
            if doc.metadata.get("rerank_score") is not None:
                # 重排成功
                candidate.source = "rerank"
            elif dense_available:
                # 混合 RRF
                candidate.source = "rrf"
            else:
                # 纯 BM25 降级
                candidate.source = "bm25"
            # 加入最终列表
            final.append(candidate)
        # 总耗时
        total_ms = (time.perf_counter() - started) * 1000.0
        # 返回结果
        return RetrievalResult(
            candidates=final,
            degraded=bool(reasons),
            degraded_reasons=reasons,
            timings_ms={
                "load": round(load_ms, 2),
                "embed": round(embed_ms, 2),
                "retrieve": round(retrieve_ms, 2),
                "total": round(total_ms, 2),
            },
        )


# 进程内单例检索器（无状态，可复用）
_default_retriever: KnowledgeRetriever | None = None
# 测试覆盖检索器
_override_retriever: KnowledgeRetriever | None = None


def get_knowledge_retriever() -> KnowledgeRetriever:
    """获取默认检索器（测试覆盖优先）。"""
    # 全局变量
    global _default_retriever
    # 有覆盖直接返回
    if _override_retriever is not None:
        # 返回覆盖者
        return _override_retriever
    # 懒创建
    if _default_retriever is None:
        # 创建 LangChain 实现
        _default_retriever = LangChainKnowledgeRetriever()
    # 返回
    return _default_retriever


def set_knowledge_retriever_override(retriever: KnowledgeRetriever | None) -> None:
    """测试注入检索器（传 None 恢复默认）。"""
    # 全局变量
    global _override_retriever
    # 设置覆盖
    _override_retriever = retriever