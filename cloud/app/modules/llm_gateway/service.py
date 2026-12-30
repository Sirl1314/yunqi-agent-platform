"""llm_gateway 业务规则：渠道选择、额度校验、上游转发（流式/非流式）与用量记账。"""

import json
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import settings
from app.core.crypto import decrypt_secret, encrypt_secret
from app.core.errors import AppError
from app.db.session import async_session_factory
from app.modules.audit import service as audit_service
from app.modules.llm_gateway import repository as llm_repo
from app.modules.llm_gateway.models import LlmCall, LlmChannel
from app.modules.llm_gateway.schemas import (
    LlmChannelCreate,
    LlmChannelUpdate,
    LlmChannelView,
    LlmModelDiscoverRequest,
    LlmModelDiscoverView,
    LlmTenantSettingsUpdate,
    LlmTenantSettingsView,
)
from app.modules.usage import service as usage_service

# HTTP 客户端工厂类型：测试可注入 httpx.MockTransport 构造的客户端
ClientFactory = Callable[[], httpx.AsyncClient]


def default_client_factory() -> httpx.AsyncClient:
    """创建默认上游客户端：连接超时 10 秒，读超时取配置值。"""
    # 连接超时短一些避免卡住，读超时给模型生成留足时间
    timeout = httpx.Timeout(
        connect=10.0,
        read=float(settings.llm_upstream_timeout_seconds),
        write=30.0,
        pool=10.0,
    )
    # 返回异步客户端
    return httpx.AsyncClient(timeout=timeout)


def chat_completions_url(base_url: str) -> str:
    """把渠道 base_url 归一成 chat/completions 完整地址。"""
    # 去掉末尾斜杠，避免拼出双斜杠
    base = base_url.rstrip("/")
    # 已经带完整路径就直接用，否则补上 /chat/completions
    if base.endswith("/chat/completions"):
        return base
    # 兼容 OpenAI 兼容地址（通常以 /v1 结尾）
    return f"{base}/chat/completions"


def models_url(base_url: str) -> str:
    """把渠道 base_url 归一成 OpenAI 兼容 /models 完整地址。"""
    # 去掉末尾斜杠，避免拼出双斜杠
    base = base_url.strip().rstrip("/")
    # 已经填写完整 chat/completions 地址时先回退到上一级
    if base.endswith("/chat/completions"):
        base = base[: -len("/chat/completions")]
    # 已经是 /models 地址直接使用，避免重复拼接
    if base.endswith("/models"):
        return base
    # 其余 OpenAI 兼容根地址统一补 /models
    return f"{base}/models"


def default_discovery_client() -> httpx.AsyncClient:
    """创建拉取模型列表专用客户端：短超时且不自动跟随重定向。"""
    # 读超时 15 秒足够主流服务商返回 /models，同时避免管理员界面长时间等待
    timeout = httpx.Timeout(connect=5.0, read=15.0, write=10.0, pool=5.0)
    # 不跟随重定向，避免鉴权头被带到未知地址
    return httpx.AsyncClient(timeout=timeout, follow_redirects=False)


def extract_model_ids(data: Any) -> list[str]:
    """从主流 /models 响应结构里提取模型 ID，去重并保持原顺序。"""
    # 原始条目列表
    raw_items: list[Any] = []
    # OpenAI 兼容格式：{data: [...]}
    if isinstance(data, dict) and isinstance(data.get("data"), list):
        raw_items = data["data"]
    # 部分服务商格式：{models: [...]}
    elif isinstance(data, dict) and isinstance(data.get("models"), list):
        raw_items = data["models"]
    # 少数服务商直接返回数组
    elif isinstance(data, list):
        raw_items = data
    # 结果列表
    models: list[str] = []
    # 逐个解析条目
    for item in raw_items:
        # 候选模型 ID
        candidate: Any = None
        # 数组元素可能是字符串或对象
        if isinstance(item, str):
            candidate = item
        elif isinstance(item, dict):
            # 兼容 id / name / model 三种常见字段
            candidate = item.get("id") or item.get("name") or item.get("model")
        # 只接受非空字符串
        if not isinstance(candidate, str):
            continue
        # 去首尾空格
        model_id = candidate.strip()
        # 跳过空值与重复项
        if model_id and model_id not in models:
            models.append(model_id)
    # 返回解析结果
    return models


