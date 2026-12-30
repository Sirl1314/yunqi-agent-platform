/**
 * 产物存在性修复：聊天消息产物存在性校验单元测试。
 * 覆盖：存在文件保留、被删除文件隐藏、隐藏目录产物保留、越界路径拒绝、路径去重。
 * 仅操作临时目录，不访问网络、不调用模型、不落业务库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
// 测试构建目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 产物存在性校验纯函数
const { collectExistingArtifactPaths } = require(`${buildRoot}/main/artifact-files.js`)
// 与主进程/渲染层共用的单次查询路径上限
const { ARTIFACT_EXISTENCE_QUERY_LIMIT } = require(`${buildRoot}/shared/artifact-refs.js`)

test('collectExistingArtifactPaths 只返回仍然存在的普通文件', () => {
  // 创建独立临时工作区
  const root = mkdtempSync(join(tmpdir(), 'ac-artifact-exists-'))
  try {
    // 写入一个存在的报告文件
    writeFileSync(join(root, 'report.md'), '# 报告')
    // 写入一个稍后会被删除的临时文件
    writeFileSync(join(root, 'env.txt'), 'TEMP=1')
    // 首次查询：两个文件都返回
    assert.deepEqual(
      collectExistingArtifactPaths(root, ['report.md', 'env.txt']).sort(),
      ['env.txt', 'report.md']
    )
    // 模拟模型后续命令删除临时代码文件
    unlinkSync(join(root, 'env.txt'))
    // 再次查询：被删除的 env.txt 不再返回
    assert.deepEqual(collectExistingArtifactPaths(root, ['report.md', 'env.txt', 'report.md']), ['report.md'])
  } finally {
    // 清理临时工作区
    rmSync(root, { recursive: true, force: true })
  }
})

test('collectExistingArtifactPaths 保留隐藏目录产物并拒绝越界路径', () => {
  // 创建独立临时工作区与工作区外文件
  const base = mkdtempSync(join(tmpdir(), 'ac-artifact-scope-'))
  // 工作区根目录
  const root = join(base, 'workspace')
  try {
    // 创建隐藏目录并写入浏览器截图
    mkdirSync(join(root, '.browser', 'screenshots'), { recursive: true })
    // 写入隐藏目录内的截图文件
    writeFileSync(join(root, '.browser', 'screenshots', 'shot.png'), 'png')
    // 在工作区外写入敏感文件用于越界测试
    writeFileSync(join(base, 'secret.txt'), 'secret')
    // 传入正常隐藏产物、目录穿越路径与绝对路径
    const result = collectExistingArtifactPaths(root, [
      '.browser/screenshots/shot.png',
      '../secret.txt',
      join(base, 'secret.txt'),
      '.',
      ''
    ])
    // 只返回工作区内真实存在的隐藏目录产物
    assert.deepEqual(result, ['.browser/screenshots/shot.png'])
  } finally {
    // 清理临时目录
    rmSync(base, { recursive: true, force: true })
  }
})

test('collectExistingArtifactPaths 遵守单次查询数量上限', () => {
  // 创建独立临时工作区
  const root = mkdtempSync(join(tmpdir(), 'ac-artifact-limit-'))
  try {
    // 准备略多于上限的候选路径，全部为不存在的文件名
    const candidates = Array.from({ length: ARTIFACT_EXISTENCE_QUERY_LIMIT + 10 }, (_, index) => `missing-${index}.txt`)
    // 不抛错且返回空列表（验证上限切片不会因超长输入异常）
    assert.deepEqual(collectExistingArtifactPaths(root, candidates), [])
  } finally {
    // 清理临时目录
    rmSync(root, { recursive: true, force: true })
  }
})