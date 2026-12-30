"""阶段 43 / Stage A：自研中文法规/制度切分器。

切分顺序：
1. 按 Markdown 标题维护 heading_path；
2. 按「第X条」/「一、」或「5.2.1」条款号切出条款块（阶段 67 补齐公告/通知的「一、」条目结构）；
3. 阶段 67：跳过网页导航/页脚噪声行，并丢弃只剩元信息的空壳块；
4. 单块超过目标字数时用 LangChain RecursiveCharacterTextSplitter 兜底切成 300–500 字子块（10%–15% 重叠）；
5. 多子块且原文不超过父块上限时生成父块（parent_chunk_id 回填）；
6. 每个块生成确定性上下文头（《文档名》（文号）· 章节 · 条款 · 生效日期 · 地域）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date

from app.core.config import settings
from app.modules.knowledge import constants as C
from app.modules.knowledge.cleaner import is_meta_only_block, is_noise_line, is_tail_marker_line
from app.modules.knowledge.text_utils import approx_token_count, normalize_text

# Markdown 标题行
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
# 「第X条」条款标题（可跟在行首，可带「之一」）
ARTICLE_ZH_RE = re.compile(r"^(第[一二三四五六七八九十百千零〇两0-9]+条(?:之[一二三四五六七八九十]+)?)\s*(.*)$")
# 章节式条款号（如 5.2.1 或 3.1）
ARTICLE_NUM_RE = re.compile(r"^(\d+(?:\.\d+){1,3})\s+(\S.*)$")
# 仅包含条款号的标题（如 ## 5.1.1，后面可以没有正文）
ARTICLE_NUM_PURE_RE = re.compile(r"^(\d+(?:\.\d+){1,3})(?:\s+(.*))?$")
# 阶段 67：「一、」「二、」式公告/通知条目（只匹配行首，不含「（一）」款号）
ITEM_ZH_RE = re.compile(r"^([一二三四五六七八九十百]+)、\s*(\S.*)$")


@dataclass
class DocumentMeta:
    """切分上下文头需要的文档元数据。"""

    # 标题
    title: str = ""
    # 文号
    doc_no: str = ""
    # 生效日期
    effective_from: date | None = None
    # 适用地域
    jurisdiction: str = "全国"


@dataclass
class ChunkDraft:
    """待入库的块草稿；parent_index 指向 drafts 列表中的父块下标。"""

    # 块角色 parent / child
    role: str
    # 块正文
    content: str
    # 章节路径
    heading_path: str
    # 条款号
    article_no: str
    # 确定性上下文头
    context_prefix: str
    # 父块在 drafts 中的下标（无父块为空）
    parent_index: int | None = None
    # 子块序号（父块为 -1）
    chunk_index: int = 0
    # 估算 token 数
    token_count: int = 0
    # 扩展标记
    extra: dict = field(default_factory=dict)


@dataclass
class _Block:
    """切分中间块：一个条款或一个标题章节。"""

    # 章节路径
    heading_path: str
    # 条款号
    article_no: str
    # 文本行
    lines: list[str]


def build_context_prefix(meta: DocumentMeta, heading_path: str, article_no: str) -> str:
    """生成确定性上下文头（不调用 LLM）。"""
    # 文档名与文号
    parts: list[str] = [f"《{meta.title}》" + (f"（{meta.doc_no}）" if meta.doc_no else "")]
    # 章节路径
    if heading_path:
        # 追加章节
        parts.append(heading_path)
    # 条款号
    if article_no:
        # 追加条款
        parts.append(article_no)
    # 生效日期
    if meta.effective_from is not None:
        # 追加生效日期
        parts.append(f"生效日期 {meta.effective_from.isoformat()}")
    # 适用地域
    if meta.jurisdiction:
        # 追加地域
        parts.append(f"适用于{meta.jurisdiction}")
    # 用中点连接
    return " · ".join(parts)


def _probe_line(line: str) -> str:
    """去掉行首 Markdown 标题/加粗前缀，供条款号识别使用（阶段 67）。"""
    # 去掉标题井号前缀
    probe = re.sub(r"^#{1,6}\s+", "", line.strip())
    # 去掉 trafilatura 常给标题加的加粗标记
    probe = re.sub(r"^\*\*(.+?)\*\*$", r"\1", probe)
    # 去掉行首单独加粗符号
    probe = re.sub(r"^\*\*\s*", "", probe)
    # 返回探测文本
    return probe.strip()


def _detect_article_style(lines: list[str]) -> str:
    """判断文档用「第X条」「数字条款号」还是「一、」条目；优先级依次递减。"""
    # 统计中文条款行数
    zh_count = 0
    # 数字条款计数
    num_count = 0
    # 阶段 67：「一、」条目计数
    enum_count = 0
    # 逐行判断（跳过代码围栏）
    in_fence = False
    # 遍历
    for line in lines:
        # 代码围栏切换
        if line.strip().startswith("```"):
            # 取反
            in_fence = not in_fence
            # 跳过围栏内文本
            continue
        # 围栏内不识别条款标题
        if in_fence:
            # 继续
            continue
        # 去掉 Markdown 标题井号/加粗后再判断条款标题
        probe = _probe_line(line)
        # 命中第X条
        if ARTICLE_ZH_RE.match(probe):
            # 计数加一
            zh_count += 1
        # 命中数字条款
        elif ARTICLE_NUM_RE.match(probe):
            # 计数加一
            num_count += 1
        # 阶段 67：命中「一、」条目
        elif ITEM_ZH_RE.match(probe):
            # 条目计数加一
            enum_count += 1
    # 有第X条就用它
    if zh_count > 0:
        # 返回中文条款风格
        return "zh"
    # 至少两条数字条款才启用，避免误切普通列表
    if num_count >= 2:
        # 返回数字条款风格
        return "num"
    # 阶段 67：至少两条「一、」条目才启用，避免把偶尔一行列表误当条款
    if enum_count >= 2:
        # 返回条目风格
        return "enum"
    # 否则无条款
    return "none"


def _match_article(line: str, style: str) -> tuple[str, str] | None:
    """尝试把一行识别为条款起始，返回 (条款号, 该行正文)。"""
    # 无条款风格直接不匹配
    if style == "none":
        # 返回空
        return None
    # 去掉行首空白
    stripped = line.strip()
    # 去掉标题/加粗前缀后的探测文本
    probe = _probe_line(stripped)
    # 中文条款匹配
    if style == "zh":
        # 匹配第X条
        matched = ARTICLE_ZH_RE.match(probe)
        # 命中返回条款号与整行
        if matched:
            # 条款号与正文
            return matched.group(1), stripped
        # 未命中
        return None
    # 阶段 67：「一、」条目匹配
    if style == "enum":
        # 匹配行首「一、」
        matched = ITEM_ZH_RE.match(probe)
        # 命中返回带顿号的条目号与整行
        if matched:
            # 条目号统一带顿号，保持与原文一致
            return f"{matched.group(1)}、", stripped
        # 未命中
        return None
    # 数字条款匹配
    matched = ARTICLE_NUM_RE.match(probe)
    # 命中返回条款号与整行
    if matched:
        # 条款号与正文
        return matched.group(1), stripped
    # 未命中
    return None


def _split_blocks(markdown: str) -> tuple[list[_Block], int]:
    """把 Markdown 切成条款/章节块，返回 (块列表, 子块目标上限)。"""
    # 规范化文本
    text = normalize_text(markdown)
    # 按行拆分
    lines = text.split("\n")
    # 判断条款风格
    style = _detect_article_style(lines)
    # 标题栈：(级别, 文本)
    heading_stack: list[tuple[int, str]] = []
    # 已完成块
    blocks: list[_Block] = []
    # 当前块缓存
    current: _Block | None = None
    # 代码围栏状态
    in_fence = False

    def flush() -> None:
        """把当前缓存块落为块列表。"""
        # 引用外层变量
        nonlocal current
        # 有当前块才处理
        if current is not None:
            # 拼接并清理
            body = "\n".join(current.lines).strip()
            # 有正文才保留
            if body:
                # 追加块
                blocks.append(_Block(current.heading_path, current.article_no, body.split("\n")))
        # 清空当前块
        current = None

    # 逐行扫描
    for line in lines:
        # 围栏切换
        if line.strip().startswith("```"):
            # 取反
            in_fence = not in_fence
            # 围栏行归入当前块
            if current is None:
                # 无当前块时新建（继承当前标题）
                current = _Block(_current_heading(heading_stack), "", [])
            # 追加行
            current.lines.append(line)
            # 继续下一行
            continue
        # 围栏内文本原样归入当前块
        if in_fence:
            # 无当前块时新建
            if current is None:
                # 继承当前标题
                current = _Block(_current_heading(heading_stack), "", [])
            # 追加行
            current.lines.append(line)
            # 继续
            continue
        # 阶段 67：网页导航/工具栏/页脚噪声行直接跳过（含被标成标题的「分享到」等）
        if line.strip() and is_noise_line(line):
            # 尾部门户区标记（相关文章/免责声明等）出现在已切出的正文条款之后时，后续都是推荐链接，停止扫描
            if (blocks or (current is not None and current.article_no)) and is_tail_marker_line(line):
                # 结束正文扫描
                break
            # 丢弃普通噪声行
            continue
        # 标题行
        heading = HEADING_RE.match(line.strip())
        # 标题行会结束当前块；若标题本身就是条款号（如 ## 第一条 / ### 5.2.1）则切为条款块
        if heading:
            # 冲刷当前块
            flush()
            # 标题级别
            level = len(heading.group(1))
            # 标题文本
            title = heading.group(2).strip()
            # 标题是否为中文条款
            zh_heading = ARTICLE_ZH_RE.match(title)
            # 标题是否为数字条款（允许仅条款号无正文）
            num_heading = ARTICLE_NUM_RE.match(title) or ARTICLE_NUM_PURE_RE.match(title)
            # 阶段 67：标题是否为「一、」条目
            enum_heading = ITEM_ZH_RE.match(title)
            # 标题即条款：不压入标题栈，按条款块处理
            if zh_heading or num_heading or enum_heading:
                # 条款号（中文条款 / 数字条款 / 条目号带顿号）
                if zh_heading:
                    # 第X条条款号
                    article_no = zh_heading.group(1)
                elif num_heading:
                    # 数字条款号
                    article_no = num_heading.group(1)
                else:
                    # 「一、」条目号统一带顿号
                    article_no = f"{enum_heading.group(1)}、"
                # 新建条款块（首行保留原始标题文本）
                current = _Block(_current_heading(heading_stack), article_no, [title])
                # 跳到下一行
                continue
            # 弹出级别 >= 当前级别的旧标题
            while heading_stack and heading_stack[-1][0] >= level:
                # 弹出
                heading_stack.pop()
            # 压入新标题
            heading_stack.append((level, title))
            # 标题本身作为章节前言块（后续紧跟的正文会追加进去）
            current = _Block(_current_heading(heading_stack), "", [])
            # 继续
            continue
        # 条款行
        article = _match_article(line, style)
        # 命中条款起始
        if article:
            # 结束上一块
            flush()
            # 条款号与首行
            article_no, first_line = article
            # 新建条款块
            current = _Block(_current_heading(heading_stack), article_no, [first_line])
            # 继续
            continue
        # 普通正文行
        if current is None:
            # 新建章节前言块
            current = _Block(_current_heading(heading_stack), "", [])
        # 追加正文行
        current.lines.append(line)
    # 结束冲刷
    flush()
    # 返回块与目标长度
    return blocks, settings.knowledge_chunk_max_chars


def _current_heading(stack: list[tuple[int, str]]) -> str:
    """把标题栈拼成 heading_path（去掉 Markdown # 层级）。"""
    # 以 > 连接各级标题
    return " > ".join(text for _, text in stack)


