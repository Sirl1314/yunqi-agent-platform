"""阶段 47 / Stage C：报告质检归因 LangGraph StateGraph。

流程：load_report → rule_check → retrieve_policy → llm_review → route_decision
  - pass：直接归档；
  - revise：归因知识点并生成培训任务草稿；
  - human_review：interrupt 暂停，等待人工 approve / reject 后恢复执行。
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable
from typing import Annotated, Any, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

from app.core.config import settings
from app.modules.training.seed import KNOWLEDGE_POINTS


def _merge_audit(left: list[dict[str, Any]] | None, right: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """合并节点审计轨迹 reducer。"""
    # 兼容 None 初始值
    return list(left or []) + list(right or [])

# 阶段 52：知识点编码 → 标题从培训知识点目录派生，消除与培训种子的重复维护（单一事实来源）
KP_TITLES: dict[str, str] = {code: title for code, title, _desc, _space in KNOWLEDGE_POINTS}

# 报告必备章节关键词组
REQUIRED_SECTIONS: list[tuple[str, tuple[str, ...]]] = [
    ("致估价委托人函", ("致估价委托人函", "估价委托")),
    ("估价师声明", ("估价师声明", "声明")),
    ("估价假设和限制条件", ("估价假设", "假设和限制")),
    ("估价结果", ("估价结果",)),
    ("估价技术报告", ("估价技术报告",)),
    ("附件", ("附件",)),
]

# 政策文号 / 条款号正则
POLICY_CITATION_RE = re.compile(r"(〔\d{4}〕\d+号|\[\d{4}\]\d+号|第[一二三四五六七八九十百\d]+条)")

# 迎合不当估值要求的风险措辞
FORBIDDEN_PHRASES = ("按客户要求做高", "做高评估价", "保证高评", "做低评估", "配合做高")


class ReportReviewState(TypedDict, total=False):
    """报告质检工作流状态（字段与 docs/16 §4.4 对齐）。"""

    # 身份与报告输入
    tenant_id: str
    user_id: str
    author_user_id: str
    report_id: str
    review_id: str
    report_title: str
    report_text: str
    report_meta: dict[str, Any]
    # 规则与检索结果
    rule_issues: list[dict[str, Any]]
    policy_evidence: list[dict[str, Any]]
    review_issues: list[dict[str, Any]]
    degraded_reasons: list[str]
    review_mode: str
    # 决策与人工复核
    decision: str
    human_decision: dict[str, Any]
    # 归因与培训任务草稿
    knowledge_points: list[dict[str, Any]]
    training_assignments: list[dict[str, Any]]
    # 最终结果与节点审计轨迹
    final_result: dict[str, Any]
    audit: Annotated[list[dict[str, Any]], _merge_audit]


# 可选外部依赖：检索回调与 LLM 审核回调
RetrieverFn = Callable[[str, int], Awaitable[list[dict[str, Any]]]]
ReviewerFn = Callable[[dict[str, Any]], Awaitable[Any]]


def _append_audit(state: ReportReviewState, node: str) -> list[dict[str, Any]]:
    """返回单条节点审计轨迹，交给 reducer 追加。"""
    # 追加节点名
    return [{"node": node, "issues": len(state.get("review_issues") or state.get("rule_issues") or [])}]


def _severity_rank(value: str) -> int:
    """严重级别排序权重。"""
    # 高→中→低
    return {"high": 3, "medium": 2, "low": 1}.get(str(value).lower(), 0)


def _make_finding(
    *,
    code: str,
    severity: str,
    title: str,
    evidence: str,
    suggestion: str,
    knowledge_point_code: str,
    chunk_ids: list[str] | None = None,
) -> dict[str, Any]:
    """构造统一问题结构。"""
    # 返回问题字典
    return {
        "code": code,
        "severity": severity,
        "title": title,
        "evidence": evidence[:240],
        "suggestion": suggestion,
        "knowledge_point_code": knowledge_point_code,
        "chunk_ids": list(chunk_ids or []),
        "citation_unverified": False,
    }


def _rule_findings(state: ReportReviewState) -> list[dict[str, Any]]:
    """确定性规则检查：章节、编号、日期、落款、政策引用、留痕与合规红线。"""
    # 读取正文与元数据
    text = str(state.get("report_text") or "")
    meta = state.get("report_meta") or {}
    # 问题列表
    findings: list[dict[str, Any]] = []
    # 1. 正文过短
    if len(text.strip()) < settings.workflow_report_min_chars:
        # 过短报告直接高风险人工复核
        findings.append(
            _make_finding(
                code="report_too_short",
                severity="high",
                title="报告内容过短",
                evidence=text[:80],
                suggestion="补充完整报告内容或确认是否上传了错误文件",
                knowledge_point_code="MAN-07",
            )
        )
    # 2. 必备章节缺失
    missing_sections = [name for name, keys in REQUIRED_SECTIONS if not any(key in text for key in keys)]
    if missing_sections:
        # 缺失核心章节数量多提升为高风险
        severity = "high" if len(missing_sections) >= 2 else "medium"
        findings.append(
            _make_finding(
                code="missing_sections",
                severity=severity,
                title=f"缺失必备章节：{'、'.join(missing_sections)}",
                evidence="、".join(missing_sections),
                suggestion="按《房地产估价规范》补全致委托人函、声明、假设限制、结果、技术报告与附件",
                knowledge_point_code="MAN-07",
            )
        )
    # 3. 报告编号
    report_no = str(meta.get("report_no") or "").strip()
    if not report_no and not re.search(r"报告编号[:：]?\s*\S+", text):
        # 缺少编号
        findings.append(
            _make_finding(
                code="missing_report_no",
                severity="medium",
                title="缺少报告编号",
                evidence="未在元数据或正文中发现报告编号",
                suggestion="补充唯一报告编号并确保与归档记录一致",
                knowledge_point_code="MAN-08",
            )
        )
    # 4. 价值时点
    value_date = str(meta.get("value_date") or "").strip()
    if not value_date and "价值时点" not in text:
        # 缺少价值时点
        findings.append(
            _make_finding(
                code="missing_value_date",
                severity="medium",
                title="缺少价值时点",
                evidence="正文未出现价值时点",
                suggestion="明确估价对象、权利状况与价值时点，并与落款日期逻辑一致",
                knowledge_point_code="MAN-10",
            )
        )
    # 5. 落款签字
    appraisers = meta.get("appraisers")
    has_signature = bool(appraisers) or ("签字" in text) or ("注册房地产估价师" in text)
    if not has_signature:
        # 缺少签字估价师信息
        findings.append(
            _make_finding(
                code="missing_signature",
                severity="medium",
                title="缺少估价师落款/签字信息",
                evidence="未发现注册房地产估价师签字信息",
                suggestion="补充至少两名专职注册房地产估价师签字及落款日期",
                knowledge_point_code="MAN-08",
            )
        )
    # 6. 政策引用校验
    mentions_policy = any(word in text for word in ("政策", "契税", "增值税", "个人所得税", "印花税", "土地增值税"))
    has_citation = bool(POLICY_CITATION_RE.search(text))
    if mentions_policy and not has_citation:
        # 缺少文号/条款
        findings.append(
            _make_finding(
                code="policy_citation_missing",
                severity="high",
                title="引用政策缺少文号或条款号",
                evidence="正文提及政策/税费口径，但未发现文号或条款引用",
                suggestion="通过知识库核对现行有效政策，补全文号、条款、生效日期与来源链接",
                knowledge_point_code="MAN-09",
            )
        )
    # 7. 引用已废止政策
    if any(word in text for word in ("已废止", "废止政策", "旧版政策")):
        # 失效政策属于高风险
        findings.append(
            _make_finding(
                code="policy_obsolete",
                severity="high",
                title="报告引用已废止或旧版政策",
                evidence="正文出现已废止/旧版政策表述",
                suggestion="检索现行有效政策版本并重新核对税率、条款与生效日期",
                knowledge_point_code="MAN-09",
            )
        )
    # 8. 数据留痕/可比案例
    if ("可比案例" not in text) and ("成交案例" not in text) and ("数据来源" not in text):
        # 缺少取证与留痕
        findings.append(
            _make_finding(
                code="missing_evidence_trace",
                severity="medium",
                title="缺少可比案例或数据来源说明",
                evidence="正文未出现可比案例、成交案例或数据来源",
                suggestion="补充可比案例筛选、时间窗/IQR 处理与数据来源，保证核价过程可追溯",
                knowledge_point_code="CASE-03",
            )
        )
    # 9. 合规红线
    for phrase in FORBIDDEN_PHRASES:
        # 命中风险措辞
        if phrase in text:
            # 高风险，必须人工复核
            findings.append(
                _make_finding(
                    code="compliance_redline",
                    severity="high",
                    title=f"出现迎合不当估值要求的表述：{phrase}",
                    evidence=phrase,
                    suggestion="坚持独立客观公正，删除违规表述并留存合规沟通记录",
                    knowledge_point_code="LEG-02",
                )
            )
            # 同类只记一次
            break
    # 限制最大问题数
    return findings[: settings.workflow_max_findings]


def _normalize_evidence(item: dict[str, Any]) -> dict[str, Any]:
    """把知识库检索块或调用方传入的政策证据统一成稳定字段。"""
    # 兼容 camelCase 与 snake_case
    citation = item.get("citation") if isinstance(item.get("citation"), dict) else {}
    # 取字段
    chunk_id = str(item.get("chunk_id") or item.get("chunkId") or citation.get("chunk_id") or citation.get("chunkId") or "")
    # 返回统一结构
    return {
        "chunk_id": chunk_id,
        "title": str(item.get("title") or citation.get("title") or ""),
        "doc_no": str(item.get("doc_no") or item.get("docNo") or citation.get("doc_no") or citation.get("docNo") or ""),
        "article_no": str(item.get("article_no") or item.get("articleNo") or citation.get("article_no") or citation.get("articleNo") or ""),
        "quote": str(item.get("quote") or item.get("content") or citation.get("quote") or "")[:500],
        "source_url": str(item.get("source_url") or item.get("sourceUrl") or citation.get("source_url") or citation.get("sourceUrl") or ""),
        "score": float(item.get("score") or citation.get("score") or 0.0),
    }


def _route_decision(state: ReportReviewState) -> str:
    """决策路由：pass / revise / human_review。"""
    # 读取问题列表
    issues = state.get("review_issues") or state.get("rule_issues") or []
    # 无问题直接通过
    if not issues:
        return "pass"
    # 任一高风险或引用未验证进入人工复核
    if any(_severity_rank(str(i.get("severity", ""))) >= 3 or i.get("citation_unverified") for i in issues):
        return "human_review"
    # 其余进入自动归因与培训
    return "revise"


def build_report_review_graph(
    checkpointer: Any,
    *,
    retriever: RetrieverFn | None = None,
    reviewer: ReviewerFn | None = None,
):
    """构建并编译报告质检归因 StateGraph。"""
    # 节点：校验并装载报告
    async def load_report(state: ReportReviewState) -> dict[str, Any]:
        # 校验正文
        if not str(state.get("report_text") or "").strip():
            raise ValueError("报告正文不能为空")
        # 返回标准化输入
        return {
            "report_title": str(state.get("report_title") or "估价报告"),
            "report_id": str(state.get("report_id") or ""),
            "report_meta": dict(state.get("report_meta") or {}),
            "audit": _append_audit(state, "load_report"),
        }

    # 节点：确定性规则检查
    async def rule_check(state: ReportReviewState) -> dict[str, Any]:
        # 计算规则问题
        issues = _rule_findings(state)
        # 返回结果
        return {
            "rule_issues": issues,
            "audit": _append_audit({**state, "rule_issues": issues}, "rule_check"),
        }

    # 节点：检索政策/规范证据
    async def retrieve_policy(state: ReportReviewState) -> dict[str, Any]:
        # 优先使用调用方已传入证据
        supplied = state.get("policy_evidence") or []
        # 标准化证据
        evidence = [_normalize_evidence(item) for item in supplied if isinstance(item, dict)]
        # 降级原因
        degraded: list[str] = list(state.get("degraded_reasons") or [])
        if not evidence and retriever is not None:
            # 组装检索词
            titles = " ".join(str(i.get("title", "")) for i in (state.get("rule_issues") or [])[:3])
            query = f"{state.get('report_title', '估价报告')} {titles}".strip()
            try:
                # 调知识库检索
                raw = await retriever(query, settings.workflow_policy_top_k)
                # 标准化
                evidence = [_normalize_evidence(item) for item in raw if isinstance(item, dict)]
            except Exception:  # noqa: BLE001
                # 检索失败降级继续
                degraded.append("knowledge_retrieval_failed")
        # 过滤无 chunk_id 的块
        evidence = [item for item in evidence if item.get("chunk_id")]
        # 返回证据
        return {
            "policy_evidence": evidence[: settings.workflow_policy_top_k],
            "degraded_reasons": degraded,
            "audit": _append_audit({**state, "policy_evidence": evidence}, "retrieve_policy"),
        }

    # 节点：结构化复核（可注入 LLM Gateway 审核器，默认确定性复核以控制成本）
    async def llm_review(state: ReportReviewState) -> dict[str, Any]:
        # 规则问题作为基线
        issues = [dict(item) for item in (state.get("rule_issues") or [])]
        # 模式
        mode = "deterministic"
        # 降级原因
        degraded = list(state.get("degraded_reasons") or [])
        # 已有证据 chunk 集合，LLM 只能引用这些块
        allowed_chunks = {str(e.get("chunk_id")) for e in (state.get("policy_evidence") or []) if e.get("chunk_id")}
        if reviewer is not None:
            # 最大尝试次数读取共享配置（含首次）
            max_attempts = max(1, settings.workflow_reviewer_max_attempts)
            # 最多尝试 max_attempts 次（解析失败重试）
            for attempt in range(max_attempts):
                try:
                    # 组装审核输入
                    review_input = {
                        "report_title": state.get("report_title", ""),
                        "report_text": state.get("report_text", ""),
                        "report_meta": state.get("report_meta") or {},
                        "rule_issues": issues,
                        "policy_evidence": state.get("policy_evidence") or [],
                        "allowed_chunk_ids": sorted(allowed_chunks),
                    }
                    # 调审核器
                    raw = await reviewer(review_input)
                    # 兼容 JSON 字符串
                    if isinstance(raw, str):
                        # 延迟导入 json 解析
                        import json

                        # 解析 JSON
                        raw = json.loads(raw)
                    # 取问题列表
                    extra = raw.get("issues", raw) if isinstance(raw, dict) else raw
                    # 结构校验
                    if not isinstance(extra, list):
                        raise ValueError("reviewer output must be list")
                    # 合并审核问题
                    for idx, item in enumerate(extra):
                        # 跳过非法项
                        if not isinstance(item, dict):
                            continue
                        # 引用块 ID
                        cited = [str(x) for x in (item.get("chunk_ids") or item.get("chunkIds") or [])]
                        # 不在检索证据里的引用视为未验证并提升为高风险
                        unverified = bool([c for c in cited if c not in allowed_chunks])
                        # 构造问题
                        issues.append(
                            _make_finding(
                                code=str(item.get("code") or f"llm_issue_{idx}"),
                                severity="high" if unverified else str(item.get("severity") or "medium"),
                                title=str(item.get("title") or "模型复核发现问题"),
                                evidence=str(item.get("evidence") or ""),
                                suggestion=str(item.get("suggestion") or "请人工复核"),
                                knowledge_point_code=str(item.get("knowledge_point_code") or "MAN-07"),
                                chunk_ids=[c for c in cited if c in allowed_chunks],
                            )
                        )
                        # 标记引用未验证
                        issues[-1]["citation_unverified"] = unverified
                    # 标记模式
                    mode = "llm_review"
                    # 成功后跳出重试
                    break
                except Exception:  # noqa: BLE001
                    # 记录重试原因
                    degraded.append(f"llm_review_attempt_{attempt + 1}_failed")
                    # 最后一次仍失败转人工模式
                    if attempt == max_attempts - 1:
                        mode = "deterministic_fallback"
        # 去重（code + title + evidence）
        deduped: list[dict[str, Any]] = []
        # 已见键集合
        seen: set[tuple[str, str, str]] = set()
        for item in issues:
            # 去重键
            key = (str(item.get("code")), str(item.get("title")), str(item.get("evidence")))
            if key in seen:
                # 跳过重复
                continue
            # 记录键
            seen.add(key)
            # 保留
            deduped.append(item)
        # 限制问题数
        final_issues = deduped[: settings.workflow_max_findings]
        # 计算路由决策
        decision = _route_decision({"review_issues": final_issues})
        # 返回结果
        return {
            "review_issues": final_issues,
            "decision": decision,
            "review_mode": mode,
            "degraded_reasons": degraded,
            "audit": _append_audit({**state, "review_issues": final_issues}, "llm_review"),
        }

    # 节点：人工复核 interrupt
    async def human_review(state: ReportReviewState) -> dict[str, Any]:
        # 构造人工复核载荷
        payload = {
            "type": "report_review_approval",
            "review_id": state.get("review_id", ""),
            "report_id": state.get("report_id", ""),
            "report_title": state.get("report_title", ""),
            "issues": state.get("review_issues") or [],
            "policy_evidence": state.get("policy_evidence") or [],
            "decision": state.get("decision", "human_review"),
            "instruction": "高风险或引用未验证问题需人工确认：approve 生成培训任务 / reject 驳回",
        }
        # 中断等待人工恢复，恢复时返回 resume 载荷
        resumed = interrupt(payload)
        # 规范化人工决定
        if isinstance(resumed, dict):
            human_decision = resumed
        else:
            human_decision = {"decision": str(resumed or "reject")}
        # 返回人工决定
        return {
            "human_decision": human_decision,
            "audit": _append_audit(state, "human_review"),
        }

    # 人工复核后条件路由
    def after_human(state: ReportReviewState) -> str:
        """approve 进入归因培训，其余进入归档。"""
        # 读取人工决定
        decision = str((state.get("human_decision") or {}).get("decision", "reject")).lower()
        # 只有 approve 才生成培训任务
        return "approve" if decision == "approve" else "reject"

    # 节点：问题归因知识点并生成培训任务草稿
    async def attribute_training(state: ReportReviewState) -> dict[str, Any]:
        # 收集知识点编码
        codes: list[str] = []
        for issue in state.get("review_issues") or []:
            # 取知识点编码
            code = str(issue.get("knowledge_point_code") or "").strip()
            if code and code not in codes:
                # 去重追加
                codes.append(code)
        # 构造知识点列表
        knowledge_points = [{"code": code, "title": KP_TITLES.get(code, code)} for code in codes]
        # 人工决定中可覆盖指派对象与截止天数
        human = state.get("human_decision") or {}
        # 目标员工
        assignee = str(human.get("assignee_user_id") or state.get("author_user_id") or state.get("user_id") or "")
        # 截止天数默认读取共享配置
        due_days = int(human.get("due_days") or settings.training_assignment_default_due_days)
        # 构造任务草稿
        assignments = [
            {
                "title": f"报告质检补学：{state.get('report_title') or '估价报告'}",
                "source": "report_review",
                "knowledge_point_codes": codes,
                "knowledge_points": knowledge_points,
                "assignee_user_id": assignee,
                "due_days": due_days,
                "note": str(human.get("note") or ""),
            }
        ] if codes else []
        # 返回归因结果
        return {
            "knowledge_points": knowledge_points,
            "training_assignments": assignments,
            "audit": _append_audit(state, "attribute_training"),
        }

    # 节点：汇总最终结果与审计轨迹
    async def persist_audit(state: ReportReviewState) -> dict[str, Any]:
        # 人工决定
        human = state.get("human_decision") or {}
        # 原始路由决策
        route_decision = str(state.get("decision") or "")
        # 最终状态
        if route_decision == "pass":
            status = "passed"
            final_decision = "pass"
        elif str(human.get("decision", "")).lower() == "reject":
            status = "rejected"
            final_decision = "rejected"
        else:
            status = "training_assigned"
            final_decision = "approved" if route_decision == "human_review" else "revise"
        # 问题列表
        issues = state.get("review_issues") or state.get("rule_issues") or []
        # 最终结果
        result = {
            "review_id": state.get("review_id", ""),
            "report_id": state.get("report_id", ""),
            "report_title": state.get("report_title", ""),
            "status": status,
            "decision": final_decision,
            "issue_count": len(issues),
            "high_risk_count": sum(1 for i in issues if _severity_rank(str(i.get("severity", ""))) >= 3),
            "issues": issues,
            "policy_evidence": state.get("policy_evidence") or [],
            "knowledge_points": state.get("knowledge_points") or [],
            "training_assignments": state.get("training_assignments") or [],
            "human_decision": human,
            "review_mode": state.get("review_mode", "deterministic"),
            "degraded_reasons": state.get("degraded_reasons") or [],
            "summary": f"报告质检完成：发现 {len(issues)} 项问题，状态 {status}",
        }
        # 返回最终结果
        return {
            "final_result": result,
            "audit": _append_audit(state, "persist_audit"),
        }

    # 构建状态图
    graph = StateGraph(ReportReviewState)
    # 注册节点
    graph.add_node("load_report", load_report)
    graph.add_node("rule_check", rule_check)
    graph.add_node("retrieve_policy", retrieve_policy)
    graph.add_node("llm_review", llm_review)
    graph.add_node("human_review", human_review)
    graph.add_node("attribute_training", attribute_training)
    graph.add_node("persist_audit", persist_audit)
    # 顺序边
    graph.add_edge(START, "load_report")
    graph.add_edge("load_report", "rule_check")
    graph.add_edge("rule_check", "retrieve_policy")
    graph.add_edge("retrieve_policy", "llm_review")
    # 条件分支：pass / revise / human_review
    graph.add_conditional_edges(
        "llm_review",
        _route_decision,
        {"pass": "persist_audit", "revise": "attribute_training", "human_review": "human_review"},
    )
    # 人工复核后分支
    graph.add_conditional_edges(
        "human_review",
        after_human,
        {"approve": "attribute_training", "reject": "persist_audit"},
    )
    # 归因后归档
    graph.add_edge("attribute_training", "persist_audit")
    # 归档结束
    graph.add_edge("persist_audit", END)
    # 编译并挂载 checkpointer
    return graph.compile(checkpointer=checkpointer)