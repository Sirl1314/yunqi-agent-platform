"""阶段 67：知识库网页正文提取与噪声清洗。

背景：阶段 54 抓取的平台公共库语料与阶段 57 的网页导入都直接保留了整页文本，
导航、面包屑、字号、日期、编辑/责编、返回首页、版权等网页骨架会混进正文、
切块与向量检索。本模块提供两条清洗路径：

- extract_web_content：对 HTML 优先用 trafilatura 提取正文区并转 Markdown；
- clean_web_text：对已经拍平的 Markdown/纯文本做行级噪声清洗与首尾裁剪。

两条路径最终都输出「干净的结构化 Markdown」，供切分与正文预览共用（单一事实来源）。
"""

from __future__ import annotations

import re

from app.modules.knowledge.text_utils import normalize_text

# 仅由这些网页骨架词组成的整行视为噪声（去空白与分隔符后精确匹配）
_NOISE_EXACT: frozenset[str] = frozenset(
    {
        "首页",
        "网站首页",
        "返回首页",
        "上一页",
        "下一页",
        "尾页",
        "末页",
        "关闭",
        "打印",
        "打印本页",
        "收藏",
        "加入收藏",
        "分享",
        "分享到",
        "扫一扫",
        "扫一扫在手机打开当前页",
        "登录",
        "注册",
        "登录注册",
        "退出",
        "个人中心",
        "简体",
        "繁体",
        "简",
        "繁",
        "EN",
        "English",
        "无障碍",
        "无障碍浏览",
        "网站地图",
        "联系我们",
        "关于我们",
        "网站声明",
        "隐私声明",
        "版权声明",
        "网站纠错",
        "相关文章",
        "相关新闻",
        "相关稿件",
        "相关阅读",
        "相关链接",
        "关联解读",
        "关联文件",
        "关联问答",
        "纠错或建议",
        "用户登录",
        "忘记密码",
        "访问统计",
        "网站管理",
        "主办单位",
        "承办单位",
        "版权所有",
        "下载",
        "图片",
        "更多",
        "更多》",
        "更多>>",
        "本站热词",
        "本站热词：",
        "热门关键词",
        "热门关键词：",
        "搜索",
        "搜索高级搜索",
        "搜索方式",
        "精准",
        "模糊",
        "全部",
        "解读",
        "订阅",
        "邮箱",
        "电脑版",
        "移动客户端",
        "客户端",
        "小程序",
        "微博",
        "微信",
        "客户端小程序",
        "友情链接",
        "国务院部门网站",
        "地方政府网站",
        "政务大厅",
        "一网通办",
        "一网通办政策查询",
        "网上办事",
        "政民互动",
        "专题专栏",
        "服务项目",
        "公司资讯",
        "行业动态",
        "常见问题",
        "企业文化",
        "企业风采",
        "公司资质",
        "软件下载",
        "文件查阅",
        "中国政府网",
        "中华人民共和国中央政府网",
        "全国人大",
        "全国政协",
        "国家监察委员会",
        "最高人民法院",
        "最高人民检察院",
        "上海清算所",
        "上海证券交易所",
        "上海期货交易所",
        "中国证券登记结算有限责任公司",
        "关于本网",
        "国务院客户端",
        "国务院客户端小程序",
        "中国政府网微博、微信",
        "语音播报",
        "语音播报：",
        "关闭窗口",
        "移动端",
        "繁體",
        "简体版",
    }
)

