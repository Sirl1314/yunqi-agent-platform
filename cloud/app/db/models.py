"""统一 import 所有 ORM 模型，确保注册到 Base.metadata（供 Alembic autogenerate 使用）。"""

from app.modules.audit.models import AuditLog
from app.modules.auth.models import PasswordResetCode, Permission, RefreshToken, Role, RolePermission, UserRole
from app.modules.devices.models import Device
from app.modules.eval_reports.models import EvalReportSnapshot
from app.modules.governance.models import TenantGovernancePolicy
# 阶段 43：知识库四张表加入统一 metadata 注册（Alembic 与 create_all 都能看到）
from app.modules.knowledge.models import KbChunk, KbDocument, KbDocumentVersion, KbIngestJob
from app.modules.llm_gateway.models import LlmCall, LlmChannel, TenantLlmSetting
from app.modules.mcp_market.models import McpMarketItem
from app.modules.notifications.models import Announcement, AnnouncementRead, UserNotification
from app.modules.official_agents.models import OfficialAgent
# 阶段 45：旧 SaaS 身份同步事件表
from app.modules.saas_bridge.models import SaasSyncEvent
from app.modules.mcp_gateway.models import (
    McpGatewaySession,
    McpGrant,
    McpRateBucket,
    McpServer,
    McpToolCall,
)
from app.modules.skill_market.models import SkillMarketItem
from app.modules.subscriptions.models import MarketSubscription, MarketSubscriptionUsage
from app.modules.tenants.models import Tenant, TenantMembership
from app.modules.usage.models import UsageLedger
# 阶段 46 / Stage B：培训模块全部结构化表加入统一 metadata 注册
from app.modules.training.models import (
    TrainingAnswer,
    TrainingAssignment,
    TrainingAttempt,
    TrainingCertificate,
    TrainingCourse,
    TrainingEvent,
    TrainingExam,
    TrainingExamQuestion,
    TrainingHour,
    TrainingKnowledgePoint,
    TrainingLesson,
    TrainingLessonProgress,
    TrainingPosition,
    TrainingPositionPoint,
    TrainingPracticeRecord,
    TrainingQuestion,
    TrainingRoleplaySession,
    TrainingScenario,
)
from app.modules.users.models import User
# 阶段 47 / Stage C：工作流运行记录表加入统一 metadata 注册
from app.modules.workflows.models import WorkflowRun

__all__ = [
    "Tenant",
    "User",
    "Permission",
    "Role",
    "RolePermission",
    "UserRole",
    "RefreshToken",
    "PasswordResetCode",
    "Device",
    "EvalReportSnapshot",
    "AuditLog",
    "LlmChannel",
    "LlmCall",
    "TenantLlmSetting",
    "McpServer",
    "McpGrant",
    "McpToolCall",
    "McpGatewaySession",
    "McpRateBucket",
    "McpMarketItem",
    "SkillMarketItem",
    "Announcement",
    "AnnouncementRead",
    "UserNotification",
    "OfficialAgent",
    "MarketSubscription",
    "MarketSubscriptionUsage",
    "UsageLedger",
    "TenantGovernancePolicy",
    "TenantMembership",
    # 阶段 43：知识库 ORM 模型导出
    "KbDocument",
    "KbDocumentVersion",
    "KbChunk",
    "KbIngestJob",
    # 阶段 45：旧 SaaS 身份同步事件
    "SaasSyncEvent",
    # 阶段 46 / Stage B：培训模块 ORM 模型
    "TrainingPosition",
    "TrainingKnowledgePoint",
    "TrainingPositionPoint",
    "TrainingCourse",
    "TrainingLesson",
    "TrainingLessonProgress",
    "TrainingQuestion",
    "TrainingExam",
    "TrainingExamQuestion",
    "TrainingAttempt",
    "TrainingAnswer",
    "TrainingPracticeRecord",
    "TrainingAssignment",
    "TrainingScenario",
    "TrainingRoleplaySession",
    "TrainingEvent",
    "TrainingCertificate",
    "TrainingHour",
    # 阶段 47 / Stage C：工作流运行记录
    "WorkflowRun",
]