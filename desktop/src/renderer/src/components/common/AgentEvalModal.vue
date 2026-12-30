<template>
  <div class="ev-overlay" @mousedown.self="$emit('close')">
    <div class="ev-modal" role="dialog" aria-label="Agent 性能评测">
      <div class="ev-head">
        <div class="ev-title">
          <Gauge :size="17" :stroke-width="1.75" />
          <span>Agent 性能与可观测性</span>
        </div>
        <div class="ev-tabs" role="tablist">
          <button class="ev-tab" :class="{ active: activeTab === 'eval' }" role="tab" @click="switchTab('eval')">性能评测</button>
          <button class="ev-tab" :class="{ active: activeTab === 'trace' }" role="tab" @click="switchTab('trace')">调用追踪</button>
          <!-- 阶段 40：线上质量诊断页签（确定性质量评估 + 失败归因 + 用户反馈） -->
          <button class="ev-tab" :class="{ active: activeTab === 'quality' }" role="tab" @click="switchTab('quality')">
            质量诊断<span v-if="qualityAlertCount > 0" class="ev-tab-dot" :title="`${qualityAlertCount} 条阈值告警`" />
          </button>
          <!-- 阶段 42：LLM 评审（默认关闭、手动确认付费） -->
          <button class="ev-tab" :class="{ active: activeTab === 'judge' }" role="tab" @click="switchTab('judge')">LLM 评审</button>
          <!-- 阶段 42：云端集中评测报表 -->
          <button class="ev-tab" :class="{ active: activeTab === 'cloud' }" role="tab" @click="switchTab('cloud')">云端报表</button>
        </div>
        <div class="ev-head-actions">
          <template v-if="activeTab === 'eval' || activeTab === 'quality'">
            <select v-model.number="rangeDays" class="ev-select" :disabled="loading || qualityLoading" @change="refreshCurrentTab">
              <option :value="7">最近 7 天</option>
              <option :value="30">最近 30 天</option>
              <option :value="90">最近 90 天</option>
            </select>
            <button
              v-if="activeTab === 'eval'"
              class="ev-btn"
              :disabled="loading || regressionLoading"
              @click="refreshAll"
            >{{ loading ? '计算中…' : '刷新' }}</button>
            <button
              v-else
              class="ev-btn"
              :disabled="qualityLoading"
              @click="loadQuality"
            >{{ qualityLoading ? '计算中…' : '刷新' }}</button>
          </template>
          <button class="ev-close" title="关闭" @click="$emit('close')">
            <X :size="16" :stroke-width="1.75" />
          </button>
        </div>
      </div>

      <template v-if="activeTab === 'eval'">
      <div v-if="message" class="ev-message">{{ message }}</div>
      <div v-if="!summary && !loading && !regressionState.latest" class="ev-empty">登录并产生几轮对话后，这里会显示基于真实运行记录的量化指标；也可以直接运行固定回归集做离线验收。</div>
      <div v-else-if="summary || regressionState.latest || regressionLoading" class="ev-body">
        <!-- 固定回归集：离线 Harness 验收，与下面的生产遥测指标分开统计 -->
        <section class="ev-regression">
          <div class="ev-regression-head">
            <div class="ev-regression-title">
              <h4>固定回归集</h4>
              <span class="ev-regression-tag">离线 Harness 验收 · 不调用模型 · 不消耗 Token</span>
            </div>
            <button class="ev-btn ev-regression-run" :disabled="regressionLoading" @click="runRegression">
              {{ regressionLoading ? '运行中…' : '运行回归集' }}
            </button>
          </div>
          <div v-if="regressionMessage" class="ev-regression-message">{{ regressionMessage }}</div>
          <template v-if="regressionState.latest">
            <div class="ev-regression-summary">
              <div class="ev-regression-score" :class="regressionState.latest.allPassed ? 'pass' : 'warn'">
                <strong>{{ regressionState.latest.score }}</strong>
                <span>回归得分</span>
              </div>
              <div class="ev-regression-meta">
                <div class="ev-regression-line">
                  <span class="ev-badge" :class="regressionState.latest.allPassed ? 'pass' : 'warn'">
                    {{ regressionState.latest.allPassed ? '全部通过' : `${regressionState.latest.failed} 项失败` }}
                  </span>
                  <span class="ev-sample">{{ regressionState.latest.passed }}/{{ regressionState.latest.total }} 通过</span>
                  <span v-if="regressionDelta !== null" class="ev-regression-delta" :class="regressionDelta >= 0 ? 'up' : 'down'">
                    较上次 {{ regressionDelta > 0 ? '+' : '' }}{{ regressionDelta }} 分
                  </span>
                </div>
                <p class="ev-regression-desc">
                  最近运行 {{ formatTime(regressionState.latest.generatedAt) }} · 耗时 {{ formatDuration(regressionState.latest.durationMs) }}。
                  覆盖文档解析、上下文压缩、运行约束、错误分类、分层退出与无进展检测、权限优先级、检查点隔离、文件回滚、记忆维护、浏览器工具与评测聚合。
                </p>
              </div>
            </div>
            <div class="ev-regression-items">
              <div v-for="item in regressionState.latest.items" :key="item.id" class="ev-regression-item" :class="{ failed: !item.passed }">
                <span class="ev-check-dot" />
                <div class="ev-regression-item-main">
                  <div class="ev-regression-item-title">
                    <strong>{{ item.name }}</strong>
                    <span class="ev-regression-category">{{ item.category }}</span>
                    <span class="ev-regression-item-time">{{ formatItemDuration(item.durationMs) }}</span>
                  </div>
                  <p>{{ item.description }}<template v-if="item.detail"> — {{ item.detail }}</template></p>
                </div>
              </div>
            </div>
          </template>
          <div v-else class="ev-regression-empty">还没有回归记录。点击「运行回归集」执行全部固定离线检查并生成可对比得分。</div>
        </section>

        <div v-if="!summary" class="ev-empty">还没有真实运行记录，暂时无法计算生产遥测综合分。</div>
        <template v-if="summary">
        <!-- 总览：综合得分、等级、验收结果 -->
        <section class="ev-hero">
          <div class="ev-score-ring" :class="gradeClass">
            <strong>{{ summary.overallScore }}</strong>
            <span>综合分</span>
          </div>
          <div class="ev-hero-main">
            <div class="ev-hero-line">
              <span class="ev-badge" :class="summary.acceptancePassed ? 'pass' : 'warn'">
                {{ summary.acceptancePassed ? '验收通过' : summary.grade === '样本不足' ? '样本不足' : '未达验收线' }}
              </span>
              <span class="ev-grade">等级 {{ summary.grade }}</span>
              <span class="ev-sample">基于 {{ summary.totalRuns }} 次运行</span>
            </div>
            <p class="ev-hero-desc">
              综合分由任务完成率、工具成功率、稳定性、P95 耗时与 Token 效率加权计算。样本少于 5 次时只作趋势参考。
            </p>
            <ul v-if="summary.acceptanceNotes.length" class="ev-notes">
              <li v-for="note in summary.acceptanceNotes" :key="note">{{ note }}</li>
            </ul>
          </div>
        </section>

        <!-- 核心数字 -->
        <section class="ev-stats">
          <div class="ev-stat">
            <span class="ev-stat-label">任务完成率</span>
            <strong>{{ percent(summary.completionRate) }}</strong>
            <span class="ev-stat-sub">{{ summary.completedRuns }}/{{ summary.totalRuns }} 完成</span>
          </div>
          <div class="ev-stat">
            <span class="ev-stat-label">工具成功率</span>
            <strong>{{ summary.totalToolCalls > 0 ? percent(summary.toolSuccessRate) : '—' }}</strong>
            <span class="ev-stat-sub">{{ summary.totalToolCalls }} 次调用</span>
          </div>
          <div class="ev-stat">
            <span class="ev-stat-label">P95 耗时</span>
            <strong>{{ formatDuration(summary.p95DurationMs) }}</strong>
            <span class="ev-stat-sub">均值 {{ formatDuration(summary.avgDurationMs) }}</span>
          </div>
          <div class="ev-stat">
            <span class="ev-stat-label">错误率</span>
            <strong>{{ percent(summary.errorRate) }}</strong>
            <span class="ev-stat-sub">中止 {{ percent(summary.abortRate) }}</span>
          </div>
          <div class="ev-stat">
            <span class="ev-stat-label">单任务 Token</span>
            <strong>{{ formatTokens(summary.avgTokensPerCompleted) }}</strong>
            <span class="ev-stat-sub">{{ summary.tokenSampledRuns }} 次有统计</span>
          </div>
          <div class="ev-stat">
            <span class="ev-stat-label">自动重试率</span>
            <strong>{{ percent(summary.retryRunRate) }}</strong>
            <span class="ev-stat-sub">{{ summary.retryEvents }} 次重试/切换</span>
          </div>
        </section>

        <!-- 阶段 15：耗时构成（只统计带 timings 的新运行） -->
        <section v-if="summary.timingSampledRuns > 0" class="ev-section">
          <h4>耗时构成（按完成运行均值，基于 {{ summary.timingSampledRuns }} 次新运行）</h4>
          <div class="ev-timings">
            <div class="ev-timing-item">
              <span>模型请求</span>
              <strong>{{ formatDuration(summary.avgRunModelMs) }}</strong>
            </div>
            <div class="ev-timing-item">
              <span>工具执行</span>
              <strong>{{ formatDuration(summary.avgRunToolMs) }}</strong>
            </div>
            <div class="ev-timing-item">
              <span>上下文压缩</span>
              <strong>{{ summary.avgCompactionCount.toFixed(1) }} 次</strong>
            </div>
          </div>
        </section>

        <!-- 维度得分 -->
        <section class="ev-section">
          <h4>分项得分</h4>
          <div class="ev-dims">
            <div v-for="dim in summary.dimensions" :key="dim.key" class="ev-dim" :class="{ inactive: !dim.included }">
              <div class="ev-dim-head">
                <span>{{ dim.label }}</span>
                <strong>{{ dim.included ? dim.score : '无样本' }}</strong>
              </div>
              <div class="ev-bar"><span :style="{ width: `${dim.included ? dim.score : 0}%` }" /></div>
              <p>{{ dim.detail }}</p>
            </div>
          </div>
        </section>

        <!-- 验收检查 -->
        <section class="ev-section">
          <h4>验收检查项</h4>
          <div class="ev-checks">
            <div v-for="check in summary.checks" :key="check.label" class="ev-check" :class="{ passed: check.passed }">
              <span class="ev-check-dot" />
              <span class="ev-check-label">{{ check.label }}</span>
              <span class="ev-check-value">{{ check.actual }} / 目标 {{ check.target }}</span>
            </div>
          </div>
        </section>

        <!-- 最近趋势 -->
        <section v-if="summary.trend.length > 0" class="ev-section">
          <h4>最近运行趋势（从旧到新）</h4>
          <div class="ev-trend">
            <div
              v-for="item in summary.trend"
              :key="item.id"
              class="ev-trend-col"
              :title="`${item.startedAt} · ${item.status} · ${formatDuration(item.durationMs)} · ${item.toolCalls} 次工具调用`"
            >
              <span class="ev-trend-bar" :class="item.completed ? 'ok' : item.status === 'error' ? 'err' : 'other'" :style="{ height: `${trendHeight(item.durationMs)}%` }" />
            </div>
          </div>
          <p class="ev-trend-hint">柱高按耗时缩放；绿色完成、红色错误、灰色中止或其他。</p>
        </section>
        </template>
      </div>
      </template>

      <!-- 阶段 18B：本地 Trace / Span 调用树查看与 OTLP JSON 导出 -->
      <div v-else-if="activeTab === 'trace'" class="tr-wrap">
        <div class="tr-toolbar">
          <span class="tr-tip">本地记录的最近运行追踪（OpenTelemetry 语义），点击左侧记录查看 Span 调用树与耗时分布。</span>
          <button class="ev-btn" :disabled="traceLoading" @click="loadTraces">{{ traceLoading ? '加载中…' : '刷新' }}</button>
        </div>
        <div v-if="traceMessage" class="ev-message">{{ traceMessage }}</div>
        <div v-if="!traceList.length && !traceLoading" class="ev-empty">
          还没有调用追踪记录。产生一轮对话后，这里会自动记录根运行、模型请求、工具调用、权限等待与上下文压缩 Span。
        </div>
        <div v-else class="tr-layout">
          <div class="tr-list">
            <button
              v-for="item in traceList"
              :key="item.traceId"
              class="tr-item"
              :class="{ active: selectedTraceId === item.traceId }"
              @click="selectTrace(item.traceId)"
            >
              <div class="tr-item-top">
                <span class="tr-status" :class="item.status">{{ traceStatusLabel(item.status) }}</span>
                <span class="tr-item-time">{{ formatTime(item.startedAt) }}</span>
              </div>
              <div class="tr-item-meta">
                <span>{{ formatDuration(item.durationMs) }}</span>
                <span>{{ item.spanCount }} 个 Span</span>
                <span v-if="item.errorSpanCount" class="tr-err-count">{{ item.errorSpanCount }} 失败</span>
              </div>
              <div class="tr-item-model">{{ item.attributes.modelId || '未知模型' }} · {{ item.attributes.agentId || 'default' }}</div>
            </button>
          </div>
          <div class="tr-detail">
            <div v-if="!selectedTrace && traceLoading" class="ev-empty">加载追踪详情中…</div>
            <div v-else-if="!selectedTrace" class="ev-empty">选择左侧一条追踪记录查看详情。</div>
            <template v-else>
              <div class="tr-detail-head">
                <div>
                  <div class="tr-detail-title">
                    <span class="tr-status" :class="selectedTrace.status">{{ traceStatusLabel(selectedTrace.status) }}</span>
                    <strong>{{ selectedTrace.messageId.slice(0, 12) }}</strong>
                    <span class="tr-detail-time">{{ formatTime(selectedTrace.startedAt) }}</span>
                  </div>
                  <div class="tr-detail-sub">
                    总耗时 {{ formatDuration(selectedTrace.durationMs) }} · {{ selectedTrace.spanCount }} 个 Span · 模型 {{ selectedTrace.attributes.modelId || '—' }}
                  </div>
                </div>
                <button class="ev-btn" :disabled="traceExporting" @click="exportSelectedTrace">
                  <Download :size="13" :stroke-width="1.8" />
                  {{ traceExporting ? '导出中…' : '导出 OTLP JSON' }}
                </button>
              </div>
              <div class="tr-waterfall">
                <div
                  v-for="span in selectedTrace.spans"
                  :key="span.id"
                  class="tr-span"
                  :class="[span.kind, span.status]"
                >
                  <div class="tr-span-info" :style="{ paddingLeft: `${spanDepth(span) * 14 + 6}px` }">
                    <span class="tr-span-kind">{{ spanKindLabel(span.kind) }}</span>
                    <span class="tr-span-name" :title="span.name">{{ span.name }}</span>
                    <span class="tr-span-dur">{{ formatItemDuration(span.durationMs) }}</span>
                  </div>
                  <div class="tr-span-track">
                    <div
                      class="tr-span-bar"
                      :style="{ left: `${spanOffsetPercent(span)}%`, width: `${spanWidthPercent(span)}%` }"
                    />
                  </div>
                  <div v-if="span.error" class="tr-span-error">{{ span.error }}</div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- 阶段 40：线上质量诊断（每轮运行的确定性评估、失败归因分布、高频失败工具、负面反馈与最近问题运行） -->
      <div v-else-if="activeTab === 'quality'" class="q-wrap">
        <div v-if="qualityMessage" class="ev-message">{{ qualityMessage }}</div>
        <div v-if="!quality && !qualityLoading" class="ev-empty">
          产生几轮对话后，这里会显示每轮运行的确定性质量评估、失败归因与用户反馈汇总（不调用模型、不外发数据）。
        </div>
        <div v-else-if="quality" class="q-body">
          <!-- 阶段 42：阈值告警横幅（按集中阈值规则计算） -->
          <section v-if="quality.alerts.length > 0" class="q-alerts">
            <div v-for="alert in quality.alerts" :key="alert.code" class="q-alert" :class="alert.level">
              <strong>{{ alert.level === 'critical' ? '严重告警' : '预警' }} · {{ alert.label }}</strong>
              <span>{{ alert.message }}</span>
            </div>
          </section>
          <!-- 样本不足时明确提示，避免把“未触发告警”误显示成“指标正常” -->
          <section v-else-if="qualitySampleInsufficient" class="q-alert-info">
            样本不足：当前已评估 {{ quality.evaluatedRuns }} 次运行，至少需要 {{ minQualityEvaluatedRuns }} 次才会触发阈值告警，暂不判定为正常。
          </section>
          <section v-else class="q-alert-ok">指标正常：最近 {{ quality.evaluatedRuns }} 次已评估运行未触发阈值告警</section>
          <!-- 顶部指标卡 -->
          <section class="q-cards">
            <div class="q-card">
              <span class="q-card-label">已评估 / 总运行</span>
              <strong>{{ quality.evaluatedRuns }} / {{ quality.totalRuns }}</strong>
              <span class="q-card-sub">覆盖率 {{ Math.round(quality.coverageRate * 100) }}% · 历史运行自动回填</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">平均质量分</span>
              <strong>{{ quality.evaluatedRuns > 0 ? quality.averageScore : '—' }}</strong>
              <span class="q-card-sub">健康 {{ quality.healthyCount }} · 预警 {{ quality.warningCount }} · 较差 {{ quality.poorCount }}</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">负面反馈率</span>
              <strong>{{ quality.feedback.total > 0 ? `${Math.round(quality.feedback.negativeRate * 100)}%` : '—' }}</strong>
              <span class="q-card-sub">👍 {{ quality.feedback.up }} · 👎 {{ quality.feedback.down }}</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">运行耗时 P95</span>
              <strong>{{ quality.p95DurationMs > 0 ? formatDuration(quality.p95DurationMs) : '—' }}</strong>
              <span class="q-card-sub">窗口 {{ quality.rangeDays }} 天 · 超阈值告警</span>
            </div>
          </section>
          <!-- 失败归因标签分布 -->
          <section class="q-section">
            <h4>失败归因分布</h4>
            <div v-if="!quality.labels.length" class="ev-empty q-empty">最近 {{ quality.rangeDays }} 天没有命中质量标签的运行。</div>
            <div v-else class="q-label-list">
              <div v-for="label in quality.labels" :key="label.code" class="q-label-row">
                <span class="q-label-name"><span class="q-dot" :class="label.severity" />{{ label.label }}</span>
                <div class="q-bar-track">
                  <div
                    class="q-bar-fill"
                    :class="label.severity"
                    :style="{ width: `${Math.max(4, Math.round(label.ratio * 100))}%` }"
                  />
                </div>
                <span class="q-label-count">{{ label.count }}（{{ Math.round(label.ratio * 100) }}%）</span>
              </div>
            </div>
          </section>
          <!-- 失败工具与差评原因两列 -->
          <div class="q-grid">
            <section class="q-section">
              <h4>高频失败工具</h4>
              <div v-if="!quality.topFailedTools.length" class="ev-empty q-empty">没有失败的工具调用。</div>
              <div v-else class="q-tool-list">
                <div v-for="tool in quality.topFailedTools" :key="tool.toolName" class="q-tool-row">
                  <code>{{ tool.toolName }}</code>
                  <span>失败 {{ tool.failures }} / 调用 {{ tool.total }}</span>
                </div>
              </div>
            </section>
            <section class="q-section">
              <h4>差评原因</h4>
              <div v-if="quality.feedback.total === 0" class="ev-empty q-empty">还没有用户反馈，可在回答下方点击 👍 / 👎 记录评价。</div>
              <div v-else class="q-reason-list">
                <div
                  v-for="reason in quality.feedback.reasons.filter((item) => item.count > 0)"
                  :key="reason.id"
                  class="q-reason-row"
                >
                  <span>{{ reason.label }}</span>
                  <strong>{{ reason.count }}</strong>
                </div>
              </div>
            </section>
          </div>
          <!-- 最近问题运行 -->
          <section class="q-section">
            <h4>最近问题运行</h4>
            <div v-if="!quality.recentIssues.length" class="ev-empty q-empty">最近 {{ quality.rangeDays }} 天没有预警或较差运行。</div>
            <div v-else class="q-issue-list">
              <div v-for="issue in quality.recentIssues" :key="issue.messageId" class="q-issue-row">
                <div class="q-issue-top">
                  <span class="q-status" :class="issue.status">{{ issue.status === 'poor' ? '较差' : '预警' }}</span>
                  <strong>{{ issue.score }} 分</strong>
                  <span class="q-issue-time">{{ formatTime(issue.createdAt) }}</span>
                </div>
                <div class="q-issue-tags">
                  <span v-for="label in issue.labels" :key="label.code" class="q-tag" :class="label.severity">{{ label.label }}</span>
                </div>
                <!-- 阶段 42：离线沉淀状态 -->
                <div class="q-issue-actions">
                  <button
                    class="ev-btn q-promote-btn"
                    :disabled="promotingId === issue.messageId"
                    @click="promoteIssue(issue.messageId)"
                  >{{ datasetMessageIds.has(issue.messageId) ? '已沉淀（更新）' : promotingId === issue.messageId ? '沉淀中…' : '沉淀到离线集' }}</button>
                  <span v-if="promoteMessage" class="q-promote-msg">{{ promoteMessage }}</span>
                </div>
              </div>
            </div>
          </section>
          <!-- 阶段 42：已沉淀的离线 Dataset 任务 -->
          <section class="q-section">
            <div class="q-dataset-head">
              <h4>已沉淀离线 Dataset（{{ datasetTasks.length }}）</h4>
              <button class="ev-btn" :disabled="datasetTasks.length === 0" @click="exportDataset">导出 JSON</button>
            </div>
            <div v-if="!datasetTasks.length" class="ev-empty q-empty">点击上方问题运行的「沉淀到离线集」，把失败运行转成可复用的离线评测任务。</div>
            <div v-else class="q-dataset-list">
              <div v-for="task in datasetTasks" :key="task.id" class="q-dataset-row">
                <div class="q-dataset-main">
                  <strong>{{ task.name }}</strong>
                  <span class="q-dataset-meta">ID {{ task.id }} · {{ formatTime(task.updatedAt) }}</span>
                  <p>{{ task.prompt.slice(0, 120) }}</p>
                </div>
                <button class="ev-btn" @click="removeDatasetTask(task.id)">删除</button>
              </div>
            </div>
          </section>
        </div>
      </div>

      <!-- 阶段 42：LLM-as-judge 评审（默认关闭、必须显式确认付费） -->
      <div v-else-if="activeTab === 'judge'" class="q-wrap">
        <div v-if="judgeMessage" class="ev-message">{{ judgeMessage }}</div>
        <section class="q-section j-card">
          <div class="j-card-head">
            <div>
              <h4>LLM-as-judge 人工校准评审</h4>
              <p class="j-desc">
                用固定 rubric 对 {{ judgeStatus?.calibrationCount ?? 4 }} 条内置人工校准样例打分，计算通过率、平均分与人工标注一致率。评审会复用下方所选的桌面模型与 Key 并产生 Token 费用。
              </p>
            </div>
            <span class="j-status" :class="judgeStatus?.enabled ? 'on' : 'off'">
              {{ judgeStatus?.enabled ? (judgeStatus?.envForced ? '环境变量已开启' : '付费开关已开启') : '付费开关未开启' }}
            </span>
          </div>
          <div class="j-rubric-row">
            <span v-for="item in judgeRubric" :key="item.id" class="j-rubric-chip" :title="item.description">
              {{ item.label }} · {{ Math.round(item.weight * 100) }}%
            </span>
          </div>
          <div class="j-config-grid">
            <label class="j-field">
              <span>评审模型</span>
              <select v-model="judgeProfileId" class="ev-select" :disabled="judgeRunning || judgeSwitching || !judgeProfiles.length">
                <option v-if="!judgeProfiles.length" value="">未检测到可用模型</option>
                <option v-for="profile in judgeProfiles" :key="profile.id" :value="profile.id">
                  {{ profile.name }}{{ profile.isDefault ? '（默认）' : '' }}
                </option>
              </select>
            </label>
            <div class="j-field">
              <span>付费评审总开关（默认关闭）</span>
              <button
                type="button"
                class="j-switch"
                :class="{ on: judgeStatus?.enabled }"
                :disabled="judgeSwitching || judgeRunning || judgeStatus?.envForced"
                :title="judgeStatus?.envForced ? '当前由环境变量强制开启' : '仅在当前平台管理员账号生效'"
                @click="toggleJudgeEnabled"
              >
                <span class="j-switch-track"><span class="j-switch-thumb" /></span>
                <span>{{ judgeSwitching ? '保存中…' : judgeStatus?.enabled ? '已开启' : '已关闭' }}</span>
              </button>
            </div>
          </div>
          <p v-if="judgeStatus?.reason" class="j-hint">{{ judgeStatus.reason }}</p>
          <p v-if="!judgeProfiles.length" class="j-hint j-hint-warn">当前账号还没有可用模型，请先到「设置 → 模型」添加一个模型后再运行评审。</p>
          <div class="j-confirm-box" :class="{ ready: judgeStatus?.enabled && judgeConfirmPaid }">
            <label class="j-confirm">
              <input v-model="judgeConfirmPaid" type="checkbox" :disabled="!judgeStatus?.enabled || judgeRunning" />
              <span>确认本次评审将调用所选模型并产生 Token 费用</span>
            </label>
            <div class="j-actions">
              <button
                class="ev-btn ev-btn-primary"
                :disabled="judgeRunning || !judgeStatus?.enabled || !judgeConfirmPaid || !judgeProfiles.length"
                @click="runJudge"
              >{{ judgeRunning ? '评审中，请稍候…' : '运行人工校准评审' }}</button>
              <button class="ev-btn" :disabled="judgeRunning || judgeSwitching" @click="loadJudge">刷新记录</button>
            </div>
          </div>
        </section>
        <section v-if="latestJudgeRun" class="q-section">
          <h4>最近一次评审结果</h4>
          <div class="q-cards">
            <div class="q-card">
              <span class="q-card-label">通过率</span>
              <strong>{{ Math.round(latestJudgeRun.summary.passRate * 100) }}%</strong>
              <span class="q-card-sub">{{ latestJudgeRun.summary.passed }} 通过 · {{ latestJudgeRun.summary.failed }} 失败 · {{ latestJudgeRun.summary.errors }} 异常</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">平均得分</span>
              <strong>{{ latestJudgeRun.summary.averageScore }}</strong>
              <span class="q-card-sub">rubric {{ latestJudgeRun.summary.rubricVersion }}</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">与人工一致率</span>
              <strong>{{ latestJudgeRun.summary.humanLabeled > 0 ? `${Math.round(latestJudgeRun.summary.agreementRate * 100)}%` : '—' }}</strong>
              <span class="q-card-sub">{{ latestJudgeRun.summary.humanLabeled }} 条人工标注</span>
            </div>
            <div class="q-card">
              <span class="q-card-label">评审模型</span>
              <strong class="j-model">{{ latestJudgeRun.modelLabel }}</strong>
              <span class="q-card-sub">{{ formatTime(latestJudgeRun.createdAt) }} · 已确认付费</span>
            </div>
          </div>
          <div class="j-result-list">
            <div v-for="item in latestJudgeRun.summary.results" :key="item.caseId" class="j-result-row">
              <div class="j-result-top">
                <span class="q-status" :class="item.verdict === 'pass' ? 'healthy' : 'poor'">{{ item.verdict === 'pass' ? '通过' : item.verdict === 'fail' ? '失败' : '异常' }}</span>
                <strong>{{ item.score }} 分</strong>
                <span>{{ item.name }}</span>
                <span v-if="item.humanLabel" class="q-tag">人工：{{ item.humanLabel === 'pass' ? '通过' : '失败' }} · {{ item.agreesWithHuman ? '一致' : '不一致' }}</span>
                <span v-if="item.error" class="j-error">{{ item.error }}</span>
              </div>
              <div v-if="item.criteria?.length" class="j-criteria-row">
                <span v-for="criterion in item.criteria" :key="criterion.id" class="j-criterion" :title="criterion.reason">
                  {{ criterion.label }} {{ criterion.score }}/4
                </span>
              </div>
              <p v-if="item.summary">{{ item.summary }}</p>
            </div>
          </div>
        </section>
        <section class="q-section">
          <h4>历史评审记录（{{ judgeRuns.length }}）</h4>
          <div v-if="!judgeRuns.length" class="ev-empty q-empty">还没有评审记录；开启开关并确认付费后运行一次即可留存。</div>
          <div v-else class="j-history-list">
            <div v-for="run in judgeRuns" :key="run.id" class="j-history-row">
              <strong>{{ run.modelLabel }}</strong>
              <span>通过率 {{ Math.round(run.summary.passRate * 100) }}% · 平均 {{ run.summary.averageScore }} 分 · 人工一致 {{ Math.round(run.summary.agreementRate * 100) }}%</span>
              <span class="q-dataset-meta">{{ formatTime(run.createdAt) }}</span>
            </div>
          </div>
        </section>
      </div>

      <!-- 阶段 42：云端集中评测报表（跨设备 + 跨租户平台视角） -->
      <div v-else class="q-wrap">
        <div v-if="cloudMessage" class="ev-message">{{ cloudMessage }}</div>
        <section class="q-section j-card">
          <h4>云端集中评测报表</h4>
          <p class="j-desc">
            把当前账号的质量诊断汇总（含阈值告警）与最近一次 LLM 评审同步到云端快照表；支持跨设备拉取自己的报表，平台管理员可切到“平台跨租户”只读查看各租户的报表（严格租户隔离）。
          </p>
          <div class="j-actions">
            <select v-model="cloudScope" class="ev-select" :disabled="cloudLoading" @change="loadCloudReports">
              <option value="mine">我的报表（跨设备）</option>
              <option value="tenant">本租户全部账号</option>
              <option value="platform">平台跨租户（管理员）</option>
            </select>
            <button class="ev-btn" :disabled="cloudSyncing" @click="syncCloudReports">{{ cloudSyncing ? '同步中…' : '同步当前质量报表' }}</button>
            <button class="ev-btn" :disabled="cloudLoading" @click="loadCloudReports">{{ cloudLoading ? '加载中…' : '刷新列表' }}</button>
          </div>
        </section>
        <section class="q-section">
          <h4>云端报表列表（{{ cloudReports.length }}）</h4>
          <div v-if="!cloudReports.length" class="ev-empty q-empty">暂无云端报表；点击「同步当前质量报表」上传，或切换范围后刷新。</div>
          <div v-else class="j-history-list">
            <div v-for="report in cloudReports" :key="report.id" class="j-history-row">
              <div class="j-cloud-top">
                <span class="q-tag">{{ cloudReportTypeLabel(report.report_type) }}</span>
                <strong>{{ report.title || report.report_key }}</strong>
                <span v-if="report.tenant_name" class="q-tag">{{ report.tenant_name }}</span>
              </div>
              <div class="j-cloud-summary">{{ cloudReportSummary(report) }}</div>
              <span class="q-dataset-meta">更新于 {{ formatTime(report.updated_at) }} · 业务键 {{ report.report_key }}</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Download, Gauge, X } from 'lucide-vue-next'
