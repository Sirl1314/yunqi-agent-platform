"""角色与权限点常量：三个固定系统角色（管理员 / 用户 / 开发者）+ 两级权限点（租户层 / 平台层）。

阶段 21G 起权限分两层：
- 租户层权限：客户管理员在自己的租户内拥有，平台管理员也有（管理平台租户自身）。
- 平台层权限（platform.*）：Provider-controlled，只挂在平台租户的账号上，客户租户任何角色都拿不到。
"""


class Permissions:
    """权限点 code，格式 `<域>.<动作>`；普通用户只保留基础使用权限。"""

    AGENT_RUN = "agent.run"              # 使用智能体与对话（普通用户基础权限）
    MODEL_MANAGE = "model.manage"        # 租户层：模型渠道管理
    MCP_MANAGE = "mcp.manage"            # 租户层：启用/配置官方 MCP（21G-3 起语义收窄为「启用已上架内容」）
    SKILL_MANAGE = "skill.manage"        # 租户层：启用/配置官方 Skill（同上）
    AUDIT_VIEW = "audit.view"            # 租户层：查看本租户审计
    DEVICE_MANAGE = "device.manage"      # 租户层：设备管理
    TENANT_MANAGE = "tenant.manage"      # 租户层：邀请/查看成员
    # 阶段 43：企业知识库与员工培训权限点（租户层）
    KNOWLEDGE_READ = "knowledge.read"        # 租户层：检索/查看知识库（平台公共 + 本租户）
    KNOWLEDGE_MANAGE = "knowledge.manage"    # 租户层：管理本租户知识文档与版本
    TRAINING_LEARN = "training.learn"        # 租户层：员工学习、练习、考试
    TRAINING_MANAGE = "training.manage"      # 租户层：培训内容与任务管理
    TRAINING_REVIEW = "training.review"      # 租户层：题目/案例评审

    PLATFORM_TENANT_CREATE = "platform.tenant.create"    # 平台层：开客户租户
    PLATFORM_TENANT_MANAGE = "platform.tenant.manage"    # 平台层：查看/停用客户租户
    PLATFORM_MEMBER_CREATE = "platform.member.create"    # 平台层：建客户管理员与平台内部账号
    PLATFORM_MARKET_UPLOAD = "platform.market.upload"    # 平台层：上传官方 MCP/Skill
    PLATFORM_MARKET_APPROVE = "platform.market.approve"  # 平台层：审批按时间/按次订阅申请
    PLATFORM_AUDIT_VIEW = "platform.audit.view"          # 平台层：查看全平台审计
    PLATFORM_TOKEN_GRANT = "platform.token.grant"        # 平台层：平台总管理员发放 Token
    PLATFORM_ANNOUNCEMENT_MANAGE = "platform.announcement.manage"  # 平台层：发布官方公告
    PLATFORM_KNOWLEDGE_MANAGE = "platform.knowledge.manage"        # 平台层：管理平台公共知识文档


# 三个固定系统角色名称
ROLE_ADMIN = "管理员"
ROLE_USER = "用户"
# 阶段 21G：开发者角色只存在于平台租户，负责开发上传官方 MCP/Skill
ROLE_DEVELOPER = "开发者"

# 用户只能使用智能体，并拥有知识检索与员工学习权限
USER_ROLE_PERMISSION_CODES: frozenset[str] = frozenset(
    {Permissions.AGENT_RUN, Permissions.KNOWLEDGE_READ, Permissions.TRAINING_LEARN}
)

# 租户管理员（客户管理员）：全部租户层管理权限，没有任何 platform.* 权限
TENANT_ADMIN_ROLE_PERMISSION_CODES: frozenset[str] = frozenset(
    {
        Permissions.AGENT_RUN,
        Permissions.MODEL_MANAGE,
        Permissions.MCP_MANAGE,
        Permissions.SKILL_MANAGE,
        Permissions.AUDIT_VIEW,
        Permissions.DEVICE_MANAGE,
        Permissions.TENANT_MANAGE,
        # 阶段 43：租户管理员可管理本租户知识库与培训内容，并可评审培训成果
        Permissions.KNOWLEDGE_READ,
        Permissions.KNOWLEDGE_MANAGE,
        Permissions.TRAINING_LEARN,
        Permissions.TRAINING_MANAGE,
        Permissions.TRAINING_REVIEW,
    }
)

