"""阶段 48 / Stage D：知识检索 40 条中文金标 QA 消融脚本。

支持：
  - `--dry-run`：校验金标集数量与无答案/越权题数量，不访问数据库或模型；
  - `--results results.json`：对已采集的不同模式结果计算 Recall@5 / MRR / nDCG@10 / 引用准确率 / P95；
  - `--base-url http://... --token ... --modes bm25,dense,hybrid,hybrid_rerank,hybrid_filter`：
    调用云端检索接口采集结果（需要已登录令牌；不调用任何模型 API，只走本地嵌入/BM25/重排配置）；
  - `--in-process --tenant-id --user-id`：直接使用当前数据库与检索服务，在进程内切换
    Dense/BM25 权重、重排开关与过滤条件做消融，输出每个模式的指标。

注意：本脚本不自动运行付费模型评测；仅用于检索管线确定性指标回归。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

# 允许以 `python cloud/tools/knowledge_retrieval_ablation.py` 直接运行
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.modules.knowledge.eval_metrics import evaluate_items  # noqa: E402

DEFAULT_DATASET = ROOT / "eval" / "knowledge_gold_qa.jsonl"
ALL_MODES = ["bm25", "dense", "hybrid", "hybrid_rerank", "hybrid_filter"]


def load_gold(path: Path) -> list[dict[str, Any]]:
    """读取 JSONL 金标集。"""
    # 逐行解析
    items: list[dict[str, Any]] = []
    for line_no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        # 跳过空行
        if not line.strip():
            continue
        # 解析 JSON
        item = json.loads(line)
        # 必填字段校验
        if not item.get("id") or not item.get("query") or not item.get("category"):
            raise ValueError(f"金标集第 {line_no} 行缺少 id/query/category")
        # 追加
        items.append(item)
    # 返回
    return items


def validate_dataset(items: list[dict[str, Any]]) -> dict[str, int]:
    """校验金标集规模：40 条且至少 5 条无答案/越权题。"""
    # 统计
    answerable = sum(1 for i in items if str(i.get("category", "")).startswith("answerable"))
    no_answer = sum(1 for i in items if str(i.get("category", "")) in ("no_answer", "unauthorized"))
    unauthorized = sum(1 for i in items if i.get("category") == "unauthorized")
    # 数量校验
    if len(items) != 40:
        raise ValueError(f"金标集必须为 40 条，当前 {len(items)} 条")
    if no_answer < 5:
        raise ValueError(f"无答案/越权题至少 5 条，当前 {no_answer} 条")
    # 返回统计
    return {
        "total": len(items),
        "answerable": answerable,
        "no_answer": no_answer,
        "unauthorized": unauthorized,
    }


def _http_search(base_url: str, token: str, item: dict[str, Any], mode: str) -> dict[str, Any]:
    """调用云端普通检索接口获取单题结果与耗时。"""
    # 组装请求体
    payload: dict[str, Any] = {"query": item["query"], "top_k": 10}
    # 过滤模式才带空间与类型过滤
    if mode in ("hybrid_filter", "hybrid") and item.get("space"):
        payload["space"] = item["space"]
    if mode in ("hybrid_filter", "hybrid") and item.get("doc_type"):
        payload["doc_type"] = item["doc_type"]
    # 构造请求
    request = urllib.request.Request(
        url=f"{base_url.rstrip('/')}/api/v1/knowledge/search",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    # 计时
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            # 解析响应
            data = json.loads(response.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        # 单题失败保留错误
        return {"chunks": [], "latency_ms": (time.perf_counter() - started) * 1000.0, "error": str(exc)}
    # 返回块与耗时
    return {"chunks": data.get("chunks") or [], "latency_ms": (time.perf_counter() - started) * 1000.0}


async def _in_process_responses(
    items: list[dict[str, Any]],
    *,
    tenant_id: str,
    user_id: str,
    mode: str,
) -> dict[str, dict[str, Any]]:
    """进程内切换检索配置运行单种消融模式。"""
    # 延迟导入
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.core.config import settings
    from app.modules.knowledge import service
    from app.modules.knowledge import reranker as reranker_module

    # 记录原始配置
    original = (
        settings.knowledge_dense_weight,
        settings.knowledge_bm25_weight,
    )
    # 构造假重排器以关闭重排
    class _DisabledReranker:
        """禁用重排器占位。"""

        def is_available(self) -> bool:
            """不可用。"""
            return False

    # 按模式调整配置
    if mode == "bm25":
        settings.knowledge_dense_weight = 0.0
        settings.knowledge_bm25_weight = 1.0
    elif mode == "dense":
        settings.knowledge_dense_weight = 1.0
        settings.knowledge_bm25_weight = 0.0
    else:
        settings.knowledge_dense_weight = 0.5
        settings.knowledge_bm25_weight = 0.5
    # 需要关闭重排的模式替换 reranker 工厂
    original_get_reranker = reranker_module.get_reranker
    original_impl_get_reranker = None
    if mode in ("bm25", "dense", "hybrid"):
        reranker_module.get_reranker = lambda: _DisabledReranker()
        # langchain_impl 内部直接 import get_reranker，需要同步替换
        from app.modules.knowledge.retrievers import langchain_impl

        original_impl_get_reranker = langchain_impl.get_reranker
        langchain_impl.get_reranker = lambda: _DisabledReranker()
    # 创建会话
    engine = create_async_engine(settings.database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    responses: dict[str, dict[str, Any]] = {}
    try:
        async with session_factory() as db:
            for item in items:
                # 选题过滤参数
                space = item.get("space") if mode in ("hybrid_filter", "hybrid") else None
                doc_type = item.get("doc_type") if mode in ("hybrid_filter", "hybrid") else None
                started = time.perf_counter()
                try:
                    # 调检索服务
                    result = await service.search_knowledge(
                        db,
                        tenant_id=tenant_id,
                        user_id=user_id,
                        query=item["query"],
                        space=space or None,
                        doc_type=doc_type or None,
                        top_k=10,
                    )
                    # 转成普通结构
                    chunks = [c.model_dump(mode="json") for c in result.chunks]
                    responses[str(item["id"])] = {
                        "chunks": chunks,
                        "latency_ms": (time.perf_counter() - started) * 1000.0,
                    }
                except Exception as exc:  # noqa: BLE001
                    # 记录错误
                    responses[str(item["id"])] = {
                        "chunks": [],
                        "latency_ms": (time.perf_counter() - started) * 1000.0,
                        "error": str(exc),
                    }
    finally:
        # 恢复配置
        settings.knowledge_dense_weight, settings.knowledge_bm25_weight = original
        reranker_module.get_reranker = original_get_reranker
        if mode in ("bm25", "dense", "hybrid"):
            # 恢复 impl 层工厂
            from app.modules.knowledge.retrievers import langchain_impl

            langchain_impl.get_reranker = original_impl_get_reranker
        # 关闭引擎
        await engine.dispose()
    # 返回结果
    return responses


def main() -> int:
    """命令行入口。"""
    # 参数
    parser = argparse.ArgumentParser(description="知识检索金标 QA 消融评测")
    parser.add_argument("--dataset", default=str(DEFAULT_DATASET))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--results", help="已采集结果 JSON（{qid: {chunks, latency_ms}}）")
    parser.add_argument("--base-url")
    parser.add_argument("--token")
    parser.add_argument("--modes", default="hybrid_rerank")
    parser.add_argument("--in-process", action="store_true")
    parser.add_argument("--tenant-id", default="")
    parser.add_argument("--user-id", default="")
    parser.add_argument("--output", help="输出 JSON 文件路径")
    parser.add_argument("--threshold", type=float, default=0.35)
    args = parser.parse_args()
    # 读取金标
    items = load_gold(Path(args.dataset))
    stats = validate_dataset(items)
    # 仅校验
    if args.dry_run:
        # 打印统计
        print(json.dumps({"dataset": str(args.dataset), "stats": stats}, ensure_ascii=False, indent=2))
        return 0
    # 解析模式
    modes = [m.strip() for m in args.modes.split(",") if m.strip()]
    # 非法模式
    invalid = [m for m in modes if m not in ALL_MODES]
    if invalid:
        raise SystemExit(f"未知消融模式：{', '.join(invalid)}，可选：{', '.join(ALL_MODES)}")
    # 汇总
    report: dict[str, Any] = {"dataset": str(args.dataset), "stats": stats, "modes": {}}
    # 读取已有结果
    if args.results:
        responses = json.loads(Path(args.results).read_text(encoding="utf-8"))
        report["modes"]["saved"] = evaluate_items(
            items, responses, no_answer_score_threshold=args.threshold
        )
    elif args.in_process:
        if not args.tenant_id or not args.user_id:
            raise SystemExit("--in-process 需要同时提供 --tenant-id 与 --user-id")
        # 逐模式运行
        for mode in modes:
            responses = asyncio.run(
                _in_process_responses(
                    items, tenant_id=args.tenant_id, user_id=args.user_id, mode=mode
                )
            )
            report["modes"][mode] = evaluate_items(
                items, responses, no_answer_score_threshold=args.threshold
            )
    elif args.base_url and args.token:
        # HTTP 采集（同一服务配置下运行；消融模式差异请用 --in-process 或在独立配置实例运行）
        for mode in modes:
            responses: dict[str, dict[str, Any]] = {}
            for item in items:
                # 逐题请求
                responses[str(item["id"])] = _http_search(args.base_url, args.token, item, mode)
            report["modes"][mode] = evaluate_items(
                items, responses, no_answer_score_threshold=args.threshold
            )
    else:
        raise SystemExit("请提供 --dry-run、--results、--base-url/--token 或 --in-process 之一")
    # 输出
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output:
        Path(args.output).write_text(text, encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())