import type { AgentEvalSummary } from '@shared/agent-eval'
import type { AgentRegressionState } from '@shared/agent-regression'
// 阶段 40：线上质量诊断汇总类型
import type { AgentEvalDatasetTaskView, AgentQualitySummary } from '@shared/agent-quality'
// 阶段 42 补强：质量阈值样本下限与 LLM 评审 rubric 均取自共享配置
import { AGENT_QUALITY_ALERT_RULES } from '@shared/agent-quality'
// 阶段 42：LLM 评审记录类型与 rubric 配置
import type { JudgeRunView } from '@shared/agent-judge'
import { JUDGE_RUBRIC } from '@shared/agent-judge'
import type { AgentTraceDetail, AgentTraceSpanView, AgentTraceSummary, ModelProfileView } from '@shared/models'

// 关闭事件
const emit = defineEmits<{ (e: 'close'): void }>()
// 统计窗口天数
const rangeDays = ref(30)
// 是否加载中
const loading = ref(false)
// 错误提示
const message = ref('')
// 汇总结果
const summary = ref<AgentEvalSummary | null>(null)
// 固定回归集最近两次报告
const regressionState = ref<AgentRegressionState>({ latest: null, previous: null })
// 是否正在运行固定回归集
const regressionLoading = ref(false)
// 回归集错误或提示
const regressionMessage = ref('')
// 阶段 42：当前页签（性能评测 / 调用追踪 / 质量诊断 / LLM 评审 / 云端报表）
const activeTab = ref<'eval' | 'trace' | 'quality' | 'judge' | 'cloud'>('eval')
// 阶段 40：线上质量诊断汇总
const quality = ref<AgentQualitySummary | null>(null)
// 阶段 40：质量诊断加载态
const qualityLoading = ref(false)
// 阶段 40：质量诊断提示
const qualityMessage = ref('')
// 阶段 42：质量诊断告警数量（用于页签红点）
const qualityAlertCount = computed(() => quality.value?.alerts.length ?? 0)
// 阶段 42 补强：质量评估样本不足阈值时不能显示“指标正常”
const qualitySampleInsufficient = computed(
  () => (quality.value?.evaluatedRuns ?? 0) < AGENT_QUALITY_ALERT_RULES.minEvaluatedRuns
)
// 阶段 42 补强：质量告警最少样本数（与主进程告警规则共用共享配置）
const minQualityEvaluatedRuns = AGENT_QUALITY_ALERT_RULES.minEvaluatedRuns
// 阶段 42：已沉淀离线 Dataset 任务
const datasetTasks = ref<AgentEvalDatasetTaskView[]>([])
// 阶段 42：已沉淀来源消息 ID 集合（用于按钮状态）
const datasetMessageIds = computed(() => new Set(datasetTasks.value.map((task) => task.sourceMessageId)))
// 阶段 42：正在沉淀的消息 ID
const promotingId = ref('')
// 阶段 42：沉淀反馈文案
const promoteMessage = ref('')
// 阶段 42：LLM 评审开关状态
const judgeStatus = ref<{
  enabled: boolean
  storedEnabled: boolean
  envForced: boolean
  reason: string
  calibrationCount: number
} | null>(null)
// 阶段 42 补强：评审模型下拉列表（复用桌面模型列表，同一数据源）
const judgeProfiles = ref<ModelProfileView[]>([])
// 阶段 42 补强：当前选中的评审模型 ID
const judgeProfileId = ref('')
// 阶段 42 补强：总开关保存中
const judgeSwitching = ref(false)
// 阶段 42 补强：评审 rubric 展示（单一事实来源）
const judgeRubric = JUDGE_RUBRIC
// 阶段 42：LLM 评审确认付费勾选
const judgeConfirmPaid = ref(false)
// 阶段 42：LLM 评审运行中
const judgeRunning = ref(false)
// 阶段 42：LLM 评审提示
const judgeMessage = ref('')
// 阶段 42：最近 LLM 评审记录
const judgeRuns = ref<JudgeRunView[]>([])
// 最近一次评审的快捷引用
const latestJudgeRun = computed(() => judgeRuns.value[0] ?? null)
// 阶段 42：云端报表范围
const cloudScope = ref<'mine' | 'tenant' | 'platform'>('mine')
// 阶段 42：云端报表明细
const cloudReports = ref<Array<{
  id: string
  tenant_id: string
  tenant_name?: string
  user_id: string
  report_type: string
  report_key: string
  title: string
  payload: Record<string, unknown>
  created_at: string
  updated_at: string
}>>([])
// 阶段 42：云端报表加载/同步状态与提示
const cloudLoading = ref(false)
const cloudSyncing = ref(false)
const cloudMessage = ref('')
// 阶段 18B：最近运行追踪列表
const traceList = ref<AgentTraceSummary[]>([])
// 阶段 18B：当前选中的 Trace 详情
const selectedTrace = ref<AgentTraceDetail | null>(null)
// 阶段 18B：当前选中的 Trace ID
const selectedTraceId = ref('')
// 阶段 18B：追踪列表加载态
const traceLoading = ref(false)
// 阶段 18B：追踪导出中状态
const traceExporting = ref(false)
// 阶段 18B：追踪页提示
const traceMessage = ref('')
// 最近一次回归得分相对上一次的变化
const regressionDelta = computed<number | null>(() => {
  // 缺少任一报告不显示变化
  if (!regressionState.value.latest || !regressionState.value.previous) return null
  // 返回本次得分减上次得分
  return regressionState.value.latest.score - regressionState.value.previous.score
})

