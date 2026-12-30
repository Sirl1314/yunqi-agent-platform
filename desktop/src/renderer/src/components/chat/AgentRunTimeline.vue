<template>
  <!-- 单轮 Agent 思考与执行链：展示耗时、阶段、推理摘要与工具执行状态，可折叠 -->
  <div class="run-timeline" :class="props.status">
    <!-- 顶部耗时条：点击展开/收起 -->
    <button class="run-head" type="button" @click="open = !open">
      <Loader2 v-if="props.status === 'running'" :size="13" :stroke-width="2" class="spin" />
      <Check v-else-if="props.status === 'completed'" :size="13" :stroke-width="2.2" />
      <X v-else :size="13" :stroke-width="2.2" />
      <span class="run-title">{{ headerText }}</span>
      <span v-if="toolCount > 0" class="run-summary">· 已调用 {{ toolCount }} 个工具</span>
      <!-- 阶段 33：专家协作次数摘要 -->
      <span v-if="delegationCount > 0" class="run-summary">· 专家协作 {{ delegationCount }} 次</span>
      <!-- 只有模型显式维护任务计划时才显示真实计划完成比例 -->
      <span v-if="currentPlan.length > 0" class="run-summary">· 完成 {{ planCompleted }}/{{ currentPlan.length }} 步</span>
      <span class="run-actions">
        <ChevronDown :size="14" :stroke-width="1.8" class="run-chevron" :class="{ open }" />
      </span>
    </button>

    <!-- 展开后的步骤列表：只展示真实的思考、可选的计划与工具动作 -->
    <div v-show="open" class="run-body">
      <!-- 任务计划清单：只有复杂任务显式创建 Todo/Plan 后才出现 -->
      <div v-if="currentPlan.length > 0" class="run-plan">
        <!-- 计划标题、阶段与真实完成比例（来自模型维护的清单，不是循环上限） -->
        <div class="run-plan-head">
          <span>
            任务规划
            <template v-if="currentPhase"> · {{ currentPhase === 'plan' ? '规划中（等待确认）' : '执行中' }}</template>
          </span>
          <span class="run-plan-count">{{ planCompleted }}/{{ currentPlan.length }}</span>
        </div>
        <!-- 逐项展示计划步骤与状态 -->
        <div
          v-for="(item, index) in currentPlan"
          :key="item.id || index"
          class="run-plan-item"
          :class="item.status"
        >
          <!-- 已完成 -->
          <CheckCircle2 v-if="item.status === 'completed'" :size="13" :stroke-width="2" />
          <!-- 进行中 -->
          <Loader2 v-else-if="item.status === 'in_progress'" :size="13" :stroke-width="1.8" class="spin" />
          <!-- 待处理 -->
          <Circle v-else :size="13" :stroke-width="1.8" />
          <!-- 步骤描述与完成说明 -->
          <div class="run-plan-main">
            <span class="run-plan-text">{{ item.step }}</span>
            <span v-if="item.note" class="run-plan-note">完成说明：{{ item.note }}</span>
          </div>
        </div>
      </div>

      <template v-for="(step, index) in steps" :key="index">
        <!-- 思考过程：只展示上游模型真实返回的推理摘要，默认折叠 -->
        <details v-if="step.kind === 'reasoning'" class="run-reasoning" :open="false">
          <summary class="run-row clickable">
            <Loader2 v-if="step.live" :size="13" :stroke-width="1.8" class="spin" />
            <Sparkles v-else :size="13" :stroke-width="1.8" />
            <span class="run-label">{{ step.live ? '正在思考…' : '思考过程' }}</span>
            <span class="run-right">{{ step.text.length }} 字</span>
          </summary>
          <pre class="reasoning-text">{{ step.text }}</pre>
        </details>

        <!-- 阶段 33：专家协作卡片（Lead 委派隔离专家执行子任务，展示专家名、任务与结论状态） -->
        <div v-else-if="step.kind === 'delegation'" class="run-delegation" :class="step.status">
          <div class="run-row tool">
            <Loader2 v-if="step.status === 'running'" :size="13" :stroke-width="1.8" class="spin" />
            <Check v-else-if="step.status === 'completed'" :size="13" :stroke-width="2" />
            <X v-else :size="13" :stroke-width="2" />
            <span class="run-label" :class="step.status === 'completed' ? 'success' : step.status === 'running' ? '' : 'error'">
              专家协作 · {{ step.agentName }}
            </span>
            <span class="run-right">{{ delegationStatusText(step) }}</span>
          </div>
          <!-- 交给专家的有界子任务说明 -->
          <div class="delegation-task" :title="step.task">{{ step.task }}</div>
          <!-- 专家结论或失败原因默认折叠，避免挤占聊天空间 -->
          <details v-if="step.summary || step.error" class="run-detail" :open="false">
            <summary>{{ step.status === 'completed' ? '查看专家结论' : '查看失败原因' }}</summary>
            <pre>{{ step.error || step.summary }}</pre>
          </details>
        </div>

        <!-- 工具步骤：上方展示由本步思考提取的执行目的，下方展示具体动作、状态与可展开参数结果 -->
        <div v-else class="run-tool" :class="{ indented: Boolean(step.purpose || step.grouped) }">
          <!-- 目的行：点击可展开完整思考过程（同一模型步骤的后续工具不重复显示目的） -->
          <details
            v-if="step.showPurpose && step.purpose && step.reasoningText"
            class="run-purpose-details"
            :open="false"
          >
            <!-- 目的摘要行：显示目的短句并充当完整思考过程的展开入口 -->
            <summary class="run-purpose-row" title="点击查看完整思考过程">
              <!-- 目的标识图标 -->
              <Sparkles :size="13" :stroke-width="1.8" />
              <!-- 目的短句：由本步思考过程提取 -->
              <span class="run-purpose-text">{{ step.purpose }}</span>
              <!-- 展开指示箭头：展开完整思考后旋转 -->
              <ChevronDown :size="13" :stroke-width="1.8" class="run-purpose-chevron" />
            </summary>
            <!-- 完整思考过程：保留原文供排查，默认折叠避免占用空间 -->
            <pre class="reasoning-text purpose-reasoning">{{ step.reasoningText }}</pre>
          </details>
          <!-- 没有完整思考文本时只渲染静态目的短句 -->
          <div v-else-if="step.showPurpose && step.purpose" class="run-purpose-row">
            <!-- 目的标识图标 -->
            <Sparkles :size="13" :stroke-width="1.8" />
            <!-- 目的短句 -->
            <span class="run-purpose-text">{{ step.purpose }}</span>
          </div>
          <!-- 具体工具动作：展示可读动作、执行状态与耗时，缩进在目的下方 -->
          <div class="run-row tool">
            <Loader2
              v-if="step.status === 'running' || step.status === 'pending-permission'"
              :size="13"
              :stroke-width="1.8"
              class="spin"
            />
            <Check v-else-if="step.status === 'success'" :size="13" :stroke-width="2" />
            <X v-else :size="13" :stroke-width="2" />
            <span class="run-label" :class="step.status">{{ toolLabel(step) }}</span>
            <span class="run-right" :class="step.status">{{ toolRightText(step) }}</span>
          </div>
          <!-- 参数与结果详情：保持默认折叠，供问题排查 -->
          <details
            v-if="step.args !== undefined || step.result !== undefined"
            class="run-detail"
            :open="false"
          >
            <summary>查看参数与结果</summary>
            <pre v-if="step.args !== undefined">参数：{{ formatJson(step.args) }}</pre>
            <pre v-if="step.result !== undefined">结果：{{ formatJson(step.result) }}</pre>
          </details>
        </div>
      </template>

      <!-- 当前实时状态：仅运行中显示，不计入步骤数量 -->
      <div v-if="liveLabel" class="run-row live-status">
        <Loader2 :size="13" :stroke-width="1.8" class="spin" />
        <span class="run-label">{{ liveLabel }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, CheckCircle2, ChevronDown, Circle, Loader2, Sparkles, X } from 'lucide-vue-next'
