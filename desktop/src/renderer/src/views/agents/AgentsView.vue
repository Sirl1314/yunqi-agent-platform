<template>
  <!-- 智能体页统一使用共享页面容器，宽屏自适应与其他页面保持一致 -->
  <PageContainer>
    <!-- 页头：标题说明 + 当前分类对应的主操作按钮 -->
      <header class="agents-head">
        <div class="agents-head-text">
          <h1>智能体</h1>
          <p>官方精选与你的专属智能体，配置模型、提示词、MCP 工具与 Skill，一键开始对话。</p>
        </div>
        <!-- 仅在「我的智能体」页签显示新建入口，避免与官方发布入口混淆 -->
        <button v-if="activeTab === 'custom'" type="button" class="btn primary" @click="openCreate">
          <Plus :size="15" :stroke-width="2" />
          <span>新建智能体</span>
        </button>
      </header>

      <!-- 阶段 63：通用助手（主对话默认智能体）一等配置：提示词、模型、专家协作、工具白名单与权限分层 -->
      <section class="general-agent-panel">
        <div class="general-agent-head">
          <div class="general-agent-title">
            <div class="agent-avatar">
              <Bot :size="18" :stroke-width="1.8" />
            </div>
            <div>
              <h2>
                <span>通用助手</span>
                <span class="general-badge">主对话默认</span>
              </h2>
              <p>主对话默认的一等智能体：配置系统提示词、绑定模型、专家协作与可用工具范围；普通员工默认只装配个人日常能力。</p>
            </div>
          </div>
          <button type="button" class="btn ghost small" @click="toggleGeneralPanel">
            {{ generalExpanded ? '收起设置' : '配置通用助手' }}
          </button>
        </div>
        <div class="general-summary-tags">
          <span class="tag">模型：{{ modelLabel(generalForm.profileId) }}</span>
          <span class="tag">专家优先：{{ generalForm.expertFirst ? '已开启' : '已关闭' }}</span>
          <span class="tag">MCP：{{ generalForm.mcpUseAll ? '全部通用可用' : generalForm.mcpTools.length > 0 ? `${generalForm.mcpTools.length} 个` : '已禁用' }}</span>
          <span class="tag">内置工具：{{ generalForm.disabledBuiltinGroups.length === 0 ? '全部启用' : `已关闭 ${generalForm.disabledBuiltinGroups.length} 组` }}</span>
          <span class="tag" :class="{ 'tag-locked': !generalForm.adminToolsEnabled }">
            管理工具包：{{ generalForm.adminToolsEnabled ? '已开启' : generalIsAdmin ? '默认关闭' : '仅管理员' }}
          </span>
        </div>

        <div v-if="generalExpanded" class="general-agent-body">
          <div v-if="generalError" class="general-message error">{{ generalError }}</div>
          <div v-if="generalSuccess" class="general-message success">{{ generalSuccess }}</div>

          <div class="form-row two">
            <label class="field">
              <span class="field-label">绑定模型</span>
              <select v-model="generalForm.profileId">
                <option value="">跟随输入区当前模型</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }} · {{ m.modelId }}</option>
              </select>
            </label>
            <label class="field">
              <span class="field-label">温度（留空 = 默认）</span>
              <input v-model.number="generalForm.temperature" type="number" min="0" max="1" step="0.1" placeholder="默认" />
            </label>
          </div>

          <label class="field">
            <span class="field-label">额外系统提示词（叠加在平台核心规则之后，只写角色/语气/行业补充）</span>
            <textarea
              v-model="generalForm.additionalSystemPrompt"
              rows="4"
              maxlength="6000"
              placeholder="例如：你是严谨的房产估价业务助理，回答先给结论再列依据；不确定时明确说明并查工具。"
            ></textarea>
          </label>

          <div class="general-subsection">
            <h3>专家协作</h3>
            <label class="general-check-line">
              <input v-model="generalForm.expertFirst" type="checkbox" />
              <span>专家优先：命中专家业务域（核价、估价、出报告等）时必须交给对应专家执行，不允许自己用零散工具替代（建议开启）</span>
            </label>
            <div class="form-row three">
              <label class="field">
                <span class="field-label">协作模式</span>
                <select v-model="generalRouting.mode">
                  <option value="smart">专家优先 · 模型自主委派（推荐）</option>
                  <option value="delegate_only">只委派不切换会话</option>
                  <option value="manual">手动选择，不自动委派</option>
                </select>
              </label>
              <label class="field">
                <span class="field-label">单轮最多委派次数</span>
                <input v-model.number="generalRouting.maxDelegationsPerTurn" type="number" min="1" max="8" step="1" />
              </label>
              <label class="field">
                <span class="field-label">最大委派深度</span>
                <input v-model.number="generalRouting.maxDelegationDepth" type="number" min="1" max="2" step="1" />
              </label>
            </div>
            <p class="general-hint">专家目录直接内联给主模型，由主模型看目录自主调用委派/交接工具，不再依赖语义召回或独立路由分类器。</p>
          </div>

          <div class="general-subsection">
            <h3>MCP 工具白名单</h3>
            <label class="general-check-line">
              <input v-model="generalForm.mcpUseAll" type="checkbox" />
              <span>使用全部通用可用的 MCP 工具</span>
            </label>
            <template v-if="!generalForm.mcpUseAll">
              <div v-if="generalToolGroups.length === 0" class="general-hint">当前没有通用可用的 MCP 工具。</div>
              <div v-for="group in generalToolGroups" :key="group.serverId" class="general-tool-group">
                <div class="general-tool-group-name">{{ group.serverName }}</div>
                <div v-if="group.tools.length === 0" class="general-hint">{{ group.error || '该服务暂无可用工具' }}</div>
                <label v-for="tool in group.tools" :key="tool.key" class="general-check-line compact">
                  <input type="checkbox" :checked="generalForm.mcpTools.includes(tool.key)" @change="toggleGeneralMcpTool(tool.key)" />
                  <span>{{ tool.name }}<em v-if="tool.description"> · {{ tool.description }}</em></span>
                </label>
              </div>
              <p class="general-hint">未勾选任何工具 = 禁用全部 MCP 工具；房产核价、估价报告等专家专属业务工具已锁定给垂直专家，这里不可选择。</p>
            </template>
            <p v-else class="general-hint">房产核价、估价报告等专家专属业务工具不会装配给通用助手，只会交给对应专家执行。</p>
          </div>

          <div class="general-subsection">
            <h3>Skill 白名单</h3>
            <label class="general-check-line">
              <input v-model="generalForm.skillsUseAll" type="checkbox" />
              <span>使用全部已启用 Skill</span>
            </label>
            <template v-if="!generalForm.skillsUseAll">
              <div v-if="skills.length === 0" class="general-hint">当前没有已启用的 Skill。</div>
              <div v-else class="general-tools-grid">
                <label v-for="skill in skills" :key="skill.name" class="general-check-line compact">
                  <input type="checkbox" :checked="generalForm.skills.includes(skill.name)" @change="toggleGeneralSkill(skill.name)" />
                  <span>{{ skill.name }}<em v-if="skill.description"> · {{ skill.description }}</em></span>
                </label>
              </div>
              <p class="general-hint">未勾选任何 Skill = 不加载任何 Skill。</p>
            </template>
          </div>

          <div class="general-subsection">
            <h3>内置工具与能力包</h3>
            <div class="general-builtin-grid">
              <label v-for="group in BUILTIN_TOOL_GROUPS" :key="group.id" class="general-builtin-item">
                <input
                  type="checkbox"
                  :checked="!generalForm.disabledBuiltinGroups.includes(group.id)"
                  @change="toggleGeneralBuiltinGroup(group.id)"
                />
                <div>
                  <strong>{{ group.label }}</strong>
                  <p>{{ group.description }}</p>
                </div>
              </label>
            </div>
            <div class="general-admin-box" :class="{ disabled: !generalIsAdmin }">
              <label class="general-check-line">
                <input v-model="generalForm.adminToolsEnabled" type="checkbox" :disabled="!generalIsAdmin" />
                <span>平台配置管理工具包（MCP 配置 / 模型配置 / Skill 包管理）</span>
              </label>
              <p class="general-hint">
                {{ generalIsAdmin ? '仅租户管理员可开启，默认关闭；开启后通用助手才能装配平台配置管理写工具（仍需弹窗确认）。' : `当前账号角色为「${generalRole || '普通员工'}」，不能开启平台配置管理工具包。` }}
                普通员工可正常使用个人日常能力：定时任务、个人智能体、个人项目分组、个人权限规则（仅本人数据，写操作弹窗确认）。
              </p>
            </div>
          </div>

          <div class="general-actions">
            <button type="button" class="btn primary" :disabled="generalSaving || generalLoading" @click="saveGeneralConfig">
              <Loader2 v-if="generalSaving" :size="14" class="spin" />
              <span>{{ generalSaving ? '保存中…' : '保存通用助手配置' }}</span>
            </button>
            <button type="button" class="btn ghost" :disabled="generalSaving || generalLoading" @click="loadGeneralConfig">刷新</button>
          </div>
        </div>
      </section>

      <!-- 分类切换：官方智能体与个人自建智能体分区展示，避免混在一起分不清来源 -->
      <div class="agents-tabs" role="tablist" aria-label="智能体分类">
        <button
          type="button"
          role="tab"
          class="agents-tab"
          :class="{ active: activeTab === 'official' }"
          :aria-selected="activeTab === 'official'"
          @click="activeTab = 'official'"
        >
          <BadgeCheck :size="15" :stroke-width="1.9" />
          <span>官方智能体</span>
          <span class="tab-count">{{ officialCount }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="agents-tab"
          :class="{ active: activeTab === 'custom' }"
          :aria-selected="activeTab === 'custom'"
          @click="activeTab = 'custom'"
        >
          <UserRound :size="15" :stroke-width="1.9" />
          <span>我的智能体</span>
          <span class="tab-count">{{ agentsStore.list.length }}</span>
        </button>
      </div>

      <!-- 官方智能体面板：保持挂载只切换显隐，切回页签不重复请求云端 -->
      <div v-show="activeTab === 'official'" class="agents-panel">
        <OfficialAgentsSection @started="startOfficialChat" @count="officialCount = $event" />
      </div>

      <!-- 我的智能体面板 -->
      <div v-if="activeTab === 'custom'" class="agents-panel">
        <!-- 加载中 -->
        <div v-if="agentsStore.loading && agentsStore.list.length === 0" class="agents-empty">
          <Loader2 :size="18" class="spin" />
          <span>正在读取智能体…</span>
        </div>

        <!-- 空状态 -->
        <div v-else-if="agentsStore.list.length === 0" class="agents-empty">
          <div class="empty-mark">
            <Bot :size="26" :stroke-width="1.6" />
          </div>
          <h2>还没有个人智能体</h2>
          <p>创建一个房产估价助手、合同审阅专家或带固定 Skill 的专属助理，配置会保存在本地账号下。</p>
          <button type="button" class="btn primary" @click="openCreate">
            <Plus :size="15" :stroke-width="2" />
            <span>创建第一个智能体</span>
          </button>
        </div>

        <!-- 智能体卡片列表 -->
        <div v-else class="agents-grid">
          <article v-for="agent in agentsStore.list" :key="agent.id" class="agent-card">
            <div class="agent-card-head">
              <div class="agent-avatar">
                <Bot :size="18" :stroke-width="1.8" />
              </div>
              <div class="agent-title">
                <h3>{{ agent.name }}</h3>
                <p class="agent-desc">{{ agent.description || '未填写描述' }}</p>
              </div>
            </div>

            <!-- 配置摘要标签 -->
            <div class="agent-tags">
              <span class="tag">
                <Cpu :size="12" :stroke-width="1.8" />
                {{ modelLabel(agent.profileId) }}
              </span>
              <span class="tag">
                <Wrench :size="12" :stroke-width="1.8" />
                {{ agent.tools.length > 0 ? `MCP 工具 ${agent.tools.length} 个` : '全部 MCP 工具' }}
              </span>
              <span class="tag">
                <Sparkles :size="12" :stroke-width="1.8" />
                {{ agent.skills.length > 0 ? `Skill ${agent.skills.length} 个` : '全部 Skill' }}
              </span>
              <span class="tag">温度 {{ agent.temperature }}</span>
            </div>

            <!-- 有系统提示词时展示摘要，未填写时不再占位，保持卡片清爽 -->
            <div v-if="agent.systemPrompt" class="agent-prompt">{{ agent.systemPrompt }}</div>

            <!-- 操作区 -->
            <div class="agent-actions">
              <button type="button" class="btn primary small" @click="startChat(agent)">
                <MessageSquarePlus :size="14" :stroke-width="1.9" />
                <span>开始对话</span>
              </button>
              <span class="flex-spacer" />
              <button type="button" class="icon-btn" title="编辑智能体" @click="openEdit(agent)">
                <Pencil :size="14" :stroke-width="1.8" />
              </button>
              <button type="button" class="icon-btn danger" title="删除智能体" @click="removeAgent(agent)">
                <Trash2 :size="14" :stroke-width="1.8" />
              </button>
            </div>
          </article>
        </div>
      </div>

      <!-- 新建/编辑智能体弹窗 -->
    <div v-if="modalOpen" class="agent-modal-mask" @mousedown.self="closeModal">
      <div class="agent-modal" role="dialog" aria-modal="true" :aria-label="modalTitle">
        <div class="modal-head">
          <h2>{{ modalTitle }}</h2>
          <button type="button" class="icon-btn" title="关闭" @click="closeModal">
            <X :size="16" :stroke-width="1.9" />
          </button>
        </div>

        <div class="modal-body">
          <!-- 基本信息 -->
          <div class="form-row two">
            <label class="field">
              <span class="field-label">名称</span>
              <input
                v-model="form.name"
                type="text"
                maxlength="40"
                placeholder="例如：住宅估价助手"
                @keydown.enter.prevent
              />
            </label>
            <label class="field">
              <span class="field-label">模型</span>
              <select v-model="form.profileId">
                <option value="">跟随输入区当前模型</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }} · {{ m.modelId }}</option>
              </select>
            </label>
          </div>

          <label class="field">
            <span class="field-label">描述</span>
            <input
              v-model="form.description"
              type="text"
              maxlength="200"
              placeholder="一句话说明这个智能体擅长什么"
            />
          </label>

          <label class="field">
            <span class="field-label">系统提示词</span>
            <textarea
              v-model="form.systemPrompt"
              rows="5"
              maxlength="8000"
              placeholder="例如：你是资深房产估价师，回答时先给出结论，再列出关键依据与风险提示。"
            />
            <span class="field-hint">会叠加在默认通用 Agent 提示词之上，帮助模型固定角色与输出格式。</span>
          </label>

          <!-- 阶段 33：路由与专长配置（主对话自动匹配/委派依据） -->
          <div class="field">
            <span class="field-label">路由与专长</span>
            <span class="field-hint">主对话会按业务域、别名、典型说法与反例自动匹配或委派；手动绑定不受自动路由影响。</span>
            <div class="form-row two">
              <label class="field">
                <span class="field-label">业务域</span>
                <input v-model="form.domain" type="text" maxlength="60" placeholder="例如：房产估价" />
              </label>
              <label class="field">
                <span class="field-label">自动匹配策略</span>
                <select v-model="form.routingHandoffPolicy">
                  <option value="auto">允许自动接管会话</option>
                  <option value="delegate_only">仅允许作为专家被委派</option>
                  <option value="manual">不参与自动路由（仅手动选择）</option>
                </select>
              </label>
            </div>
            <div class="form-row two">
              <label class="field">
                <span class="field-label">路由优先级（-100 ~ 100，越大越优先）</span>
                <input v-model.number="form.routingPriority" type="number" min="-100" max="100" step="1" />
              </label>
              <div class="field routing-toggle">
                <span class="field-label">主对话自动路由</span>
                <label class="pick-item routing-check">
                  <input v-model="form.routingEnabled" type="checkbox" />
                  <span class="pick-item-name">参与主对话自动匹配与委派</span>
                </label>
              </div>
            </div>
            <label class="field">
              <span class="field-label">别名 / 常见叫法（每行或逗号分隔）</span>
              <textarea v-model="form.routingAliasesText" rows="2" placeholder="例如：估价&#10;评估房价&#10;房产估价" />
            </label>
            <label class="field">
              <span class="field-label">典型问题示例（每行一条）</span>
              <textarea v-model="form.routingExamplesText" rows="3" placeholder="例如：帮我评估一下这套房现在值多少钱" />
            </label>
            <label class="field">
              <span class="field-label">不适用反例（每行一条，用于减少误匹配）</span>
              <textarea v-model="form.routingNegativeExamplesText" rows="2" placeholder="例如：查今天天气&#10;写请假条" />
            </label>
            <div class="form-row two">
              <label class="field">
                <span class="field-label">适用场景</span>
                <textarea v-model="form.routingWhenToUse" rows="2" maxlength="300" placeholder="简短说明该专家擅长处理什么" />
              </label>
              <label class="field">
                <span class="field-label">不适用场景</span>
                <textarea v-model="form.routingWhenNotToUse" rows="2" maxlength="300" placeholder="简短说明不该交给该专家的情况" />
              </label>
            </div>
            <!-- 阶段 37：联网搜索预算（专家按任务声明，留空跟随工作模式默认，仍受全局安全上限约束） -->
            <label class="field">
              <span class="field-label">联网搜索预算（0 ~ {{ searchBudgetCeiling }} 次，留空跟随模式默认）</span>
              <input
                v-model.number="form.searchMaxCalls"
                type="number"
                min="0"
                :max="searchBudgetCeiling"
                step="1"
                :placeholder="searchBudgetPlaceholder"
              />
              <span class="field-hint">单轮运行最多次可执行的联网搜索次数；需要多条搜索词的专家流程可调高，但不会超过全局安全上限 {{ searchBudgetCeiling }} 次。</span>
            </label>
          </div>

          <label class="field">
            <span class="field-label">采样温度：{{ form.temperature.toFixed(2) }}</span>
            <input v-model.number="form.temperature" class="range" type="range" min="0" max="1" step="0.05" />
            <span class="field-hint">越低越稳定严谨，越高越发散有创意。</span>
          </label>

          <!-- MCP 工具白名单 -->
          <div class="field">
            <span class="field-label">MCP 工具白名单</span>
            <span class="field-hint">不勾选 = 允许使用全部已启用 MCP 工具；勾选后仅允许所选工具。</span>
            <div class="pick-list">
              <div v-if="toolLoading" class="pick-empty">
                <Loader2 :size="14" class="spin" /> 正在读取 MCP 工具…
              </div>
              <div v-else-if="toolGroups.length === 0" class="pick-empty">
                暂无已启用的 MCP 服务，可到「插件与技能」中启用或添加。
              </div>
              <div v-for="group in toolGroups" :key="group.serverId" class="pick-group">
                <div class="pick-group-title">{{ group.serverName }}</div>
                <div v-if="group.error" class="pick-group-error">{{ group.error }}</div>
                <label v-for="tool in group.tools" :key="tool.key" class="pick-item">
                  <input type="checkbox" :checked="form.tools.includes(tool.key)" @change="toggleTool(tool.key)" />
                  <span class="pick-item-name">{{ tool.name }}</span>
                  <span v-if="tool.description" class="pick-item-desc">{{ tool.description }}</span>
                </label>
              </div>
            </div>
          </div>

          <!-- Skill 绑定 -->
          <div class="field">
            <span class="field-label">Skill 白名单</span>
            <span class="field-hint">不勾选 = 允许使用全部已启用 Skill；勾选后只注入所选 Skill。</span>
            <div class="pick-list">
              <div v-if="skills.length === 0" class="pick-empty">
                暂无已启用的 Skill，可到「插件与技能」中启用或导入。
              </div>
              <label v-for="skill in skills" :key="skill.id" class="pick-item">
                <input type="checkbox" :checked="form.skills.includes(skill.name)" @change="toggleSkill(skill.name)" />
                <span class="pick-item-name">{{ skill.name }}</span>
                <span v-if="skill.description" class="pick-item-desc">{{ skill.description }}</span>
              </label>
            </div>
          </div>

          <p v-if="formError" class="form-error">{{ formError }}</p>
        </div>

        <div class="modal-foot">
          <button type="button" class="btn ghost" @click="closeModal">取消</button>
          <button type="button" class="btn primary" :disabled="saving" @click="submitForm">
            {{ saving ? '保存中…' : '保存智能体' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 阶段 16D：自定义子 Agent 定义管理 -->
    <SubagentsSection />
  </PageContainer>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  Bot,
  Plus,
  Pencil,
  Trash2,
  MessageSquarePlus,
  Cpu,
  Wrench,
  Sparkles,
  X,
  Loader2,
  BadgeCheck,
  UserRound
} from 'lucide-vue-next'
import type { AgentConfigView, McpServerView, SkillPackageView } from '@shared/models'
// 阶段 63：通用助手内置工具组与专家专属 MCP 判定（与主进程共用同一份配置定义）
import { BUILTIN_TOOL_GROUPS, isExpertOnlyMcpServer, type GeneralAgentConfig } from '@shared/general-agent-config'
// 阶段 63：通用智能体配置与多智能体路由设置走统一桌面 API（单一事实来源）
import { desktopApi } from '../../api'
// 阶段 37：搜索预算范围与模式默认从共享运行时配置派生，避免界面写死数字
import { AGENT_RUNTIME_LIMITS } from '@shared/agent-runtime-limits'
// 统一页面容器：复用全局页面宽度与响应式留白规范
import PageContainer from '../../components/layout/PageContainer.vue'
// 阶段 16D：自定义子 Agent 定义管理区
import SubagentsSection from './SubagentsSection.vue'
// 阶段 27：官方智能体区组件
import OfficialAgentsSection from '../../components/agents/OfficialAgentsSection.vue'
// 智能体共享仓库
import { useAgentsStore } from '../../stores/agents'
// 模型共享列表，用于选择智能体默认模型与卡片展示
import { useModels, setActiveModelId } from '../../composables/useModels'
// 会话仓库：一键开始对话时清空当前会话并绑定新智能体
import { useConversationsStore } from '../../stores/conversations'
// 自定义确认弹窗
import { askConfirm } from '../../composables/confirm'

// 路由：开始对话后跳回聊天页
const router = useRouter()
// 智能体仓库
const agentsStore = useAgentsStore()
// 会话仓库
const convStore = useConversationsStore()
// 模型列表
const { models, loadModels } = useModels()

// 弹窗是否打开
const modalOpen = ref(false)
// 当前选中的智能体分类页签：official=官方智能体，custom=我的智能体
const activeTab = ref<'official' | 'custom'>('official')
// 官方智能体数量（由官方智能体组件加载后回传，用于页签角标）
const officialCount = ref(0)
// 是否正在保存
const saving = ref(false)
// 表单错误提示
const formError = ref('')
// MCP 工具分组
const toolGroups = ref<
  Array<{
    serverId: string
    serverName: string
    tools: Array<{ key: string; name: string; description: string }>
    error?: string
  }>
>([])
// 是否正在加载 MCP 工具
const toolLoading = ref(false)
// 已启用的 Skill 列表
const skills = ref<SkillPackageView[]>([])
// 阶段 63：通用助手配置面板展开状态
const generalExpanded = ref(false)
// 通用助手配置加载态
const generalLoading = ref(false)
// 通用助手配置保存态
const generalSaving = ref(false)
// 通用助手配置错误提示
const generalError = ref('')
// 通用助手配置保存成功提示
const generalSuccess = ref('')
// 当前登录账号是否租户管理员（只有管理员可开启平台管理工具包）
const generalIsAdmin = ref(false)
// 当前登录账号角色名
const generalRole = ref('')
// 通用助手配置表单（与主进程 general_agent_settings 同一份数据）
const generalForm = reactive({
  // 额外系统提示词
  additionalSystemPrompt: '',
  // 绑定模型 ID，空串跟随输入区当前模型
  profileId: '',
  // 采样温度，null 表示默认
  temperature: null as number | null,
  // 是否使用全部通用可用 MCP 工具
  mcpUseAll: true,
  // 指定 MCP 工具白名单（serverId:originalName）
  mcpTools: [] as string[],
  // 是否使用全部已启用 Skill
  skillsUseAll: true,
  // 指定 Skill 白名单
  skills: [] as string[],
  // 已关闭的内置工具组 ID
  disabledBuiltinGroups: [] as string[],
  // 是否开启平台配置管理工具包（默认关闭，仅管理员可开启）
  adminToolsEnabled: false,
  // 是否专家优先（默认开启）
  expertFirst: true
})
// 通用助手关联的多智能体协作设置（复用既有 agent_routing_settings，避免双份配置）
const generalRouting = reactive({
  // 是否启用专家协作
  enabled: true,
  // 协作模式：smart/delegate_only/manual
  mode: 'smart' as 'smart' | 'delegate_only' | 'manual',
  // 单轮最多委派次数
  maxDelegationsPerTurn: 4,
  // 最大委派深度
  maxDelegationDepth: 1
})
// 通用助手可选 MCP 工具分组：过滤掉专家专属业务 MCP（房产核价/估价报告），与主进程装配规则一致
const generalToolGroups = computed(() =>
  toolGroups.value.filter((group) => !isExpertOnlyMcpServer({ name: group.serverName }))
)
// 阶段 37：联网搜索预算允许填写的最大次数（与主进程安全上限同源）
const searchBudgetCeiling = AGENT_RUNTIME_LIMITS.searchSafetyCeiling
// 阶段 37：留空时的占位提示，展示执行模式的默认预算
const searchBudgetPlaceholder = `留空 = 按工作模式默认（执行模式 ${AGENT_RUNTIME_LIMITS.searchDefaultByMode.craft} 次）`

// 编辑表单
const form = reactive({
  id: '',
  name: '',
  description: '',
  systemPrompt: '',
  profileId: '',
  temperature: 0.7,
  tools: [] as string[],
  skills: [] as string[],
  // 阶段 33：路由与专长配置
  domain: '',
  routingEnabled: true,
  routingHandoffPolicy: 'auto' as 'auto' | 'delegate_only' | 'manual',
  routingPriority: 0,
  // 以下多行文本在提交时拆为数组
  routingAliasesText: '',
  routingExamplesText: '',
  routingNegativeExamplesText: '',
  routingWhenToUse: '',
  routingWhenNotToUse: '',
  // 阶段 37：声明的联网搜索预算（null/空串表示跟随模式默认）
  searchMaxCalls: null as number | string | null
})

/** 阶段 37：把表单里的搜索预算输入转成提交值（空值/非法值按跟随模式默认 null 处理）。 */
function toSearchMaxCallsPayload(value: unknown): number | null {
  // 留空或未填写表示清除自定义预算，跟随工作模式默认
  if (value === null || value === undefined || value === '') return null
  // 转数字校验
  const num = Number(value)
  // 非有限数字同样按跟随默认处理
  if (!Number.isFinite(num)) return null
  // 取整并限制在 0 ~ 全局安全上限之间
  return Math.max(0, Math.min(searchBudgetCeiling, Math.round(num)))
}

/** 阶段 33：把多行/逗号分隔文本解析为去重数组（最多 30 条）。 */
function parseRoutingList(text: string): string[] {
  // 按换行、中英文逗号与顿号拆分
  const parts = text
    .split(/[\n,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  // 去重并限制上限
  return [...new Set(parts)].slice(0, 30)
}

// 弹窗标题
const modalTitle = computed(() => (form.id ? '编辑智能体' : '新建智能体'))

/** 按模型配置 ID 取展示名，空串表示跟随输入区模型。 */
function modelLabel(profileId: string): string {
  // 未绑定模型
  if (!profileId) return '跟随当前模型'
  // 在模型列表中查找
  const found = models.value.find((item) => item.id === profileId)
  // 找到显示名称，找不到提示已失效
  return found ? found.name : '模型已删除'
}

/** 加载 MCP 服务及其工具，用于白名单勾选。 */
async function loadToolOptions(): Promise<void> {
  // 标记加载中
  toolLoading.value = true
  try {
    // 读取全部 MCP 配置
    const servers: McpServerView[] = await window.api.mcp.list()
    // 只处理已启用的服务
    const enabled = (servers ?? []).filter((server) => server.enabled)
    // 并行拉取每个服务的工具列表
    const groups = await Promise.all(
      enabled.map(async (server) => {
        try {
          // 拉取工具列表
          const result = await window.api.mcp.listTools(server.id)
          // 失败时记录错误
          if (!result?.ok) {
            return { serverId: server.id, serverName: server.name, tools: [], error: result?.message || '读取工具失败' }
          }
          // 转成勾选项（key 为 serverId:原名，落库后在主进程按同规则过滤）
          const tools = (result.tools ?? []).map((tool) => ({
            key: `${server.id}:${tool.name}`,
            name: tool.name,
            description: tool.description || ''
          }))
          // 返回分组
          return { serverId: server.id, serverName: server.name, tools }
        } catch (err) {
          // 单个服务异常不影响其他分组
          return {
            serverId: server.id,
            serverName: server.name,
            tools: [],
            error: err instanceof Error ? err.message : '读取工具失败'
          }
        }
      })
    )
    // 写入分组
    toolGroups.value = groups
  } catch {
    // 读取失败按空分组处理
    toolGroups.value = []
  } finally {
    // 结束加载态
    toolLoading.value = false
  }
}

/** 加载已启用的 Skill 列表。 */
async function loadSkillOptions(): Promise<void> {
  try {
    // 读取全部 Skill 包
    const list: SkillPackageView[] = await window.api.skill.list()
    // 只保留已启用的 Skill
    skills.value = (list ?? []).filter((item) => item.enabled)
  } catch {
    // 读取失败按空列表处理
    skills.value = []
  }
}

/** 打开新建弹窗。 */
function openCreate(): void {
  // 重置表单为默认值
  Object.assign(form, {
    id: '',
    name: '',
    description: '',
    systemPrompt: '',
    profileId: '',
    temperature: 0.7,
    tools: [],
    skills: [],
    // 阶段 33：新建默认参与自动路由
    domain: '',
    routingEnabled: true,
    routingHandoffPolicy: 'auto',
    routingPriority: 0,
    routingAliasesText: '',
    routingExamplesText: '',
    routingNegativeExamplesText: '',
    routingWhenToUse: '',
    routingWhenNotToUse: '',
    // 阶段 37：新建默认不声明搜索预算，跟随工作模式默认
    searchMaxCalls: null
  })
  // 清空错误
  formError.value = ''
  // 打开弹窗
  modalOpen.value = true
  // 刷新可选项
  void Promise.all([loadToolOptions(), loadSkillOptions()])
}

/** 打开编辑弹窗并回填配置。 */
function openEdit(agent: AgentConfigView): void {
  // 拷贝字段到表单
  Object.assign(form, {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    systemPrompt: agent.systemPrompt,
    profileId: agent.profileId,
    temperature: agent.temperature,
    tools: [...agent.tools],
    skills: [...agent.skills],
    // 阶段 33：回填路由与专长配置，数组转多行文本便于编辑
    domain: agent.domain || '',
    routingEnabled: agent.routingEnabled !== false,
    routingHandoffPolicy: agent.routingHandoffPolicy || 'auto',
    routingPriority: agent.routingPriority ?? 0,
    routingAliasesText: (agent.routingAliases ?? []).join('\n'),
    routingExamplesText: (agent.routingExamples ?? []).join('\n'),
    routingNegativeExamplesText: (agent.routingNegativeExamples ?? []).join('\n'),
    routingWhenToUse: agent.routingWhenToUse || '',
    routingWhenNotToUse: agent.routingWhenNotToUse || '',
    // 阶段 37：回填已声明的搜索预算，未声明时留空表示跟随模式默认
    searchMaxCalls: agent.searchMaxCalls ?? null
  })
  // 清空错误
  formError.value = ''
  // 打开弹窗
  modalOpen.value = true
  // 刷新可选项
  void Promise.all([loadToolOptions(), loadSkillOptions()])
}

/** 关闭弹窗（保存中不允许误关）。 */
function closeModal(): void {
  // 保存中禁止关闭
  if (saving.value) return
  // 关闭
  modalOpen.value = false
}

/** 勾选/取消一个 MCP 工具。 */
function toggleTool(key: string): void {
  // 已选中则移除，否则追加
  const index = form.tools.indexOf(key)
  // 判断是否选中
  if (index >= 0) form.tools.splice(index, 1)
  else form.tools.push(key)
}

/** 勾选/取消一个 Skill。 */
function toggleSkill(name: string): void {
  // 已选中则移除，否则追加
  const index = form.skills.indexOf(name)
  // 判断是否选中
  if (index >= 0) form.skills.splice(index, 1)
  else form.skills.push(name)
}

/** 提交保存表单。 */
async function submitForm(): Promise<void> {
  // 名称必填
  if (!form.name.trim()) {
    formError.value = '请填写智能体名称'
    return
  }
  // 进入保存态
  saving.value = true
  // 清空旧错误
  formError.value = ''
  try {
    // 调仓库保存（成功后自动刷新共享列表）
    const result = await agentsStore.save({
      id: form.id || undefined,
      name: form.name.trim(),
      description: form.description.trim(),
      systemPrompt: form.systemPrompt.trim(),
      profileId: form.profileId,
      temperature: form.temperature,
      tools: [...form.tools],
      skills: [...form.skills],
      // 阶段 33：提交路由与专长配置
      domain: form.domain.trim(),
      routingEnabled: form.routingEnabled,
      routingHandoffPolicy: form.routingHandoffPolicy,
      routingPriority: Number.isFinite(Number(form.routingPriority)) ? Math.max(-100, Math.min(100, Math.round(Number(form.routingPriority)))) : 0,
      routingAliases: parseRoutingList(form.routingAliasesText),
      routingExamples: parseRoutingList(form.routingExamplesText),
      routingNegativeExamples: parseRoutingList(form.routingNegativeExamplesText),
      routingWhenToUse: form.routingWhenToUse.trim(),
      routingWhenNotToUse: form.routingWhenNotToUse.trim(),
      // 阶段 37：提交声明的联网搜索预算（留空提交 null 表示跟随模式默认）
      searchMaxCalls: toSearchMaxCallsPayload(form.searchMaxCalls)
    })
    // 保存失败展示原因
    if (!result.ok) {
      formError.value = result.message || '保存智能体失败'
      return
    }
    // 成功后关闭弹窗
    modalOpen.value = false
  } finally {
    // 结束保存态
    saving.value = false
  }
}

/** 删除智能体（自定义确认弹窗）。 */
async function removeAgent(agent: AgentConfigView): Promise<void> {
  // 确认删除
  const confirmed = await askConfirm({
    title: '确定删除智能体?',
    message: `删除「${agent.name}」后，聊天记录会保留，相关会话将回到默认智能体。`,
    confirmText: '删除'
  })
  // 取消直接返回
  if (!confirmed) return
  // 调仓库删除
  await agentsStore.remove(agent.id)
}

/** 用该智能体开始新对话：绑定草稿智能体与默认模型后跳到聊天页。 */
async function startChat(agent: AgentConfigView): Promise<void> {
  // 确保模型列表已加载，避免聊天页读不到模型
  try {
    await loadModels()
  } catch {
    // 加载失败由聊天页再提示
  }
  // 智能体绑定了模型时切换当前选中模型
  if (agent.profileId) setActiveModelId(agent.profileId)
  // 开启新对话并绑定智能体草稿
  convStore.startNew('', agent.id)
  // 跳到聊天页
  void router.push('/chat')
}

/** 阶段 27：用已材质化的官方只读智能体开始新对话并跳到聊天页。 */
async function startOfficialChat(localAgentId: string): Promise<void> {
  // 确保模型列表已加载
  try {
    // 加载模型
    await loadModels()
  } catch {
    // 加载失败交给聊天页处理
  }
  // 阶段 27 修复：官方智能体刚在本机材质化只读配置，强制刷新共享仓库，聊天页才能解析当前智能体条带
  try {
    // 强制重新拉取自定义与官方只读智能体列表
    await agentsStore.load(true)
  } catch {
    // 刷新失败不阻塞进入聊天页
  }
  // 官方智能体解析到本机模型时同步输入区当前模型，与自定义智能体开始对话保持一致
  const officialConfig = agentsStore.byId.get(localAgentId)
  // 只有绑定模型才切换
  if (officialConfig?.profileId) setActiveModelId(officialConfig.profileId)
  // 开启新对话并绑定本机只读智能体 ID
  convStore.startNew('', localAgentId)
  // 跳到聊天页
  void router.push('/chat')
}

// 页面挂载时加载列表、模型与可选项
/** 阶段 63：读取通用助手配置与专家协作设置（面板每次打开都从主进程读最新值）。 */
async function loadGeneralConfig(): Promise<void> {
  // 进入加载态
  generalLoading.value = true
  // 清空旧错误/成功提示
  generalError.value = ''
  generalSuccess.value = ''
  try {
    // 并行读取通用助手配置与多智能体协作设置
    const [configResult, routingResult] = await Promise.all([
      desktopApi.getGeneralAgentConfig(),
      desktopApi.getMultiAgentSettings()
    ])
    // 读取失败展示原因
    if (!configResult.ok || !configResult.config) {
      generalError.value = configResult.message || '读取通用助手配置失败'
      return
    }
    // 回填配置
    const config: GeneralAgentConfig = configResult.config
    generalForm.additionalSystemPrompt = config.additionalSystemPrompt
    generalForm.profileId = config.profileId
    generalForm.temperature = config.temperature
    generalForm.mcpUseAll = config.mcpTools === null
    generalForm.mcpTools = config.mcpTools ? [...config.mcpTools] : []
    generalForm.skillsUseAll = config.skills === null
    generalForm.skills = config.skills ? [...config.skills] : []
    generalForm.disabledBuiltinGroups = [...config.disabledBuiltinGroups]
    generalForm.adminToolsEnabled = config.adminToolsEnabled
    generalForm.expertFirst = config.expertFirst
    // 管理员标记以云端权限点为准
    generalIsAdmin.value = configResult.isTenantAdmin === true
    generalRole.value = configResult.role || ''
    // 非管理员状态下强制展示为关闭，避免界面误导
    if (!generalIsAdmin.value) generalForm.adminToolsEnabled = false
    // 回填路由设置（同一份 MultiAgentSettings）
    if (routingResult.ok && routingResult.settings) {
      generalRouting.enabled = routingResult.settings.enabled
      generalRouting.mode = routingResult.settings.mode
      generalRouting.maxDelegationsPerTurn = routingResult.settings.maxDelegationsPerTurn
      generalRouting.maxDelegationDepth = routingResult.settings.maxDelegationDepth
    }
  } catch (err) {
    // 异常转可读提示
    generalError.value = err instanceof Error ? err.message : '读取通用助手配置失败'
  } finally {
    // 结束加载态
    generalLoading.value = false
  }
}

/** 阶段 63：展开/收起通用助手配置面板，首次展开时加载配置与可选项。 */
async function toggleGeneralPanel(): Promise<void> {
  // 切换展开状态
  generalExpanded.value = !generalExpanded.value
  // 展开时加载数据
  if (generalExpanded.value) {
    await Promise.all([loadGeneralConfig(), loadToolOptions(), loadSkillOptions()])
  }
}

/** 阶段 63：勾选/取消通用助手 MCP 白名单工具。 */
function toggleGeneralMcpTool(key: string): void {
  // 查下标
  const index = generalForm.mcpTools.indexOf(key)
  // 已选移除，未选追加
  if (index >= 0) generalForm.mcpTools.splice(index, 1)
  else generalForm.mcpTools.push(key)
}

/** 阶段 63：勾选/取消通用助手 Skill 白名单。 */
function toggleGeneralSkill(name: string): void {
  // 查下标
  const index = generalForm.skills.indexOf(name)
  // 已选移除，未选追加
  if (index >= 0) generalForm.skills.splice(index, 1)
  else generalForm.skills.push(name)
}

/** 阶段 63：切换通用助手内置工具组启用/关闭。 */
function toggleGeneralBuiltinGroup(groupId: string): void {
  // 查下标
  const index = generalForm.disabledBuiltinGroups.indexOf(groupId)
  // 已关闭则恢复启用
  if (index >= 0) generalForm.disabledBuiltinGroups.splice(index, 1)
  else generalForm.disabledBuiltinGroups.push(groupId)
}

/** 阶段 63：保存通用助手配置与专家协作设置（主进程归一化后返回最终配置）。 */
async function saveGeneralConfig(): Promise<void> {
  // 防止重复提交
  if (generalSaving.value) return
  // 清空旧提示
  generalError.value = ''
  generalSuccess.value = ''
  // 进入保存态
  generalSaving.value = true
  try {
    // 保存通用助手配置（MCP 全选传 null，否则传数组；Skill 同理）
    const result = await desktopApi.updateGeneralAgentConfig({
      additionalSystemPrompt: generalForm.additionalSystemPrompt.trim(),
      profileId: generalForm.profileId,
      temperature: typeof generalForm.temperature === 'number' && Number.isFinite(generalForm.temperature) ? generalForm.temperature : null,
      mcpTools: generalForm.mcpUseAll ? null : [...generalForm.mcpTools],
      skills: generalForm.skillsUseAll ? null : [...generalForm.skills],
      disabledBuiltinGroups: [...generalForm.disabledBuiltinGroups],
      adminToolsEnabled: generalIsAdmin.value ? generalForm.adminToolsEnabled : false,
      expertFirst: generalForm.expertFirst
    })
    // 失败展示原因
    if (!result.ok || !result.config) {
      generalError.value = result.message || '保存通用助手配置失败'
      return
    }
    // 回填主进程归一化后的最终配置
    generalForm.mcpTools = result.config.mcpTools ? [...result.config.mcpTools] : []
    generalForm.skills = result.config.skills ? [...result.config.skills] : []
    generalForm.disabledBuiltinGroups = [...result.config.disabledBuiltinGroups]
    generalForm.temperature = result.config.temperature
    generalForm.adminToolsEnabled = result.config.adminToolsEnabled
    // 保存专家协作设置（复用既有路由设置，写操作归一化）
    const routingResult = await desktopApi.updateMultiAgentSettings({
      enabled: generalRouting.enabled,
      mode: generalRouting.mode,
      maxDelegationsPerTurn: generalRouting.maxDelegationsPerTurn,
      maxDelegationDepth: generalRouting.maxDelegationDepth
    })
    // 路由设置保存失败展示原因
    if (!routingResult.ok) {
      generalError.value = routingResult.message || '通用助手配置已保存，但专家协作设置保存失败'
      return
    }
    // 回填归一化后的路由设置
    if (routingResult.settings) {
      generalRouting.enabled = routingResult.settings.enabled
      generalRouting.mode = routingResult.settings.mode
      generalRouting.maxDelegationsPerTurn = routingResult.settings.maxDelegationsPerTurn
      generalRouting.maxDelegationDepth = routingResult.settings.maxDelegationDepth
    }
    // 提示成功
    generalSuccess.value = '通用助手配置已保存，下一轮对话立即生效'
  } catch (err) {
    // 异常转可读提示
    generalError.value = err instanceof Error ? err.message : '保存通用助手配置失败'
  } finally {
    // 结束保存态
    generalSaving.value = false
  }
}

onMounted(async () => {
  // 强制刷新智能体列表
  await agentsStore.load(true)
  // 加载模型列表（失败不阻塞页面）
  try {
    await loadModels()
  } catch {
    // 保持空列表
  }
  // 阶段 63：预加载通用助手配置摘要（管理员标记与配置项用于顶部展示）
  void loadGeneralConfig()
})
</script>

<style scoped>
/* 智能体页的页面容器与响应式留白统一由 PageContainer 和全局设计变量负责 */

.agents-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 18px;
}

.agents-head-text {
  min-width: 0;
}

.agents-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.agents-head p {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--text-muted);
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, opacity 0.12s ease, border-color 0.12s ease;
}

.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.btn.primary:hover:not(:disabled) {
  opacity: 0.86;
}

.btn.ghost:hover {
  background: var(--bg-hover);
}

.btn.small {
  height: 30px;
  padding: 0 11px;
  font-size: 12.5px;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.icon-btn {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.icon-btn.danger:hover {
  background: rgba(220, 38, 38, 0.1);
  color: var(--danger);
}

/* 分类页签：分段胶囊样式，明确区分官方与个人智能体 */
.agents-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  margin-bottom: 18px;
  border-radius: 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
}

.agents-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease, box-shadow 0.12s ease;
}

.agents-tab:hover:not(.active) {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.agents-tab.active {
  background: var(--panel-bg);
  color: var(--text-primary);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-hover);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 500;
}

.agents-tab.active .tab-count {
  background: var(--bg-raised);
  color: var(--text-secondary);
}

.agents-panel {
  min-width: 0;
}

.agents-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 72px 24px;
  border: 1px dashed var(--border-strong);
  border-radius: 16px;
  color: var(--text-muted);
  font-size: 13px;
}