def _split_child_text(text: str, max_chars: int, overlap: int) -> list[str]:
    """超长块用 LangChain 递归字符切分器兜底切成子块。"""
    # 调用隔离在 retrievers/langchain_impl 的切分函数（业务代码不直接 import langchain）
    from app.modules.knowledge.retrievers.langchain_impl import split_text_recursive

    # 拿到递归切分结果
    pieces = split_text_recursive(text, chunk_size=max_chars, chunk_overlap=overlap)
    # 清理空白块
    cleaned = [piece.strip() for piece in pieces if piece and piece.strip()]
    # 过滤掉过短噪声块（Markdown 分隔线等）
    result = [piece for piece in cleaned if len(piece) >= max(8, settings.knowledge_chunk_min_chars // 6)]
    # 全部被过滤时保留原文切分结果兜底
    return result or [text.strip()]


def _enforce_token_limit(text: str, max_tokens: int) -> list[str]:
    """对估算 token 超限的子块做硬切分，保证不超过模型上限。"""
    # 未超限直接返回
    if approx_token_count(text) <= max_tokens:
        # 单块返回
        return [text]
    # 按字符滑动硬切
    pieces: list[str] = []
    # 起点
    start = 0
    # 每次切 max_tokens 个字符（中文 1 字约 1 token）
    step = max(50, max_tokens)
    # 循环切分
    while start < len(text):
        # 取一段
        pieces.append(text[start : start + step].strip())
        # 前进
        start += step
    # 过滤空块
    return [piece for piece in pieces if piece]


def split_document(markdown: str, meta: DocumentMeta) -> list[ChunkDraft]:
    """把文档 Markdown 切成待入库的父子块草稿列表。"""
    # 切块
    blocks, max_chars = _split_blocks(markdown)
    # 重叠字数
    overlap = settings.knowledge_chunk_overlap_chars
    # 最大 token
    max_tokens = settings.knowledge_chunk_max_tokens
    # 草稿结果（父块在前、子块紧跟其父块）
    drafts: list[ChunkDraft] = []
    # 子块全局序号
    child_index = 0
    # 处理每个块
    for block in blocks:
        # 块全文
        text = "\n".join(block.lines).strip()
        # 跳过空块
        if not text:
            # 继续
            continue
        # 阶段 67：无条款号的空壳块若只剩通过说明/日期等元信息，不作为检索单元
        if not block.article_no and is_meta_only_block(text):
            # 丢弃纯元信息块
            continue
        # 生成上下文头
        prefix = build_context_prefix(meta, block.heading_path, block.article_no)
        # 按目标字数切子块
        if len(text) <= max_chars:
            # 短块单子块
            raw_children = [text]
        else:
            # 长块递归切分
            raw_children = _split_child_text(text, max_chars, overlap)
        # 对每个子块做 token 上限保护并展开
        children: list[str] = []
        # 遍历原始子块
        for piece in raw_children:
            # 超限硬切
            children.extend(_enforce_token_limit(piece, max_tokens))
        # 清理空串
        children = [child for child in children if child and child.strip()]
        # 无有效子块则跳过
        if not children:
            # 继续
            continue
        # 多子块时生成父块
        parent_index: int | None = None
        # 子块数超过 1 且原文不超过父块上限才需要父块回填（阶段 67：避免整篇长公告生成超大父块）
        if len(children) > 1 and len(text) <= settings.knowledge_parent_max_chars:
            # 父块下标为当前草稿数
            parent_index = len(drafts)
            # 追加父块草稿
            drafts.append(
                ChunkDraft(
                    # 父块角色
                    role=C.CHUNK_ROLE_PARENT,
                    # 父块正文为条款/章节全文
                    content=text,
                    # 章节路径
                    heading_path=block.heading_path,
                    # 条款号
                    article_no=block.article_no,
                    # 上下文头
                    context_prefix=prefix,
                    # 父块无父
                    parent_index=None,
                    # 父块不占子块序号
                    chunk_index=-1,
                    # token 估算
                    token_count=approx_token_count(text),
                )
            )
        # 逐子块追加草稿
        for child in children:
            # 追加子块
            drafts.append(
                ChunkDraft(
                    # 子块角色
                    role=C.CHUNK_ROLE_CHILD,
                    # 子块正文
                    content=child,
                    # 章节路径
                    heading_path=block.heading_path,
                    # 条款号
                    article_no=block.article_no,
                    # 上下文头
                    context_prefix=prefix,
                    # 指向父块下标
                    parent_index=parent_index,
                    # 子块顺序号
                    chunk_index=child_index,
                    # token 估算
                    token_count=approx_token_count(child),
                )
            )
            # 序号递增
            child_index += 1
    # 返回草稿
    return drafts