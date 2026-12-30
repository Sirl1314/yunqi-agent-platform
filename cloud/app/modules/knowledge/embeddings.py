"""阶段 43 / Stage A：本地 ONNX Embedding 提供者（bge-small-zh-v1.5，512 维）。

约束：
- 模型文件不入 Git；通过配置 knowledge_embedding_model_dir 指向本地目录（含 ONNX 与 tokenizer.json）；
- 与桌面端使用同一模型 ID（Xenova/bge-small-zh-v1.5）与同一向量空间：mean pooling + L2 归一化；
- 模型缺失 / 加载失败 / 推理失败时明确返回不可用或抛错，由检索层降级为 BM25 词法检索并标记 degraded；
- 单例懒加载，首次调用才创建 onnxruntime.InferenceSession，避免拖慢进程启动与测试。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
from typing import Any, Protocol

from app.core.config import settings

logger = logging.getLogger("yunqi.knowledge.embedding")


class EmbeddingProvider(Protocol):
    """Embedding 提供者协议。"""

    # 模型标识（写入 kb_chunks.embedding_model）
    model_name: str
    # 向量维度
    dimension: int

    def is_available(self) -> bool:
        """是否可用（模型文件存在且未加载失败）。"""
        # 协议声明
        ...

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        """批量编码为 L2 归一化向量。"""
        # 协议声明
        ...


class OnnxBgeEmbeddingProvider:
    """基于 onnxruntime + tokenizers 的 bge-small-zh-v1.5 量化模型提供者。"""

    def __init__(
        self,
        *,
        model_name: str,
        dimension: int,
        model_dir: str,
        model_file: str,
        tokenizer_file: str,
        max_tokens: int,
        batch_size: int,
    ) -> None:
        # 模型 ID（与桌面端一致）
        self.model_name = model_name
        # 向量维度
        self.dimension = dimension
        # 模型目录
        self.model_dir = model_dir
        # 模型目录下的 ONNX 文件名
        self.model_file = model_file
        # 分词器文件名
        self.tokenizer_file = tokenizer_file
        # 最大 token 数
        self.max_tokens = max_tokens
        # 批大小
        self.batch_size = max(1, batch_size)
        # 懒加载的会话与分词器
        self._session: Any = None
        # 分词器实例
        self._tokenizer: Any = None
        # 加载失败后本进程不再重试
        self._failed = False
        # 线程锁保护懒加载
        self._lock = threading.Lock()

    def _model_path(self) -> str:
        """拼出 ONNX 模型绝对路径（兼容相对路径）。"""
        # 相对路径基于当前工作目录
        return os.path.abspath(os.path.join(self.model_dir, self.model_file)) if self.model_dir else ""

    def _tokenizer_path(self) -> str:
        """拼出分词器文件绝对路径。"""
        # 拼接
        return os.path.abspath(os.path.join(self.model_dir, self.tokenizer_file)) if self.model_dir else ""

    def is_available(self) -> bool:
        """模型目录与两个文件都存在且未加载失败时可用。"""
        # 已失败则不可用
        if self._failed:
            # 返回不可用
            return False
        # 未配置目录不可用
        if not self.model_dir:
            # 返回不可用
            return False
        # 两个文件都存在才可用
        return os.path.isfile(self._model_path()) and os.path.isfile(self._tokenizer_path())

    def _ensure_loaded(self) -> None:
        """懒加载 onnxruntime 会话与 tokenizers 分词器（加锁单例）。"""
        # 已加载直接返回
        if self._session is not None and self._tokenizer is not None:
            # 返回
            return
        # 加锁避免并发重复加载
        with self._lock:
            # 双检
            if self._session is not None and self._tokenizer is not None:
                # 返回
                return
            # 尝试加载
            try:
                # 惰性导入 onnxruntime
                import onnxruntime as ort
                # 惰性导入 tokenizers
                from tokenizers import Tokenizer

                # 配置会话：CPU 按可用核数设线程，关闭内存 arena 复用减少峰值
                options = ort.SessionOptions()
                # 开启图优化
                options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                # 控制 intra-op 线程数不超过 4，适配 2C4G ECS
                options.intra_op_num_threads = min(4, os.cpu_count() or 1)
                # 创建推理会话
                self._session = ort.InferenceSession(
                    self._model_path(), sess_options=options, providers=["CPUExecutionProvider"]
                )
                # 加载分词器
                tokenizer = Tokenizer.from_file(self._tokenizer_path())
                # 关闭自动 padding（批内手动对齐，避免修改全局状态）
                tokenizer.no_padding()
                # 开启截断到模型上限
                tokenizer.enable_truncation(max_length=self.max_tokens)
                # 记录分词器
                self._tokenizer = tokenizer
            except Exception:
                # 加载失败标记，后续直接不可用
                self._failed = True
                # 记录异常日志（不吐模型内容）
                logger.exception("knowledge embedding model load failed: %s", self.model_name)
                # 重新抛出给调用方降级
                raise

    def _run_batch(self, texts: list[str]) -> list[list[float]]:
        """同步执行一批文本编码（在线程池里跑，避免阻塞事件循环）。"""
        # 确保模型已加载
        self._ensure_loaded()
        # 分词编码
        encodings = self._tokenizer.encode_batch(texts)
        # 批内最大长度
        max_len = max(len(enc.ids) for enc in encodings)
        # numpy 延迟导入（本文件只在真正推理时需要）
        import numpy as np

        # 输入 ID 矩阵
        input_ids = np.zeros((len(encodings), max_len), dtype=np.int64)
        # 注意力掩码矩阵
        attention_mask = np.zeros((len(encodings), max_len), dtype=np.int64)
        # token 类型矩阵
        token_type_ids = np.zeros((len(encodings), max_len), dtype=np.int64)
        # 逐条填充
        for row, enc in enumerate(encodings):
            # 长度
            length = len(enc.ids)
            # 填 IDs
            input_ids[row, :length] = enc.ids
            # 填掩码
            attention_mask[row, :length] = enc.attention_mask
            # 填类型
            token_type_ids[row, :length] = enc.type_ids
        # 组装模型输入（只喂模型声明的输入名）
        feed: dict[str, Any] = {"input_ids": input_ids, "attention_mask": attention_mask}
        # 输入名集合
        input_names = {item.name for item in self._session.get_inputs()}
        # 有些导出不需要 token_type_ids
        if "token_type_ids" in input_names:
            # 补上类型 ID
            feed["token_type_ids"] = token_type_ids
        # 只保留模型需要的键
        feed = {key: value for key, value in feed.items() if key in input_names}
        # 推理拿到隐藏状态
        outputs = self._session.run(None, feed)
        # 第一个输出是 last_hidden_state [batch, seq, dim]
        hidden = outputs[0]
        # 掩码转 float 并扩最后一维
        mask = attention_mask[:, :, None].astype(np.float32)
        # 掩码求和防止除零
        summed = (hidden * mask).sum(axis=1)
        # 有效 token 数
        counts = np.clip(mask.sum(axis=1), 1e-6, None)
        # mean pooling
        pooled = summed / counts
        # L2 归一化
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        # 防止零向量除零
        norms = np.where(norms == 0, 1.0, norms)
        # 归一化向量
        normalized = pooled / norms
        # 转 Python list
        vectors = normalized.tolist()
        # 校验维度
        for vector in vectors:
            # 维度不符直接抛错
            if len(vector) != self.dimension:
                # 抛错提示模型与配置不一致
                raise ValueError(
                    f"embedding 维度 {len(vector)} 与配置 {self.dimension} 不一致"
                )
        # 返回向量列表
        return vectors

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        """在线程池中批量编码，返回归一化向量。"""
        # 空列表直接返回
        if not texts:
            # 返回空
            return []
        # 不可用直接抛错由上层降级
        if not self.is_available():
            # 抛可读错误
            raise RuntimeError(f"embedding 模型不可用：{self.model_name}")
        # 分批结果
        results: list[list[float]] = []
        # 按批大小切分
        for start in range(0, len(texts), self.batch_size):
            # 当前批
            batch = texts[start : start + self.batch_size]
            # 放到线程池执行，避免阻塞事件循环
            vectors = await asyncio.to_thread(self._run_batch, batch)
            # 追加结果
            results.extend(vectors)
        # 返回全部向量
        return results


class DisabledEmbeddingProvider:
    """未配置模型时的占位提供者：始终不可用，让检索层走纯 BM25 降级。"""

    def __init__(self, *, dimension: int) -> None:
        # 标识为词法降级
        self.model_name = "lexical-degraded"
        # 记录配置维度
        self.dimension = dimension

    def is_available(self) -> bool:
        """始终不可用。"""
        # 返回 False
        return False

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        """不可用时抛错。"""
        # 抛出异常
        raise RuntimeError("embedding 模型未配置")


# 进程内单例缓存（键为配置组合，配置变化时自动重建）
_cached_provider: EmbeddingProvider | None = None
_cached_key: tuple | None = None
# 测试注入的覆盖提供者（优先于配置单例）
_override_provider: EmbeddingProvider | None = None


def _settings_key() -> tuple:
    """当前模型配置指纹。"""
    # 组合影响提供者的全部配置
    return (
        settings.knowledge_embedding_model,
        settings.knowledge_embedding_dimension,
        settings.knowledge_embedding_model_dir,
        settings.knowledge_embedding_model_file,
        settings.knowledge_embedding_tokenizer_file,
        settings.knowledge_embedding_max_tokens,
        settings.knowledge_embedding_batch_size,
    )


def get_embedding_provider() -> EmbeddingProvider:
    """获取当前 Embedding 提供者（测试覆盖优先，其次配置单例）。"""
    # 全局缓存
    global _cached_provider, _cached_key
    # 有测试覆盖直接返回
    if _override_provider is not None:
        # 返回覆盖者
        return _override_provider
    # 读取配置指纹
    key = _settings_key()
    # 配置变化时重建
    if _cached_provider is None or _cached_key != key:
        # 创建 ONNX 提供者
        provider: EmbeddingProvider = OnnxBgeEmbeddingProvider(
            model_name=settings.knowledge_embedding_model,
            dimension=settings.knowledge_embedding_dimension,
            model_dir=settings.knowledge_embedding_model_dir,
            model_file=settings.knowledge_embedding_model_file,
            tokenizer_file=settings.knowledge_embedding_tokenizer_file,
            max_tokens=settings.knowledge_embedding_max_tokens,
            batch_size=settings.knowledge_embedding_batch_size,
        )
        # 若目录未配置或文件缺失，改用不可用占位（保持统一接口）
        if not provider.is_available():
            # 占位提供者
            provider = DisabledEmbeddingProvider(dimension=settings.knowledge_embedding_dimension)
        # 缓存提供者与指纹
        _cached_provider = provider
        # 缓存指纹
        _cached_key = key
    # 返回提供者
    return _cached_provider


def reset_embedding_provider() -> None:
    """重置单例与原位模型会话（测试或配置热更新用）。"""
    # 全局变量
    global _cached_provider, _cached_key
    # 清空缓存
    _cached_provider = None
    # 清空指纹
    _cached_key = None


def set_embedding_provider_override(provider: EmbeddingProvider | None) -> None:
    """测试注入 Embedding 提供者（传 None 恢复配置单例）。"""
    # 全局变量
    global _override_provider
    # 设置覆盖
    _override_provider = provider