.empty-mark {
  width: 52px;
  height: 52px;
  display: grid;
  place-items: center;
  border-radius: 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  margin-bottom: 4px;
}

.agents-empty h2 {
  margin: 0;
  font-size: 16px;
  color: var(--text-primary);
}

.agents-empty p {
  margin: 0 0 10px;
  max-width: 420px;
  line-height: 1.6;
}

.agents-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 14px;
}

.agent-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.agent-card:hover {
  border-color: var(--border-strong);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.05);
}

.agent-card-head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
}

.agent-avatar {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

.agent-title {
  min-width: 0;
}

.agent-title h3 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.4;
}

.agent-desc {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agent-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-secondary);
}

.agent-prompt {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 9px 10px;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agent-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: auto;
}

.flex-spacer {
  flex: 1;
}

/* 弹窗 */
.agent-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(15, 17, 21, 0.42);
  backdrop-filter: blur(2px);
}

.agent-modal {
  width: 680px;
  max-width: calc(100vw - 40px);
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  border-radius: 18px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.22);
  overflow: hidden;
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--border);
}

.modal-head h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.modal-body {
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.form-row.two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.field-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-primary);
}

.field-hint {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.5;
}

.field input[type='text'],
.field select,
.field textarea {
  width: 100%;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13px;
  padding: 8px 10px;
  outline: none;
  transition: border-color 0.12s ease;
}