# 命中即判定为网页噪声行的正则（仅针对清洗掉 Markdown 前缀后的整行文本）
_NOISE_LINE_PATTERNS: tuple[re.Pattern[str], ...] = (
    # 「当前位置：首页」「您的当前位置: …」面包屑
    re.compile(r"^(您?的?)?当前位置\s*[:：]"),
    # 「浏览字号：大 中 小」工具栏
    re.compile(r"浏览字号"),
    # 「来源：」「编辑：」「责编：」「发布时间：」等短元信息行
    re.compile(
        r"^(来\s*源|发\s*布|作\s*者|编\s*辑|责\s*编|值班编辑|审\s*核|校\s*对|信息来源|发布时间|发布日期|更新时间|访问量|阅读量|字\s*号|字体)\s*[:：]"
    ),
    # 「【打印】【关闭】【打印此页】」以及带方括号的同类按钮行
    re.compile(r"^[【\[(（]?\s*(打印(本页|此页)?|下载|关闭(窗口)?|分享|收藏|返回|扫一扫|纠错|字号|字体)\s*[】\])）?]?(\s*[|｜/].*)?$"),
    # 「【 大 中 小 】」「字号：默认 大 超大」等字号切换行
    re.compile(r"^[【\[]?\s*(默认\s*)?大\s*中\s*小\s*[】\]]?$"),
    # 「<< 返回首页」「>> 首页」等翻页链接
    re.compile(r"^[<《‹«>＞》›»]+\s*(返回|首页|上一页|下一页|尾页)"),
    # 备案号/版权/网站标识码/主办单位等页脚
    re.compile(r"(ICP备|ICP证|公网安备|网站标识码|主办单位|承办单位|版权所有|All Rights Reserved|Copyright\s*©)", re.IGNORECASE),
    # 「今天是：2025年…」「2021年06月10日 20:19」纯日期时间行
    re.compile(r"^(今天|今日)(是)?\s*[:：]?\s*.*\d{4}"),
    re.compile(r"^\d{4}\s*[-年/.]\s*\d{1,2}\s*[-月/.]\s*\d{1,2}\s*日?(\s*\d{1,2}:\d{2}(:\d{2})?)?$"),
    # 「首页 > 政策法规 > 正文」面包屑
    re.compile(r"^首页\s*[>›»/]"),
    # 「分享到：」「字体：【大】【中】【小】」等工具条
    re.compile(r"^(分享到|字体)\s*[:：]?"),
    # 「>> 更多」「更多>>」等
    re.compile(r"^[>＞]*\s*(更多|查看更多)\s*[>＞]*$"),
    # 字号切换「默认 大 超大」整行
    re.compile(r"^字\s*号\s*[:：]?\s*(默认\s*)?(大|中|小|超大|特大)(\s+(大|中|小|超大|特大))*$"),
    # 「搜索方式：精准 模糊」整行
    re.compile(r"^搜索(方式|范围)?\s*[:：]?\s*(精准|模糊|全部)?"),
    # 「上一篇：暂无」「下一篇：xxx」翻页行
    re.compile(r"^(上一篇|下一篇)\s*[:：]"),
    # 版权与免责声明标题行
    re.compile(r"版权与免责声明|免责声明"),
)

# 行首需要剥离的 Markdown 前缀（标题井号、引用符号、列表符号、加粗标记）
_MD_PREFIX_RE = re.compile(r"^(?:#{1,6}\s+|>\s?|-\s+|\*\s+|\*\*|__)+")

# 网页页面正文可能出现的起始特征（用于裁掉正文前的网站导航区）
_BODY_START_PATTERNS: tuple[re.Pattern[str], ...] = (
    # 「第一条」「第二十条之一」等中文条款
    re.compile(r"^#{0,6}\s*第[一二三四五六七八九十百千零〇两0-9]+条(?:之[一二三四五六七八九十]+)?"),
    # 「一、」「二、」等公告/通知条目
    re.compile(r"^#{0,6}\s*[一二三四五六七八九十]+、\s*\S"),
    # 「5.2.1」「1.0.1」等数字条款号
    re.compile(r"^#{0,6}\s*\d+(?:\.\d+){1,3}\s+\S"),
    # 「【发布文号】」「【发文单位】」等法规页面元信息块
    re.compile(r"^#{0,6}\s*【(发布文号|发文单位|成文日期|发文字号)】"),
    # 通知行文的收文单位抬头
    re.compile(r"^(各省|各市|各区|各有关单位|各直属|各分支)"),
    # 通知开头的依据句
    re.compile(r"^(根据|依据)《[^》]+》"),
    # 通知/公告开头的目的句（如「为促进房地产市场平稳健康发展，现就…公告如下：」）
    re.compile(r"^为(了|进一步|促进|规范|加强|做好|保障|落实|贯彻|支持|完善|明确|维护)"),
)

