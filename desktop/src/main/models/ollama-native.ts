/**
 * 阶段 21S：本机 Ollama 原生协议适配层。
 * 原因：Ollama 的 OpenAI 兼容 /v1/chat/completions 接口不支持设置 num_ctx，默认只按 4096 tokens 截断，
 * 会让系统提示词、工具定义与历史消息被静默截掉；这里把请求改写到原生 /api/chat 并显式传 num_ctx，
 * 再把原生 NDJSON 响应流转回 OpenAI SSE 格式，AI SDK 其余调用方无需感知。
 */

/** 兼容 AI SDK 的 fetch 函数签名。 */
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** 判断值是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  // 排除 null 与数组
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 安全解析 JSON 字符串，失败返回 fallback。 */
function safeJsonParse<T>(text: string, fallback: T): T {
  // 解析失败直接回退
  try {
    // 标准 JSON 解析
    return JSON.parse(text) as T
  } catch {
    // 返回兜底值
    return fallback
  }
}

/** 从 OpenAI 多模态内容中拆出纯文本与 Ollama 需要的 base64 图片列表。 */
function extractTextAndImages(content: unknown): { text: string; images: string[] } {
  // 纯字符串直接返回文本
  if (typeof content === 'string') return { text: content, images: [] }
  // 空内容返回空文本
  if (!Array.isArray(content)) return { text: '', images: [] }
  // 文本片段集合
  const textParts: string[] = []
  // 图片 base64 集合
  const images: string[] = []
  // 遍历内容片段
  for (const part of content) {
    // 忽略非对象片段
    if (!isRecord(part)) continue
    // 文本片段
    if (part.type === 'text' && typeof part.text === 'string') {
      // 收集文本
      textParts.push(part.text)
      // 兼容 OpenAI 的 image_url 片段
    } else if (part.type === 'image_url') {
      // 读取嵌套 url
      const urlValue = isRecord(part.image_url) ? part.image_url.url : part.image_url
      // 只接受 data URL 并取逗号后的 base64
      if (typeof urlValue === 'string' && urlValue.includes(',')) {
        // 去掉 data:image/...;base64, 前缀
        images.push(urlValue.slice(urlValue.indexOf(',') + 1))
      }
      // 兼容 AI SDK 直接传 image 字段
    } else if (part.type === 'image' && typeof part.image === 'string') {
      // 已经是 base64 或 data URL
      const image = part.image.includes(',') ? part.image.slice(part.image.indexOf(',') + 1) : part.image
      // 收集图片
      images.push(image)
    }
  }
  // 用换行拼接文本片段
  return { text: textParts.join('\n'), images }
}

/** 把 OpenAI 风格的 tool_calls 参数对象/字符串转成 Ollama 要求的 arguments 对象。 */
function normalizeToolArguments(value: unknown): Record<string, unknown> {
  // 对象原样使用
  if (isRecord(value)) return value
  // 字符串尝试按 JSON 解析
  if (typeof value === 'string') {
    // 解析为对象才返回
    const parsed = safeJsonParse<unknown>(value, {})
    // 只接受对象
    if (isRecord(parsed)) return parsed
  }
  // 兜底空对象
  return {}
}

