"""阶段 43 / Stage A：SQLite 兼容的向量列类型。

设计要点（docs/17 §4.3 踩坑）：
- PostgreSQL 走 pgvector 的 Vector(512) 列（迁移中建 HNSW 余弦索引）；
- 云端 pytest 用 SQLite 内存库，建表时退化为 JSON 文本存 float 数组，Python 侧计算余弦；
- 业务代码只依赖 list[float]，不感知数据库方言。
"""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import JSON
from sqlalchemy.types import TypeDecorator


class VectorType(TypeDecorator):
    """按方言自适应的定长向量类型：PostgreSQL 用 pgvector，SQLite 用 JSON。"""

    # 让 SQLAlchemy 允许在泛型列上缓存该类型实例
    cache_ok = True
    # 默认实现用 JSON 列类型（SQLite 与类型编译兜底）
    impl = JSON

    def __init__(self, dimension: int) -> None:
        # 记录向量维度，SQLite 侧也用它做长度校验
        self.dimension = dimension
        # 初始化底层类型
        super().__init__()

    def load_dialect_impl(self, dialect: Any) -> Any:
        # 惰性导入 pgvector，避免未安装时的导入期错误
        if dialect.name == "postgresql":
            # PostgreSQL：使用 pgvector 的 Vector 定长列
            from pgvector.sqlalchemy import Vector

            # 返回该方言真正使用的列类型
            return dialect.type_descriptor(Vector(self.dimension))
        # 其他方言（SQLite 测试库）：JSON 存数组
        return dialect.type_descriptor(JSON())

    def process_bind_param(self, value: Any, dialect: Any) -> Any:
        # 允许写入空向量（无 Embedding 的降级块）
        if value is None:
            # 空值交给数据库存 NULL
            return None
        # numpy 数组转普通列表
        if hasattr(value, "tolist"):
            # 转 list
            value = value.tolist()
        # 转成 float 列表
        vector = [float(item) for item in value]
        # 维度不符直接抛错，防止脏数据入向量列
        if len(vector) != self.dimension:
            # 抛出可读错误
            raise ValueError(f"向量维度 {len(vector)} 与配置维度 {self.dimension} 不一致")
        # PostgreSQL 的 pgvector 绑定处理器直接接受 list[float]
        if dialect.name == "postgresql":
            # 返回列表
            return vector
        # SQLite JSON 列存数组字符串
        return json.dumps(vector, separators=(",", ":"))

    def process_result_value(self, value: Any, dialect: Any) -> list[float] | None:
        # 空值原样返回
        if value is None:
            # 无向量
            return None
        # JSON 文本反序列化
        if isinstance(value, str):
            # 解析字符串为列表
            parsed = json.loads(value)
            # 转 float 列表
            return [float(item) for item in parsed]
        # numpy 数组转列表
        if hasattr(value, "tolist"):
            # 转普通列表
            value = value.tolist()
        # 普通列表逐项转 float
        return [float(item) for item in value]

    def process_literal_param(self, value: Any, dialect: Any) -> str:
        # 迁移/调试时输出可读字符串
        return json.dumps(value or [], ensure_ascii=False)

    @property
    def python_type(self) -> type:
        # Python 侧类型为 list
        return list