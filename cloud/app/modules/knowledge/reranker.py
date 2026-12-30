"""阶段 43 / Stage A：本地 ONNX Cross-Encoder 重排器（bge-reranker-v2-m3 量化版）。

约束：
- 模型文件不入 Git，通过 knowledge_reranker_model_dir 配置；未配置或缺失时跳过重排；
- 超时/异常 fail-open：由检索适配层用 asyncio.wait_for 包住，回退 RRF 顺序并标记 degraded；
- 单例懒加载：首次推理才创建 onnxruntime.InferenceSession。
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any, Protocol

from app.core.config import settings

logger = logging.getLogger("yunqi.knowledge.reranker")


class Reranker(Protocol):
    """重排器协议：对 (query, document) 对打分。"""

    # 模型标识
    model_name: str

    def is_available(self) -> bool:
        """模型是否可用。"""
        # 协议声明
        ...

    def rerank(self, query: str, documents: list[str]) -> list[float]:
        """返回与 documents 等长的相关性分数。"""
        # 协议声明
        ...


class OnnxCrossEncoderReranker:
    """基于 onnxruntime 的 cross-encoder 重排器。"""

    def __init__(
        self, *, model_name: str, model_dir: str, model_file: str, tokenizer_file: str, max_tokens: int
    ) -> None:
        # 模型标识
        self.model_name = model_name
        # 模型目录
        self.model_dir = model_dir
        # ONNX 文件名
        self.model_file = model_file
        # 分词器文件名
        self.tokenizer_file = tokenizer_file
        # 单对最大 token 数
        self.max_tokens = max_tokens
        # 懒加载会话
        self._session: Any = None
        # 分词器
        self._tokenizer: Any = None
        # 加载失败标记
        self._failed = False
        # 加载锁
        self._lock = threading.Lock()

    def _model_path(self) -> str:
        """模型绝对路径。"""
        # 拼接
        return os.path.abspath(os.path.join(self.model_dir, self.model_file)) if self.model_dir else ""

    def _tokenizer_path(self) -> str:
        """分词器绝对路径。"""
        # 拼接
        return os.path.abspath(os.path.join(self.model_dir, self.tokenizer_file)) if self.model_dir else ""

    def is_available(self) -> bool:
        """目录与文件都存在且未加载失败时可用。"""
        # 失败或未配置返回不可用
        if self._failed or not self.model_dir:
            # 不可用
            return False
        # 两个文件都存在才可用
        return os.path.isfile(self._model_path()) and os.path.isfile(self._tokenizer_path())

    def _ensure_loaded(self) -> None:
        """懒加载会话与分词器。"""
        # 已加载直接返回
        if self._session is not None and self._tokenizer is not None:
            # 返回
            return
        # 加锁
        with self._lock:
            # 双检
            if self._session is not None and self._tokenizer is not None:
                # 返回
                return
            # 加载异常标记失败并抛出
            try:
                # 惰性导入
                import onnxruntime as ort
                # 分词器
                from tokenizers import Tokenizer

                # 会话配置
                options = ort.SessionOptions()
                # 控制线程适配 2C4G
                options.intra_op_num_threads = min(4, os.cpu_count() or 1)
                # 创建会话
                self._session = ort.InferenceSession(
                    self._model_path(), sess_options=options, providers=["CPUExecutionProvider"]
                )
                # 加载分词器
                tokenizer = Tokenizer.from_file(self._tokenizer_path())
                # 关闭 padding
                tokenizer.no_padding()
                # 截断到上限
                tokenizer.enable_truncation(max_length=self.max_tokens)
                # 记录分词器
                self._tokenizer = tokenizer
            except Exception:
                # 标记失败
                self._failed = True
                # 记录日志
                logger.exception("knowledge reranker load failed: %s", self.model_name)
                # 抛给调用方 fail-open
                raise

    def rerank(self, query: str, documents: list[str]) -> list[float]:
        """同步打分：返回 sigmoid 归一化后的相关性分数。"""
        # 空文档列表直接返回
        if not documents:
            # 返回空
            return []
        # 确保加载
        self._ensure_loaded()
        # numpy
        import numpy as np

        # 对每个文档与查询组成句对编码
        encodings = self._tokenizer.encode_batch([(query, doc) for doc in documents])
        # 批内最大长度
        max_len = max(len(enc.ids) for enc in encodings)
        # 输入矩阵
        input_ids = np.zeros((len(encodings), max_len), dtype=np.int64)
        # 掩码矩阵
        attention_mask = np.zeros((len(encodings), max_len), dtype=np.int64)
        # 类型矩阵
        token_type_ids = np.zeros((len(encodings), max_len), dtype=np.int64)
        # 逐条填充
        for row, enc in enumerate(encodings):
            # 长度
            length = len(enc.ids)
            # 填值
            input_ids[row, :length] = enc.ids
            # 掩码
            attention_mask[row, :length] = enc.attention_mask
            # 类型
            token_type_ids[row, :length] = enc.type_ids
        # 模型输入名
        input_names = {item.name for item in self._session.get_inputs()}
        # 组装输入
        feed: dict[str, Any] = {"input_ids": input_ids, "attention_mask": attention_mask}
        # 需要类型 ID 时补上
        if "token_type_ids" in input_names:
            # 补类型
            feed["token_type_ids"] = token_type_ids
        # 只保留声明输入
        feed = {key: value for key, value in feed.items() if key in input_names}
        # 推理
        outputs = self._session.run(None, feed)
        # logits [batch, 1] 或 [batch]
        logits = outputs[0]
        # 压平成一维分数
        flat = np.asarray(logits, dtype=np.float32).reshape(len(documents), -1)[:, 0]
        # sigmoid 归一化到 0–1
        scores = 1.0 / (1.0 + np.exp(-flat))
        # 转 Python float 列表
        return [float(score) for score in scores.tolist()]


class DisabledReranker:
    """未配置模型时的占位重排器：始终不可用。"""

    def __init__(self) -> None:
        # 标识
        self.model_name = "disabled"

    def is_available(self) -> bool:
        """始终不可用。"""
        # 返回 False
        return False

    def rerank(self, query: str, documents: list[str]) -> list[float]:
        """不可用时抛错。"""
        # 抛错
        raise RuntimeError("reranker 未配置")


# 单例缓存与测试覆盖
_cached_reranker: Reranker | None = None
_cached_key: tuple | None = None
_override_reranker: Reranker | None = None


def _settings_key() -> tuple:
    """重排配置指纹。"""
    # 组合配置
    return (
        settings.knowledge_reranker_model,
        settings.knowledge_reranker_model_dir,
        settings.knowledge_reranker_model_file,
        settings.knowledge_reranker_tokenizer_file,
        settings.knowledge_reranker_max_tokens,
    )


def get_reranker() -> Reranker:
    """获取当前重排器（测试覆盖优先）。"""
    # 全局缓存
    global _cached_reranker, _cached_key
    # 有覆盖返回覆盖
    if _override_reranker is not None:
        # 返回覆盖者
        return _override_reranker
    # 配置指纹
    key = _settings_key()
    # 重建单例
    if _cached_reranker is None or _cached_key != key:
        # 创建 ONNX 重排器
        reranker: Reranker = OnnxCrossEncoderReranker(
            model_name=settings.knowledge_reranker_model,
            model_dir=settings.knowledge_reranker_model_dir,
            model_file=settings.knowledge_reranker_model_file,
            tokenizer_file=settings.knowledge_reranker_tokenizer_file,
            max_tokens=settings.knowledge_reranker_max_tokens,
        )
        # 不可用时用占位
        if not reranker.is_available():
            # 占位重排器
            reranker = DisabledReranker()
        # 缓存
        _cached_reranker = reranker
        # 缓存指纹
        _cached_key = key
    # 返回
    return _cached_reranker


def reset_reranker() -> None:
    """重置重排器单例。"""
    # 全局变量
    global _cached_reranker, _cached_key
    # 清空
    _cached_reranker = None
    # 清空
    _cached_key = None


def set_reranker_override(reranker: Reranker | None) -> None:
    """测试注入重排器。"""
    # 全局变量
    global _override_reranker
    # 设置覆盖
    _override_reranker = reranker