/** 把 OpenAI 兼容消息数组转换为 Ollama 原生 /api/chat 的 messages。 */
export function toOllamaNativeMessages(messages: unknown): Array<Record<string, unknown>> {
  // 非数组返回空数组
  if (!Array.isArray(messages)) return []
  // 记录 tool_call_id → 工具名，供 tool 结果消息回填 tool_name
  const toolNameById = new Map<string, string>()
  // 输出原生消息
  const nativeMessages: Array<Record<string, unknown>> = []
  // 逐条转换
  for (const raw of messages) {
    // 跳过非法消息
    if (!isRecord(raw)) continue
    // 读取角色
    const role = String(raw.role ?? 'user')
    // 拆出文本与图片
    const { text, images } = extractTextAndImages(raw.content)
    // 基础消息结构
    const message: Record<string, unknown> = { role, content: text }
    // 有图片时附加 images 字段（Ollama 原生格式）
    if (images.length > 0) message.images = images
    // 助手消息携带工具调用时转换格式
    if (role === 'assistant' && Array.isArray(raw.tool_calls)) {
      // 转换每个工具调用
      const toolCalls: Array<Record<string, unknown>> = []
      // 遍历工具调用
      for (const call of raw.tool_calls) {
        // 跳过非法项
        if (!isRecord(call)) continue
        // 读取函数体
        const fn = isRecord(call.function) ? call.function : {}
        // 读取工具名
        const name = typeof fn.name === 'string' ? fn.name : ''
        // 跳过无名称调用
        if (!name) continue
        // 记录 id 与工具名的映射
        if (typeof call.id === 'string' && call.id) toolNameById.set(call.id, name)
        // 追加原生工具调用结构
        toolCalls.push({ function: { name, arguments: normalizeToolArguments(fn.arguments) } })
      }
      // 有有效调用时写入消息
      if (toolCalls.length > 0) message.tool_calls = toolCalls
    }
    // 工具结果消息补充 tool_name
    if (role === 'tool') {
      // 优先用消息自带的 tool_name
      const explicitName = typeof raw.tool_name === 'string' ? raw.tool_name : ''
      // 其次用 tool_call_id 反查
      const mappedName =
        explicitName || (typeof raw.tool_call_id === 'string' ? toolNameById.get(raw.tool_call_id) ?? '' : '')
      // 命中时写入 tool_name
      if (mappedName) message.tool_name = mappedName
    }
    // 追加到输出
    nativeMessages.push(message)
  }
  // 返回原生消息数组
  return nativeMessages
}

/** 把 OpenAI 兼容 chat 请求体转换为 Ollama 原生 /api/chat 请求体，并注入 num_ctx。 */
export function buildOllamaNativePayload(payload: Record<string, unknown>, numCtx: number): Record<string, unknown> {
  // 原生 options 对象
  const options: Record<string, unknown> = { num_ctx: numCtx }
  // 透传温度到原生 options
  if (typeof payload.temperature === 'number') options.temperature = payload.temperature
  // 透传 top_p 到原生 options
  if (typeof payload.top_p === 'number') options.top_p = payload.top_p
  // max_tokens 映射为原生 num_predict
  if (typeof payload.max_tokens === 'number') options.num_predict = payload.max_tokens
  // 基础原生请求体
  const native: Record<string, unknown> = {
    model: payload.model,
    messages: toOllamaNativeMessages(payload.messages),
    stream: payload.stream !== false,
    options
  }
  // 透传工具定义（格式与 OpenAI function schema 一致）
  if (Array.isArray(payload.tools) && payload.tools.length > 0) native.tools = payload.tools
  // 结构化输出映射：OpenAI json_object / json_schema → Ollama format
  if (isRecord(payload.response_format)) {
    // json_object 对应原生 format: 'json'
    if (payload.response_format.type === 'json_object') native.format = 'json'
    // json_schema 提取内部 schema
    else if (payload.response_format.type === 'json_schema' && isRecord(payload.response_format.json_schema)) {
      // 写入 JSON schema
      native.format = payload.response_format.json_schema.schema ?? 'json'
    }
  }
  // 返回原生请求体
  return native
}

/** 构造 OpenAI SSE 数据块。 */
function makeSseChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null
): string {
  // 标准 OpenAI chat.completion.chunk 结构
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  })}\n\n`
}

/** 把 Ollama 原生工具调用数组转换为 OpenAI 流式 tool_calls 增量。 */
function toOpenAiToolCallDeltas(toolCalls: unknown, startIndex: number, idPrefix: string): Array<Record<string, unknown>> {
  // 非数组返回空
  if (!Array.isArray(toolCalls)) return []
  // 输出增量集合
  const deltas: Array<Record<string, unknown>> = []
  // 记录偏移
  let offset = 0
  // 遍历原生调用
  for (const raw of toolCalls) {
    // 跳过非法项
    if (!isRecord(raw)) continue
    // 读取函数体
    const fn = isRecord(raw.function) ? raw.function : {}
    // 读取工具名
    const name = typeof fn.name === 'string' ? fn.name : ''
    // 无名称跳过
    if (!name) continue
    // 参数转成 JSON 字符串（OpenAI 流式协议要求）
    const args = normalizeToolArguments(fn.arguments)
    // 当前索引
    const index = startIndex + offset
    // 追加 OpenAI 增量结构
    deltas.push({
      index,
      id: `${idPrefix}_${index}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) }
    })
    // 偏移加一
    offset += 1
  }
  // 返回增量列表
  return deltas
}

