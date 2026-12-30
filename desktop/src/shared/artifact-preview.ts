/**
 * 阶段 23：产物 HTML 预览共享常量与地址构造（主进程协议处理与渲染进程共用，单一事实来源）。
 * - 说明：通过自定义协议 fang-artifact:// 提供会话工作区内的静态文件；
 * - 这样 HTML 产物可在沙箱 iframe 中按自身 CSP 渲染脚本、样式与相对资源，而不是只显示源码。
 */

/** 产物预览自定义协议名（主进程注册与渲染层拼地址必须一致）。 */
export const ARTIFACT_PREVIEW_SCHEME = 'fang-artifact'

/** 产物预览协议固定主机名，URL 形如 fang-artifact://workspace/<conversationId>/<relativePath>。 */
export const ARTIFACT_PREVIEW_HOST = 'workspace'

/** 判断相对路径是否为 HTML 文件（统一小写比较）。 */
export function isHtmlArtifactPath(relativePath: string): boolean {
  // 取问号/井号前的纯路径部分
  return /\.(html?|xhtml)$/i.test((relativePath || '').split(/[?#]/)[0] || '')
}

/** 判断相对路径是否为 Markdown 文件。 */
export function isMarkdownArtifactPath(relativePath: string): boolean {
  // 匹配常见 Markdown 扩展名
  return /\.(md|markdown)$/i.test((relativePath || '').split(/[?#]/)[0] || '')
}

/**
 * 判断产物是否仍处于当前任务的生成过程中（供右侧工作台与产物弹窗共用，保证两处状态一致）。
 * 仅当会话运行中、产物属于智能体生成、且最近修改时间不早于本轮运行开始时间时成立；
 * 运行前已存在的历史产物与用户上传文件不会误标为「生成中」。
 * @param item 产物条目（至少包含来源与修改时间）
 * @param running 会话当前是否正在运行
 * @param startedAt 本轮运行开始的时间戳（毫秒，0 表示未知）
 */
export function isArtifactInProgress(
  item: { source?: string; modifiedAt?: string } | null | undefined,
  running: boolean,
  startedAt: number
): boolean {
  // 非运行中、无产物、非生成产物或未知开始时间都不算生成中
  if (!running || !item || item.source !== 'output' || !startedAt) return false
  // 解析文件最近修改时间
  const modified = Date.parse(item.modifiedAt || '')
  // 时间无法解析按非生成中处理
  if (!Number.isFinite(modified)) return false
  // 本轮运行开始后写入/更新的文件视为生成中
  return modified >= startedAt
}

/** 把会话 ID 与相对路径编码成自定义协议路径段，避免中文、空格、#、? 破坏 URL。 */
function encodeArtifactSegments(relativePath: string): string {
  // 统一成正斜杠后逐段编码，保留目录层级
  return (relativePath || '')
    .split('\\')
    .join('/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/**
 * 构造产物预览 URL。
 * @param conversationId 会话 ID（已登录且归属当前用户）
 * @param relativePath 相对会话工作区的路径
 * @param cacheKey 可选缓存破坏参数（通常传文件修改时间），文件更新后强制刷新 iframe
 * @param preview 是否由应用预览 iframe 加载；为 true 时协议层注入内容测量桥并支持自适应缩放
 */
export function buildArtifactPreviewUrl(
  conversationId: string,
  relativePath: string,
  cacheKey?: string | number,
  preview = false
): string {
  // 会话 ID 也做编码，避免特殊字符进入主机段之外的路径
  const conv = encodeURIComponent((conversationId || '').trim())
  // 编码相对路径各段
  const encodedPath = encodeArtifactSegments(relativePath)
  // 基础 URL
  const base = `${ARTIFACT_PREVIEW_SCHEME}://${ARTIFACT_PREVIEW_HOST}/${conv}/${encodedPath}`
  // 收集查询参数
  const query: string[] = []
  // 有缓存参数时追加 v，确保同路径文件更新后 iframe 重新加载
  if (cacheKey !== undefined && cacheKey !== null && cacheKey !== '') query.push(`v=${encodeURIComponent(String(cacheKey))}`)
  // 预览模式追加 preview=1，协议层据此注入尺寸测量桥
  if (preview) query.push('preview=1')
  // 没有查询参数直接返回基础地址
  if (query.length === 0) return base
  // 返回带查询串的地址
  return `${base}?${query.join('&')}`
}

/** 阶段 23 体验修复：注入 HTML 预览桥接脚本的标记属性，避免重复注入。 */
export const ARTIFACT_PREVIEW_BRIDGE_MARKER = 'data-fang-artifact-preview-bridge'

/**
 * 给 HTML 产物预览响应注入“内容宽度测量桥”。
 * - 只在主进程协议层按 ?preview=1 调用，原始文件与源码视图不受影响；
 * - 桥接脚本在 iframe 内测量内容最大宽度与高度，通过 postMessage 上报父页面；
 * - 父页面据此在固定宽度海报等场景自动适应宽度，并支持后续手动缩放。
 */
export function injectHtmlPreviewBridge(html: string): string {
  // 已注入过则直接返回，防止重复加载或嵌套注入
  if (html.includes(ARTIFACT_PREVIEW_BRIDGE_MARKER)) return html
  // 桥接脚本：所有通信只上报尺寸，不读取父页面数据，也不依赖 allow-same-origin
  const script = `<script ${ARTIFACT_PREVIEW_BRIDGE_MARKER}>
(function () {
  // 最近一次已上报的内容指纹，避免相同尺寸重复刷消息
  var sentKey = "";
  // 计算并上报当前内容真实占用的最大宽度与高度
  function send() {
    try {
      // 文档根节点与 body
      var de = document.documentElement;
      var body = document.body;
      // 当前 iframe 逻辑视口尺寸
      var vw = window.innerWidth || 0;
      var vh = window.innerHeight || 0;
      // 根节点与 body 的计算样式，用于识别“固定画布 + overflow:hidden”的海报页面
      var deStyle = de && window.getComputedStyle ? window.getComputedStyle(de) : null;
      var bodyStyle = body && window.getComputedStyle ? window.getComputedStyle(body) : null;
      // 根节点与 body 的布局尺寸
      var deRect = de ? de.getBoundingClientRect() : { width: 0, height: 0 };
      var bodyRect = body ? body.getBoundingClientRect() : { width: 0, height: 0 };
      // 横向是否由 html 与 body 双层裁剪（海报/幻灯片类固定画布常见写法）
      var clipX = !!(deStyle && bodyStyle && (deStyle.overflowX === "hidden" || deStyle.overflowX === "clip") && (bodyStyle.overflowX === "hidden" || bodyStyle.overflowX === "clip"));
      // 纵向是否由 html 与 body 双层裁剪
      var clipY = !!(deStyle && bodyStyle && (deStyle.overflowY === "hidden" || deStyle.overflowY === "clip") && (bodyStyle.overflowY === "hidden" || bodyStyle.overflowY === "clip"));
      // 文档滚动尺寸，至少覆盖当前视口
      var sw = Math.max(de ? de.scrollWidth : 0, body ? body.scrollWidth : 0, vw);
      var sh = Math.max(de ? de.scrollHeight : 0, body ? body.scrollHeight : 0, vh);
      // 遍历页面元素的最大右边界，处理 body 使用 overflow:hidden 时 scrollWidth 包含被裁剪装饰元素导致偏大的情况
      var maxRight = 0;
      var nodes = body ? body.querySelectorAll("*") : [];
      var limit = Math.min(nodes.length, 4000);
      for (var i = 0; i < limit; i++) {
        var rect = nodes[i].getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        var right = rect.right + (window.scrollX || 0);
        if (right > maxRight && right < 100000) maxRight = right;
      }
      // 内容宽度：html 与 body 双层裁剪的固定画布始终以设计尺寸为准（裁剪掉的装饰元素不算内容），否则取滚动宽度与元素右边界较大值
      var contentWidth = clipX
        ? Math.ceil(Math.max(deRect.width, bodyRect.width, 1))
        : Math.ceil(Math.max(sw, maxRight, 1));
      // 内容高度：固定画布以 html/body 设计高度为准，否则取滚动高度
      var contentHeight = clipY
        ? Math.ceil(Math.max(deRect.height, bodyRect.height, 1))
        : Math.ceil(Math.max(sh, 1));
      // 上报内容尺寸与逻辑视口尺寸
      var payload = {
        source: "fang-artifact-preview",
        type: "meta",
        contentWidth: contentWidth,
        contentHeight: contentHeight,
        scrollWidth: Math.ceil(sw),
        scrollHeight: Math.ceil(sh),
        viewportWidth: vw,
        viewportHeight: vh
      };
      // 内容未变化时不重复上报
      var key = JSON.stringify(payload);
      if (key === sentKey) return;
      sentKey = key;
      // 通过 postMessage 发给父页面，沙箱 opaque origin 下也能通信
      window.parent.postMessage(payload, "*");
    } catch (err) {}
  }
  // 同一帧内多次触发只测量一次
  var rafId = 0;
  function scheduleSend() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(function () { rafId = 0; send(); });
    setTimeout(send, 120);
    setTimeout(send, 600);
  }
  // 需要重新测量的入口：先清指纹，保证即使尺寸相同也能触发父页面重新拟合
  function resetAndSend() {
    sentKey = "";
    scheduleSend();
  }
  // 页面加载完成、窗口尺寸变化时重新测量
  window.addEventListener("load", resetAndSend);
  window.addEventListener("resize", resetAndSend);
  // 接收父页面主动发来的测量请求
  window.addEventListener("message", function (ev) {
    if (ev && ev.data && ev.data.source === "fang-artifact-parent" && ev.data.type === "measure") resetAndSend();
  });
  // 文档解析完成后立即测一次
  if (document.readyState === "complete") resetAndSend(); else window.addEventListener("DOMContentLoaded", resetAndSend);
  // DOM 尺寸变化时自动重新测量（忽略 ResizeObserver 不存在的老环境）
  if (typeof ResizeObserver !== "undefined") {
    try {
      var ro = new ResizeObserver(function () { scheduleSend(); });
      if (document.documentElement) ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
    } catch (err) {}
  }
  // 字体加载完成后字体宽度可能变化，补测一次
  if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
    document.fonts.ready.then(resetAndSend).catch(function () {});
  }
  // 初始化立即触发一轮测量
  resetAndSend();
})();
</script>`
  // 查找最后的 </body> 结束标签位置，优先插入到页面末尾
  const lower = html.toLowerCase()
  // 最后出现位置，避免误命中脚本字符串里的同名片段
  const bodyCloseIndex = lower.lastIndexOf('</body')
  // 命中则插在 </body> 之前
  if (bodyCloseIndex >= 0) return `${html.slice(0, bodyCloseIndex)}${script}${html.slice(bodyCloseIndex)}`
  // 没有 </body> 的片段 HTML 直接追加到末尾
  return `${html}${script}`
}

/**
 * 解析产物预览协议的 URL，得到会话 ID 与相对路径；格式非法返回 null。
 * 供主进程协议处理器使用，渲染层只负责构造。
 */
export function parseArtifactPreviewUrl(rawUrl: string): { conversationId: string; relativePath: string } | null {
  // 用标准 URL 解析，非法地址直接返回 null
  let parsed: URL
  try {
    // 解析自定义协议地址
    parsed = new URL(rawUrl)
  } catch {
    // URL 不合法
    return null
  }
  // 校验协议与主机名，防止其他协议误入
  if (parsed.protocol !== `${ARTIFACT_PREVIEW_SCHEME}:` || parsed.hostname !== ARTIFACT_PREVIEW_HOST) return null
  // 去掉开头斜杠后按 / 拆段
  const rawSegments = parsed.pathname.split('/').filter((segment) => segment.length > 0)
  // 至少需要会话 ID 与一个路径段
  if (rawSegments.length < 2) return null
  // 逐段解码，任意一段解码失败视为非法
  let decoded: string[]
  try {
    // 解码全部路径段
    decoded = rawSegments.map((segment) => decodeURIComponent(segment))
  } catch {
    // 百分号编码非法
    return null
  }
  // 第一段是会话 ID，其余拼回相对路径
  const conversationId = decoded[0].trim()
  // 剩余段组成相对路径
  const relativePath = decoded.slice(1).join('/')
  // 任意为空视为非法
  if (!conversationId || !relativePath) return null
  // 返回解析结果
  return { conversationId, relativePath }
}