// 等级对应样式类
const gradeClass = computed(() => {
  // 无结果默认样式
  const grade = summary.value?.grade
  // A 级
  if (grade === 'A') return 'grade-a'
  // B 级
  if (grade === 'B') return 'grade-b'
  // C 级
  if (grade === 'C') return 'grade-c'
  // 其他
  return 'grade-d'
})

// 加载评测汇总
async function load(): Promise<void> {
  // 进入加载态并清空提示
  loading.value = true
  message.value = ''
  try {
    // 调主进程按当前账号统计
    const result = await window.api.eval.summary(rangeDays.value)
    // 成功保存结果
    if (result?.ok && result.summary) summary.value = result.summary
    // 失败展示原因
    else message.value = result?.message || '读取评测指标失败'
  } catch (error) {
    // 异常展示原因
    message.value = error instanceof Error ? error.message : '读取评测指标失败'
  } finally {
    // 结束加载态
    loading.value = false
  }
}

// 百分比格式化
function percent(value: number): string {
  // 非法值按 0
  const safe = Number.isFinite(value) ? value : 0
  // 保留整数百分比
  return `${Math.round(safe * 100)}%`
}

// 耗时格式化
function formatDuration(ms: number): string {
  // 无数据返回短横线
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  // 小于 1 秒
  if (ms < 1000) return `${Math.round(ms)}ms`
  // 小于 60 秒
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  // 分钟和秒
  const minutes = Math.floor(ms / 60_000)
  // 剩余秒
  const seconds = Math.round((ms % 60_000) / 1000)
  // 返回
  return `${minutes}分${seconds}秒`
}