/** 把原生响应中的 usage 字段转换成 OpenAI usage。 */
function toOpenAiUsage(chunk: Record<string, unknown>): Record<string, number> | null {
  // 读取 prompt_eval_count
  const promptTokens = typeof chunk.prompt_eval_count === 'number' ? chunk.prompt_eval_count : null
  // 读取 eval_count
  const completionTokens = typeof chunk.eval_count === 'number' ? chunk.eval_count : null
  // 两者都没有时不输出 usage
  if (promptTokens === null && completionTokens === null) return null
  // 缺失按 0 处理
  const prompt = promptTokens ?? 0
  // 缺失按 0 处理
  const completion = completionTokens ?? 0
  // 返回 OpenAI 字段名
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

/** 把 Ollama /api/chat 的 NDJSON 流转换成 OpenAI SSE 流。 */
function createOpenAiSseStream(upstream: Response, model: string): ReadableStream<Uint8Array> {
  // 读取上游响应体
  const reader = upstream.body?.getReader()
  // 文本解码器
  const decoder = new TextDecoder()
  // 文本编码器
  const encoder = new TextEncoder()
  // 本次响应唯一 ID
  const responseId = `chatcmpl-ollama-${Date.now().toString(36)}`
  // 创建时间戳
  const created = Math.floor(Date.now() / 1000)
  // 累计已解析但未换行的缓冲
  let buffer = ''
  // 已发出的工具调用总数（作为下一工具调用 index 起点）
  let toolCallCount = 0
  // 是否已看到工具调用
  let sawToolCall = false
  // 是否已经发送结束块
  let finished = false
  // 返回基于拉取的 SSE ReadableStream
  return new ReadableStream<Uint8Array>({
    // 每次拉取读取一块上游数据并转换
    async pull(controller) {
      // 没有响应体直接正常结束
      if (!reader) {
        // 发送结束标记
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        // 关闭流
        controller.close()
        // 结束本次拉取
        return
      }
      // 循环读取直到产生输出或流结束
      while (true) {
        // 读取一块
        const { done, value } = await reader.read()
        // 上游结束
        if (done) {
          // 处理残留缓冲
          buffer += decoder.decode()
          // 取出残留行
          const tail = buffer.trim()
          // 清空缓冲
          buffer = ''
          // 尝试解析残留行
          if (tail) {
            // 逐行解析（防止最后一个块没有换行）
            for (const line of tail.split('\n')) {
              // 去掉首尾空白
              const trimmed = line.trim()
              // 跳过空行
              if (!trimmed) continue
              // 解析 JSON 行
              const parsed = safeJsonParse<Record<string, unknown> | null>(trimmed, null)
              // 非法行跳过
              if (!parsed) continue
              // 处理该原生块（未结束时仍可能带 done=true）
              const contents = parsed.message && isRecord(parsed.message) ? parsed.message.content : ''
              // 有正文时补发文本增量
              if (typeof contents === 'string' && contents) {
                // 发送文本增量
                controller.enqueue(encoder.encode(makeSseChunk(responseId, created, model, { content: contents }, null)))
              }
              // 处理工具调用增量
              if (parsed.message && isRecord(parsed.message) && Array.isArray(parsed.message.tool_calls)) {
                // 转换工具调用增量
                const deltas = toOpenAiToolCallDeltas(parsed.message.tool_calls, toolCallCount, responseId)
                // 逐个发送
                for (const delta of deltas) {
                  // 发送工具调用增量
                  controller.enqueue(
                    encoder.encode(makeSseChunk(responseId, created, model, { tool_calls: [delta] }, null))
                  )
                }
                // 累加工具调用数
                toolCallCount += deltas.length
                // 标记出现过工具调用
                sawToolCall = sawToolCall || deltas.length > 0
              }
            }
          }
          // 未结束则补一个 stop 结束块
          if (!finished) {
            // 发送结束块
            controller.enqueue(
              encoder.encode(makeSseChunk(responseId, created, model, {}, sawToolCall ? 'tool_calls' : 'stop'))
            )
            // 标记结束
            finished = true
          }
          // 发送 SSE 结束标记
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          // 关闭流
          controller.close()
          // 结束本次拉取
          return
        }
        // 追加文本到缓冲
        buffer += decoder.decode(value, { stream: true })
        // 查找换行位置
        let newlineIndex = buffer.indexOf('\n')
        // 逐行处理当前缓冲内完整行
        while (newlineIndex >= 0) {
          // 取出当前行
          const line = buffer.slice(0, newlineIndex).trim()
          // 截掉已处理部分
          buffer = buffer.slice(newlineIndex + 1)
          // 更新下一个换行位置
          newlineIndex = buffer.indexOf('\n')
          // 跳过空行
          if (!line) continue
          // 解析 JSON 行
          const chunk = safeJsonParse<Record<string, unknown> | null>(line, null)
          // 非法行跳过
          if (!chunk) continue
          // 原生错误对象转换为 OpenAI 错误事件
          if (chunk.error) {
            // 发送错误数据块
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ error: { message: String(chunk.error), type: 'ollama_error' } })}\n\n`)
            )
            // 发送结束标记
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            // 关闭流
            controller.close()
            // 标记结束
            finished = true
            // 结束本次拉取
            return
          }
          // 读取原生消息体
          const message = isRecord(chunk.message) ? chunk.message : {}
          // 读取正文
          const content = typeof message.content === 'string' ? message.content : ''
          // 有正文时发送文本增量
          if (content) {
            // 发送 OpenAI 文本增量
            controller.enqueue(encoder.encode(makeSseChunk(responseId, created, model, { content }, null)))
          }
          // 处理工具调用
          if (Array.isArray(message.tool_calls)) {
            // 转换工具调用增量
            const deltas = toOpenAiToolCallDeltas(message.tool_calls, toolCallCount, responseId)
            // 逐个发送
            for (const delta of deltas) {
              // 发送工具调用增量
              controller.enqueue(
                encoder.encode(makeSseChunk(responseId, created, model, { tool_calls: [delta] }, null))
              )
            }
            // 累加已发送数量
            toolCallCount += deltas.length
            // 标记出现过工具调用
            sawToolCall = sawToolCall || deltas.length > 0
          }
          // 原生流结束块
          if (chunk.done === true) {
            // 发送结束块
            controller.enqueue(
              encoder.encode(makeSseChunk(responseId, created, model, {}, sawToolCall ? 'tool_calls' : 'stop'))
            )
            // 读取 usage
            const usage = toOpenAiUsage(chunk)
            // 有 usage 时追加 usage 块（choices 为空）
            if (usage) {
              // 发送 usage 数据块
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ id: responseId, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`
                )
              )
            }
            // 标记结束
            finished = true
            // 发送 SSE 结束标记
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            // 关闭流
            controller.close()
            // 结束本次拉取
            return
          }
        }
        // 当前已读数据中所有完整行都处理完毕后返回，让 backpressure 生效
        return
      }
    },
    // 消费者取消时同步取消上游请求
    cancel() {
      // 忽略取消失败
      reader?.cancel().catch(() => undefined)
    }
  })
}

