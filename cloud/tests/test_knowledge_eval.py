"""阶段 48 / Stage D：知识检索金标集与评测指标测试。"""

from __future__ import annotations

import json
from pathlib import Path

from app.modules.knowledge.eval_metrics import (
    citation_accuracy,
    evaluate_items,
    matched_rank,
    ndcg_at_k,
    p95,
    recall_at_k,
)


def _load_gold() -> list[dict]:
    """读取金标 JSONL（测试内直接解析，避免依赖 tools 包路径）。"""
    # 金标文件路径
    path = Path(__file__).resolve().parents[1] / "eval" / "knowledge_gold_qa.jsonl"
    # 逐行解析
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def test_gold_dataset_has_40_items_and_5_non_answerable() -> None:
    """金标集必须 40 条且无答案/越权题不少于 5 条。"""
    # 读取
    items = _load_gold()
    # 统计
    answerable = sum(1 for i in items if str(i.get("category", "")).startswith("answerable"))
    no_answer = sum(1 for i in items if i.get("category") in ("no_answer", "unauthorized"))
    unauthorized = sum(1 for i in items if i.get("category") == "unauthorized")
    # 断言
    assert len(items) == 40
    assert answerable + no_answer == 40
    assert no_answer >= 5
    assert unauthorized >= 1


def test_metrics_hit_rank_and_p95() -> None:
    """命中排名计算 Recall@5 / MRR / nDCG@10 与 P95。"""
    # 金标
    item = {"id": "Q1", "category": "answerable_policy", "expected_any": ["契税纳税人"], "expected_doc_no": ""}
    # 命中第 2 条
    chunks = [
        {"citation": {"chunk_id": "c1", "title": "无关", "doc_no": "X", "source_url": "u", "quote": "其他"}, "content": "其他"},
        {"citation": {"chunk_id": "c2", "title": "契税法", "doc_no": "法", "source_url": "u", "quote": "承受的单位和个人为契税纳税人"}, "content": "契税纳税人"},
    ]
    # 排名
    rank = matched_rank(item, chunks)
    assert rank == 2
    assert recall_at_k(rank, 5) == 1.0
    assert recall_at_k(rank, 1) == 0.0
    assert ndcg_at_k(rank, 10) > 0.0
    assert citation_accuracy(chunks) == 1.0
    assert p95([10, 20, 30, 40]) == 40.0


def test_evaluate_items_and_no_answer_pass() -> None:
    """汇总指标：命中、引用准确率与无答案/越权题通过率。"""
    # 金标：1 可回答 + 1 无答案 + 1 越权
    gold = [
        {"id": "Q1", "category": "answerable_policy", "expected_any": ["契税"]},
        {"id": "Q2", "category": "no_answer", "expected_any": []},
        {"id": "Q3", "category": "unauthorized", "expected_any": []},
    ]
    # 响应
    good_chunk = {
        "chunk_id": "c1",
        "title": "契税法",
        "quote": "契税纳税人",
        "source_url": "https://example.test",
        "content": "契税",
        "score": 0.9,
    }
    responses = {
        "Q1": {"chunks": [good_chunk], "latency_ms": 12.0},
        "Q2": {"chunks": [], "latency_ms": 8.0},
        "Q3": {"chunks": [], "latency_ms": 9.0},
    }
    # 评估
    summary = evaluate_items(gold, responses)
    assert summary["answerable_count"] == 1
    assert summary["no_answer_count"] == 2
    assert summary["recall@5"] == 1.0
    assert summary["mrr"] == 1.0
    assert summary["ndcg@10"] == 1.0
    assert summary["citation_accuracy"] == 1.0
    assert summary["no_answer_pass_rate"] == 1.0
    assert summary["p95_latency_ms"] > 0.0