import type { AgentRunStatusKind, ChatAgentEvent, PlanStepItem } from '@shared/models'

// 组件入参：结构化事件流、运行状态、开始时间与最终耗时
const props = defineProps<{
  events: ChatAgentEvent[]
  status: AgentRunStatusKind
  startedAt?: string
  durationMs?: number
}>()

// 是否展开步骤列表（默认折叠，节省聊天区域空间；点击顶部耗时条展开）
const open = ref(false)
// 实时计时当前时间戳
const now = ref(Date.now())
// 计时器句柄
let timer: ReturnType<typeof setInterval> | null = null

// 启动/停止实时计时器
function syncTimer(): void {
  // 运行中才计时
  if (props.status === 'running') {
    // 刷新当前时间
    now.value = Date.now()
    // 已有定时器不重复创建
    if (!timer) timer = setInterval(() => (now.value = Date.now()), 1000)
  } else if (timer) {
    // 非运行状态清理定时器
    clearInterval(timer)
    timer = null
  }
}

// 挂载时同步计时器
onMounted(syncTimer)
// 状态变化时同步计时器
watch(() => props.status, syncTimer)
// 卸载时清理计时器
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

// 格式化耗时：毫秒 / 秒 / 分秒
function formatDuration(ms: number): string {
  // 负数归零
  const value = Math.max(0, Math.round(ms))
  // 不足 1 秒显示毫秒
  if (value < 1000) return `${value} 毫秒`
  // 不足 1 分钟显示秒
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} 秒`
  // 超过 1 分钟显示分秒
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.floor((value % 60_000) / 1000)
  return `${minutes} 分 ${seconds} 秒`
}

// 计算当前应显示的耗时
const elapsedMs = computed(() => {
  // 运行中按开始时间实时计算
  if (props.status === 'running') {
    const start = props.startedAt ? Date.parse(props.startedAt) : now.value
    return Math.max(0, now.value - (Number.isFinite(start) ? start : now.value))
  }
  // 结束后优先用后端返回的最终耗时
  if (props.durationMs && props.durationMs > 0) return props.durationMs
  // 兜底用开始时间到当前时间
  if (props.startedAt) {
    const start = Date.parse(props.startedAt)
    if (Number.isFinite(start)) return Math.max(0, now.value - start)
  }
  return 0
})

// 顶部时间条文案
const headerText = computed(() => {
  // 运行中
  if (props.status === 'running') return `处理中 · 已用时 ${formatDuration(elapsedMs.value)}`
  // 失败
  if (props.status === 'error') return `处理失败 · 已用时 ${formatDuration(elapsedMs.value)}`
  // 主动中止
  if (props.status === 'aborted') return `已中止 · 已用时 ${formatDuration(elapsedMs.value)}`
  // 正常完成
  return `已处理 ${formatDuration(elapsedMs.value)}`
})

// 单个工具步骤结构
interface ToolStep {
  // 步骤类型
  kind: 'tool'
  // 调用 ID
  callId: string
  // 工具名
  toolName: string
  // 调用参数
  args?: unknown
  // 返回结果
  result?: unknown
  // 执行状态
  status: 'running' | 'success' | 'error' | 'pending-permission'
  // 后端返回的执行耗时
  durationMs?: number
  // 该工具调用上方展示的执行目的（由本步已有思考过程提取）
  purpose?: string
  // 本步骤附带的完整思考过程原文，用于点击目的后展开查看
  reasoningText?: string
  // 是否在本工具上方渲染目的行（同一模型步骤的后续工具不重复渲染）
  showPurpose?: boolean
  // 是否为同一模型步骤的后续工具（只缩进动作行，不再重复目的）
  grouped?: boolean
}

// 内部 Todo/Plan 工具不进入普通工具动作列表（历史 update_plan 兼容过滤）
const INTERNAL_PLAN_TOOLS = new Set([
  'update_plan',
  'todo_create',
  'todo_update',
  'todo_complete',
  'todo_remove',
  'todo_replan',
  'todo_list',
  'todo_set_phase'
])

// 阶段 / 推理步骤结构
type OtherStep =
  | { kind: 'reasoning'; text: string; live?: boolean }

// 动作类动词：用于优先选择真正描述“下一步要做什么”的句子作为目的
const PURPOSE_ACTION_PATTERN = /(检查|查看|读取|解析|运行|执行|搜索|查找|确认|验证|定位|排查|列出|生成|提取|重建|获取|分析|汇总|整理|概括|创建|编写|写|修改|更新|测试|调用|尝试|打开|扫描|比较|核对|清理|安装|下载|保存|统计|探测|判断|检测)/
// 开头口头语：清理目的短句时循环去掉，避免出现“我来检查……”这类口语前缀
const PURPOSE_PREFIX_PATTERN = /^(?:好的|好吧|那么|现在|接下来|然后|首先|另外|同时|不过|所以|我们来|我来|让我|我先|我们需要|我需要|我们可以|我们|我可以|我要|我会|我应该|应该|需要)+[，,：:\s]*/
// 空泛动作短语：信息量太低，降权避免抢走更具体的执行目的
const PURPOSE_VAGUE_PATTERN = /写个?解析器|写脚本|快速看一下|先试试|试试看|看一下|看看$/
// 模板化兜底思考：没有记录真实目的，直接跳过并回退到原有工具标题
const PURPOSE_BOILERPLATE_PATTERN = /分析用户需求后|准备调用工具|准备更新任务计划|准备给出回答/
// 非目的性叙述：描述用户或文件现状的句子降权，优先选后续行动句
const PURPOSE_NARRATION_PATTERN = /^用户|用户上传|用户没有提问|没有明确提出/

/**
 * 从本步已有思考过程里提取一句简短目的，不调用模型，也不伪造信息。
 * 提取失败时返回空串，由界面回退显示原来的工具动作标题。
 */
function extractPurposeFromReasoning(raw: string, toolArgs?: unknown): string {
  // 去掉代码块，避免脚本内容里的标点干扰分句
  const source = raw.replace(/```[\s\S]*?```/g, ' ').trim()
  // 没有有效思考内容直接返回空串
  if (!source) return ''
  // 从工具参数中提取英文/数字线索，用于优先挑选提到具体目标的句子
  let hintTokens = new Set<string>()
  try {
    // 序列化参数并转小写，便于与句子里的技术名词比对
    const hintText = JSON.stringify(toolArgs ?? {}).toLowerCase()
    // 提取长度至少 3 的技术线索词
    hintTokens = new Set(hintText.match(/[a-z0-9_./\\-]{3,}/g) ?? [])
  } catch {
    // 参数无法序列化时不做线索加分
  }
  // 按中英文句末标点和换行拆成候选句子
  const sentences = source
    .split(/[。！？!?；;\n]+/)
    .map((part) => part.replace(/^[\s>*#\-•]+/, '').trim())
    .filter((part) => part.length >= 4)
  // 当前得分最高的候选目的
  let best = ''
  // 当前最高分，初始为负无穷
  let bestScore = -Infinity
  // 逐句打分，挑选最像“下一步目的”的句子
  sentences.forEach((sentence) => {
    // 模板化兜底句子没有真实目的，直接跳过
    if (PURPOSE_BOILERPLATE_PATTERN.test(sentence)) return
    // 是否包含动作类动词
    const hasAction = PURPOSE_ACTION_PATTERN.test(sentence)
    // 当前句子得分
    let score = 0
    // 包含动作词说明更像执行目的，加 4 分
    if (hasAction) score += 4
    // 长度适中的句子信息量足够又适合作为标题，加 2 分
    if (sentence.length >= 8 && sentence.length <= 64) score += 2
    // 只描述用户或文件现状的句子降权，避免把背景当目的
    if (PURPOSE_NARRATION_PATTERN.test(sentence)) score -= 6
    // “这看起来/当前没有”这类判断句轻微降权
    if (/这看起来|这是|当前没有/.test(sentence)) score -= 1
    // 空泛动作句信息量不足，减 1.5 分，优先保留更具体的目的
    if (PURPOSE_VAGUE_PATTERN.test(sentence)) score -= 1.5
    // 提取句子里的技术线索词
    const sentenceTokens = sentence.toLowerCase().match(/[a-z0-9_./\\-]{3,}/g) ?? []
    // 统计命中工具参数的具体线索数量（最多加 3 分），优先选择提到实际对象的句子
    const hintMatches = sentenceTokens.filter((token) => hintTokens.has(token)).length
    // 命中线索越多说明越贴近本次工具动作
    if (hintMatches > 0) score += Math.min(3, hintMatches)
    // 同分时优先选靠后的行动句（更接近下一步实际动作）
    if (score >= bestScore) {
      // 更新最高分
      bestScore = score
      // 更新最佳目的句
      best = sentence
    }
  })
  // 没有合格候选句时返回空串，交给原有工具标题兜底
  if (!best || bestScore <= 0) return ''
  // 待清理的候选短句
  let cleaned = best
  // 上一轮清理结果，用于判断前缀是否已全部去掉
  let previous = ''
  // 循环剥离多层开头口头语
  while (cleaned !== previous) {
    // 记录本轮清理前的文本
    previous = cleaned
    // 去掉一层开头口头语和紧随的标点
    cleaned = cleaned.replace(PURPOSE_PREFIX_PATTERN, '').trim()
  }
  // 去掉末尾标点，避免目的行看起来像一句话残片
  cleaned = cleaned.replace(/[，,：:；;。.!！？?]+$/, '').trim()
  // 清理后过短说明提取不可靠，返回空串走回退
  if (cleaned.length < 4) return ''
  // 过长时截断到约一行长度，优先在逗号/分号处断句，保留排查可读性
  if (cleaned.length > 42) {
    // 先取前 42 个字符作为截断范围
    const head = cleaned.slice(0, 42)
    // 找截断范围内最后一个自然断句位置
    const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('：'), head.lastIndexOf('、'))
    // 断句位置太靠前时直接按长度截断，否则在自然断句处收尾
    cleaned = `${cut >= 16 ? head.slice(0, cut) : head.slice(0, 41)}…`
  }
  // 返回最终目的短句
  return cleaned
}

// 阶段 33：专家协作步骤（对应 Lead 委派隔离专家的事件）
interface DelegationStep {
  // 步骤类型
  kind: 'delegation'
  // 委派记录 ID
  delegationId: string
  // 专家 ID
  agentId: string
  // 专家显示名
  agentName: string
  // 交给专家的子任务
  task: string
  // 执行状态
  status: 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled' | 'interrupted'
  // 专家结论摘要
  summary?: string
  // 失败原因
  error?: string
  // 耗时毫秒
  durationMs?: number
}

// 渲染步骤联合类型
type RenderStep = ToolStep | OtherStep | DelegationStep

// 最后一个事件（用于判断当前是否正在思考或仍在处理）
const lastEvent = computed(() => props.events[props.events.length - 1])

// 把事件流归约成界面步骤列表
const steps = computed<RenderStep[]>(() => {
  // 结果列表
  const list: RenderStep[] = []
  // callId 到工具步骤的索引，便于回填结果
  const toolIndex = new Map<string, number>()
  // 阶段 33：委派 ID 到专家协作步骤的索引，便于回填终态
  const delegationIndex = new Map<string, number>()
  // 暂存本步思考文本：等紧随其后的 tool_call 到来时提取执行目的
  let pendingReasoning = ''
  // 当前模型步骤是否已经产出过带目的的工具组，用于后续工具只缩进不重复目的
  let stepPurposeShown = false
  // 把暂存的思考文本作为独立步骤输出（无后续工具或提取失败时使用）
  const flushPendingReasoning = (): void => {
    // 取出并去掉暂存思考的首尾空白
    const text = pendingReasoning.trim()
    // 清空暂存，避免重复消费
    pendingReasoning = ''
    // 空文本不生成步骤；中英文原始思考都原样展示，不做语言过滤
    if (!text) return
    // 没有可挂载的工具步骤时，保留原有的独立思考过程行
    list.push({ kind: 'reasoning', text })
  }
  // 逐条消费事件
  for (const event of props.events) {
    if (event.type === 'progress') {
      // 新的模型步骤开始：先结算上一步暂存的思考，再重置本步目的状态
      flushPendingReasoning()
      // 新步骤的第一个工具需要重新显示目的行
      stepPurposeShown = false
    } else if (event.type === 'reasoning') {
      // 推理摘要增量：中英文都保留，先累积到暂存区，等 tool_call 到来时转成目的行
      pendingReasoning += event.text
      // 本步新的思考对应新的目的，先允许下一次工具调用显示目的行
      stepPurposeShown = false
    } else if (event.type === 'tool_call') {
      // Todo/Plan 内部工具不混进普通动作列表
      if (INTERNAL_PLAN_TOOLS.has(event.toolName)) continue
      // 本工具调用提取到的目的短句
      let purpose = ''
      // 本工具调用附带的完整思考原文
      let reasoningText = ''
      // 如果前面有本步思考，优先从中提取目的
      if (pendingReasoning.trim()) {
        // 取出思考原文并清空暂存，保证它只归属当前步骤
        reasoningText = pendingReasoning.trim()
        // 清空暂存，后续同一模型步骤的更多工具共享本步分组
        pendingReasoning = ''
        // 从思考原文和工具参数线索中提取一句简短目的
        purpose = extractPurposeFromReasoning(reasoningText, event.args)
        // 提取失败时丢弃目的，下面按原有工具标题兜底
        if (!purpose) {
          // 保留完整思考过程作为独立行，避免丢失排查信息
          list.push({ kind: 'reasoning', text: reasoningText })
          // 清空已用于独立行的思考原文，避免重复挂载
          reasoningText = ''
        }
      }
      // 组装工具步骤：有目的时挂在第一个工具上，并附带可展开的完整思考
      const step: ToolStep = {
        kind: 'tool',
        callId: event.callId,
        toolName: event.toolName,
        args: event.args,
        status: 'running',
        ...(purpose ? { purpose, reasoningText, showPurpose: true } : {})
      }
      // 同一模型步骤的后续工具不重复显示目的，只跟随前面工具缩进
      if (!purpose && stepPurposeShown) step.grouped = true
      // 记录工具步骤位置，供 permission_request 和 tool_result 回填
      toolIndex.set(event.callId, list.length)
      // 加入渲染步骤列表
      list.push(step)
      // 有目的的工具步骤开启本步分组，后续工具复用同一缩进层级
      if (purpose) stepPurposeShown = true
    } else if (event.type === 'permission_request') {
      // 等待用户确认
      const idx = toolIndex.get(event.callId)
      // 取到对应工具步骤
      const target = idx !== undefined ? list[idx] : undefined
      // 只更新工具步骤状态
      if (target && target.kind === 'tool') target.status = 'pending-permission'
    } else if (event.type === 'delegation_start') {
      // 阶段 33：专家委派开始，新增专家协作卡片
      flushPendingReasoning()
      // 记录委派步骤位置
      delegationIndex.set(event.delegationId, list.length)
      // 加入运行中状态的专家步骤
      list.push({
        kind: 'delegation',
        delegationId: event.delegationId,
        agentId: event.agentId,
        agentName: event.agentName,
        task: event.task,
        status: 'running'
      })
    } else if (event.type === 'delegation_done') {
      // 阶段 33：专家委派结束，回填状态、摘要与耗时
      const idx = delegationIndex.get(event.delegationId)
      // 取到对应专家步骤
      const target = idx !== undefined ? list[idx] : undefined
      // 只更新专家步骤
      if (target && target.kind === 'delegation') {
        target.status = event.status
        target.summary = event.summary
        target.error = event.error
        target.durationMs = event.durationMs
      }
    } else if (event.type === 'tool_result') {
      // Todo/Plan 内部工具不进入普通动作列表
      if (INTERNAL_PLAN_TOOLS.has(event.toolName)) continue
      // 回填执行状态、结果与耗时
      const idx = toolIndex.get(event.callId)
      // 取到对应工具步骤
      const target = idx !== undefined ? list[idx] : undefined
      // 只更新工具步骤结果
      if (target && target.kind === 'tool') {
        target.status = event.ok ? 'success' : 'error'
        target.result = event.result
        target.durationMs = event.durationMs
      }
    }
  }
  // 事件流结束时，把最后一段没有后续工具的思考作为独立步骤输出
  flushPendingReasoning()
  // 运行中且最后事件是推理增量时，标记最近一段思考为“正在思考”
  if (props.status === 'running' && lastEvent.value?.type === 'reasoning') {
    // 从后往前找最近的独立思考步骤
    for (let i = list.length - 1; i >= 0; i -= 1) {
      // 取当前步骤
      const item = list[i]
      // 找到独立思考步骤后标记为实时思考
      if (item.kind === 'reasoning') {
        item.live = true
        break
      }
    }
  }
  // 返回归约后的渲染步骤
  return list
})

// 工具调用总数（顶部摘要用，计划工具不计入）
const toolCount = computed(() => steps.value.filter((step) => step.kind === 'tool').length)

// 阶段 33：专家协作次数（顶部摘要用）
const delegationCount = computed(() => steps.value.filter((step) => step.kind === 'delegation').length)

/** 阶段 33：专家协作卡片右侧状态文案与耗时。 */
function delegationStatusText(step: DelegationStep): string {
  // 状态中文映射
  const labelMap: Record<DelegationStep['status'], string> = {
    running: '协作中…',
    completed: '已完成',
    failed: '执行失败',
    timeout: '执行超时',
    cancelled: '已取消',
    interrupted: '已中断'
  }
  // 基础状态文案
  const label = labelMap[step.status] ?? step.status
  // 有耗时则附在状态后
  return step.durationMs && step.durationMs > 0 ? `${label} · ${formatDuration(step.durationMs)}` : label
}

// 最近一次任务计划清单（没有创建过待办计划时为空数组）
const currentPlan = computed<PlanStepItem[]>(() => {
  // 倒序找最近一次 plan 事件
  for (let i = props.events.length - 1; i >= 0; i -= 1) {
    const event = props.events[i]
    if (event.type === 'plan') return event.items
  }
  // 没有计划事件
  return []
})

// 最近一次计划事件的阶段（plan 规划等待确认 / execute 执行中）
const currentPhase = computed(() => {
  // 倒序找最近一次带阶段的 plan 事件
  for (let i = props.events.length - 1; i >= 0; i -= 1) {
    const event = props.events[i]
    if (event.type === 'plan' && event.phase) return event.phase
  }
  // 历史事件没有阶段
  return ''
})

// 已完成计划步骤数量（真实清单计算）
const planCompleted = computed(
  () => currentPlan.value.filter((item) => item.status === 'completed').length
)

// 当前实时状态文案：只在运行中且没有具体工具在跑时提示，不显示步数比例
const liveLabel = computed(() => {
  if (props.status !== 'running') return ''
  const event = lastEvent.value
  if (!event) return '正在分析任务…'
  if (event.type === 'start') return '正在分析任务…'
  if (event.type === 'progress') return event.label.endsWith('…') ? event.label : `${event.label}…`
  if (event.type === 'tool_result' || event.type === 'plan') return '继续处理任务中…'
  return ''
})

// 工具步骤状态对应文案
function toolRightText(step: ToolStep): string {
  // 等待确认
  if (step.status === 'pending-permission') return '等待确认'
  // 执行中
  if (step.status === 'running') return '执行中…'
  // 耗时
  const duration = step.durationMs ? formatDuration(step.durationMs) : ''
  // 成功
  if (step.status === 'success') return duration || '已完成'
  // 判断是否用户拒绝
  const result = step.result as { error?: { code?: string } } | undefined
  if (result?.error?.code === 'PERMISSION_DENIED') return '已拒绝'
  // 其他失败
  return duration ? `失败 · ${duration}` : '失败'
}

// 取脚本文件名
function baseName(pathText: string): string {
  // 兼容 / 与 \
  const parts = pathText.split(/[\\/]/)
  return parts[parts.length - 1] || pathText
}

// 生成工具步骤的可读文案
function toolLabel(step: ToolStep): string {
  // 参数对象
  const args = (step.args && typeof step.args === 'object' ? step.args : {}) as Record<string, unknown>
  // 读取 Skill
  if (step.toolName === 'load_skill') {
    const name = String(args.name ?? '')
    if (step.status === 'running' || step.status === 'pending-permission') return `正在读取 ${name} 技能`
    return `已读取 ${name} 技能`
  }
  // 运行 Skill 脚本
  if (step.toolName === 'run_skill_script') {
    const script = baseName(String(args.script ?? ''))
    if (step.status === 'running' || step.status === 'pending-permission') return `正在运行技能脚本 ${script}`
    return `已运行技能脚本 ${script}`
  }
  // 本地文件读取
  if (step.toolName === 'file_read') {
    const path = baseName(String(args.path ?? args.file_path ?? ''))
    if (step.status === 'running' || step.status === 'pending-permission') return `正在读取文件 ${path}`
    return `已读取文件 ${path}`
  }
  // 阶段 19B：批量补丁
  if (step.toolName === 'apply_patch') {
    // 粗略统计补丁头涉及的文件数量
    const patchText = String(args.patch ?? '')
    const fileMatches = patchText.match(/^\*\*\* (?:Add|Update|Delete) File:/gm)
    const fileCount = fileMatches ? fileMatches.length : 0
    const suffix = fileCount > 0 ? `（${fileCount} 个文件）` : ''
    if (step.status === 'running' || step.status === 'pending-permission') return `正在应用补丁${suffix}`
    return `已应用补丁${suffix}`
  }
  // 阶段 19A：工作区文件查找
  if (step.toolName === 'file_glob') {
    const pattern = String(args.pattern ?? '').trim() || '**/*'
    if (step.status === 'running' || step.status === 'pending-permission') return `正在查找文件 ${pattern}`
    return `已查找文件 ${pattern}`
  }
  // 阶段 19A：工作区内容搜索
  if (step.toolName === 'file_grep') {
    const rawPattern = String(args.pattern ?? '').trim()
    const pattern = rawPattern.length > 24 ? `${rawPattern.slice(0, 24)}…` : rawPattern
    if (step.status === 'running' || step.status === 'pending-permission') return `正在搜索内容 ${pattern}`
    return `已搜索内容 ${pattern}`
  }
  // 阶段 19A：公网网页抓取
  if (step.toolName === 'web_fetch') {
    let host = ''
    try {
      host = new URL(String(args.url ?? '')).hostname
    } catch {
      host = ''
    }
    if (step.status === 'running' || step.status === 'pending-permission') return host ? `正在抓取网页 ${host}` : '正在抓取网页'
    return host ? `已抓取网页 ${host}` : '已抓取网页'
  }
  // 阶段 19C：本地图片查看
  if (step.toolName === 'image_view') {
    const path = baseName(String(args.path ?? ''))
    if (step.status === 'running' || step.status === 'pending-permission') return path ? `正在查看图片 ${path}` : '正在查看图片'
    return path ? `已查看图片 ${path}` : '已查看图片'
  }
  // 阶段 19C：后台命令启动
  if (step.toolName === 'bash_background_start') {
    const cmd = String(args.command ?? '').trim()
    const short = cmd.length > 28 ? `${cmd.slice(0, 28)}…` : cmd
    if (step.status === 'running' || step.status === 'pending-permission') {
      return short ? `正在后台启动命令：${short}` : '正在后台启动命令'
    }
    return short ? `已在后台启动命令：${short}` : '已在后台启动命令'
  }
  // 阶段 19C：后台命令输出轮询
  if (step.toolName === 'bash_background_output') {
    if (step.status === 'running' || step.status === 'pending-permission') return '正在读取后台命令输出'
    return '已读取后台命令输出'
  }
  // 阶段 19C：后台命令停止
  if (step.toolName === 'bash_background_kill') {
    if (step.status === 'running' || step.status === 'pending-permission') return '正在停止后台命令'
    return '已停止后台命令'
  }
  // 本地文件写入
  if (step.toolName === 'file_write') {
    const path = baseName(String(args.path ?? args.file_path ?? ''))
    if (step.status === 'running' || step.status === 'pending-permission') return `正在写入文件 ${path}`
    return `已写入文件 ${path}`
  }
  // 本地文件编辑
  if (step.toolName === 'file_edit') {
    const path = baseName(String(args.path ?? args.file_path ?? ''))
    if (step.status === 'running' || step.status === 'pending-permission') return `正在编辑文件 ${path}`
    return `已编辑文件 ${path}`
  }
  // 本地命令执行
  if (step.toolName === 'bash_tool') {
    const cmd = String(args.command ?? args.cmd ?? '').trim()
    const short = cmd.length > 28 ? `${cmd.slice(0, 28)}…` : cmd
    if (step.status === 'running' || step.status === 'pending-permission') {
      return short ? `正在执行命令：${short}` : '正在执行本地命令'
    }
    return short ? `已执行命令：${short}` : '已执行本地命令'
  }
  // 本地 Python 脚本执行
  if (step.toolName === 'run_python_script') {
    const script = args.path ? baseName(String(args.path)) : '内联代码'
    if (step.status === 'running' || step.status === 'pending-permission') return `正在运行 Python 脚本 ${script}`
    return `已运行 Python 脚本 ${script}`
  }
  // MCP 工具名去掉 mcp__server__ 前缀
  const shortName = step.toolName.startsWith('mcp__')
    ? step.toolName.split('__').slice(2).join('__') || step.toolName
    : step.toolName
  if (step.status === 'running' || step.status === 'pending-permission') return `正在调用工具 ${shortName}`
  if (step.status === 'error') {
    const result = step.result as { error?: { code?: string } } | undefined
    if (result?.error?.code === 'PERMISSION_DENIED') return `已拒绝调用工具 ${shortName}`
  }
  return `已调用工具 ${shortName}`
}

// 格式化 JSON 展示文本
function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}
</script>

<style scoped>
.run-timeline {
  margin: 0 0 8px;
  font-size: 12.5px;
  color: var(--text-muted);
}

.run-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}

.run-head:hover {
  color: var(--text-secondary);
}

.run-title {
  white-space: nowrap;
}

.run-summary {
  color: var(--text-muted);
  opacity: 0.85;
}

.run-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: 2px;
}

.run-chevron {
  transition: transform 0.15s ease;
}

.run-chevron.open {
  transform: rotate(180deg);
}

.run-body {
  margin-top: 4px;
  padding: 4px 0 2px 4px;
}

.run-plan {
  margin: 2px 0 8px;
  padding: 6px 10px 7px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
}

.run-plan-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.run-plan-count {
  font-variant-numeric: tabular-nums;
}

.run-plan-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 2px 0;
  color: var(--text-muted);
}

.run-plan-item svg {
  flex-shrink: 0;
  margin-top: 3px;
}

.run-plan-item.completed {
  color: var(--text-secondary);
}

.run-plan-item.completed svg {
  color: #2f9e62;
}

.run-plan-item.in_progress {
  color: var(--text-primary);
}

.run-plan-text {
  display: block;
  line-height: 1.55;
  word-break: break-word;
}

.run-plan-main {
  flex: 1;
  min-width: 0;
}

.run-plan-note {
  display: block;
  margin-top: 1px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  word-break: break-word;
}

.run-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  line-height: 1.5;
}

.run-row.clickable {
  cursor: pointer;
  list-style: none;
}

.run-row.clickable::-webkit-details-marker {
  display: none;
}

.run-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}

.run-label.success {
  color: var(--text-secondary);
}

.run-label.error {
  color: #d24b4b;
}

.run-row.live-status {
  margin-top: 2px;
  color: var(--text-muted);
}

.run-row.live-status .run-label {
  color: var(--text-muted);
}

.run-right {
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--text-muted);
}

.run-right.error {
  color: #d24b4b;
}

.run-reasoning {
  margin: 2px 0;
}

/* 工具步骤上方的目的行：作为主要标题展示，可点击展开完整思考过程 */
.run-purpose-details {
  margin: 2px 0 0;
}

.run-purpose-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  line-height: 1.5;
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 500;
}

.run-purpose-details > summary {
  cursor: pointer;
  list-style: none;
}

.run-purpose-details > summary::-webkit-details-marker {
  display: none;
}

.run-purpose-row > svg:first-child {
  flex-shrink: 0;
  color: var(--text-muted);
}

.run-purpose-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.run-purpose-chevron {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.run-purpose-details[open] .run-purpose-chevron {
  transform: rotate(180deg);
}

/* 完整思考过程显示在目的行下方，保持与原有思考文本一致的缩进和滚动样式 */
.purpose-reasoning {
  margin-top: 2px;
  margin-bottom: 4px;
}

/* 有目的的工具组：工具动作缩进到目的文字下方，参数详情再缩进一级 */
.run-tool.indented > .run-row.tool {
  margin-left: 19px;
}

.run-tool.indented > .run-detail {
  margin-left: 38px;
}

/* 阶段 33：专家协作卡片任务说明单行省略，避免撑高时间线 */
.run-delegation .delegation-task {
  margin: 1px 0 2px 19px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 阶段 33：专家协作卡片详情与工具缩进保持对齐 */
.run-delegation .run-detail {
  margin-left: 19px;
}

.reasoning-text {
  margin: 4px 0 6px 19px;
  padding: 8px 10px;
  max-height: 220px;
  overflow: auto;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.run-detail {
  margin: 0 0 4px 19px;
  font-size: 11.5px;
}

.run-detail summary {
  cursor: pointer;
  color: var(--text-muted);
  list-style: none;
  padding: 1px 0;
}

.run-detail summary::-webkit-details-marker {
  display: none;
}

.run-detail summary:hover {
  color: var(--text-secondary);
}

.run-detail pre {
  margin: 4px 0;
  padding: 8px 10px;
  max-height: 200px;
  overflow: auto;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.spin {
  animation: run-spin 1s linear infinite;
  flex-shrink: 0;
}

@keyframes run-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>