async def discover_models(
    db: AsyncSession,
    *,
    tenant_id: str,
    payload: LlmModelDiscoverRequest,
    client_factory: ClientFactory | None = None,
    is_platform: bool = False,
) -> LlmModelDiscoverView:
    """调用上游 OpenAI 兼容 /models 拉取模型列表；可复用编辑渠道已保存的 Key。"""
    # 优先使用本次表单填写的 API Key
    api_key = payload.api_key.strip()
    # 未填写新 Key 且传了渠道 ID 时尝试复用云端已保存的 Key
    if not api_key and payload.channel_id:
        # 只允许读取本租户可见渠道，避免跨租户探测
        channel = await llm_repo.get_visible_channel(
            db, tenant_id=tenant_id, channel_id=payload.channel_id
        )
        # 渠道不存在按 404 拒绝
        if channel is None:
            raise AppError("LLM_CHANNEL_NOT_FOUND", "模型渠道不存在", 404)
        # 平台托管渠道的 Key 不允许普通租户借道读取；平台租户管理员可以复用官方渠道 Key
        if channel.tenant_id != tenant_id and not (is_platform and channel.tenant_id is None):
            raise AppError("LLM_CHANNEL_READONLY", "只能复用本租户私有渠道已保存的 API Key", 403)
        # 已有加密 Key 时解密使用，不返回给桌面端
        if channel.api_key_encrypted:
            api_key = decrypt_secret(channel.api_key_encrypted)
    # 计算实际请求地址
    endpoint = models_url(payload.base_url)
    # 组装请求头：有 Key 带 Bearer，否则匿名探测（例如本地 Ollama）
    headers: dict[str, str] = {"Accept": "application/json"}
    # 有 Key 时按 OpenAI 惯例附带鉴权
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    # 创建上游客户端（测试可注入 MockTransport）
    client = (client_factory or default_discovery_client)()
    try:
        # 发送 GET 请求（不跟随重定向）
        resp = await client.get(endpoint, headers=headers)
    except httpx.HTTPError:
        # 上游不可达统一转可读错误
        raise AppError("LLM_MODELS_UNREACHABLE", "无法连接该地址，请检查 Base URL 与网络", 502)
    finally:
        # 总是释放客户端连接
        await client.aclose()
    # 401/403 通常是 Key 无效或无权限
    if resp.status_code in (401, 403):
        raise AppError(
            "LLM_MODELS_UNAUTHORIZED",
            "API Key 无效或无权限读取模型列表，请检查后重试",
            400,
        )
    # 404 通常说明该地址没有 /models 接口
    if resp.status_code == 404:
        raise AppError(
            "LLM_MODELS_ENDPOINT_NOT_FOUND",
            "该地址不支持 /models 接口，请检查 Base URL，或手动填写模型 ID",
            400,
        )
    # 其他非 2xx 按上游错误返回
    if resp.status_code >= 400:
        raise AppError(
            "LLM_MODELS_UPSTREAM_ERROR",
            f"模型服务返回错误（HTTP {resp.status_code}）",
            502,
        )
    # 解析 JSON
    try:
        data = resp.json()
    except ValueError:
        raise AppError(
            "LLM_MODELS_BAD_RESPONSE",
            "模型服务返回了无法解析的内容，无法提取模型列表",
            502,
        )
    # 提取模型 ID
    models = extract_model_ids(data)
    # 空列表说明接口不对或账号下没有可用模型
    if not models:
        raise AppError(
            "LLM_MODELS_EMPTY",
            "接口返回了空模型列表，请确认 Base URL 与 API Key 是否正确",
            400,
        )
    # 返回实际地址与模型列表
    return LlmModelDiscoverView(endpoint=endpoint, models=models)


async def select_channel(db: AsyncSession, *, tenant_id: str, model: str) -> LlmChannel:
    """按模型 ID 选渠道：租户私有渠道优先，其次权重高优先，找不到抛 404。"""
    # 查该租户可用的 active 渠道（平台托管 + 本租户私有）
    channels = await llm_repo.list_active_channels(db, tenant_id=tenant_id)
    # 只保留声明支持该模型的渠道
    matched = [item for item in channels if model in (item.models_json or [])]
    # 没有渠道可承接该模型
    if not matched:
        raise AppError("MODEL_NOT_AVAILABLE", f"模型「{model}」暂无可用渠道", 404)
    # 排序：私有渠道(0)优先于平台渠道(1)，权重高的在前，最后按名称保证稳定
    matched.sort(key=lambda item: (0 if item.tenant_id else 1, -(item.weight or 0), item.name))
    # 取排序后的第一个渠道
    return matched[0]


def _collect_text(content: Any) -> str:
    """把 OpenAI 消息 content（字符串或多段数组）压平成纯文本，用于兜底估算 token。"""
    # 字符串直接返回
    if isinstance(content, str):
        return content
    # 数组形式只取文本段
    if isinstance(content, list):
        # 收集每段文本
        parts: list[str] = []
        # 遍历每个分段
        for part in content:
            # 字典里带 text 字段才拼进来
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        # 用换行拼接
        return "\n".join(parts)
    # 其他类型按空串处理
    return ""


