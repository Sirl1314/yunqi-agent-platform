"""阶段 48 / Stage D：知识检索金标评测纯函数（Recall@k / MRR / nDCG@k / 引用准确率 / P95）。"""

from __future__ import annotations

import math
from typing import Any


def _text_of(chunk: dict[str, Any]) -> str:
    """拼出用于关键词匹配的块文本（引用元数据 + 正文）。"""
    # 取引用结构
    citation = chunk.get("citation") if isinstance(chunk.get("citation"), dict) else {}
    # 拼接所有可读字段
    parts = [
        str(chunk.get("content") or ""),
        str(chunk.get("context_text") or ""),
        str(chunk.get("quote") or ""),
        str(citation.get("title") or ""),
        str(citation.get("doc_no") or ""),
        str(citation.get("article_no") or ""),
        str(citation.get("quote") or ""),
    ]
    # 返回合并文本
    return "\n".join(parts)


def is_relevant(item: dict[str, Any], chunk: dict[str, Any]) -> bool:
    """判断检索块是否命中金标关键词或文号。"""
    # 预期关键词与文号
    terms = [str(t) for t in (item.get("expected_any") or []) if str(t)]
    doc_no = str(item.get("expected_doc_no") or "")
    # 块文本
    text = _text_of(chunk)
    # 文号优先
    if doc_no and doc_no in text:
        return True
    # 任一关键词命中
    return any(term in text for term in terms)


def matched_rank(item: dict[str, Any], chunks: list[dict[str, Any]]) -> int:
    """返回首个命中块的名次（1 起），未命中返回 0。"""
    # 逐条匹配
    for idx, chunk in enumerate(chunks):
        # 命中即返回名次
        if is_relevant(item, chunk):
            return idx + 1
    # 未命中
    return 0


def recall_at_k(rank: int, k: int) -> float:
    """二元相关性下的 Recall@k（命中即 1）。"""
    # 名次在 k 内
    return 1.0 if 0 < rank <= k else 0.0


def mrr(rank: int) -> float:
    """第一条命中名次的倒数（未命中为 0）。"""
    # 倒数
    return 1.0 / rank if rank > 0 else 0.0


def ndcg_at_k(rank: int, k: int) -> float:
    """二元相关性 nDCG@k。"""
    # 未命中或超出 k
    if rank <= 0 or rank > k:
        return 0.0
    # 理想 DCG=1
    return 1.0 / math.log2(rank + 1)


def citation_accuracy(chunks: list[dict[str, Any]]) -> float:
    """引用准确率：返回块具备 chunk_id、标题、来源链接且引用字段完整的比例。"""
    # 空列表视为 0
    if not chunks:
        return 0.0
    # 合格计数
    ok = 0
    for chunk in chunks:
        # 取引用结构
        citation = chunk.get("citation") if isinstance(chunk.get("citation"), dict) else {}
        # 标准 RetrieveChunkView 与扁平结构分别校验
        if citation:
            # 检查引用字段完整且带正文
            valid = bool(
                citation.get("chunk_id")
                and citation.get("title")
                and citation.get("source_url")
                and (citation.get("quote") or chunk.get("content"))
            )
        else:
            # 扁平结构
            valid = bool(
                chunk.get("chunk_id")
                and chunk.get("title")
                and chunk.get("source_url")
                and (chunk.get("quote") or chunk.get("content"))
            )
        # 累计
        if valid:
            ok += 1
    # 返回比例
    return ok / len(chunks)


def p95(latencies_ms: list[float]) -> float:
    """P95 延迟（最近秩法，空列表返回 0）。"""
    # 空列表
    if not latencies_ms:
        return 0.0
    # 排序
    ordered = sorted(float(x) for x in latencies_ms)
    # 计算索引
    index = max(0, math.ceil(0.95 * len(ordered)) - 1)
    # 返回
    return ordered[min(index, len(ordered) - 1)]


def evaluate_items(
    gold_items: list[dict[str, Any]],
    responses: dict[str, dict[str, Any]],
    *,
    k_recall: int = 5,
    k_ndcg: int = 10,
    no_answer_score_threshold: float = 0.35,
) -> dict[str, Any]:
    """对整份金标集与响应结果计算汇总指标。"""
    # 仅对可回答题计算召回/排序指标
    answerable = [item for item in gold_items if item.get("category", "").startswith("answerable")]
    # 无答案/越权题
    no_answer = [item for item in gold_items if not item.get("category", "").startswith("answerable")]
    # 累计值
    recall_sum = 0.0
    mrr_sum = 0.0
    ndcg_sum = 0.0
    citation_values: list[float] = []
    latencies: list[float] = []
    details: list[dict[str, Any]] = []
    # 逐题评估
    for item in answerable:
        qid = str(item.get("id"))
        # 取响应
        response = responses.get(qid) or {}
        # 命中块列表
        chunks = list(response.get("chunks") or [])
        # 首命中名次
        rank = matched_rank(item, chunks)
        # 累计指标
        recall_sum += recall_at_k(rank, k_recall)
        mrr_sum += mrr(rank)
        ndcg_sum += ndcg_at_k(rank, k_ndcg)
        # 引用准确率
        citation_values.append(citation_accuracy(chunks))
        # 延迟
        if response.get("latency_ms") is not None:
            latencies.append(float(response["latency_ms"]))
        # 明细
        details.append(
            {
                "id": qid,
                "rank": rank,
                "recall@5": recall_at_k(rank, k_recall),
                "mrr": mrr(rank),
                "ndcg@10": ndcg_at_k(rank, k_ndcg),
                "chunk_count": len(chunks),
                "category": item.get("category"),
            }
        )
    # 无答案/越权题通过率：无命中块或最高分低于阈值
    no_answer_pass = 0
    for item in no_answer:
        qid = str(item.get("id"))
        # 取响应
        response = responses.get(qid) or {}
        # 块列表
        chunks = list(response.get("chunks") or [])
        # 最高分
        top_score = max((float(c.get("score") or 0.0) for c in chunks), default=0.0)
        # 通过条件：无块，或所有块分数低于阈值
        passed = (not chunks) or (top_score < no_answer_score_threshold)
        # 越权题额外要求不返回任何块
        if item.get("category") == "unauthorized":
            passed = not chunks
        # 累计
        if passed:
            no_answer_pass += 1
        # 明细
        details.append(
            {
                "id": qid,
                "category": item.get("category"),
                "chunk_count": len(chunks),
                "top_score": top_score,
                "passed": passed,
            }
        )
    # 分母保护
    n_answer = max(1, len(answerable))
    n_no_answer = max(1, len(no_answer))
    # 返回汇总
    return {
        "answerable_count": len(answerable),
        "no_answer_count": len(no_answer),
        "recall@5": recall_sum / n_answer,
        "mrr": mrr_sum / n_answer,
        "ndcg@10": ndcg_sum / n_answer,
        "citation_accuracy": (sum(citation_values) / len(citation_values)) if citation_values else 0.0,
        "p95_latency_ms": p95(latencies),
        "no_answer_pass_rate": no_answer_pass / n_no_answer,
        "details": details,
    }