# 正文之前允许保留的文档说明行（如「（2021年6月10日……通过）」）
_KEEP_FRONT_RE = re.compile(r"^#{0,6}\s*[（(].*(通过|修订|修正|施行|公布|发布|批准).*[）)]$")

# 正文结束后的尾部门户区标记（出现即从此处截断）
_TAIL_MARKERS: frozenset[str] = frozenset(
    {
        "相关文章",
        "相关新闻",
        "相关稿件",
        "相关阅读",
        "相关链接",
        "相关推荐",
        "热点推荐",
        "关联解读",
        "关联文件",
        "关联问答",
        "网站地图",
        "关于我们",
        "联系我们",
        "版权声明",
        "网站声明",
        "友情链接",
        "链接",
        "链接：",
        "国务院部门网站",
        "地方政府网站",
        "上一篇",
        "下一篇",
        "返回顶部",
        "免责声明",
        "网站免责声明",
        "网上办事",
        "政务大厅",
        "一网通办政策查询",
        "政民互动",
        "专题专栏",
        "更多》",
        "更多>>",
        "热门推荐",
        "猜你喜欢",
    }
)

# 行内含这些关键词也视为尾部门户区（版权/备案/主办单位/分享组件等）
_TAIL_CONTAINS: tuple[str, ...] = (
    "版权所有",
    "ICP备",
    "公网安备",
    "公安机关备案号",
    "网站标识码",
    "主办单位",
    "承办单位",
    "网站纠错",
    "技术支持",
    "网站信箱",
    "扫一扫",
    "打开微信",
    "分享至朋友圈",
    "不代表本网站",
    "转载使用时",
    "附件下载",
    "免责声明",
    "版权与",
)

# 纯文档元信息块判断：整块只有日期、通过说明、方括号元信息等，不构成检索单元
_META_ONLY_RE = re.compile(
    r"^("
    r"[（(].*(通过|修订|修正|施行|公布|发布|批准).*[）)]"
    r"|【[^】]+】.*"
    r"|[（(]?\d{4}\s*[-年/.]\s*\d{1,2}\s*[-月/.]\s*\d{1,2}\s*日?[）)]?"
    r")$"
)

# 尾部孤立装饰标记（后面没有任何实质正文时丢弃）
_TRAIL_MARKER_RE = re.compile(r"^(附|附件|附表|附录)\s*[:：]?$")

# 判断行是否空白的正则
_BLANK_RE = re.compile(r"^\s*$")


def _strip_md_prefix(line: str) -> str:
    """去掉行首 Markdown 前缀与零宽字符，返回用于噪声判定的纯文本。"""
    # 去掉首尾空白
    stripped = line.strip()
    # 去掉 Markdown 标题/引用/列表/加粗前缀
    stripped = _MD_PREFIX_RE.sub("", stripped)
    # 去掉零宽字符与不换行空格
    stripped = stripped.replace("\u200b", "").replace("\ufeff", "").replace("\xa0", " ")
    # 去掉剩余首尾空白
    return stripped.strip()


def is_noise_line(line: str) -> bool:
    """判断一行是否为网页导航/工具条/页脚等噪声（空行不算噪声）。"""
    # 空行原样返回 False，交由调用方保留段落结构
    if _BLANK_RE.match(line or ""):
        # 空行不是噪声
        return False
    # 剥掉 Markdown 前缀后的文本
    text = _strip_md_prefix(line)
    # 只剩装饰符号的行（如单独的 |、—）视为噪声
    if not text:
        # 纯符号行
        return True
    # 去掉空白与分隔符后的紧凑文本
    compact = re.sub(r"[\s|｜/／、，,·•]+", "", text)
    # 紧凑文本为空或只剩装饰符号（如「|」「--」）视为噪声
    if not compact or re.fullmatch(r"[-—_=~*]+", compact):
        # 纯装饰行
        return True
    # 精确命中网页骨架词表
    if compact in _NOISE_EXACT:
        # 纯骨架词行
        return True
    # 「简繁EN」组合（如「简 繁 EN」）
    if re.fullmatch(r"(简|繁|EN|English)+", compact):
        # 语言切换行
        return True
    # 逐条匹配噪声正则
    for pattern in _NOISE_LINE_PATTERNS:
        # 命中任一模式即为噪声
        if pattern.search(text):
            # 返回噪声标记
            return True
    # 未命中任何规则
    return False


