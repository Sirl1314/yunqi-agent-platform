"""阶段 54：公开行业标准知识库语料抓取脚本。

用途：按 `corpus_sources.json` 中登记的权威公开来源 URL 抓取原文，
阶段 67 起优先用 trafilatura 做正文区提取与噪声清洗（去掉导航、面包屑、
页脚等网页骨架），写入 `app/modules/knowledge/corpus/<slug>.md`，并生成
`manifest.json`（含标题、文号、来源 URL、抓取时间、字数和 SHA256）。
只抓取政府/人大/法院等公开发布页面，不调用任何第三方商业接口。
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from datetime import date
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlparse

import fitz
import requests

# 确保以脚本方式运行时也能导入 cloud 下的 app 包（阶段 67）
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# 阶段 67：复用知识库统一的正文提取与噪声清洗逻辑（单一事实来源）
from app.modules.knowledge.cleaner import clean_web_text, extract_web_content

# 语料落盘目录
CORPUS_DIR = Path(__file__).resolve().parents[1] / "app" / "modules" / "knowledge" / "corpus"
# 来源清单文件
SOURCES_FILE = CORPUS_DIR / "corpus_sources.json"
# 清单输出文件
MANIFEST_FILE = CORPUS_DIR / "manifest.json"
# 抓取使用的浏览器 UA
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"


class _TextExtractor(HTMLParser):
    """从 HTML 中抽取块级纯文本的最小解析器。"""

    # 需要跳过的标签
    SKIP = {"script", "style", "noscript", "nav", "header", "footer"}
    # 认为分段的标签
    BLOCK = {"p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "td", "tr", "section", "article", "br"}

    def __init__(self) -> None:
        """初始化缓冲区。"""
        super().__init__(convert_charrefs=True)
        # 当前文本块
        self.parts: list[str] = []
        # 跳过深度
        self.skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        """进入标签：跳过无关标签并在块边界换行。"""
        if tag in self.SKIP:
            self.skip_depth += 1
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        """离开标签：恢复跳过状态并在块尾换行。"""
        if tag in self.SKIP and self.skip_depth > 0:
            self.skip_depth -= 1
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        """收集可见文本。"""
        if self.skip_depth == 0:
            self.parts.append(data)

    def text(self) -> str:
        """返回合并后的文本。"""
        return "".join(self.parts)


def _clean_lines(raw: str) -> str:
    """清洗抽取文本：去行首尾空白、压缩空行、过滤极短导航行。"""
    # 统一换行并切行
    lines = raw.replace("\r", "\n").replace("\u3000", " ").split("\n")
    # 输出行
    out: list[str] = []
    # 逐行清洗
    for line in lines:
        # 规范空白
        clean = re.sub(r"[ \t]+", " ", line).strip()
        # 丢弃空行占位
        if not clean:
            continue
        # 过滤明显的导航/按钮短行
        if len(clean) <= 6 and re.fullmatch(r"[首页上下一页返回关闭打印收藏分享登录注册]+", clean):
            continue
        out.append(clean)
    # 合并并保留段落空行
    return "\n\n".join(out)


def _fetch(url: str, timeout: int = 30) -> tuple[bytes, str]:
    """下载 URL 并返回字节与内容类型，requests 受 TLS 限制时回退系统 curl。"""
    # 优先用 requests
    try:
        resp = requests.get(url, headers={"User-Agent": UA}, timeout=timeout)
        resp.raise_for_status()
        return resp.content, resp.headers.get("Content-Type", "")
    except Exception as exc:  # noqa: BLE001
        # 仅对 TLS/连接类错误回退 curl
        if "SSL" not in str(exc) and "HTTPSConnectionPool" not in str(exc):
            raise
    # 使用系统 curl 重新下载
    import subprocess
    import tempfile

    with tempfile.NamedTemporaryFile(suffix=".bin", delete=False) as tmp:
        tmp_path = tmp.name
    proc = subprocess.run(
        ["curl.exe", "-sL", "--max-time", str(timeout), "-A", UA, "-o", tmp_path, url], capture_output=True
    )
    if proc.returncode != 0:
        raise RuntimeError(f"curl 下载失败: {proc.stderr.decode('utf-8', errors='ignore')}")
    data = Path(tmp_path).read_bytes()
    Path(tmp_path).unlink(missing_ok=True)
    if len(data) < 200:
        raise RuntimeError("curl 返回内容过短")
    return data, "text/html"


def _extract_html(content: bytes, url: str = "") -> str:
    """从 HTML 字节抽取正文：优先 trafilatura 正文提取，失败回退标准库解析并清洗。"""
    # 尝试按声明编码解码
    try:
        # UTF-8 解码
        html = content.decode("utf-8")
    except UnicodeDecodeError:
        # 回退 GB18030
        html = content.decode("gb18030", errors="ignore")
    # 阶段 67：优先 trafilatura 正文区提取（干净 Markdown）
    extracted = extract_web_content(html, url=url)
    # 提取成功直接返回
    if extracted and extracted.strip():
        # 返回干净正文
        return extracted
    # 兜底：标准库解析后做文本级噪声清洗
    parser = _TextExtractor()
    # 喂入 HTML
    parser.feed(html)
    # 清洗并返回
    return clean_web_text(_clean_lines(parser.text()))


def _extract_pdf(content: bytes) -> str:
    """从 PDF 字节抽取文本。"""
    # 打开文档
    doc = fitz.open(stream=content, filetype="pdf")
    # 逐页提取
    pages = [page.get_text("text") for page in doc]
    # 关闭
    doc.close()
    # 清洗
    return _clean_lines("\n".join(pages))


def _strip_duplicate_title(body: str, title: str) -> str:
    """正文自带一级标题且与文档标题重复时去掉该标题行（阶段 67）。"""
    # 规整首尾空白
    text = body.strip()
    # 仅处理以一级标题开头的情况
    if not text.startswith("# "):
        # 原样返回
        return text
    # 拆分首行与剩余正文
    first_line, _, rest = text.partition("\n")
    # 去掉 # 前缀后的标题文本
    heading = first_line.lstrip("#").strip()
    # 忽略空白差异比较标题
    if heading.replace(" ", "") == (title or "").strip().replace(" ", ""):
        # 去掉重复标题行
        return rest.strip()
    # 标题不同则保留
    return text


def main() -> int:
    """按来源清单抓取全部语料并写 manifest。"""
    # 读取来源清单
    sources = json.loads(SOURCES_FILE.read_text(encoding="utf-8"))
    # 旧清单（抓取失败时保留旧条目，避免 manifest 丢文档）
    old_manifest: dict[str, dict] = {}
    # 旧清单存在时读取
    if MANIFEST_FILE.exists():
        # 按 slug 建索引
        old_manifest = {entry["slug"]: entry for entry in json.loads(MANIFEST_FILE.read_text(encoding="utf-8"))}
    # 结果条目
    manifest: list[dict] = []
    # 失败条目
    failed: list[str] = []
    # 遍历来源
    for item in sources:
        # 候选地址
        urls = [item["source_url"], *item.get("fallbacks", [])]
        # 抓取结果
        content: bytes | None = None
        # 实际命中地址
        used_url = item["source_url"]
        # 实际内容类型
        ctype = ""
        # 依次尝试候选地址
        for url in urls:
            try:
                content, ctype = _fetch(url)
                used_url = url
                break
            except Exception as exc:  # noqa: BLE001
                # 记录失败并尝试下一个
                print(f"[warn] {item['slug']} 抓取失败 {url}: {exc}", file=sys.stderr)
        # 全部失败则记录
        if content is None:
            failed.append(item["slug"])
            continue
        # 判断文件类型
        is_pdf = urlparse(used_url).path.lower().endswith(".pdf") or "pdf" in ctype.lower()
        # 抽取正文（阶段 67：HTML 传入来源 URL 便于 trafilatura 识别正文）
        try:
            text = _extract_pdf(content) if is_pdf else _extract_html(content, used_url)
        except Exception as exc:  # noqa: BLE001
            print(f"[fail] {item['slug']} 解析失败: {exc}", file=sys.stderr)
            failed.append(item["slug"])
            continue
        # 过滤过短页面（反爬/空壳）
        if len(text) < 500:
            print(f"[fail] {item['slug']} 正文过短({len(text)}字)", file=sys.stderr)
            failed.append(item["slug"])
            continue
        # 去掉正文中与文档标题重复的一级标题（阶段 67）
        body = _strip_duplicate_title(text, item["title"])
        # 组装 Markdown（只保留标题 + 干净正文；来源 URL 已在元数据与详情页单独展示，不再塞进正文）
        md = f"# {item['title']}\n\n{body}\n"
        # 写入文件
        target = CORPUS_DIR / f"{item['slug']}.md"
        target.write_text(md, encoding="utf-8")
        # 记录 manifest
        manifest.append(
            {
                "slug": item["slug"],
                "source_key": item["source_key"],
                "space": item["space"],
                "doc_type": item["doc_type"],
                "title": item["title"],
                "doc_no": item["doc_no"],
                "issuer": item["issuer"],
                "jurisdiction": item["jurisdiction"],
                "effective_from": item.get("effective_from"),
                "source_url": used_url,
                "source_name": item["source_name"],
                "verified_at": date.today().isoformat(),
                "file": f"{item['slug']}.md",
                "chars": len(body),
                "sha256": hashlib.sha256(body.encode("utf-8")).hexdigest(),
            }
        )
        # 输出成功信息
        print(f"[ok] {item['slug']} {len(body)} 字 {used_url}")
    # 抓取失败但旧语料仍在时保留旧 manifest 条目（阶段 67）
    for slug in failed:
        # 旧条目存在且语料文件存在才保留
        if slug in old_manifest and (CORPUS_DIR / old_manifest[slug]["file"]).exists():
            # 保留旧条目
            manifest.append(old_manifest[slug])
            # 提示保留信息
            print(f"[keep] {slug} 沿用上次抓取的语料与 manifest 条目", file=sys.stderr)
    # 覆盖写 manifest
    MANIFEST_FILE.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    # 存在失败则返回非零
    if failed:
        print(f"[fail] 共 {len(failed)} 个来源失败: {failed}", file=sys.stderr)
        return 1
    # 成功
    return 0


if __name__ == "__main__":
    # 运行入口
    sys.exit(main())