// Token 格式化
function formatTokens(value: number): string {
  // 非法值
  if (!Number.isFinite(value) || value <= 0) return '—'
  // 千分位简写
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  // 直接展示
  return String(Math.round(value))
}

// 趋势柱高度：按当前样本最大耗时缩放，最低 8% 保证可见
function trendHeight(durationMs: number): number {
  // 取所有趋势项最大耗时
  const max = Math.max(1, ...(summary.value?.trend.map((item) => item.durationMs) ?? [1]))
  // 计算比例
  return Math.max(8, Math.round((Math.max(0, durationMs) / max) * 100))
}

// 加载固定回归集最近报告
async function loadRegression(): Promise<void> {
  // 清空回归提示
  regressionMessage.value = ''
  try {
    // 调主进程读取当前账号报告
    const result = await window.api.eval.regression()
    // 成功保存状态
    if (result?.ok && result.state) regressionState.value = result.state
    // 失败展示原因
    else regressionMessage.value = result?.message || '读取固定回归集失败'
  } catch (error) {
    // 异常展示原因
    regressionMessage.value = error instanceof Error ? error.message : '读取固定回归集失败'
  }
}

// 运行固定回归集并刷新展示
async function runRegression(): Promise<void> {
  // 进入运行态
  regressionLoading.value = true
  // 清空提示
  regressionMessage.value = ''
  try {
    // 调主进程执行并保存报告
    const result = await window.api.eval.runRegression()
    // 成功更新状态
    if (result?.ok && result.state) regressionState.value = result.state
    // 失败展示原因
    else regressionMessage.value = result?.message || '运行固定回归集失败'
  } catch (error) {
    // 异常展示原因
    regressionMessage.value = error instanceof Error ? error.message : '运行固定回归集失败'
  } finally {
    // 结束运行态
    regressionLoading.value = false
  }
}

