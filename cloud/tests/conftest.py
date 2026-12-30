"""pytest fixtures：用 SQLite 内存库跑单元测试，不依赖 PostgreSQL。"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from app.db.base import Base
import app.db.models  # noqa: F401  # 注册所有表


@pytest.fixture(autouse=True)
def _forbid_real_email(monkeypatch: pytest.MonkeyPatch) -> None:
    """阶段 28：所有测试默认禁止真实发送邮件。

    背景：cloud/.env 配置了真实 QQ 邮箱 SMTP 凭据，未打桩的发信用例（例如建平台账号）
    会真的把「账号开通通知」发到 dev@yunqi.com 等虚构地址，QQ 退信全部回到管理员邮箱。
    这里统一把最底层 SMTP 发送替换为直接抛错；需要验证发信内容的用例自行 monkeypatch
    app.core.email.send_email 或 app.core.email.is_email_configured 即可。
    """

    def _blocked(*args: object, **kwargs: object) -> None:
        # 测试里任何真实 SMTP 发送都直接失败，绝不连外部邮件服务器
        raise RuntimeError("测试环境禁止真实发送邮件：请 monkeypatch app.core.email.send_email")

    # 替换底层同步发信函数
    monkeypatch.setattr("app.core.email._send_email_sync", _blocked)
    # 伪造 DNS 解析器：无论查询什么域名、什么记录类型都返回一条 MX 记录，测试不访问外网 DNS
    class _StubMxRecord:
        # 模拟 MX 记录的 exchange 属性
        exchange = "mx.stub.test."

    class _StubAnswer:
        # 始终包含一条有效记录
        def __iter__(self):
            # 返回一条 MX 记录
            return iter([_StubMxRecord()])

        def __len__(self) -> int:
            # 长度固定为 1
            return 1

    class _StubResolver:
        # 记录超时属性（测试不使用）
        lifetime = 0

        def resolve(self, domain: str, rdtype: str):
            # 任意域名任意记录类型都返回可收信应答
            return _StubAnswer()

    # 把 DNS 解析器工厂替换为假解析器，保证 _query_domain_mail_status 仍可被单测直接注入假解析器
    monkeypatch.setattr("app.core.email._create_dns_resolver", lambda: _StubResolver())
    # 导入邮箱模块并清空域名缓存，避免不同用例之间缓存串味
    from app.core import email as email_module

    # 清空进程内域名可达性缓存
    email_module._domain_status_cache.clear()


@pytest.fixture
async def db_session() -> AsyncSession:
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    async with session_factory() as session:
        yield session

    await engine.dispose()