def _find_body_start(lines: list[str]) -> int:
    """找到正文起始行下标；找不到时返回 -1。"""
    # 逐行检查（跳过空行）
    for idx, line in enumerate(lines):
        # 空白行跳过
        if _BLANK_RE.match(line):
            # 继续查找
            continue
        # 剥掉 Markdown 前缀后的文本
        text = _strip_md_prefix(line)
        # 逐个正文起始特征匹配
        for pattern in _BODY_START_PATTERNS:
            # 命中则返回该行下标
            if pattern.match(text):
                # 正文从这里开始
                return idx
    # 没有识别到正文起点
    return -1


def _find_tail_start(lines: list[str], body_start: int) -> int:
    """从正文起点之后查找尾部门户区标记，返回截断下标；没有返回 len(lines)。"""
    # 从正文起点之后逐行扫描
    for idx in range(max(body_start + 1, 0), len(lines)):
        # 判断该行是否尾部门户区标记
        if is_tail_marker_line(lines[idx]):
            # 从这里开始截断
            return idx
    # 没有尾部门户区
    return len(lines)


def _dedupe_title_lines(lines: list[str], title: str) -> list[str]:
    """删除正文中与文档标题重复的裸标题行（网页头部常重复一次标题）。"""
    # 结果列表
    result: list[str] = []
    # 记录是否已经见过标题文本
    seen_title = False
    # 清理后的标题
    clean_title = (title or "").strip()
    # 逐行处理
    for line in lines:
        # 当前行剥掉前缀后的文本
        text = _strip_md_prefix(line)
        # 是否为裸标题行：与文档标题相同，或形如「标题_网站名」「标题--栏目」
        is_title_line = bool(clean_title) and (
            text == clean_title
            or text.startswith(f"{clean_title}_")
            or text.startswith(f"{clean_title}--")
            or text.startswith(f"{clean_title}-")
        )
        # 是标题行且之前已经见过（或已有 Markdown 一级标题）则丢弃重复项
        if is_title_line and seen_title:
            # 跳过重复标题
            continue
        # 第一次见到标题行时记录
        if is_title_line:
            # 标记已见过标题
            seen_title = True
        # 保留该行
        result.append(line)
    # 返回去重后的行
    return result