.field textarea {
  resize: vertical;
  line-height: 1.6;
}

.field input[type='text']:focus,
.field select:focus,
.field textarea:focus {
  border-color: var(--text-secondary);
}

.field .range {
  width: 100%;
  accent-color: var(--text-primary);
}

.pick-list {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 190px;
  overflow-y: auto;
}

.pick-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 6px;
}

.pick-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.pick-group-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-secondary);
  padding: 3px 4px;
}

.pick-group-error {
  font-size: 11.5px;
  color: var(--danger);
  padding: 2px 4px;
}

.pick-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 6px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 12.5px;
}

.pick-item:hover {
  background: var(--bg-hover);
}

.pick-item input {
  accent-color: var(--text-primary);
  flex-shrink: 0;
}

.pick-item-name {
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 12px;
  flex-shrink: 0;
}

.pick-item-desc {
  color: var(--text-muted);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.form-error {
  margin: 0;
  font-size: 12.5px;
  color: var(--danger);
}

.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px 16px;
  border-top: 1px solid var(--border);
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 720px) {
  .form-row.two {
    grid-template-columns: 1fr;
  }
}
/* 阶段 63：通用助手配置面板样式，复用页面设计变量保持风格统一 */
.general-agent-panel {
  margin-bottom: 16px;
  padding: 16px 18px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
}