/** 把 Ollama 原生非流式响应转换成 OpenAI chat.completion 结构。 */
function convertNativeCompletion(data: Record<string, unknown>, model: string): Record<string, unknown> {
  // 读取原生消息
  const message = isRecord(data.message) ? data.message : {}
  // 读取正文
  const content = typeof message.content === 'string' ? message.content : ''
  // 响应唯一 ID
  const responseId = `chatcmpl-ollama-${Date.now().toString(36)}`
  // 创建时间戳
  const created = Math.floor(Date.now() / 1000)
  // 工具调用集合
  const toolCalls: Array<Record<string, unknown>> = []
  // 转换原生工具调用
  if (Array.isArray(message.tool_calls)) {
    // 逐个转换
    for (let index = 0; index < message.tool_calls.length; index += 1) {
      // 读取当前调用
      const raw = message.tool_calls[index]
      // 跳过非法项
      if (!isRecord(raw)) continue
      // 读取函数体
      const fn = isRecord(raw.function) ? raw.function : {}
      // 读取工具名
      const name = typeof fn.name === 'string' ? fn.name : ''
      // 跳过无名称项
      if (!name) continue
      // 追加 OpenAI 工具调用结构（arguments 为 JSON 字符串）
      toolCalls.push({
        id: `${responseId}_${toolCalls.length}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(normalizeToolArguments(fn.arguments)) }
      })
    }
  }
  // 读取 usage
  const usage = toOpenAiUsage(data)
  // 返回 OpenAI 完整响应结构
  return {
    id: responseId,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: content || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
        },
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop'
      }
    ],
    ...(usage ? { usage } : {})
  }
}

/** 创建本机 Ollama 原生协议 fetch：改写对话请求到 /api/chat 并注入 num_ctx。 */
export function createOllamaNativeFetch(numCtx: number, baseFetch: FetchLike = fetch): FetchLike {
  // 返回包装后的 fetch
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // 构造请求对象便于读取 URL 与方法
    const request = new Request(input, init)
    // 解析地址
    const url = new URL(request.url)
    // 只拦截 OpenAI 兼容的 chat/completions 请求，其余原样转发
    if (request.method !== 'POST' || !/\/chat\/completions\/?$/.test(url.pathname)) {
      // 原样调用底层 fetch
      return baseFetch(input, init)
    }
    // 读取原始 JSON 请求体
    const rawBody = await request.text()
    // 解析请求体
    const payload = safeJsonParse<Record<string, unknown> | null>(rawBody, null)
    // 解析失败原样转发，不破坏错误处理
    if (!payload) return baseFetch(input, init)
    // 判断是否流式
    const wantsStream = payload.stream !== false
    // 构造原生 payload 并注入 num_ctx
    const nativePayload = buildOllamaNativePayload({ ...payload, stream: wantsStream }, numCtx)
    // 原生地址：把 /v1/chat/completions 替换为 /api/chat，保留前缀路径
    const nativePath = url.pathname.replace(/\/v1\/chat\/completions\/?$/, '/api/chat')
    // 拼接原生 URL
    const nativeUrl = `${url.origin}${nativePath}`
    // 发起原生请求
    const upstream = await baseFetch(nativeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(nativePayload),
      signal: request.signal
    })
    // 上游失败时转成 OpenAI 错误结构，保持 AI SDK 的错误处理路径一致
    if (!upstream.ok) {
      // 读取错误正文
      const errorText = await upstream.text()
      // 返回标准错误 JSON
      return new Response(
        JSON.stringify({
          error: {
            message: errorText || `Ollama 请求失败（HTTP ${upstream.status}）`,
            type: 'ollama_error',
            code: upstream.status
          }
        }),
        { status: upstream.status, headers: { 'content-type': 'application/json' } }
      )
    }
    // 读取模型名用于回填响应
    const modelName = typeof nativePayload.model === 'string' ? nativePayload.model : ''
    // 非流式请求直接转换完整响应
    if (!wantsStream) {
      // 读取原生 JSON
      const data = safeJsonParse<Record<string, unknown>>(await upstream.text(), {})
      // 返回 OpenAI 结构
      return new Response(JSON.stringify(convertNativeCompletion(data, modelName)), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    // 流式请求包装为 OpenAI SSE 流
    return new Response(createOpenAiSseStream(upstream, modelName), {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache'
      }
    })
  }
}