def clean_web_text(text: str, *, title: str = "") -> str:
    """清洗已经拍平的网页 Markdown/纯文本：裁首尾门户区、去重复标题、去噪声行。"""
    # 空文本直接返回空串
    if not (text or "").strip():
        # 返回空
        return ""
    # 统一换行与不换行空格，并去掉 trafilatura 偶尔输出的加粗标记（阶段 67）
    raw_lines = (
        text.replace("\r\n", "\n").replace("\r", "\n").replace("\xa0", " ").replace("**", "").split("\n")
    )
    # 第一轮：定位正文起点，裁掉正文前的网站导航/搜索栏（保留标题与通过说明行）
    body_start = _find_body_start(raw_lines)
    # 识别到正文起点时处理
    if body_start > 0:
        # 保留正文前的可保留行（标题、通过说明、空行）
        front = [
            line
            for line in raw_lines[:body_start]
            if _BLANK_RE.match(line) or line.lstrip().startswith("#") or _KEEP_FRONT_RE.match(_strip_md_prefix(line))
        ]
        # 拼回正文部分
        work_lines = front + [""] + raw_lines[body_start:]
        # 重新计算新的正文起点
        body_start = len(front) + 1
    else:
        # 未识别到正文起点时原样保留
        work_lines = raw_lines
    # 第二轮：在去噪之前先定位尾部门户区并截断（否则「相关文章」等标记行会先被当噪声删掉）
    if body_start >= 0:
        # 查找尾部截断位置（从正文起点之后扫描）
        tail_start = _find_tail_start(work_lines, body_start)
        # 存在尾部门户区则截断
        if tail_start < len(work_lines):
            # 只保留尾部标记之前的内容
            work_lines = work_lines[:tail_start]
    # 第三轮：逐行剔除噪声（空行保留用于维持段落）
    lines_after_noise: list[str] = []
    # 遍历已裁剪的行
    for line in work_lines:
        # 噪声行直接跳过
        if line.strip() and is_noise_line(line):
            # 丢弃噪声
            continue
        # 保留非噪声行与空行
        lines_after_noise.append(line.rstrip())
    # 第四轮：删除重复的裸标题行
    kept = _dedupe_title_lines(lines_after_noise, title)
    # 第五轮：从末尾去掉空行、噪声行与孤立的「附：」装饰行
    while kept:
        # 末行文本
        last = kept[-1]
        # 末行去掉前缀后的文本
        last_text = _strip_md_prefix(last)
        # 末尾空行、噪声行、孤立标记行都丢弃
        if _BLANK_RE.match(last) or is_noise_line(last) or _TRAIL_MARKER_RE.match(last_text):
            # 弹出末行
            kept.pop()
            # 继续检查新的末行
            continue
        # 遇到实质内容即停止
        break
    # 规整空白行并返回
    return normalize_text("\n".join(kept))


def extract_web_content(html_text: str, *, url: str = "") -> str | None:
    """用 trafilatura 从 HTML 中提取正文区并转成干净的 Markdown；不可用或失败返回 None。"""
    # 空 HTML 直接返回 None
    if not (html_text or "").strip():
        # 无可提取内容
        return None
    # 延迟导入 trafilatura（重依赖，不影响服务普通启动）
    try:
        # 导入正文提取模块
        import trafilatura  # type: ignore
    except Exception:
        # 未安装时交由调用方走兜底解析
        return None
    # 执行正文提取（包含表格、不输出图片与链接列表、不保留评论）
    try:
        # 以 Markdown 输出；favor_recall 保留网页尾部附件/全文内容，避免政府页面旧式标签导致正文被截断
        extracted = trafilatura.extract(
            html_text,
            url=url or None,
            output_format="markdown",
            include_tables=True,
            include_comments=False,
            include_images=False,
            include_links=False,
            favor_recall=True,
            deduplicate=True,
        )
    except Exception:
        # 提取异常返回 None，由调用方走兜底解析
        return None
    # 提取为空或过短视为失败（交给兜底解析）
    if not extracted or len(extracted.strip()) < 40:
        # 提取结果不可用
        return None
    # 对提取结果再做一次统一的噪声清洗
    cleaned = clean_web_text(extracted)
    # 清洗后为空同样视为失败
    if not cleaned:
        # 不可用
        return None
    # 返回干净 Markdown
    return cleaned


def is_tail_marker_line(line: str) -> bool:
    """判断一行是否为尾部门户区标记（如「相关文章」「免责声明」「版权所有」等）。"""
    # 剥掉 Markdown 前缀
    text = _strip_md_prefix(line)
    # 空文本不是标记
    if not text:
        # 返回否
        return False
    # 去掉空白与分隔符后的紧凑文本（同时忽略冒号差异）
    compact = re.sub(r"[\s|｜/／、，,:：]+", "", text)
    # 精确命中尾部标记集合
    if compact in _TAIL_MARKERS:
        # 命中
        return True
    # 包含型尾部关键词
    return any(keyword in text for keyword in _TAIL_CONTAINS)


def is_meta_only_block(text: str) -> bool:
    """判断一个条款块（已去除噪声行）是否只剩纯元信息：例如单独一行「（…通过）」或日期。"""
    # 取有内容的行
    rows = [line.strip() for line in text.split("\n") if line.strip()]
    # 空块视为纯元信息
    if not rows:
        # 无实质内容
        return True
    # 所有行都命中元信息模式才算纯元信息
    return all(_META_ONLY_RE.match(row) for row in rows)