.general-agent-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.general-agent-title {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
}

.general-agent-title h2 {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
}

.general-agent-title p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-muted);
}

.general-badge {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--accent-soft, rgba(59, 130, 246, 0.12));
  color: var(--accent, #2563eb);
  font-size: 11px;
  font-weight: 500;
}

.general-summary-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.general-summary-tags .tag-locked {
  color: var(--text-muted);
}

.general-agent-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.general-message {
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.5;
}

.general-message.error {
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
}

.general-message.success {
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}

.general-subsection {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--panel-bg-alt, transparent);
}

.general-subsection h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.general-check-line {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12.5px;
  line-height: 1.5;
  cursor: pointer;
}

.general-check-line input {
  margin-top: 2px;
  flex-shrink: 0;
}

.general-check-line em {
  font-style: normal;
  color: var(--text-muted);
}

.general-check-line.compact {
  font-size: 12px;
  padding: 2px 0;
}

.general-tool-group {
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px dashed var(--border);
}

.general-tool-group-name {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
}

.general-tools-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 12px;
}

.general-builtin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 8px;
}

.general-builtin-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  font-size: 12.5px;
  cursor: pointer;
}

.general-builtin-item strong {
  font-weight: 600;
}

.general-builtin-item p {
  margin: 2px 0 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-muted);
}

.general-admin-box {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: rgba(245, 158, 11, 0.06);
}

.general-admin-box.disabled {
  opacity: 0.82;
}

.general-admin-box .general-hint {
  margin: 6px 0 0;
}

.general-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
}

.general-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.form-row.three {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

@media (max-width: 760px) {
  .form-row.three {
    grid-template-columns: 1fr;
  }
}
</style>

