/**
 * 阶段 17E 产物工作台离线测试（node:test，不调用任何模型）。
 * 覆盖：FileHistoryStore 快照读取（版本对比数据来源）与行级 diff 生成。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { FileHistoryStore, buildSimpleLineDiff } = require(`${buildRoot}/main/agent/file-history.js`)

// 1. 写入变更记录后可读取前后快照并按相对路径筛选
test('FileHistoryStore 可读取版本快照', () => {
  const base = mkdtempSync(join(tmpdir(), 'ac-history-'))
  try {
    const store = new FileHistoryStore(base, 'conv-1')
    const view = store.record({
      workspaceRoot: '/tmp/workspace',
      absPath: '/tmp/workspace/report.md',
      relativePath: 'report.md',
      operation: 'overwrite',
      beforeContent: '旧内容',
      afterContent: '新内容'
    })
    assert.ok(view)
    const snapshots = store.getSnapshots(view.id)
    assert.equal(snapshots?.beforeContent, '旧内容')
    assert.equal(snapshots?.afterContent, '新内容')
    assert.equal(store.list().filter((item) => item.path === 'report.md').length, 1)
    assert.equal(store.getSnapshots('../escape'), null)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// 2. diff 统计与新增/删除标记正确
test('buildSimpleLineDiff 生成版本差异', () => {
  const result = buildSimpleLineDiff('a\nb', 'a\nc\nd')
  assert.equal(result.addedLines, 2)
  assert.equal(result.removedLines, 1)
  assert.match(result.diff, /- b/)
  assert.match(result.diff, /\+ c/)
})