// 同时刷新生产指标与固定回归集
async function refreshAll(): Promise<void> {
  // 并行加载互不依赖的两类数据
  await Promise.all([load(), loadRegression()])
}

// 阶段 40：切换统计窗口后按当前页签刷新对应数据
function refreshCurrentTab(): void {
  // 质量诊断页只刷新质量汇总
  if (activeTab.value === 'quality') {
    void loadQuality()
    return
  }
  // 性能评测页刷新指标与回归集
  void refreshAll()
}

// 阶段 40：加载当前账号最近 N 天线上质量诊断汇总
async function loadQuality(): Promise<void> {
  // 进入加载态并清空提示
  qualityLoading.value = true
  qualityMessage.value = ''
  try {
    // 调主进程按当前账号与窗口统计
    const result = await window.api.eval.quality(rangeDays.value)
    // 成功保存汇总
    if (result?.ok && result.quality) quality.value = result.quality
    // 失败展示原因
    else qualityMessage.value = result?.message || '读取质量诊断失败'
  } catch (error) {
    // 异常展示原因
    qualityMessage.value = error instanceof Error ? error.message : '读取质量诊断失败'
  } finally {
    // 结束加载态
    qualityLoading.value = false
  }
  // 阶段 42：质量汇总加载后顺带刷新离线 Dataset 列表
  void loadDatasetTasks()
}

// 单条任务耗时格式化：不足 1 秒仍显示毫秒，避免极快任务被显示成无数据
function formatItemDuration(ms: number): string {
  // 非法值按 0 处理
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  // 小于 1 秒按毫秒展示
  if (safe < 1000) return `${Math.round(safe)}ms`
  // 更长时间复用统一耗时格式
  return formatDuration(safe)
}

