from fastapi import APIRouter

from app.modules.admin.router import router as admin_router
from app.modules.audit.router import router as audit_router
from app.modules.auth.router import router as auth_router
from app.modules.devices.router import router as devices_router
from app.modules.eval_reports.router import router as eval_reports_router
from app.modules.entitlements.router import router as entitlements_router
from app.modules.governance.router import router as governance_router
# 阶段 43：企业知识库路由
from app.modules.knowledge.router import router as knowledge_router
from app.modules.llm_gateway.router import router as llm_gateway_router
from app.modules.mcp_gateway.router import router as mcp_gateway_router
from app.modules.mcp_market.router import router as mcp_market_router
from app.modules.notifications.router import router as notifications_router
from app.modules.official_agents.router import router as official_agents_router
from app.modules.saas_bridge.router import router as saas_bridge_router
from app.modules.skill_market.router import router as skill_market_router
from app.modules.subscriptions.router import router as subscriptions_router
from app.modules.tenants.router import router as tenants_router
from app.modules.usage.admin_router import router as admin_tokens_router
from app.modules.usage.router import router as usage_router
from app.modules.users.router import router as users_router

api_router = APIRouter()
api_router.include_router(auth_router)
api_router.include_router(tenants_router)
api_router.include_router(users_router)
api_router.include_router(subscriptions_router)
api_router.include_router(entitlements_router)
api_router.include_router(usage_router)
api_router.include_router(admin_tokens_router)
api_router.include_router(notifications_router)
api_router.include_router(official_agents_router)
api_router.include_router(llm_gateway_router)
api_router.include_router(mcp_gateway_router)
api_router.include_router(mcp_market_router)
api_router.include_router(skill_market_router)
# 阶段 45：旧 SaaS 平台统一登录与身份桥接内部接口
api_router.include_router(saas_bridge_router)
api_router.include_router(devices_router)
api_router.include_router(audit_router)
api_router.include_router(governance_router)
api_router.include_router(eval_reports_router)
# 阶段 43：挂载知识库接口
api_router.include_router(knowledge_router)
# 阶段 46 / Stage B：挂载员工培训接口
from app.modules.training.router import router as training_router
api_router.include_router(training_router)
# 阶段 47 / Stage C：挂载报告质检归因工作流接口
from app.modules.workflows.router import router as workflows_router
api_router.include_router(workflows_router)
api_router.include_router(admin_router)