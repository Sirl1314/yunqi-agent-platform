from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    """所有 ORM 模型继承这个 Base，阶段 2 开始补表。"""