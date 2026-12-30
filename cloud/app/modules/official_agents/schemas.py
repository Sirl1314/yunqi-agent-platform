"""官方智能体 Pydantic 模型：管理端配置、公开只读视图与能力订阅状态。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class OfficialAgentCapability(BaseModel):
    """官方智能体引用的单个官方能力（MCP 或 Skill）。"""

    # 能力类型：mcp / skill
    item_type: Literal["mcp", "skill"]
    # 市场条目 ID
    item_id: str
    # 名称
    name: str
    # 发布者
    publisher: str = ""
    # 订阅方式快照：free / time / per_task
    subscription_type: str = "free"
    # 按时间天数
    duration_days: int | None = None
    # 按次总次数
    total_calls: int | None = None
    # 当前用户是否已拥有生效订阅
    subscribed: bool = False


class OfficialAgentCreateRequest(BaseModel):
    """平台管理员/开发者新建官方智能体请求体。"""

    # 名称
    name: str = Field(min_length=1, max_length=80)
    # 图标
    icon: str = Field(default="🤖", max_length=16)
    # 简介
    description: str = Field(default="", max_length=200)
    # 系统提示词
    system_prompt: str = Field(min_length=1, max_length=12000)
    # 模型 ID，空表示跟随当前模型
    model_id: str = Field(default="", max_length=120)
    # 模型显示名
    model_name: str = Field(default="", max_length=120)
    # 采样温度
    temperature: float = Field(default=0.7, ge=0, le=1)
    # MCP 条目 ID 列表
    mcp_item_ids: list[str] = Field(default_factory=list)
    # Skill 条目 ID 列表
    skill_item_ids: list[str] = Field(default_factory=list)
    # 能力与使用说明
    capability_notes: str = Field(default="", max_length=3000)
    # 状态：published 直接发布 / offline 暂存下架
    status: Literal["published", "offline"] = "published"


class OfficialAgentUpdateRequest(OfficialAgentCreateRequest):
    """更新官方智能体请求体（结构与新建一致）。"""


class OfficialAgentAdminView(BaseModel):
    """管理端完整配置视图（包含系统提示词与原始能力 ID）。"""

    # 智能体 ID
    id: str
    # 名称
    name: str
    # 图标
    icon: str
    # 简介
    description: str
    # 系统提示词
    system_prompt: str
    # 模型 ID
    model_id: str
    # 模型名
    model_name: str
    # 温度
    temperature: float
    # MCP 条目 ID 列表
    mcp_item_ids: list[str]
    # Skill 条目 ID 列表
    skill_item_ids: list[str]
    # 能力说明
    capability_notes: str
    # 状态
    status: str
    # 引用的能力解析列表（带名称与订阅方式）
    mcp_capabilities: list[OfficialAgentCapability] = []
    # Skill 能力解析列表
    skill_capabilities: list[OfficialAgentCapability] = []
    # 已失效的 MCP 引用 ID（源头条目已被删除，编辑时必须提示并可移除）
    missing_mcp_item_ids: list[str] = []
    # 已失效的 Skill 引用 ID
    missing_skill_item_ids: list[str] = []
    # 发布人显示名
    publisher_name: str = ""
    # 发布时间
    published_at: datetime | None = None
    # 更新时间
    updated_at: datetime | None = None


class OfficialAgentView(BaseModel):
    """普通用户只读视图（不暴露完整系统提示词，仅返回摘要与能力清单）。"""

    model_config = ConfigDict(from_attributes=True)

    # 智能体 ID
    id: str
    # 名称
    name: str
    # 图标
    icon: str
    # 简介
    description: str
    # 系统提示词摘要（只读展示）
    prompt_preview: str = ""
    # 模型 ID
    model_id: str = ""
    # 模型名
    model_name: str = ""
    # 温度
    temperature: float
    # 能力说明
    capability_notes: str = ""
    # MCP 能力清单（带当前用户订阅状态）
    mcp_capabilities: list[OfficialAgentCapability] = []
    # Skill 能力清单（带当前用户订阅状态）
    skill_capabilities: list[OfficialAgentCapability] = []
    # 当前用户是否已拥有全部所需能力订阅
    ready: bool = True
    # 缺失订阅的能力名称列表
    missing_capabilities: list[str] = []
    # 发布人显示名
    publisher_name: str = ""
    # 发布时间
    published_at: datetime | None = None
    # 更新时间
    updated_at: datetime | None = None


class OfficialAgentRuntimeView(OfficialAgentView):
    """阶段 27：已满足订阅门控的用户启动官方智能体时返回的运行时配置（含完整提示词）。"""

    # 完整系统提示词，仅 ready 用户可读取
    system_prompt: str = ""