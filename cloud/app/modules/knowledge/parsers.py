"""阶段 43 / Stage A：中文法规/制度文档解析器。

P0 只支持电子文档：
- .md/.markdown/.txt：直接按文本解码（UTF-8，失败回退 GB18030）；
- .html/.htm：优先懒加载 Docling（未安装时用标准库提取正文并保留标题层级）；
- .pdf：PyMuPDF（fitz）提取文本；
- .docx：标准库 zipfile + XML 提取段落与表格为 Markdown；
- Docling 仅在已安装时懒加载用于 HTML/DOCX 的版式解析，不作为硬依赖。
扫描件 OCR 与复杂表格解析放 P2。
"""

from __future__ import annotations

import io
import re
import zipfile
from html.parser import HTMLParser
from pathlib import PurePosixPath
from xml.etree import ElementTree

from app.core.errors import AppError
from app.modules.knowledge import constants as C
from app.modules.knowledge.cleaner import clean_web_text, extract_web_content
from app.modules.knowledge.text_utils import normalize_text


def _decode_text(data: bytes) -> str:
    """按 UTF-8 → GB18030 依次尝试解码文本。"""
    # 优先 UTF-8（含 BOM 处理）
    try:
        # 解码并去 BOM
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        # 回退 GB18030（中文 Windows 常见编码）
        return data.decode("gb18030", errors="replace")


class _HtmlToMarkdown(HTMLParser):
    """轻量 HTML→Markdown：保留标题、段落与列表结构，供 Docling 不可用时兜底。"""

    def __init__(self) -> None:
        # 初始化父类
        super().__init__()
        # 收集输出片段
        self.parts: list[str] = []
        # 记录当前是否在忽略标签（script/style）
        self._skip_depth = 0
        # 标题标签栈
        self._heading_level = 0
        # 当前行内文本缓冲
        self._buffer: list[str] = []

    def _flush(self) -> None:
        """把缓冲文本作为一个段落写出。"""
        # 拼接并清理空白
        text = collapse_inline("".join(self._buffer))
        # 清空缓冲
        self._buffer.clear()
        # 有内容才输出
        if text:
            # 追加段落与空行
            self.parts.append(text)
            self.parts.append("\n\n")

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        # script/style 内容忽略
        if tag in ("script", "style"):
            # 记录忽略层级
            self._skip_depth += 1
            # 返回
            return
        # 标题标签
        if re.fullmatch(r"h[1-6]", tag):
            # 先冲刷已有段落
            self._flush()
            # 记录标题级别
            self._heading_level = int(tag[1])
            # 输出 # 前缀
            self.parts.append("#" * self._heading_level + " ")
        # 段落/列表项/换行
        elif tag in ("p", "li", "br", "div", "tr"):
            # 先冲刷已有段落
            self._flush()
            # 列表项加 - 前缀
            if tag == "li":
                # 前缀
                self.parts.append("- ")
            # 表格行前加分隔提示
            elif tag == "tr":
                # 行分隔
                self.parts.append("| ")

    def handle_endtag(self, tag: str) -> None:
        # script/style 结束
        if tag in ("script", "style"):
            # 减少忽略层级
            self._skip_depth = max(0, self._skip_depth - 1)
            # 返回
            return
        # 标题结束
        if re.fullmatch(r"h[1-6]", tag):
            # 冲刷标题文本
            self._flush()
            # 重置标题级别
            self._heading_level = 0
        # 段落/列表项结束
        elif tag in ("p", "li", "div", "tr"):
            # 冲刷段落
            self._flush()
        # 单元格结束
        elif tag in ("td", "th"):
            # 追加分隔
            self.parts.append(" | ")

    def handle_data(self, data: str) -> None:
        # 忽略 script/style 内部文本
        if self._skip_depth > 0:
            # 直接返回
            return
        # 追加文本到缓冲
        self._buffer.append(data)

    def result(self) -> str:
        """冲刷剩余文本并返回 Markdown。"""
        # 冲刷缓冲
        self._flush()
        # 拼接输出
        return "".join(self.parts)


def collapse_inline(text: str) -> str:
    """压缩行内多余空白并去掉首尾空格。"""
    # 正则压缩
    return re.sub(r"[ \t\u3000]+", " ", text).strip()


def _parse_html_with_docling(data: bytes) -> str | None:
    """尝试用 Docling 解析 HTML；未安装或失败返回 None 由兜底解析。"""
    # 尝试导入 Docling
    try:
        # 惰性导入（重依赖，不拖慢普通启动）
        from docling.document_converter import DocumentConverter  # type: ignore
    except Exception:
        # 未安装返回 None
        return None
    # 尝试解析
    try:
        # 用内存流构造输入
        converter = DocumentConverter()
        # 写入临时字节流
        result = converter.convert(io.BytesIO(data), format="html") if hasattr(converter, "convert") else None
        # 导出 Markdown
        return result.document.export_to_markdown() if result is not None else None
    except Exception:
        # 解析失败交由兜底
        return None


def _parse_html(data: bytes, *, url: str = "") -> str:
    """解析 HTML 文档为干净的 Markdown（优先 trafilatura 正文提取）。"""
    # 解码后的 HTML 文本（阶段 67 正文提取也需要字符串输入）
    html_text = _decode_text(data)
    # 阶段 67：优先用 trafilatura 做正文区提取，去掉导航/面包屑/页脚
    extracted = extract_web_content(html_text, url=url)
    # 提取成功直接返回干净正文
    if extracted and extracted.strip():
        # 规整文本
        return normalize_text(extracted)
    # 兜底一：用 Docling（如已安装）
    converted = _parse_html_with_docling(data)
    # 有结果时清洗残余噪声后返回
    if converted and converted.strip():
        # 规整并清洗网页噪声
        return normalize_text(clean_web_text(converted))
    # 兜底二：标准库 HTMLParser
    parser = _HtmlToMarkdown()
    # 喂入解码后的 HTML
    parser.feed(html_text)
    # 关闭解析器
    parser.close()
    # 返回清洗规整后的结果
    return normalize_text(clean_web_text(parser.result()))