// 格式化报告时间
function formatTime(iso: string): string {
  // 尝试解析日期
  const date = new Date(iso)
  // 非法时间直接返回原文
  if (Number.isNaN(date.getTime())) return iso
  // 按月日时分展示
  return `${date.getMonth() + 1}-${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

// 阶段 42：切换到指定页签并按需懒加载对应数据
function switchTab(tab: 'eval' | 'trace' | 'quality' | 'judge' | 'cloud'): void {
  // 更新当前页签
  activeTab.value = tab
  // 首次进入追踪页加载数据
  if (tab === 'trace' && !traceList.value.length && !traceLoading.value) {
    // 异步加载
    void loadTraces()
  }
  // 首次进入质量诊断页加载汇总与离线任务
  if (tab === 'quality' && !quality.value && !qualityLoading.value) {
    // 异步加载
    void loadQuality()
    void loadDatasetTasks()
  }
  // 首次进入评审页加载开关状态与历史记录
  if (tab === 'judge' && !judgeStatus.value) {
    void loadJudge()
  }
  // 首次进入云端报表页加载列表
  if (tab === 'cloud' && !cloudReports.value.length) {
    void loadCloudReports()
  }
}

// 阶段 42：加载离线 Dataset 任务列表
async function loadDatasetTasks(): Promise<void> {
  try {
    // 调主进程按账号读取
    const result = await window.api.eval.datasetTasks(100)
    // 成功保存
    if (result?.ok) datasetTasks.value = result.tasks ?? []
  } catch {
    // 静默失败，不阻塞质量页
  }
}

// 阶段 42：把问题运行沉淀为离线任务
async function promoteIssue(messageId: string): Promise<void> {
  // 防重复点击
  if (promotingId.value) return
  // 进入状态
  promotingId.value = messageId
  promoteMessage.value = ''
  try {
    // 调主进程执行沉淀
    const result = await window.api.eval.promoteIssue(messageId)
    // 成功提示并刷新列表
    if (result?.ok) {
      promoteMessage.value = '已沉淀到离线 Dataset'
      await loadDatasetTasks()
    } else {
      promoteMessage.value = result?.message || '沉淀失败'
    }
  } catch (error) {
    promoteMessage.value = error instanceof Error ? error.message : '沉淀失败'
  } finally {
    promotingId.value = ''
  }
}

// 阶段 42：删除一条离线任务
async function removeDatasetTask(taskId: string): Promise<void> {
  try {
    // 调主进程删除
    const result = await window.api.eval.deleteDatasetTask(taskId)
    // 成功刷新列表
    if (result?.ok) await loadDatasetTasks()
    else promoteMessage.value = result?.message || '删除失败'
  } catch (error) {
    promoteMessage.value = error instanceof Error ? error.message : '删除失败'
  }
}

// 阶段 42：导出离线 Dataset 为 JSON
async function exportDataset(): Promise<void> {
  try {
    // 调主进程弹出保存框并导出
    const result = await window.api.eval.exportDataset()
    // 取消不提示
    if (result?.cancelled) return
    // 成功或失败提示
    promoteMessage.value = result?.ok ? `已导出 ${result.count ?? 0} 条任务` : result?.message || '导出失败'
  } catch (error) {
    promoteMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

// 阶段 42：加载 LLM 评审开关、当前账号可用模型与前 20 条历史记录
async function loadJudge(): Promise<void> {
  // 清空旧提示
  judgeMessage.value = ''
  try {
    // 并行查询开关状态、历史记录与桌面模型列表（模型列表失败不影响状态展示）
    const [status, runs, profiles] = await Promise.all([
      window.api.eval.judgeStatus(),
      window.api.eval.judgeRuns(20),
      window.api.models.list().catch(() => [] as ModelProfileView[])
    ])
    // 解析开关状态
    if (status?.ok) {
      // 保存完整状态（包含环境变量强制开启标记）
      judgeStatus.value = {
        enabled: Boolean(status.enabled),
        storedEnabled: Boolean(status.storedEnabled),
        envForced: Boolean(status.envForced),
        reason: status.reason || '',
        calibrationCount: Number(status.calibrationCount ?? 4)
      }
    } else {
      // 失败展示原因
      judgeMessage.value = status?.message || '读取 LLM 评审状态失败'
    }
    // 保存可用模型列表
    judgeProfiles.value = Array.isArray(profiles) ? profiles : []
    // 当前选中模型仍存在时保留，否则优先默认模型、再退回第一个
    if (!judgeProfiles.value.some((item) => item.id === judgeProfileId.value)) {
      const preferred = judgeProfiles.value.find((item) => item.isDefault) ?? judgeProfiles.value[0]
      judgeProfileId.value = preferred?.id ?? ''
    }
    // 成功保存历史记录
    if (runs?.ok) judgeRuns.value = runs.runs ?? []
  } catch (error) {
    // 异常展示原因
    judgeMessage.value = error instanceof Error ? error.message : '读取评审记录失败'
  }
}

// 阶段 42 补强：平台最高管理员切换界面持久化付费评审总开关
async function toggleJudgeEnabled(): Promise<void> {
  // 运行期间或环境变量强制开启时不允许切换
  if (judgeSwitching.value || judgeRunning.value || judgeStatus.value?.envForced) return
  // 进入保存态并清空旧提示
  judgeSwitching.value = true
  judgeMessage.value = ''
  try {
    // 目标开关状态取反
    const nextEnabled = !judgeStatus.value?.enabled
    // 调主进程写入当前账号设置文件
    const result = await window.api.eval.setJudgeEnabled(nextEnabled)
    // 保存成功更新状态
    if (result?.ok) {
      // 同步最新状态
      judgeStatus.value = {
        enabled: Boolean(result.enabled),
        storedEnabled: Boolean(result.storedEnabled),
        envForced: Boolean(result.envForced),
        reason: result.reason || '',
        calibrationCount: Number(result.calibrationCount ?? 4)
      }
      // 关闭总开关时同时取消本次付费勾选，避免残留确认态
      if (!result.enabled) judgeConfirmPaid.value = false
    } else {
      // 失败展示原因
      judgeMessage.value = result?.message || '更新 LLM 评审开关失败'
    }
  } catch (error) {
    // 异常展示原因
    judgeMessage.value = error instanceof Error ? error.message : '更新 LLM 评审开关失败'
  } finally {
    // 结束保存态
    judgeSwitching.value = false
  }
}

// 阶段 42：运行一次人工校准评审（必须开关开启且手动确认付费）
async function runJudge(): Promise<void> {
  // 进入运行态并清空提示
  judgeRunning.value = true
  judgeMessage.value = ''
  try {
    // 调主进程受控运行，并传入所选模型配置 ID
    const result = await window.api.eval.runJudge({
      confirmPaid: judgeConfirmPaid.value,
      profileId: judgeProfileId.value || undefined
    })
    // 成功刷新记录并提示
    if (result?.ok) {
      judgeMessage.value = `评审完成：${result.run?.modelLabel || ''}`
      await loadJudge()
      // 运行完后取消勾选，避免误重复点击产生费用
      judgeConfirmPaid.value = false
    } else {
      judgeMessage.value = result?.message || 'LLM 评审失败'
    }
  } catch (error) {
    judgeMessage.value = error instanceof Error ? error.message : 'LLM 评审失败'
  } finally {
    judgeRunning.value = false
  }
}

// 阶段 42 补强：把云端报表类型转成中文标签，避免界面直接暴露内部英文枚举
function cloudReportTypeLabel(type: string): string {
  // 质量汇总快照
  if (type === 'quality_summary') return '质量诊断'
  // LLM 评审运行记录
  if (type === 'judge_run') return 'LLM 评审'
  // 其他类型保持原文
  return type || '报表'
}

// 阶段 42 补强：从云端报表明细中提取关键指标摘要，避免列表只有标题与时间
function cloudReportSummary(report: { report_type: string; payload: Record<string, unknown> }): string {
  // 防御空载荷
  const payload = report.payload || {}
  // 质量汇总报表展示覆盖率、平均分与告警数
  if (report.report_type === 'quality_summary') {
    // 读取覆盖率
    const coverage = Number(payload.coverageRate ?? 0)
    // 读取平均分
    const average = Number(payload.averageScore ?? 0)
    // 读取告警数量
    const alerts = Array.isArray(payload.alerts) ? payload.alerts.length : Number(payload.alertCount ?? 0)
    // 拼接中文摘要
    return `已评估 ${Number(payload.evaluatedRuns ?? 0)}/${Number(payload.totalRuns ?? 0)} · 覆盖率 ${Math.round(coverage * 100)}% · 平均 ${average} 分 · 告警 ${alerts} 条`
  }
  // LLM 评审报表展示通过率、平均分与人工一致率
  if (report.report_type === 'judge_run') {
    // 读取汇总数据
    const summary = (payload.summary && typeof payload.summary === 'object' ? payload.summary : payload) as Record<string, unknown>
    // 通过率
    const passRate = Number(summary.passRate ?? 0)
    // 平均分
    const averageScore = Number(summary.averageScore ?? 0)
    // 人工一致率
    const agreementRate = Number(summary.agreementRate ?? 0)
    // 拼接中文摘要
    return `通过率 ${Math.round(passRate * 100)}% · 平均 ${averageScore} 分 · 人工一致率 ${Math.round(agreementRate * 100)}%`
  }
  // 未知类型不编造指标
  return '已同步云端快照'
}

// 阶段 42：同步当前质量报表到云端
async function syncCloudReports(): Promise<void> {
  // 进入同步态并清空提示
  cloudSyncing.value = true
  cloudMessage.value = ''
  try {
    // 调主进程同步
    const result = await window.api.eval.cloudSync(rangeDays.value)
    // 成功提示并刷新列表
    if (result?.ok) {
      cloudMessage.value = `已同步 ${result.synced ?? 0} 条报表到云端`
      await loadCloudReports()
    } else {
      cloudMessage.value = result?.message || '同步失败'
    }
  } catch (error) {
    cloudMessage.value = error instanceof Error ? error.message : '同步失败'
  } finally {
    cloudSyncing.value = false
  }
}

// 阶段 42：按范围拉取云端报表列表
async function loadCloudReports(): Promise<void> {
  // 进入加载态并清空提示
  cloudLoading.value = true
  cloudMessage.value = ''
  try {
    // 调主进程按范围拉取
    const result = await window.api.eval.cloudReports({ scope: cloudScope.value, limit: 200 })
    // 成功保存列表
    if (result?.ok) cloudReports.value = result.reports ?? []
    else cloudMessage.value = result?.message || '读取云端报表失败'
  } catch (error) {
    cloudMessage.value = error instanceof Error ? error.message : '读取云端报表失败'
  } finally {
    cloudLoading.value = false
  }
}

// 阶段 18B：加载当前账号最近的调用追踪列表
async function loadTraces(): Promise<void> {
  // 进入加载态并清空提示
  traceLoading.value = true
  traceMessage.value = ''
  try {
    // 调主进程按当前账号查询
    const result = await window.api.eval.traces({ limit: 30 })
    // 成功保存列表
    if (result?.ok) {
      traceList.value = result.traces ?? []
      // 若当前选中的记录仍在列表里则保留选择，否则默认选第一条
      if (selectedTraceId.value && !traceList.value.some((item) => item.traceId === selectedTraceId.value)) {
        selectedTraceId.value = ''
        selectedTrace.value = null
      }
      if (!selectedTraceId.value && traceList.value.length > 0) {
        await selectTrace(traceList.value[0].traceId)
      }
    } else {
      // 失败展示原因
      traceMessage.value = result?.message || '读取调用追踪失败'
    }
  } catch (error) {
    // 异常展示原因
    traceMessage.value = error instanceof Error ? error.message : '读取调用追踪失败'
  } finally {
    // 结束加载态
    traceLoading.value = false
  }
}

// 阶段 18B：选择并加载单条追踪详情
async function selectTrace(traceId: string): Promise<void> {
  // 记录选中的 ID
  selectedTraceId.value = traceId
  // 清空旧详情，避免短暂显示错位
  selectedTrace.value = null
  // 清空提示
  traceMessage.value = ''
  try {
    // 调主进程读取详情
    const result = await window.api.eval.trace(traceId)
    // 成功保存详情
    if (result?.ok && result.trace) selectedTrace.value = result.trace
    // 失败展示原因
    else traceMessage.value = result?.message || '读取调用追踪详情失败'
  } catch (error) {
    // 异常展示原因
    traceMessage.value = error instanceof Error ? error.message : '读取调用追踪详情失败'
  }
}

// 阶段 18B：导出当前追踪为 OTLP 兼容 JSON
async function exportSelectedTrace(): Promise<void> {
  // 没有选中记录直接跳过
  if (!selectedTrace.value) return
  // 进入导出态
  traceExporting.value = true
  // 清空提示
  traceMessage.value = ''
  try {
    // 调主进程保存文件
    const result = await window.api.eval.exportTrace(selectedTrace.value.traceId)
    // 成功且未取消展示导出路径
    if (result?.ok && !result.cancelled && result.path) traceMessage.value = `已导出：${result.path}`
    // 失败展示原因
    else if (!result?.ok) traceMessage.value = result?.message || '导出调用追踪失败'
  } catch (error) {
    // 异常展示原因
    traceMessage.value = error instanceof Error ? error.message : '导出调用追踪失败'
  } finally {
    // 结束导出态
    traceExporting.value = false
  }
}

// 阶段 18B：Trace 状态中文文案
function traceStatusLabel(status: string): string {
  // 完成
  if (status === 'completed') return '完成'
  // 出错
  if (status === 'error') return '出错'
  // 中止
  if (status === 'aborted') return '中止'
  // 运行中
  return '运行中'
}

// 阶段 18B：Span 类型中文文案
function spanKindLabel(kind: string): string {
  // 映射表
  const labels: Record<string, string> = {
    agent: '运行',
    model: '模型',
    tool: '工具',
    permission: '权限',
    compaction: '压缩',
    reasoning: '思考'
  }
  // 未知类型原样返回
  return labels[kind] ?? kind
}

// 阶段 18B：根据父 span 链计算缩进层级（最多缩进 6 层）
function spanDepth(span: AgentTraceSpanView): number {
  // 没有明细直接 0
  if (!selectedTrace.value) return 0
  // 建立 id → span 映射
  const map = new Map(selectedTrace.value.spans.map((item) => [item.id, item]))
  // 当前父 ID
  let parentId = span.parentSpanId
  // 层级计数
  let depth = 0
  // 沿父链向上找，直到根或超过上限
  while (parentId && depth < 6) {
    // 父节点不存在时停止
    const parent = map.get(parentId)
    if (!parent) break
    depth += 1
    parentId = parent.parentSpanId
  }
  // 返回层级
  return depth
}

// 阶段 18B：计算 Span 在瀑布图时间轴上的起始百分比
function spanOffsetPercent(span: AgentTraceSpanView): number {
  // 缺少 trace 或总耗时为 0
  if (!selectedTrace.value || selectedTrace.value.durationMs <= 0) return 0
  // trace 起始时间
  const start = Date.parse(selectedTrace.value.startedAt)
  // span 起始时间
  const spanStart = Date.parse(span.startedAt)
  // 非法时间返回 0
  if (!Number.isFinite(start) || !Number.isFinite(spanStart)) return 0
  // 计算百分比并限制在 0~100
  return Math.max(0, Math.min(100, ((spanStart - start) / selectedTrace.value.durationMs) * 100))
}

// 阶段 18B：计算 Span 在瀑布图时间轴上的宽度百分比（最小 0.6% 保证可见）
function spanWidthPercent(span: AgentTraceSpanView): number {
  // 缺少 trace 或总耗时为 0
  if (!selectedTrace.value || selectedTrace.value.durationMs <= 0) return 0.6
  // 按耗时占比计算
  const ratio = (span.durationMs / selectedTrace.value.durationMs) * 100
  // 最小宽度兜底并限制不超过剩余空间
  return Math.max(0.6, Math.min(100 - spanOffsetPercent(span), ratio))
}

// 挂载后自动加载
onMounted(() => {
  // 拉取默认 30 天指标（此时 emit 仅用于类型占位，避免未使用告警）
  void emit
  // 并行加载生产指标与最近回归报告
  void refreshAll()
})
</script>

<style scoped>
.ev-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.42);
}

.ev-modal {
  width: min(980px, 100%);
  height: min(82vh, 780px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel-bg);
  box-shadow: 0 18px 50px rgba(15, 23, 42, 0.22);
  overflow: hidden;
}

.ev-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
}

.ev-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.ev-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ev-select,
.ev-btn,
.ev-close {
  height: 30px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-bg);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
}

.ev-select {
  padding: 0 8px;
}

.ev-btn {
  padding: 0 12px;
}

.ev-close {
  width: 30px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.ev-message {
  margin: 12px 18px 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.08);
  color: #b91c1c;
  font-size: 12px;
}

.ev-empty {
  padding: 48px 24px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 13px;
}

.ev-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 18px 22px;
}

/* 阶段 15B：固定回归集独立区域，与生产遥测指标分开 */
.ev-regression {
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
  margin-bottom: 16px;
}

.ev-regression-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ev-regression-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ev-regression-title h4 {
  margin: 0;
  font-size: 13px;
  color: var(--text);
}

.ev-regression-tag {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--border);
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-regression-run {
  flex-shrink: 0;
}

.ev-regression-run:disabled {
  opacity: 0.6;
  cursor: default;
}

.ev-regression-message {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.08);
  color: #b91c1c;
  font-size: 12px;
}

.ev-regression-empty {
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-secondary);
}

.ev-regression-summary {
  display: flex;
  gap: 14px;
  align-items: center;
  margin-top: 12px;
}

.ev-regression-score {
  flex-shrink: 0;
  width: 72px;
  height: 72px;
  border-radius: 50%;
  border: 5px solid var(--border-strong);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}

.ev-regression-score strong {
  font-size: 21px;
  line-height: 1;
  color: var(--text);
}

.ev-regression-score span {
  margin-top: 3px;
  font-size: 10px;
  color: var(--text-secondary);
}

.ev-regression-score.pass {
  border-color: #16a34a;
}

.ev-regression-score.warn {
  border-color: #d97706;
}

.ev-regression-meta {
  flex: 1;
  min-width: 0;
}

.ev-regression-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ev-regression-delta {
  font-size: 12px;
  font-weight: 600;
}

.ev-regression-delta.up {
  color: #15803d;
}

.ev-regression-delta.down {
  color: #b91c1c;
}

.ev-regression-desc {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.ev-regression-items {
  display: grid;
  gap: 6px;
  margin-top: 12px;
}

.ev-regression-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.ev-regression-item .ev-check-dot {
  margin-top: 5px;
  background: #16a34a;
  flex-shrink: 0;
}

.ev-regression-item.failed {
  border-color: rgba(220, 38, 38, 0.35);
  background: rgba(220, 38, 38, 0.04);
}

.ev-regression-item.failed .ev-check-dot {
  background: #dc2626;
}

.ev-regression-item-main {
  flex: 1;
  min-width: 0;
}

.ev-regression-item-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
}

.ev-regression-category {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--border);
  font-size: 10px;
  color: var(--text-secondary);
}

.ev-regression-item-time {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-regression-item p {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.ev-hero {
  display: flex;
  gap: 18px;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
}

.ev-score-ring {
  flex-shrink: 0;
  width: 92px;
  height: 92px;
  border-radius: 50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border: 6px solid var(--border-strong);
  color: var(--text);
}

.ev-score-ring strong {
  font-size: 26px;
  line-height: 1;
}

.ev-score-ring span {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-score-ring.grade-a {
  border-color: #16a34a;
}

.ev-score-ring.grade-b {
  border-color: #2563eb;
}

.ev-score-ring.grade-c {
  border-color: #d97706;
}

.ev-score-ring.grade-d {
  border-color: #dc2626;
}

.ev-hero-main {
  flex: 1;
  min-width: 0;
}

.ev-hero-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ev-badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.ev-badge.pass {
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}

.ev-badge.warn {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}

.ev-grade,
.ev-sample {
  font-size: 12px;
  color: var(--text-secondary);
}

.ev-hero-desc {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.ev-notes {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.6;
  color: #b45309;
}

.ev-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
  margin-top: 12px;
}

.ev-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel-bg);
}

.ev-stat-label {
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-stat strong {
  font-size: 20px;
  color: var(--text);
}

.ev-stat-sub {
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-section {
  margin-top: 18px;
}

.ev-section h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--text);
}

.ev-dims {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

/* 阶段 15：耗时构成四格展示 */
.ev-timings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px;
}

.ev-timing-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  font-size: 12px;
  color: var(--text-secondary);
}

.ev-timing-item strong {
  font-size: 15px;
  color: var(--text);
}

.ev-dim {
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
}

.ev-dim.inactive {
  opacity: 0.6;
}

.ev-dim-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text);
}

.ev-bar {
  height: 6px;
  margin: 8px 0 6px;
  border-radius: 999px;
  background: var(--border);
  overflow: hidden;
}

.ev-bar span {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #2563eb);
}

.ev-dim p {
  margin: 0;
  font-size: 11px;
  color: var(--text-secondary);
}

.ev-checks {
  display: grid;
  gap: 6px;
}

.ev-check {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
}

.ev-check-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #dc2626;
}

.ev-check.passed .ev-check-dot {
  background: #16a34a;
}

.ev-check-label {
  flex: 1;
  color: var(--text);
}

.ev-check-value {
  color: var(--text-secondary);
}

.ev-trend {
  height: 96px;
  display: flex;
  align-items: flex-end;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
}

.ev-trend-col {
  flex: 1;
  height: 100%;
  display: flex;
  align-items: flex-end;
  min-width: 4px;
}

.ev-trend-bar {
  width: 100%;
  border-radius: 3px 3px 0 0;
  background: #94a3b8;
}

.ev-trend-bar.ok {
  background: #16a34a;
}

.ev-trend-bar.err {
  background: #dc2626;
}

.ev-trend-hint {
  margin: 6px 0 0;
  font-size: 11px;
  color: var(--text-secondary);
}

/* 阶段 18B：页签与调用追踪查看器 */
.ev-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
}

.ev-tab {
  padding: 5px 12px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.ev-tab.active {
  background: var(--text);
  color: var(--panel-bg);
  font-weight: 600;
}

.tr-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 14px 18px 18px;
  gap: 10px;
}

.tr-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.tr-tip {
  font-size: 12px;
  color: var(--text-secondary);
}

.tr-layout {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 12px;
}

.tr-list {
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 4px;
}

.tr-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: var(--text);
}

.tr-item:hover {
  border-color: var(--border-strong);
}

.tr-item.active {
  border-color: #6366f1;
  box-shadow: 0 0 0 1px rgba(99, 102, 241, 0.25);
}

.tr-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.tr-item-time,
.tr-item-meta,
.tr-item-model {
  font-size: 11px;
  color: var(--text-secondary);
}

.tr-item-meta {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.tr-item-model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tr-err-count {
  color: #dc2626;
}

.tr-status {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(100, 116, 139, 0.14);
  color: var(--text-secondary);
}

.tr-status.completed {
  background: rgba(22, 163, 74, 0.14);
  color: #16a34a;
}

.tr-status.error {
  background: rgba(220, 38, 38, 0.14);
  color: #dc2626;
}

.tr-status.aborted {
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
}

.tr-detail {
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
}

.tr-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.tr-detail-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.tr-detail-time {
  font-size: 11px;
  color: var(--text-secondary);
}

.tr-detail-sub {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

.tr-waterfall {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--border);
}

.tr-span {
  padding: 7px 0 8px;
  border-bottom: 1px solid var(--border);
}

.tr-span-info {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  margin-bottom: 5px;
}

.tr-span-kind {
  flex: none;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 10px;
  background: rgba(100, 116, 139, 0.14);
  color: var(--text-secondary);
}

.tr-span.model .tr-span-kind {
  background: rgba(99, 102, 241, 0.14);
  color: #6366f1;
}

.tr-span.tool .tr-span-kind {
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}

.tr-span.permission .tr-span-kind {
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
}

.tr-span.compaction .tr-span-kind {
  background: rgba(168, 85, 247, 0.14);
  color: #9333ea;
}

.tr-span-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tr-span-dur {
  flex: none;
  font-size: 11px;
  color: var(--text-secondary);
}

.tr-span-track {
  position: relative;
  height: 8px;
  margin-left: 6px;
  border-radius: 4px;
  background: rgba(148, 163, 184, 0.16);
  overflow: hidden;
}

.tr-span-bar {
  position: absolute;
  top: 0;
  height: 100%;
  border-radius: 4px;
  background: #64748b;
}

.tr-span.status-error .tr-span-bar {
  background: #dc2626;
}

.tr-span.model .tr-span-bar {
  background: #6366f1;
}

.tr-span.tool .tr-span-bar {
  background: #0ea5e9;
}

.tr-span.permission .tr-span-bar {
  background: #f59e0b;
}

.tr-span.compaction .tr-span-bar {
  background: #a855f7;
}

.tr-span-error {
  margin: 4px 0 0 6px;
  font-size: 11px;
  color: #dc2626;
  word-break: break-word;
}

/* 阶段 40：线上质量诊断页签 */
.q-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 18px 18px;
}

.q-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.q-cards {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.q-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface, transparent);
}

.q-card-label {
  font-size: 11px;
  color: var(--text-secondary);
}

.q-card strong {
  font-size: 18px;
  font-weight: 650;
  color: var(--text);
}

.q-card-sub {
  font-size: 11px;
  color: var(--text-secondary);
}

.q-section {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
}

.q-section h4 {
  margin: 0 0 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}

.q-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.q-empty {
  padding: 16px 8px;
}

.q-label-list,
.q-tool-list,
.q-reason-list,
.q-issue-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.q-label-row {
  display: grid;
  grid-template-columns: 150px 1fr 110px;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.q-label-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text);
}

.q-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}

.q-dot.warning,
.q-tag.warning {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.q-dot.poor,
.q-tag.poor {
  background: rgba(239, 68, 68, 0.14);
  color: #b91c1c;
}

.q-dot.warning {
  background: #f59e0b;
}

.q-dot.poor {
  background: #ef4444;
}

.q-bar-track {
  height: 7px;
  border-radius: 999px;
  background: var(--border);
  overflow: hidden;
}

.q-bar-fill {
  height: 100%;
  border-radius: 999px;
}

.q-bar-fill.warning {
  background: #f59e0b;
}

.q-bar-fill.poor {
  background: #ef4444;
}

.q-label-count {
  text-align: right;
  color: var(--text-secondary);
}

.q-tool-row,
.q-reason-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--text);
}

.q-tool-row code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--border);
}

.q-tool-row span,
.q-reason-row span {
  color: var(--text-secondary);
}

.q-issue-row {
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.q-issue-top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.q-status {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.q-status.warning {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.q-status.poor {
  background: rgba(239, 68, 68, 0.14);
  color: #b91c1c;
}

.q-issue-time {
  margin-left: auto;
  color: var(--text-secondary);
}

.q-issue-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.q-tag {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
}

.q-issue-meta {
  font-size: 11px;
  color: var(--text-secondary);
}

/* 阶段 42：页签告警红点 */
.ev-tab-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 4px;
  border-radius: 50%;
  background: #dc2626;
  vertical-align: middle;
}

/* 阶段 42：质量阈值告警横幅 */
.q-alerts {
  display: grid;
  gap: 6px;
  margin-bottom: 12px;
}

.q-alert {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid rgba(217, 119, 6, 0.35);
  background: rgba(217, 119, 6, 0.08);
  color: #92400e;
}

.q-alert.critical {
  border-color: rgba(220, 38, 38, 0.4);
  background: rgba(220, 38, 38, 0.08);
  color: #991b1b;
}

.q-alert-ok {
  margin-bottom: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid rgba(22, 163, 74, 0.3);
  background: rgba(22, 163, 74, 0.07);
  color: #166534;
}

/* 阶段 42：问题运行沉淀与离线 Dataset 列表 */
.q-issue-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.q-promote-btn {
  padding: 3px 8px;
  font-size: 11px;
}

.q-promote-msg {
  font-size: 11px;
  color: var(--text-secondary);
}

.q-dataset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.q-dataset-list {
  display: grid;
  gap: 6px;
  margin-top: 8px;
}

.q-dataset-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.q-dataset-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}

.q-dataset-main p {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.5;
}

.q-dataset-meta {
  font-size: 11px;
  color: var(--text-secondary);
}

/* 阶段 42：LLM 评审与云端报表 */
.j-card {
  display: grid;
  gap: 8px;
}

.j-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.j-status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.j-status {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.j-status.on {
  color: #166534;
  background: rgba(22, 163, 74, 0.12);
}

.j-status.off {
  color: #92400e;
  background: rgba(217, 119, 6, 0.12);
}

.j-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.j-confirm {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.j-model {
  font-size: 13px;
  word-break: break-all;
}

.j-result-list,
.j-history-list {
  display: grid;
  gap: 6px;
  margin-top: 8px;
}

.j-result-row,
.j-history-row {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
}

.j-result-top,
.j-cloud-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.j-result-row p {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.5;
}

.j-error {
  color: #b91c1c;
}

/* 阶段 42 补强：质量样本不足提示与 LLM 评审面板重做 */
.q-alert-info {
  margin-bottom: 12px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.55;
  border: 1px solid rgba(37, 99, 235, 0.28);
  background: rgba(37, 99, 235, 0.07);
  color: #1d4ed8;
}

.j-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.j-card-head h4 {
  margin: 0 0 4px;
}

.j-rubric-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.j-rubric-chip {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-secondary, rgba(127, 127, 127, 0.06));
  font-size: 11px;
  color: var(--text-secondary);
}

.j-config-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 10px;
  align-items: end;
}

.j-field {
  display: grid;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.j-field .ev-select {
  width: 100%;
  height: 32px;
}

.j-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-secondary, transparent);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
  justify-content: flex-start;
}

.j-switch:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.j-switch-track {
  position: relative;
  width: 30px;
  height: 17px;
  flex-shrink: 0;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.35);
  transition: background 0.16s ease;
}

.j-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 0.16s ease;
}

.j-switch.on .j-switch-track {
  background: #16a34a;
}

.j-switch.on .j-switch-thumb {
  transform: translateX(13px);
}

.j-hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-secondary);
}

.j-hint-warn {
  color: #b45309;
}

.j-confirm-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-secondary, rgba(127, 127, 127, 0.04));
}

.j-confirm-box.ready {
  border-color: rgba(22, 163, 74, 0.35);
  background: rgba(22, 163, 74, 0.05);
}

.j-confirm input {
  margin: 0;
  accent-color: #16a34a;
}

.j-confirm-box .j-actions {
  margin-left: auto;
}

.ev-btn-primary {
  border-color: #2563eb;
  background: #2563eb;
  color: #fff;
}

.ev-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
}

.ev-btn-primary:disabled {
  opacity: 0.45;
}

.j-criteria-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.j-criterion {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.1);
  font-size: 11px;
  color: var(--text-secondary);
}

.j-cloud-summary {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
}

@media (max-width: 720px) {
  .j-config-grid {
    grid-template-columns: 1fr;
  }

  .j-card-head {
    flex-direction: column;
  }
}
</style>