def _prompt_text(payload: dict[str, Any]) -> str:
    """把所有 messages 拼成一段文本，用于上游没返回 usage 时的粗略估算。"""
    # 收集每条消息的文本
    parts: list[str] = []
    # messages 是数组且元素为字典
    for message in payload.get("messages") or []:
        # 不是字典就跳过
        if isinstance(message, dict):
            # 压平当前消息内容
            parts.append(_collect_text(message.get("content")))
    # 用换行拼接全部消息
    return "\n".join(parts)


def estimate_tokens(text: str) -> int:
    """粗略估算 token 数：约 4 个字符算 1 个 token，仅在上游没返回 usage 时兜底。"""
    # 空文本记 0
    if not text:
        return 0
    # 向上取整，至少记 1
    return max(1, (len(text) + 3) // 4)


def extract_usage(
    usage: Any, payload: dict[str, Any], completion_text: str
) -> tuple[int, int]:
    """优先取上游返回的 usage，缺失时按文本长度粗略估算，返回 (输入, 输出) token 数。"""
    # 上游带了 usage 字典时优先用真实值
    if isinstance(usage, dict):
        # 取输入 token 数
        prompt_tokens = int(usage.get("prompt_tokens") or 0)
        # 取输出 token 数
        completion_tokens = int(usage.get("completion_tokens") or 0)
        # 真实值缺失时退回估算值
        if prompt_tokens > 0 or completion_tokens > 0:
            return prompt_tokens, completion_tokens
    # 兜底：按消息文本估算输入
    prompt_tokens = estimate_tokens(_prompt_text(payload))
    # 兜底：按回复文本估算输出
    completion_tokens = estimate_tokens(completion_text)
    # 返回估算结果
    return prompt_tokens, completion_tokens


def completion_text_of(data: Any) -> str:
    """从非流式响应体里提取回复文本，用于 usage 缺失时估算输出 token。"""
    # 响应不是字典就按空串处理
    if not isinstance(data, dict):
        return ""
    # 取第一条 choice 的 message.content
    choices = data.get("choices")
    # choices 须为非空数组
    if not isinstance(choices, list) or not choices:
        return ""
    # 取第一个 choice
    first = choices[0]
    # choice 不是字典就返回空串
    if not isinstance(first, dict):
        return ""
    # message 可能是字典，也可能是旧协议里的 text
    message = first.get("message")
    # 标准 chat.completions 结构
    if isinstance(message, dict):
        return _collect_text(message.get("content"))
    # 兼容补全接口的 text 字段
    text = first.get("text")
    # 是字符串就直接返回
    return text if isinstance(text, str) else ""


async def record_call(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    model: str,
    status: str,
    channel_id: str | None = None,
    device_id: str | None = None,
    error_code: str | None = None,
    streamed: bool = False,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    latency_ms: int = 0,
) -> LlmCall:
    """写一条调用记录；成功且有 token 消耗时按幂等键同步扣减额度。"""
    # 总 token = 输入 + 输出
    total_tokens = prompt_tokens + completion_tokens
    # 本次消耗额度与 token 同单位
    cost = total_tokens if status == "success" else 0
    # 写调用记录
    call = await llm_repo.create_call(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        model=model,
        status=status,
        channel_id=channel_id,
        device_id=device_id,
        error_code=error_code,
        streamed=streamed,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cost=cost,
        latency_ms=latency_ms,
    )
    # 成功调用且确实有 token 消耗时才扣额度
    if status == "success" and total_tokens > 0:
        # 用 call.id 拼幂等键，重复记账也不会重复扣费
        await usage_service.consume(
            db,
            tenant_id=tenant_id,
            user_id=user_id,
            amount=total_tokens,
            idempotency_key=f"llm_call:{call.id}",
            ref_id=call.id,
            meta={"model": model},
        )
    # 返回调用记录
    return call


async def _record_failure(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    model: str,
    error_code: str,
    channel_id: str | None,
    streamed: bool,
    latency_ms: int,
) -> None:
    """记录一次失败调用并立即提交：随后要抛 AppError，请求级事务会回滚，必须先落库。"""
    # 写失败记录，token 记 0，不扣额度
    await record_call(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        model=model,
        status="error",
        channel_id=channel_id,
        error_code=error_code,
        streamed=streamed,
        latency_ms=latency_ms,
    )
    # 先提交，避免后续抛异常导致失败记录被回滚
    await db.commit()


def _upstream_headers(api_key: str) -> dict[str, str]:
    """组装转发给上游的请求头，有 Key 才带 Authorization。"""
    # 固定 JSON 请求头
    headers: dict[str, str] = {"Content-Type": "application/json"}
    # 有 Key 时按 OpenAI 惯例带 Bearer
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    # 返回请求头
    return headers


def _parse_sse_line(line: str) -> dict[str, Any] | None:
    """解析一行 SSE data，返回事件 JSON；[DONE]、空行、注释行返回 None。"""
    # 去掉首尾空白
    stripped = line.strip()
    # 只处理 data: 开头的事件行
    if not stripped.startswith("data:"):
        return None
    # 取 data: 后面的内容
    raw = stripped[5:].strip()
    # 结束标记或空内容不解析
    if not raw or raw == "[DONE]":
        return None
    # 尝试解析 JSON
    try:
        parsed = json.loads(raw)
    except ValueError:
        # 解析失败按非事件处理，不中断转发
        return None
    # 只返回字典事件
    return parsed if isinstance(parsed, dict) else None


async def _relay_stream(
    *,
    client: httpx.AsyncClient,
    resp: httpx.Response,
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: str,
    user_id: str,
    device_id: str | None,
    channel_id: str,
    model: str,
    payload: dict[str, Any],
    started_at: float,
) -> AsyncIterator[bytes]:
    """原样转发上游 SSE 字节流，同时在流结束后解析 usage 并记账。"""
    # 跨 chunk 缓存未成行的文本，用于解析被拆包的 SSE 行
    buffer = ""
    # 最近一次出现的 usage 对象
    usage_obj: Any = None
    # 收集增量正文用于 usage 缺失时估算
    completion_parts: list[str] = []
    # 调用状态，中途断流时改为 error
    status = "success"
    # 中途断流的错误码
    error_code: str | None = None
    try:
        # 逐块读取上游字节流并原样下发
        async for chunk in resp.aiter_bytes():
            # 非空块原样转发给客户端
            if chunk:
                yield chunk
            # 增量解码（可能截断多字节字符，SSE 内容以 ASCII/JSON 转义为主，忽略解码错误即可）
            buffer += chunk.decode("utf-8", errors="ignore")
            # 按换行切出完整行逐个解析
            while "\n" in buffer:
                # 取出第一行，剩余留给下次拼接
                line, buffer = buffer.split("\n", 1)
                # 解析该行事件
                parsed = _parse_sse_line(line)
                # 非事件行跳过
                if parsed is None:
                    continue
                # 记录 usage（OpenAI 兼容流式最后一个 chunk 常见）
                if isinstance(parsed.get("usage"), dict):
                    usage_obj = parsed["usage"]
                # 收集增量文本
                for choice in parsed.get("choices") or []:
                    # choice 不是字典跳过
                    if not isinstance(choice, dict):
                        continue
                    # 取增量内容
                    delta = choice.get("delta")
                    # delta 是字典时取 content
                    if isinstance(delta, dict) and isinstance(delta.get("content"), str):
                        completion_parts.append(delta["content"])
    except httpx.HTTPError:
        # 上游中途断开：标记错误，但已下发的内容无法收回
        status = "error"
        error_code = "STREAM_INTERRUPTED"
    finally:
        # 释放上游响应和客户端连接
        await resp.aclose()
        await client.aclose()
        # 未收到 usage 时按文本粗略估算
        prompt_tokens, completion_tokens = extract_usage(
            usage_obj, payload, "".join(completion_parts)
        )
        # 计算耗时（毫秒）
        latency_ms = int((time.perf_counter() - started_at) * 1000)
        try:
            # 流式响应期间请求级依赖可能已关闭，这里开独立会话记账
            async with session_factory() as session:
                # 写调用记录并按幂等键扣额度
                await record_call(
                    session,
                    tenant_id=tenant_id,
                    user_id=user_id,
                    model=model,
                    status=status,
                    channel_id=channel_id,
                    device_id=device_id,
                    error_code=error_code,
                    streamed=True,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=latency_ms,
                )
                # 提交记账事务
                await session.commit()
        except Exception:
            # 记账失败不影响已经把内容发给客户端，静默吞掉避免中断响应
            pass


async def chat_completions(
    db: AsyncSession,
    claims: dict[str, Any],
    payload: dict[str, Any],
    *,
    client_factory: ClientFactory | None = None,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
) -> JSONResponse | StreamingResponse:
    """OpenAI 兼容 /v1/chat/completions 主流程：鉴权信息校验、选渠道、查额度、转发、记账。"""
    # 从 token claims 取租户与用户，缺任一直接拒绝
    tenant_id = claims.get("tenant_id")
    user_id = claims.get("sub")
    # 没有租户或用户说明 token 异常，不允许调用网关
    if not tenant_id or not user_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户或用户", 403)
    # 取模型 ID
    model = payload.get("model")
    # 取 messages
    messages = payload.get("messages")
    # 模型与消息为必填，缺失按 400 拒绝
    if not isinstance(model, str) or not model.strip():
        raise AppError("INVALID_REQUEST", "缺少 model 字段", 400)
    # 去掉首尾空格
    model = model.strip()
    # messages 必须是非空数组
    if not isinstance(messages, list) or not messages:
        raise AppError("INVALID_REQUEST", "缺少 messages 字段", 400)
    # 按模型选渠道（租户私有优先），没有可用渠道抛 404
    channel = await select_channel(db, tenant_id=tenant_id, model=model)
    # 校验当前账号额度：余额不足抛 402；首次访问会发放当前账号自己的试用额度
    await usage_service.check_quota(db, tenant_id, user_id)
    # 先把渠道查询/额度发放提交落库，避免流式响应期间请求事务被提前关闭导致丢失
    await db.commit()
    # 解密渠道 Key；渠道未配置 Key 时传空串（如 Ollama 本地渠道）
    api_key = decrypt_secret(channel.api_key_encrypted) if channel.api_key_encrypted else ""
    # 目标地址
    url = chat_completions_url(channel.base_url)
    # 请求头
    headers = _upstream_headers(api_key)
    # 是否流式
    streamed = bool(payload.get("stream"))
    # 用副本转发，避免修改调用方传入的数据
    upstream_payload = dict(payload)
    # 开始计时
    started_at = time.perf_counter()
    # 创建上游客户端（测试可注入 MockTransport）
    client = (client_factory or default_client_factory)()
    # 流式分支
    if streamed:
        try:
            # 先发起请求拿响应头，不立即读取正文
            request = client.build_request("POST", url, json=upstream_payload, headers=headers)
            # 流式发送请求
            resp = await client.send(request, stream=True)
        except httpx.HTTPError:
            # 连不上上游：关闭客户端，记录失败并提交
            await client.aclose()
            # 记录失败调用
            await _record_failure(
                db,
                tenant_id=tenant_id,
                user_id=user_id,
                model=model,
                error_code="UPSTREAM_UNREACHABLE",
                channel_id=channel.id,
                streamed=True,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 返回 502 给客户端
            raise AppError("LLM_UPSTREAM_UNREACHABLE", "无法连接模型服务", 502)
        # 上游返回非 2xx：读出错误后释放连接
        if resp.status_code >= 400:
            # 读掉错误响应体，释放连接
            await resp.aread()
            # 关闭上游响应
            await resp.aclose()
            # 关闭客户端
            await client.aclose()
            # 记录失败调用并提交
            await _record_failure(
                db,
                tenant_id=tenant_id,
                user_id=user_id,
                model=model,
                error_code=f"UPSTREAM_HTTP_{resp.status_code}",
                channel_id=channel.id,
                streamed=True,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 统一按 502 暴露，不把上游细节透传给客户端
            raise AppError(
                "LLM_UPSTREAM_ERROR", f"模型服务返回错误（HTTP {resp.status_code}）", 502
            )
        # 组装流式响应；记账用请求级会话工厂或默认工厂
        stream_session_factory = session_factory or async_session_factory
        # 包装 SSE 转发生成器
        generator = _relay_stream(
            client=client,
            resp=resp,
            session_factory=stream_session_factory,
            tenant_id=tenant_id,
            user_id=user_id,
            device_id=None,
            channel_id=channel.id,
            model=model,
            payload=upstream_payload,
            started_at=started_at,
        )
        # 返回 SSE 响应，关闭缓冲让流式即时下发
        return StreamingResponse(
            generator,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
    # 非流式分支：直接等上游完整返回
    try:
        # 发起普通 POST 请求
        resp = await client.post(url, json=upstream_payload, headers=headers)
    except httpx.HTTPError:
        # 连不上上游
        await client.aclose()
        # 记录失败调用并提交
        await _record_failure(
            db,
            tenant_id=tenant_id,
            user_id=user_id,
            model=model,
            error_code="UPSTREAM_UNREACHABLE",
            channel_id=channel.id,
            streamed=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
        )
        # 返回 502
        raise AppError("LLM_UPSTREAM_UNREACHABLE", "无法连接模型服务", 502)
    try:
        # 上游返回非 2xx
        if resp.status_code >= 400:
            # 记录失败调用并提交
            await _record_failure(
                db,
                tenant_id=tenant_id,
                user_id=user_id,
                model=model,
                error_code=f"UPSTREAM_HTTP_{resp.status_code}",
                channel_id=channel.id,
                streamed=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 统一按 502 暴露
            raise AppError(
                "LLM_UPSTREAM_ERROR", f"模型服务返回错误（HTTP {resp.status_code}）", 502
            )
        # 解析上游 JSON
        try:
            data = resp.json()
        except ValueError:
            # 非 JSON 响应按坏响应处理
            await _record_failure(
                db,
                tenant_id=tenant_id,
                user_id=user_id,
                model=model,
                error_code="UPSTREAM_BAD_RESPONSE",
                channel_id=channel.id,
                streamed=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 返回 502
            raise AppError("LLM_UPSTREAM_BAD_RESPONSE", "模型服务返回了无法解析的内容", 502)
        # 取上游 usage
        usage = data.get("usage") if isinstance(data, dict) else None
        # 提取回复文本用于兜底估算
        completion_text = completion_text_of(data)
        # 计算输入/输出 token
        prompt_tokens, completion_tokens = extract_usage(usage, upstream_payload, completion_text)
        # 记录成功调用并扣额度
        await record_call(
            db,
            tenant_id=tenant_id,
            user_id=user_id,
            model=model,
            status="success",
            channel_id=channel.id,
            streamed=False,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
        )
        # 提交调用记录与扣费流水
        await db.commit()
        # 原样返回 OpenAI 兼容响应
        return JSONResponse(content=data)
    finally:
        # 无论成功失败都释放上游连接
        await client.aclose()


def _channel_view(channel: LlmChannel) -> LlmChannelView:
    """ORM 渠道对象转对外视图，不暴露 API Key 密文或明文。"""
    # 组装视图
    return LlmChannelView(
        id=channel.id,
        tenant_id=channel.tenant_id,
        scope="platform" if channel.tenant_id is None else "tenant",
        name=channel.name,
        provider=channel.provider,
        base_url=channel.base_url,
        has_api_key=bool(channel.api_key_encrypted),
        models=list(channel.models_json or []),
        weight=channel.weight,
        status=channel.status,
        created_at=channel.created_at,
        updated_at=channel.updated_at,
    )


async def list_channels(db: AsyncSession, *, tenant_id: str) -> list[LlmChannelView]:
    """列出当前租户可见的模型渠道（平台托管只读 + 本租户私有）。"""
    # 查可见渠道
    channels = await llm_repo.list_visible_channels(db, tenant_id=tenant_id)
    # 转视图返回
    return [_channel_view(item) for item in channels]


async def create_channel(
    db: AsyncSession, *, tenant_id: str, payload: LlmChannelCreate, is_platform: bool = False
) -> LlmChannelView:
    """新增模型渠道，API Key 加密落库；平台租户管理员建的是官方托管渠道（全平台可见）。"""
    # 去空格后的 Key
    api_key = payload.api_key.strip()
    # Key 非空时加密
    encrypted = encrypt_secret(api_key) if api_key else ""
    # 平台租户建的渠道不绑定租户（tenant_id=None），对所有客户租户可见，即「云栖官方」渠道
    effective_tenant_id: str | None = None if is_platform else tenant_id
    # 写库；普通租户强制取 token 内租户，平台租户走托管渠道
    channel = await llm_repo.create_channel(
        db,
        tenant_id=effective_tenant_id,
        name=payload.name.strip(),
        provider=payload.provider.strip(),
        base_url=payload.base_url.strip(),
        api_key_encrypted=encrypted,
        models_json=payload.models,
        weight=payload.weight,
        status=payload.status,
    )
    # 审计渠道变更，不记录 Key
    await audit_service.record(
        db,
        action="llm.channel.created",
        tenant_id=tenant_id,
        detail={
            "channel_id": channel.id,
            "name": channel.name,
            "models": payload.models,
            "scope": "platform" if is_platform else "tenant",
        },
    )
    # 返回视图
    return _channel_view(channel)


async def update_channel(
    db: AsyncSession,
    *,
    tenant_id: str,
    channel_id: str,
    payload: LlmChannelUpdate,
    is_platform: bool = False,
) -> LlmChannelView:
    """更新模型渠道；平台托管渠道仅平台租户管理员可改，普通租户只读。"""
    # 查可见渠道
    channel = await llm_repo.get_visible_channel(db, tenant_id=tenant_id, channel_id=channel_id)
    # 不存在按 404 处理
    if channel is None:
        raise AppError("LLM_CHANNEL_NOT_FOUND", "模型渠道不存在", 404)
    # 平台托管渠道：只有平台租户管理员能改，普通租户只读
    if channel.tenant_id != tenant_id and not (is_platform and channel.tenant_id is None):
        raise AppError("LLM_CHANNEL_READONLY", "平台托管模型渠道不能由租户修改", 403)
    # 只处理显式传入字段
    fields = payload.model_fields_set
    # 逐项覆盖
    if "name" in fields and payload.name is not None:
        channel.name = payload.name.strip()
    if "provider" in fields and payload.provider is not None:
        channel.provider = payload.provider.strip()
    if "base_url" in fields and payload.base_url is not None:
        channel.base_url = payload.base_url.strip()
    if "models" in fields and payload.models is not None:
        channel.models_json = payload.models
    if "weight" in fields and payload.weight is not None:
        channel.weight = payload.weight
    if "status" in fields and payload.status is not None:
        channel.status = payload.status
    # Key：显式清空优先，其次填入新值
    if payload.clear_api_key:
        channel.api_key_encrypted = ""
    elif payload.api_key and payload.api_key.strip():
        channel.api_key_encrypted = encrypt_secret(payload.api_key.strip())
    # flush 更新
    await db.flush()
    # 刷新服务端生成的 updated_at，避免异步会话里同步访问过期属性报错
    await db.refresh(channel)
    # 审计变更
    await audit_service.record(
        db,
        action="llm.channel.updated",
        tenant_id=tenant_id,
        detail={"channel_id": channel.id, "name": channel.name, "status": channel.status},
    )
    # 返回视图
    return _channel_view(channel)


async def delete_channel(
    db: AsyncSession, *, tenant_id: str, channel_id: str, is_platform: bool = False
) -> None:
    """删除模型渠道；平台托管渠道仅平台租户管理员可删。"""
    # 查可见渠道
    channel = await llm_repo.get_visible_channel(db, tenant_id=tenant_id, channel_id=channel_id)
    # 不存在按 404 处理
    if channel is None:
        raise AppError("LLM_CHANNEL_NOT_FOUND", "模型渠道不存在", 404)
    # 平台托管渠道：只有平台租户管理员能删，普通租户不可删
    if channel.tenant_id != tenant_id and not (is_platform and channel.tenant_id is None):
        raise AppError("LLM_CHANNEL_READONLY", "平台托管模型渠道不能由租户删除", 403)
    # 删除
    await llm_repo.delete_channel(db, channel)
    # 审计删除
    await audit_service.record(
        db,
        action="llm.channel.deleted",
        tenant_id=tenant_id,
        detail={"channel_id": channel_id, "name": channel.name},
    )


async def get_tenant_settings(db: AsyncSession, *, tenant_id: str) -> LlmTenantSettingsView:
    """读取当前租户的云端模型配置（试用额度）。"""
    # 查租户级配置
    setting = await llm_repo.get_tenant_setting(db, tenant_id=tenant_id)
    # 配置存在且填了数值才算管理员手动覆盖
    is_custom = setting is not None and setting.trial_token_quota is not None
    # 生效值：手动覆盖优先，否则使用环境默认
    quota = int(setting.trial_token_quota) if is_custom and setting is not None else settings.llm_trial_token_quota
    # 组装视图
    return LlmTenantSettingsView(
        tenant_id=tenant_id,
        trial_token_quota=quota,
        default_trial_token_quota=settings.llm_trial_token_quota,
        is_custom=is_custom,
    )


async def update_tenant_settings(
    db: AsyncSession, *, tenant_id: str, user_id: str, payload: LlmTenantSettingsUpdate
) -> LlmTenantSettingsView:
    """管理员手动保存租户的单账号试用额度，并同步该租户所有已发放账号的试用流水。"""
    # 写入或更新配置表（作为该租户下每个账号的试用额度）
    await llm_repo.upsert_tenant_setting(
        db, tenant_id=tenant_id, trial_token_quota=payload.trial_token_quota
    )
    # 已发放过试用额度的账号立即调整发放流水，未发放账号则在首次访问时使用新值
    synced = await usage_service.sync_trial_grant_amount(
        db, tenant_id=tenant_id, amount=payload.trial_token_quota
    )
    # 写审计，记录新额度与同步的账号流水数量
    await audit_service.record(
        db,
        action="llm.settings.updated",
        tenant_id=tenant_id,
        user_id=user_id or None,
        detail={"trial_token_quota": payload.trial_token_quota, "trial_grants_synced": synced},
    )
    # 返回更新后的配置视图
    return await get_tenant_settings(db, tenant_id=tenant_id)


async def resolve_internal_model(db: AsyncSession, *, tenant_id: str, preferred: str = "") -> str:
    """阶段 53：为平台内部能力（培训陪练、报告质检）选模型：配置模型优先，其次租户私有渠道首个模型，再次平台渠道首个模型。"""
    # 显式配置了模型直接返回
    if preferred and preferred.strip():
        # 去空格返回
        return preferred.strip()
    # 查当前租户可用 active 渠道
    channels = await llm_repo.list_active_channels(db, tenant_id=tenant_id)
    # 排序：私有渠道优先、权重高优先、名称保证稳定
    channels.sort(key=lambda item: (0 if item.tenant_id else 1, -(item.weight or 0), item.name))
    # 找第一个非空模型
    for channel in channels:
        # 遍历渠道声明的模型列表
        for model in channel.models_json or []:
            # 去空格
            model_id = str(model).strip()
            # 非空即返回
            if model_id:
                return model_id
    # 没有任何可用模型
    raise AppError("MODEL_NOT_AVAILABLE", "当前租户没有可用的云端模型渠道，请先配置模型服务", 404)


async def complete_text(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    messages: list[dict[str, Any]],
    model: str | None = None,
    temperature: float = 0.2,
    max_tokens: int = 800,
    client_factory: ClientFactory | None = None,
) -> str:
    """阶段 53：平台内部能力调用云端模型非流式补全的复用入口（选渠道、额度校验、转发、记账同网关一致）。"""
    # 解析本次使用的模型
    resolved_model = await resolve_internal_model(
        db, tenant_id=tenant_id, preferred=(model or settings.internal_llm_model)
    )
    # 按模型选渠道
    channel = await select_channel(db, tenant_id=tenant_id, model=resolved_model)
    # 校验额度（不足抛 402）
    await usage_service.check_quota(db, tenant_id, user_id)
    # 解密渠道 Key
    api_key = decrypt_secret(channel.api_key_encrypted) if channel.api_key_encrypted else ""
    # 目标地址
    url = chat_completions_url(channel.base_url)
    # 请求头
    headers = _upstream_headers(api_key)
    # 构造非流式请求体
    payload: dict[str, Any] = {
        "model": resolved_model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
    }
    # 计时
    started_at = time.perf_counter()
    # 创建上游客户端
    client = (client_factory or default_client_factory)()
    try:
        # 发起上游请求
        resp = await client.post(url, json=payload, headers=headers)
    except httpx.HTTPError:
        # 关闭客户端
        await client.aclose()
        # 记录失败调用（不单独提交，由调用方事务统一处理）
        await record_call(
            db, tenant_id=tenant_id, user_id=user_id, model=resolved_model, status="error",
            channel_id=channel.id, error_code="UPSTREAM_UNREACHABLE", streamed=False,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
        )
        # 抛出统一错误
        raise AppError("LLM_UPSTREAM_UNREACHABLE", "无法连接模型服务", 502) from None
    try:
        # 上游返回非 2xx
        if resp.status_code >= 400:
            # 记录失败调用
            await record_call(
                db, tenant_id=tenant_id, user_id=user_id, model=resolved_model, status="error",
                channel_id=channel.id, error_code=f"UPSTREAM_HTTP_{resp.status_code}", streamed=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 抛出统一错误
            raise AppError(
                "LLM_UPSTREAM_ERROR", f"模型服务返回错误（HTTP {resp.status_code}）", 502
            )
        # 解析响应 JSON
        try:
            data = resp.json()
        except ValueError:
            # 记录坏响应
            await record_call(
                db, tenant_id=tenant_id, user_id=user_id, model=resolved_model, status="error",
                channel_id=channel.id, error_code="UPSTREAM_BAD_RESPONSE", streamed=False,
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 抛出统一错误
            raise AppError("LLM_UPSTREAM_BAD_RESPONSE", "模型服务返回了无法解析的内容", 502) from None
        # 取回复文本
        text = completion_text_of(data)
        # 取 usage
        usage = data.get("usage") if isinstance(data, dict) else None
        # 计算 token
        prompt_tokens, completion_tokens = extract_usage(usage, payload, text)
        # 记录成功调用并扣额度
        await record_call(
            db, tenant_id=tenant_id, user_id=user_id, model=resolved_model, status="success",
            channel_id=channel.id, streamed=False, prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=int((time.perf_counter() - started_at) * 1000),
        )
        # 返回文本
        return text
    finally:
        # 释放上游连接
        await client.aclose()


async def list_models(db: AsyncSession, claims: dict[str, Any]) -> dict[str, Any]:
    """返回当前租户可用模型列表（OpenAI /v1/models 兼容格式，附 scope 供桌面端分组）。"""
    # 校验身份
    tenant_id = claims.get("tenant_id")
    # 缺少租户直接拒绝
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 查当前租户 active 渠道（平台托管 + 本租户私有）
    channels = await llm_repo.list_active_channels(db, tenant_id=str(tenant_id))
    # 平台托管渠道与租户私有渠道分开，保证租户渠道的同名模型覆盖平台渠道（与调用选渠道优先级一致）
    platform_channels = [item for item in channels if item.tenant_id is None]
    # 租户私有渠道列表
    tenant_channels = [item for item in channels if item.tenant_id is not None]
    # 模型 ID -> 模型项映射，保持首次出现顺序
    models: dict[str, dict[str, Any]] = {}
    # 先收录平台渠道模型（云栖官方），再收录租户渠道模型（本租户，覆盖同名官方模型）
    for channel, scope in [*[(item, "platform") for item in platform_channels], *[(item, "tenant") for item in tenant_channels]]:
        # 逐个模型
        for model_id in channel.models_json or []:
            # 去空格
            model = str(model_id).strip()
            # 跳过空值；同名模型以租户渠道优先，这里直接覆盖已收录条目
            if not model:
                continue
            # 组装 OpenAI 兼容模型项，scope 给桌面端按「云栖官方 / 本租户」分组
            models[model] = {
                "id": model,
                "object": "model",
                "created": 0,
                "owned_by": channel.provider or scope,
                "scope": scope,
            }
    # 返回列表结构
    return {"object": "list", "data": list(models.values())}