def _parse_pdf(data: bytes) -> str:
    """用 PyMuPDF 提取电子 PDF 文本（不处理扫描件）。"""
    # 尝试导入 fitz
    try:
        # 惰性导入 PyMuPDF
        import fitz  # type: ignore
    except Exception as exc:  # noqa: BLE001
        # 缺少依赖给明确错误
        raise AppError("KB_PARSER_UNAVAILABLE", "PDF 解析依赖 PyMuPDF 未安装", 500) from exc
    # 打开内存文档
    try:
        # 打开字节流
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:  # noqa: BLE001
        # 文件损坏或加密
        raise AppError("KB_PARSE_FAILED", "PDF 文件无法打开或已加密", 400) from exc
    # 收集每页文本
    pages: list[str] = []
    # 逐页读取
    for page in doc:
        # 提取纯文本
        text = page.get_text("text") or ""
        # 去掉页眉页脚常见的纯页码行
        text = re.sub(r"^\s*[-—]?\s*\d{1,4}\s*[-—]?\s*$", "", text, flags=re.MULTILINE)
        # 保留有内容的页
        if text.strip():
            # 记录页面文本
            pages.append(text.strip())
    # 关闭文档
    doc.close()
    # 没有提取到任何文本说明可能是扫描件
    if not pages:
        # 明确报错不静默入库
        raise AppError("KB_PARSE_EMPTY", "PDF 未提取到文本（可能是扫描件，P0 不支持 OCR）", 400)
    # 页面之间空行分隔
    return normalize_text("\n\n".join(pages))


def _parse_docx(data: bytes) -> str:
    """用标准库解析 DOCX 段落与表格为 Markdown（无额外重依赖）。"""
    # DOCX 本质是 zip 包
    try:
        # 打开压缩包
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        # 非法 docx
        raise AppError("KB_PARSE_FAILED", "DOCX 文件格式无效", 400) from exc
    # 读取主文档 XML
    try:
        # 读取 word/document.xml
        xml_bytes = archive.read("word/document.xml")
    except KeyError as exc:
        # 缺少主文档条目
        raise AppError("KB_PARSE_FAILED", "DOCX 缺少 word/document.xml", 400) from exc
    # 解析 XML
    root = ElementTree.fromstring(xml_bytes)
    # 命名空间
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    # 输出行
    lines: list[str] = []
    # 遍历正文顶层块（段落与表格）
    body = root.find("w:body", ns)
    # 没有正文返回空错误
    if body is None:
        # 抛错
        raise AppError("KB_PARSE_EMPTY", "DOCX 正文为空", 400)
    # 遍历子节点
    for child in body:
        # 段落节点
        if child.tag.endswith("}p"):
            # 拼接段落文本
            text = "".join(node.text or "" for node in child.findall(".//w:t", ns)).strip()
            # 有内容才输出
            if text:
                # 追加段落与空行
                lines.append(text)
                lines.append("")
        # 表格节点
        elif child.tag.endswith("}tbl"):
            # 逐行读取
            for row in child.findall("w:tr", ns):
                # 逐单元格读取
                cells = [
                    "".join(node.text or "" for node in cell.findall(".//w:t", ns)).strip()
                    for cell in row.findall("w:tc", ns)
                ]
                # 拼成 Markdown 表格行
                lines.append("| " + " | ".join(cells) + " |")
            # 表格后空行
            lines.append("")
    # 规整结果
    result = normalize_text("\n".join(lines))
    # 空内容报错
    if not result:
        # 抛错
        raise AppError("KB_PARSE_EMPTY", "DOCX 未提取到文本", 400)
    # 返回 Markdown
    return result


def parse_document(filename: str, data: bytes, *, url: str = "") -> str:
    """按文件后缀解析电子文档为统一 Markdown。"""
    # 校验大小
    from app.core.config import settings

    # 超过上限拒绝
    if len(data) > settings.knowledge_document_max_bytes:
        # 抛可读错误
        raise AppError("KB_FILE_TOO_LARGE", "上传文档超过大小上限", 400)
    # 取后缀（小写）
    suffix = PurePosixPath(filename.replace("\\", "/")).suffix.lower()
    # 后缀白名单校验
    if suffix not in C.ALLOWED_EXTENSIONS:
        # 明确拒绝不支持的类型
        raise AppError(
            "KB_FILE_TYPE_UNSUPPORTED",
            f"不支持的文件类型：{suffix or '无后缀'}（支持 {', '.join(sorted(C.ALLOWED_EXTENSIONS))}）",
            400,
        )
    # Markdown/文本
    if suffix in (".md", ".markdown", ".txt"):
        # 解码并规整
        return normalize_text(_decode_text(data))
    # PDF
    if suffix == ".pdf":
        # 调 PDF 解析
        return _parse_pdf(data)
    # DOCX
    if suffix == ".docx":
        # 调 DOCX 解析
        return _parse_docx(data)
    # HTML（阶段 67：把来源 URL 传给 trafilatura 帮助识别正文链接结构）
    return _parse_html(data, url=url)