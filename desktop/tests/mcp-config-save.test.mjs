/**
 * 阶段 21T 热修回归测试：MCP 配置新增/更新落库（node:test + node:sqlite，不启动 Electron、不调用网络）。
 * 复现并防回归：此前新增 MCP 的 INSERT 列数与值数不一致，导致在线导入/手动新增全部报
 * "21 values for 20 columns"，用户导入高德地图 streamable-http MCP 失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
// 测试编译产物目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 数据库 schema 与补列定义
const { SCHEMA_SQL, COLUMN_PATCHES } = require(`${buildRoot}/main/local-db/schema.js`)
// MCP 配置仓储：新增、查询、启停
const { saveMcpConfig, getMcpConfig, listMcpConfigs, toggleMcpConfig } = require(`${buildRoot}/main/local-db/repositories/mcp.js`)

/** 建一个临时租户库并应用完整 schema 与补列。 */
function makeDb() {
  // 临时目录
  const dir = mkdtempSync(join(tmpdir(), 'mcp-save-'))
  // 打开 SQLite 文件
  const db = new DatabaseSync(join(dir, 'app.db'))
  // 建基础表
  db.exec(SCHEMA_SQL)
  // 逐表补齐历史列，模拟真实老库升级后的结构
  for (const [table, patches] of Object.entries(COLUMN_PATCHES)) {
    // 当前已有列
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
    // 列名集合
    const names = new Set(columns.map((c) => c.name))
    // 缺列就补
    for (const patch of patches) {
      // 不存在才执行 ALTER
      if (!names.has(patch.column)) db.exec(patch.ddl)
    }
  }
  // 返回数据库与清理函数
  return {
    db,
    // 测试结束清理临时目录
    cleanup: () => {
      // 关闭连接
      db.close()
      // 删除临时目录
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// 测试作用域
const scope = { tenantId: 'tenant-mcp-save', userId: 'user-mcp-save' }

test('MCP 新增：远程 streamable-http 配置可正常落库（修复 21 values for 20 columns）', () => {
  // 临时库
  const { db, cleanup } = makeDb()
  try {
    // 模拟用户从高德 MCP 配置粘贴的输入：远程地址、无请求头
    const saved = saveMcpConfig(db, scope, {
      name: 'amap-maps-streamableHTTP',
      transport: 'streamable-http',
      command: '',
      args: [],
      url: 'https://mcp.amap.com/mcp?key=demo-key',
      enabled: false,
      trustLevel: 'community',
      source: 'url-import',
      version: ''
    })
    // 必须生成主键
    assert.ok(saved.id)
    // 名称保留
    assert.equal(saved.name, 'amap-maps-streamableHTTP')
    // 传输协议为 streamable-http
    assert.equal(saved.transport, 'streamable-http')
    // 远程地址完整保留（含 query 参数）
    assert.equal(saved.url, 'https://mcp.amap.com/mcp?key=demo-key')
    // 社区来源必须默认不启用
    assert.equal(saved.enabled, false)
    // 信任等级为社区
    assert.equal(saved.trustLevel, 'community')
    // 来源标记保留
    assert.equal(saved.source, 'url-import')
    // 没有请求头
    assert.deepEqual(saved.headers, {})
    // 直接查库确认 headers_json 保持旧列默认 '{}'，密文列单独存储
    const row = db.prepare('SELECT headers_json, headers_encrypted, oauth_json FROM mcp_configs WHERE id = ?').get(saved.id)
    // 旧列默认空对象
    assert.equal(row.headers_json, '{}')
    // 无请求头时密文为空串
    assert.equal(row.headers_encrypted, '')
    // OAuth 默认空对象
    assert.equal(row.oauth_json, '{}')
    // 列表能查回该配置
    assert.equal(listMcpConfigs(db, scope).length, 1)
  } finally {
    // 清理临时库
    cleanup()
  }
})

test('MCP 更新与启停：已有配置可编辑并启用', () => {
  // 临时库
  const { db, cleanup } = makeDb()
  try {
    // 先新增一条
    const created = saveMcpConfig(db, scope, {
      name: 'amap-maps-streamableHTTP',
      transport: 'streamable-http',
      command: '',
      args: [],
      url: 'https://mcp.amap.com/mcp?key=old',
      enabled: false,
      trustLevel: 'community',
      source: 'url-import',
      version: ''
    })
    // 编辑同一条配置：改地址与版本
    const updated = saveMcpConfig(db, scope, {
      id: created.id,
      name: 'amap-maps-streamableHTTP',
      transport: 'streamable-http',
      command: '',
      args: [],
      url: 'https://mcp.amap.com/mcp?key=new',
      enabled: false,
      trustLevel: 'community',
      source: 'url-import',
      version: '1.2.0'
    })
    // 主键不变
    assert.equal(updated.id, created.id)
    // 新地址生效
    assert.equal(updated.url, 'https://mcp.amap.com/mcp?key=new')
    // 新版本生效
    assert.equal(updated.version, '1.2.0')
    // 仍只有一条，没有重复插入
    assert.equal(listMcpConfigs(db, scope).length, 1)
    // 手动开启社区来源配置
    assert.equal(toggleMcpConfig(db, { ...scope, id: created.id }, true), true)
    // 回读确认已启用
    assert.equal(getMcpConfig(db, { ...scope, id: created.id })?.enabled, true)
  } finally {
    // 清理临时库
    cleanup()
  }
})

test('MCP 新增：同名冲突时给出可读错误且不写入脏数据', () => {
  // 临时库
  const { db, cleanup } = makeDb()
  try {
    // 第一条正常保存
    saveMcpConfig(db, scope, {
      name: 'amap-maps-streamableHTTP',
      transport: 'streamable-http',
      command: '',
      args: [],
      url: 'https://mcp.amap.com/mcp?key=one',
      enabled: false,
      trustLevel: 'community',
      source: 'url-import',
      version: ''
    })
    // 第二条同名必须抛错
    assert.throws(
      () =>
        saveMcpConfig(db, scope, {
          name: 'amap-maps-streamableHTTP',
          transport: 'streamable-http',
          command: '',
          args: [],
          url: 'https://mcp.amap.com/mcp?key=two',
          enabled: false,
          trustLevel: 'community',
          source: 'url-import',
          version: ''
        }),
      /已存在同名 MCP/
    )
    // 仍只有一条
    assert.equal(listMcpConfigs(db, scope).length, 1)
  } finally {
    // 清理临时库
    cleanup()
  }
})