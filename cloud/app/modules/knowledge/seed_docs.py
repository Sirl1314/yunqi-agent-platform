"""阶段 54：内置平台公共知识种子文档加载器。

语料来自 `corpus/` 目录下通过 `tools/crawl_knowledge_corpus.py` 抓取的
政府、人大、部委等公开权威页面原文，元数据记录在 `corpus/manifest.json`。
通过 CLI `python -m app.modules.knowledge.cli seed` 幂等写入（source_key 去重）。
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

# 语料目录
_CORPUS_DIR = Path(__file__).resolve().parent / "corpus"
# 清单文件
_MANIFEST_FILE = _CORPUS_DIR / "manifest.json"


def _parse_date(value: str | None) -> date | None:
    """把 YYYY-MM-DD 字符串转成日期，空值返回 None。"""
    # 空值处理
    if not value:
        # 返回空
        return None
    # 解析 ISO 日期
    return date.fromisoformat(value)


def _load_seed_documents() -> list[dict]:
    """读取 manifest 与对应 Markdown 语料，组装种子文档列表。"""
    # 清单不存在时返回空列表（便于在未抓取环境下导入模块）
    if not _MANIFEST_FILE.exists():
        # 返回空
        return []
    # 读取元数据
    entries = json.loads(_MANIFEST_FILE.read_text(encoding="utf-8"))
    # 结果列表
    documents: list[dict] = []
    # 逐条组装
    for entry in entries:
        # 语料路径
        content_path = _CORPUS_DIR / entry["file"]
        # 文件缺失直接跳过
        if not content_path.exists():
            # 下一个
            continue
        # 读取正文
        content_md = content_path.read_text(encoding="utf-8")
        # 写入统一结构
        documents.append(
            {
                "source_key": entry["source_key"],
                "space": entry["space"],
                "doc_type": entry["doc_type"],
                "title": entry["title"],
                "doc_no": entry["doc_no"],
                "issuer": entry["issuer"],
                "jurisdiction": entry["jurisdiction"],
                "effective_from": _parse_date(entry.get("effective_from")),
                "source_url": entry["source_url"],
                "source_name": entry["source_name"],
                "verified_at": _parse_date(entry.get("verified_at")),
                "content_md": content_md,
            }
        )
    # 返回列表
    return documents


# 种子文档列表：字段与创建/发布接口一致
SEED_DOCUMENTS: list[dict] = _load_seed_documents()