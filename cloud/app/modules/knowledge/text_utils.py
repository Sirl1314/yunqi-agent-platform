"""阶段 43 / Stage A：知识库文本工具（清洗、分词、估算 token、注入特征扫描）。"""

from __future__ import annotations

import hashlib
import logging
import re

from app.modules.knowledge.constants import INJECTION_PATTERNS

# 关闭 jieba 加载词典时的冗余日志输出
jieba_logger = logging.getLogger("jieba")
# 只保留错误级别日志
jieba_logger.setLevel(logging.ERROR)

# jieba 在首次调用时才初始化词典（延迟导入避免拖慢模块导入与测试启动）
_jieba_module = None


def _get_jieba():
    """延迟导入 jieba 并设置静默日志。"""
    # 使用全局缓存避免重复导入
    global _jieba_module
    # 首次调用才导入
    if _jieba_module is None:
        # 导入 jieba
        import jieba

        # 缓存模块
        _jieba_module = jieba
    # 返回模块
    return _jieba_module


def normalize_text(text: str) -> str:
    """统一换行、去行尾空白、压缩多余空行。"""
    # 统一为 LF 换行
    value = text.replace("\r\n", "\n").replace("\r", "\n")
    # 去掉每行行尾空白
    value = "\n".join(line.rstrip() for line in value.split("\n"))
    # 三个及以上连续换行压缩为两个
    value = re.sub(r"\n{3,}", "\n\n", value)
    # 返回首尾去空白结果
    return value.strip()


def collapse_whitespace(text: str) -> str:
    """把任意连续空白压成一个空格（用于引文比对）。"""
    # 正则压缩空白
    return re.sub(r"\s+", " ", text or "").strip()


def strip_all_whitespace(text: str) -> str:
    """去掉全部空白字符（中文引文比对忽略空格与换行）。"""
    # 只保留非空白字符
    return re.sub(r"\s+", "", text or "")


def sha256_text(text: str) -> str:
    """计算文本 UTF-8 的 SHA-256 十六进制摘要。"""
    # 编码并计算
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def query_hash(query: str) -> str:
    """查询语句脱敏哈希：审计只记哈希不记全文。"""
    # 取前 16 位十六进制
    return sha256_text(query)[:16]


def approx_token_count(text: str) -> int:
    """估算 token 数：中日韩字符按 1 个 token、连续 ASCII 词按 1 个 token。"""
    # 中文字符计数
    cjk = len(re.findall(r"[\u4e00-\u9fff]", text or ""))
    # 连续 ASCII 字母数字词计数
    words = len(re.findall(r"[A-Za-z0-9_]+", text or ""))
    # 其他非空白字符（标点等）按 0.5 粗略折算
    other = len(re.sub(r"[\s\u4e00-\u9fffA-Za-z0-9_]", "", text or "")) // 2
    # 返回估算值（至少 1 防止空串为 0）
    return max(1, cjk + words + other)


def tokenize_for_search(text: str) -> list[str]:
    """jieba 搜索引擎模式分词并转小写，过滤空白词。"""
    # 空文本返回空列表
    if not text:
        # 返回空
        return []
    # 搜索模式切分
    raw = _get_jieba().lcut_for_search(text)
    # 小写并去空白
    tokens = [token.strip().lower() for token in raw if token and token.strip()]
    # 返回词列表
    return tokens


def tokenize_text_for_index(text: str) -> str:
    """把正文切成空格分隔词法串（存入 search_tokens）。"""
    # 分词后以空格拼接
    return " ".join(tokenize_for_search(text))


def scan_injection(text: str) -> list[str]:
    """扫描疑似 Prompt Injection 特征，返回命中的规则名列表。"""
    # 记录命中规则
    hits: list[str] = []
    # 逐条规则匹配
    for name, pattern in INJECTION_PATTERNS:
        # 命中即记录
        if re.search(pattern, text or ""):
            # 加入结果
            hits.append(name)
    # 返回去重后结果
    return hits


def truncate_text(text: str, max_chars: int) -> str:
    """按最大字符数截断并补省略号。"""
    # 未超限原样返回
    if len(text) <= max_chars:
        # 返回原文
        return text
    # 截断并补省略号
    return text[: max(0, max_chars - 1)] + "…"


def extract_document_summary(markdown: str, max_chars: int) -> str:
    """阶段 68：从文档 Markdown 抽取目录用简短摘要（首个非标题正文段落，确定性、不调用模型）。"""
    # 逐行扫描正文
    for raw_line in (markdown or "").splitlines():
        # 去首尾空白
        line = raw_line.strip()
        # 跳过空行
        if not line:
            # 继续找第一段正文
            continue
        # 跳过 Markdown 标题与分隔线
        if line.startswith("#") or set(line) <= {"-", "*", "_", " "}:
            # 标题不是摘要正文
            continue
        # 跳过 Markdown 引用块标记（来源/日期等元信息通常以 > 开头）
        if line.startswith(">"):
            # 元信息不作为摘要
            continue
        # 去掉常见的 Markdown 强调/加粗符号，保留可读正文
        cleaned = line.replace("**", "").replace("__", "").strip()
        # 清理后为空则继续
        if not cleaned:
            # 继续扫描
            continue
        # 压缩空白并截断到配置上限
        return truncate_text(collapse_whitespace(cleaned), max_chars)
    # 没有可用正文时返回空串
    return ""