/**
 * 阶段 21T 平台额度展示离线测试（node:test，不调用任何模型与云端接口）。
 * 覆盖：Token 缩写、各额度状态文案（加载/不可用/可用/用尽）、云端模型归属判断、失败不伪造数字。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载共享额度展示工具
const require = createRequire(import.meta.url)
// 测试编译产物目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 加载额度格式化与文案构造纯函数
const {
  formatQuotaTokens,
  formatQuotaExact,
  isPlatformQuotaModel,
  buildPlatformQuotaDisplay
} = require(`${buildRoot}/shared/quota-format.js`)

// 1. Token 数量缩写：覆盖个位、千级、小数、百万级、负数与非法输入
test('Token 数量缩写：K/M 边界与非法输入', () => {
  // 空值不能伪造为 0
  assert.equal(formatQuotaTokens(undefined), '—')
  // NaN 也不能显示假数字
  assert.equal(formatQuotaTokens(Number.NaN), '—')
  // 小数值保留整数
  assert.equal(formatQuotaTokens(980), '980')
  // 一千开始用 K
  assert.equal(formatQuotaTokens(1000), '1K')
  // 默认 10 万试用额度展示为 100K
  assert.equal(formatQuotaTokens(100000), '100K')
  // 剩余 98200 去掉多余小数 0
  assert.equal(formatQuotaTokens(98200), '98.2K')
  // 四舍五入到 1M 边界不再出现 1000K
  assert.equal(formatQuotaTokens(999500), '1M')
  // 百万级展示 M
  assert.equal(formatQuotaTokens(1500000), '1.5M')
  // 负数（超额）保留负号
  assert.equal(formatQuotaTokens(-1200), '-1.2K')
})

// 2. 精确数字：给悬停明細使用，带千分位
test('Token 精确数字格式化', () => {
  // 十万展示千分位
  assert.equal(formatQuotaExact(100000), '100,000')
  // 空值显示短横线
  assert.equal(formatQuotaExact(null), '—')
})

// 3. 云端模型归属：目录模型和 cloud-gateway 才走平台账本
test('平台额度模型判断：仅云端目录/网关模型命中，本地与自定义不命中', () => {
  // 官方目录模型走平台额度
  assert.equal(isPlatformQuotaModel({ catalogScope: 'platform', provider: 'cloud-gateway' }), true)
  // 租户私有渠道目录模型也走平台额度
  assert.equal(isPlatformQuotaModel({ catalogScope: 'tenant', provider: 'openai-compatible' }), true)
  // 手动 cloud-gateway 配置也判定为平台额度
  assert.equal(isPlatformQuotaModel({ provider: 'cloud-gateway' }), true)
  // 本地模型走用户自己的服务，不算平台额度
  assert.equal(isPlatformQuotaModel({ provider: 'openai-compatible', catalogScope: undefined }), false)
  // 空模型不命中
  assert.equal(isPlatformQuotaModel(null), false)
})

// 4. 加载中状态：给加载提示，不提前显示 0
test('平台额度展示：首次加载中不伪造数字', () => {
  // 加载状态展示
  const display = buildPlatformQuotaDisplay(null, true)
  // 状态为 loading
  assert.equal(display.status, 'loading')
  // 选择器显示加载文案（阶段 27 修复：明确是云端额度）
  assert.equal(display.pickerText, '云端额度查询中…')
  // 侧栏也显示查询中
  assert.equal(display.sidebarText, '平台额度 查询中…')
  // 不可标记为已用尽
  assert.equal(display.exhausted, false)
  // 不可标记为可用余额
  assert.equal(display.available, false)
})

// 5. 未查询/查询失败：明确降级，不能显示假余额
test('平台额度展示：未查询与查询失败降级为不可用', () => {
  // 未发起查询
  const idle = buildPlatformQuotaDisplay(null, false)
  // 状态不可用
  assert.equal(idle.status, 'unavailable')
  // 侧栏显示短横线
  assert.equal(idle.sidebarText, '平台额度 —')
  // 查询失败带云端原因
  const failed = buildPlatformQuotaDisplay({ ok: false, message: '登录已失效' }, false)
  // 状态不可用
  assert.equal(failed.status, 'unavailable')
  // 选择器提示暂不可用（阶段 27 修复：明确是云端额度）
  assert.equal(failed.pickerText, '云端额度暂不可用')
  // 明细包含失败原因
  assert.match(failed.detail, /登录已失效/)
  // 不把失败当 0 或可用
  assert.equal(failed.available, false)
})

// 6. 正常余额：选择器显示剩余/总额，侧栏显示剩余，明细保留精确值
test('平台额度展示：正常余额展示剩余/发放/消耗且不混淆现金余额', () => {
  // 模拟 10 万额度已用 1800
  const display = buildPlatformQuotaDisplay({ ok: true, balance: 98200, granted: 100000, consumed: 1800 })
  // 状态可用
  assert.equal(display.status, 'available')
  // 选择器显示剩余与总量（阶段 27 修复：冠以“云端额度”以区别于本地单轮运行保护）
  assert.equal(display.pickerText, '云端额度 剩余 98.2K / 100K')
  // 侧栏显示紧凑剩余量
  assert.equal(display.sidebarText, '平台额度 剩余 98.2K')
  // 明细说明是 Token 账本且按账号独立
  assert.match(display.detail, /平台试用 Token 账本（当前账号独立）/)
  // 明细包含精确剩余
  assert.match(display.detail, /98,200/)
  // 明细包含累计发放
  assert.match(display.detail, /100,000/)
  // 明细包含已消耗
  assert.match(display.detail, /1,800/)
  // 明细明确仅云端模型扣减，本地/自有 Key 模型不扣
  assert.match(display.detail, /自有 API Key 模型不扣减平台额度/)
  // 可用状态不标记用尽
  assert.equal(display.exhausted, false)
})

// 7. 缺少 granted 时只显示剩余，不能拼出 undefined
test('平台额度展示：缺少发放总量时仅显示剩余', () => {
  // 只有余额字段
  const display = buildPlatformQuotaDisplay({ ok: true, balance: 5000 })
  // 选择器文案不包含 undefined
  assert.equal(display.pickerText, '云端额度 剩余 5K')
  // 侧栏显示剩余
  assert.equal(display.sidebarText, '平台额度 剩余 5K')
})

// 8. 余额为 0 或负数：明确提示已用尽并标红
test('平台额度展示：余额为零或负数标记已用尽', () => {
  // 余额为 0
  const zero = buildPlatformQuotaDisplay({ ok: true, balance: 0, granted: 100000, consumed: 100000 })
  // 状态已用尽
  assert.equal(zero.status, 'exhausted')
  // 选择器提示已用尽（阶段 27 修复：明确是云端额度）
  assert.equal(zero.pickerText, '云端额度已用尽')
  // 侧栏提示已用尽
  assert.equal(zero.sidebarText, '平台额度 已用尽')
  // 红点标记开启
  assert.equal(zero.exhausted, true)
  // 明细提示联系管理员调整额度
  assert.match(zero.detail, /请联系管理员调整试用额度/)
  // 余额透支为负也按已用尽处理
  const negative = buildPlatformQuotaDisplay({ ok: true, balance: -500, granted: 100000, consumed: 100500 })
  // 同样标记已用尽
  assert.equal(negative.exhausted, true)
})