# 平台层权限点集合：只出现在平台租户的角色上（Provider-controlled 边界）
PLATFORM_PERMISSION_CODES: frozenset[str] = frozenset(
    {
        Permissions.PLATFORM_TENANT_CREATE,
        Permissions.PLATFORM_TENANT_MANAGE,
        Permissions.PLATFORM_MEMBER_CREATE,
        Permissions.PLATFORM_MARKET_UPLOAD,
        Permissions.PLATFORM_MARKET_APPROVE,
        Permissions.PLATFORM_AUDIT_VIEW,
        Permissions.PLATFORM_TOKEN_GRANT,
        Permissions.PLATFORM_ANNOUNCEMENT_MANAGE,
        # 阶段 43：平台管理员额外管理平台公共知识库（法规标准等只读内容）
        Permissions.PLATFORM_KNOWLEDGE_MANAGE,
    }
)

# 平台管理员：租户层全部管理权限 + 平台层全部权限
PLATFORM_ADMIN_ROLE_PERMISSION_CODES: frozenset[str] = (
    TENANT_ADMIN_ROLE_PERMISSION_CODES | PLATFORM_PERMISSION_CODES
)

# 平台开发者：基础使用 + 官方内容上传，碰不到客户管理与审计
DEVELOPER_ROLE_PERMISSION_CODES: frozenset[str] = frozenset(
    {Permissions.AGENT_RUN, Permissions.PLATFORM_MARKET_UPLOAD, Permissions.KNOWLEDGE_READ, Permissions.TRAINING_LEARN}
)

# seed 用：code -> 描述，按顺序建立平台级权限点
PERMISSION_DEFS: list[tuple[str, str]] = [
    (Permissions.AGENT_RUN, "使用智能体"),
    (Permissions.MODEL_MANAGE, "模型渠道管理"),
    (Permissions.MCP_MANAGE, "启用与管理官方 MCP"),
    (Permissions.SKILL_MANAGE, "启用与管理官方 Skill"),
    (Permissions.AUDIT_VIEW, "查看本租户审计"),
    (Permissions.DEVICE_MANAGE, "设备管理"),
    (Permissions.TENANT_MANAGE, "租户成员管理"),
    # 阶段 43：知识库与培训权限点描述（seed 同步到 permissions 表）
    (Permissions.KNOWLEDGE_READ, "检索与查看企业知识库"),
    (Permissions.KNOWLEDGE_MANAGE, "管理本租户知识文档与版本"),
    (Permissions.TRAINING_LEARN, "参加员工培训学习与考试"),
    (Permissions.TRAINING_MANAGE, "管理培训内容与培训任务"),
    (Permissions.TRAINING_REVIEW, "评审培训题目与案例"),
    (Permissions.PLATFORM_TENANT_CREATE, "开通客户租户"),
    (Permissions.PLATFORM_TENANT_MANAGE, "管理客户租户（查看/停用）"),
    (Permissions.PLATFORM_MEMBER_CREATE, "创建客户管理员与平台内部账号"),
    (Permissions.PLATFORM_MARKET_UPLOAD, "上传官方 MCP/Skill"),
    (Permissions.PLATFORM_MARKET_APPROVE, "审批按时间/按次市场订阅申请"),
    (Permissions.PLATFORM_AUDIT_VIEW, "查看全平台审计"),
    (Permissions.PLATFORM_TOKEN_GRANT, "平台总管理员发放 Token"),
    (Permissions.PLATFORM_ANNOUNCEMENT_MANAGE, "发布与管理官方公告"),
    # 阶段 43：平台公共知识库管理权限
    (Permissions.PLATFORM_KNOWLEDGE_MANAGE, "管理平台公共知识文档"),
]
