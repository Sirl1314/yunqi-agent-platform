/**
 * 阶段 30 测试：桌面端自助更新共享纯逻辑（shared/updater.ts）。
 * 覆盖：云端地址归一、更新源推导、HTTPS 校验、偏好解析、更新说明归一、字节/进度格式化、错误翻译、初始状态。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块（tsc -p tests/tsconfig.agent-test.json 的产物）
const require = createRequire(import.meta.url)
// 编译产物根目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 加载全部待测纯函数
const {
  UPDATER_CONFIG,
  UPDATER_PREFS_DEFAULT,
  normalizeCloudBaseUrl,
  deriveUpdateFeedUrl,
  resolveUpdateFeedUrl,
  validateUpdateFeedUrl,
  parseUpdaterPrefs,
  normalizeReleaseNotes,
  formatBytes,
  clampPercent,
  describeUpdaterError,
  createInitialUpdaterState
} = require(`${buildRoot}/shared/updater.js`)

test('updater：云端地址归一化与非法回退', () => {
  // 末尾多个斜杠被去掉
  assert.equal(normalizeCloudBaseUrl(' https://api.example.com/api/v1/// '), 'https://api.example.com/api/v1')
  // 空值回退默认本地地址
  assert.equal(normalizeCloudBaseUrl(''), 'http://localhost:8000/api/v1')
  // 非 http/https 协议回退
  assert.equal(normalizeCloudBaseUrl('ftp://example.com'), 'http://localhost:8000/api/v1')
  // 非法字符串回退
  assert.equal(normalizeCloudBaseUrl('not a url'), 'http://localhost:8000/api/v1')
})

test('updater：更新源默认与云端同源推导，显式地址可覆盖', () => {
  // 从 http 云端地址推导
  assert.equal(deriveUpdateFeedUrl('http://localhost:8000/api/v1'), 'http://localhost:8000/updates/desktop/win')
  // 从 https 云端地址推导（端口保留）
  assert.equal(deriveUpdateFeedUrl('https://agent.example.com:8443/api/v1'), 'https://agent.example.com:8443/updates/desktop/win')
  // 云端地址非法时推导为空
  assert.equal(deriveUpdateFeedUrl('bad-url'), '')
  // 显式地址优先于推导结果
  assert.equal(resolveUpdateFeedUrl('https://agent.example.com/api/v1', 'https://cdn.example.com/win/'), 'https://cdn.example.com/win')
  // 显式地址为空时走同源推导
  assert.equal(resolveUpdateFeedUrl('https://agent.example.com/api/v1', '  '), 'https://agent.example.com/updates/desktop/win')
})

test('updater：更新源支持 HTTP/HTTPS，避免无域名 HTTP 部署无法检查更新', () => {
  // HTTPS 公网地址通过
  assert.deepEqual(validateUpdateFeedUrl('https://agent.example.com/updates/desktop/win/'), {
    ok: true,
    url: 'https://agent.example.com/updates/desktop/win'
  })
  // 公网 HTTP 地址默认放行（单机 IP + HTTP 内测部署）
  assert.deepEqual(validateUpdateFeedUrl('http://agent.example.com/updates/desktop/win'), {
    ok: true,
    url: 'http://agent.example.com/updates/desktop/win'
  })
  // 公网 IP HTTP 地址放行
  assert.equal(validateUpdateFeedUrl('http://203.0.113.10:8081/updates/desktop/win').ok, true)
  // 本地回环 HTTP 放行，便于本地联调
  assert.equal(validateUpdateFeedUrl('http://localhost:8000/updates/desktop/win').ok, true)
  // 127.x 回环放行
  assert.equal(validateUpdateFeedUrl('http://127.0.0.1:8000/updates/desktop/win').ok, true)
  // IPv6 回环放行
  assert.equal(validateUpdateFeedUrl('http://[::1]:8000/updates/desktop/win').ok, true)
  // 空地址拒绝
  assert.equal(validateUpdateFeedUrl('').ok, false)
  // 非 http 协议拒绝
  assert.equal(validateUpdateFeedUrl('ftp://agent.example.com/updates').ok, false)
})

test('updater：更新偏好解析缺省开启自动检查，损坏内容回退默认', () => {
  // 默认开启自动检查
  assert.equal(UPDATER_PREFS_DEFAULT.autoCheck, true)
  // 缺省文件回退默认值
  assert.deepEqual(parseUpdaterPrefs(null), { autoCheck: true })
  // 正常关闭状态被识别
  assert.deepEqual(parseUpdaterPrefs('{"autoCheck":false}'), { autoCheck: false })
  // 字段类型不对回退默认值
  assert.deepEqual(parseUpdaterPrefs('{"autoCheck":"no"}'), { autoCheck: true })
  // 损坏的 JSON 回退默认值
  assert.deepEqual(parseUpdaterPrefs('{broken'), { autoCheck: true })
})

test('updater：更新说明兼容字符串与按版本数组', () => {
  // 字符串去首尾空白
  assert.equal(normalizeReleaseNotes('  修复若干问题  '), '修复若干问题')
  // 数组多版本拼接
  assert.equal(
    normalizeReleaseNotes([
      { version: '0.2.0', note: '新增自动更新' },
      { version: '0.1.1', note: '修复 bug' }
    ]),
    '新增自动更新\n\n修复 bug'
  )
  // 空项与非字符串被忽略
  assert.equal(normalizeReleaseNotes([null, { note: '' }, { note: 123 }]), '')
  // 非法输入返回空串
  assert.equal(normalizeReleaseNotes(undefined), '')
})

test('updater：字节、进度格式化边界', () => {
  // 0 与非法值
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(undefined), '0 B')
  // 字节级
  assert.equal(formatBytes(512), '512 B')
  // KB 级（10KB 以内保留 1 位小数）
  assert.equal(formatBytes(2048), '2.0 KB')
  // MB 级
  assert.equal(formatBytes(15 * 1024 * 1024), '15.0 MB')
  // 百分比裁剪到 0-100 并四舍五入
  assert.equal(clampPercent(-5), 0)
  assert.equal(clampPercent(150), 100)
  assert.equal(clampPercent(33.6), 34)
  assert.equal(clampPercent(Number.NaN), 0)
})

test('updater：错误翻译为中文提示', () => {
  // 更新清单不存在
  assert.equal(describeUpdaterError({ code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }), '更新服务暂未发布新版本')
  // 404 同样按未发布处理
  assert.equal(describeUpdaterError({ message: 'HttpError: 404 Not Found' }), '更新服务暂未发布新版本')
  // 网络不可达
  assert.equal(describeUpdaterError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND agent.example.com' }), '无法连接更新服务，请检查网络或稍后重试')
  // 非 HTTPS 源被拒
  assert.equal(describeUpdaterError({ code: 'ERR_UPDATER_INSECURE_FEED' }), '更新源必须使用 HTTPS，请检查服务端配置')
  // 版本号非法
  assert.equal(describeUpdaterError({ code: 'ERR_UPDATER_INVALID_VERSION' }), '更新清单的版本号无效，请联系管理员')
  // 完整性校验失败
  assert.equal(describeUpdaterError({ message: 'sha512 checksum mismatch' }), '更新包校验未通过，已取消本次更新')
  // 自定义中文短提示原样保留
  assert.equal(describeUpdaterError(new Error('更新源必须使用 HTTPS，防止更新包在传输中被篡改')), '更新源必须使用 HTTPS，防止更新包在传输中被篡改')
  // 未知英文错误兜底为统一中文提示
  assert.equal(describeUpdaterError(new Error('Unexpected token < in JSON')), '检查更新失败，请稍后重试')
})

test('updater：初始状态按是否打包分流，配置常量完整', () => {
  // 开发模式标记 unsupported
  const devState = createInitialUpdaterState({
    currentVersion: '0.1.0',
    packaged: false,
    autoCheck: true,
    feedUrl: 'http://localhost:8000/updates/desktop/win'
  })
  // 阶段为不支持
  assert.equal(devState.phase, 'unsupported')
  // 打包版从 idle 开始
  const packagedState = createInitialUpdaterState({
    currentVersion: '0.2.0',
    packaged: true,
    autoCheck: false,
    feedUrl: 'https://agent.example.com/updates/desktop/win'
  })
  // 阶段为待检查
  assert.equal(packagedState.phase, 'idle')
  // 版本号原样带入
  assert.equal(packagedState.currentVersion, '0.2.0')
  // 自动检查开关原样带入
  assert.equal(packagedState.autoCheck, false)
  // 后台检查周期为 4 小时
  assert.equal(UPDATER_CONFIG.checkIntervalMs, 4 * 60 * 60 * 1000)
  // 更新源路径固定
  assert.equal(UPDATER_CONFIG.feedPath, '/updates/desktop/win')
})