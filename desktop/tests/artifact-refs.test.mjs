/**
 * 阶段 19D 会话内产物引用提取单元测试：
 * - 文件类型分类 resolveMessageArtifactKind：图片 / 文本 / PDF / Office / 其他；
 * - 工具结果提取 extractArtifactRefs：file_write / file_edit / apply_patch /
 *   browser_screenshot / browser_save_image / image_view 与统一显式 artifacts 契约；
 * - 失败结果（ok=false）不视为产物、路径穿越与绝对路径被拒绝；
 * - mergeArtifactRefs 按相对路径去重。
 * 仅使用纯函数，不访问网络、不调用模型、不落库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 测试构建目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 产物提取纯函数
const { extractArtifactRefs, filterDisplayArtifacts, mergeArtifactRefs, resolveMessageArtifactKind } = require(
  `${buildRoot}/shared/artifact-refs.js`
)

test('resolveMessageArtifactKind 按扩展名分类', () => {
  // 图片
  assert.equal(resolveMessageArtifactKind('reports/a.png'), 'image')
  assert.equal(resolveMessageArtifactKind('img/shot.JPG'), 'image')
  // 文本与代码
  assert.equal(resolveMessageArtifactKind('reports/draft.md'), 'text')
  assert.equal(resolveMessageArtifactKind('src/main.ts'), 'text')
  assert.equal(resolveMessageArtifactKind('data/out.json'), 'text')
  // PDF 与 Office
  assert.equal(resolveMessageArtifactKind('docs/合同.pdf'), 'pdf')
  assert.equal(resolveMessageArtifactKind('docs/合同.docx'), 'office')
  // 其他二进制
  assert.equal(resolveMessageArtifactKind('assets/logo.zip'), 'other')
  assert.equal(resolveMessageArtifactKind('bin/tool.exe'), 'other')
})

test('file_write / file_edit 提取 data.path', () => {
  // 写入成功返回路径
  const write = extractArtifactRefs('file_write', { ok: true, data: { path: 'reports/a.md', bytes: 12 } })
  assert.equal(write.length, 1)
  assert.equal(write[0].relativePath, 'reports/a.md')
  assert.equal(write[0].kind, 'text')
  assert.equal(write[0].source, 'file_write')
  // 编辑成功返回路径
  const edit = extractArtifactRefs('file_edit', { ok: true, data: { path: 'src/a.ts', replaced: 1 } })
  assert.equal(edit.length, 1)
  assert.equal(edit[0].kind, 'text')
  assert.equal(edit[0].source, 'file_edit')
})

test('apply_patch 提取 files 数组并跳过 delete', () => {
  // 一次补丁新增 + 更新 + 删除
  const result = extractArtifactRefs('apply_patch', {
    ok: true,
    data: {
      fileCount: 3,
      files: [
        { path: 'src/new.ts', operation: 'create' },
        { path: 'src/old.md', operation: 'edit' },
        { path: 'src/gone.txt', operation: 'delete' }
      ]
    }
  })
  // 只保留 create/edit，跳过 delete
  assert.equal(result.length, 2)
  assert.deepEqual(result.map((r) => r.relativePath), ['src/new.ts', 'src/old.md'])
})

test('browser_screenshot / image_view 提取路径', () => {
  // 截图返回顶层 path
  const shot = extractArtifactRefs('browser_screenshot', { ok: true, path: '.browser/screenshots/s.png' })
  assert.equal(shot.length, 1)
  assert.equal(shot[0].kind, 'image')
  // image_view 返回 data.path
  const view = extractArtifactRefs('image_view', { ok: true, data: { path: 'uploads/photo.jpg' } })
  assert.equal(view.length, 1)
  assert.equal(view[0].kind, 'image')
  assert.equal(view[0].source, 'image_view')
})

test('browser_save_image 原图下载登记为图片产物（显式 artifacts 契约与旧 path 兼容）', () => {
  // 新契约：工具返回顶层 artifacts 数组，harness 自动登记为图片产物
  const saved = extractArtifactRefs('browser_save_image', {
    ok: true,
    path: 'images/武汉大学-樱花1.jpg',
    artifacts: ['images/武汉大学-樱花1.jpg'],
    hint: '原图已按服务端原始字节保存并作为图片产物自动展示'
  })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].relativePath, 'images/武汉大学-樱花1.jpg')
  assert.equal(saved[0].kind, 'image')
  assert.equal(saved[0].source, 'browser_save_image')
  // 旧结果没有 artifacts 时走顶层 path 兼容分支，同样能展示
  const legacy = extractArtifactRefs('browser_save_image', { ok: true, path: 'images/campus.jpg' })
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].kind, 'image')
  assert.equal(legacy[0].source, 'browser_save_image')
  // 失败与越界路径不登记
  assert.equal(extractArtifactRefs('browser_save_image', { ok: false, path: 'images/a.jpg', artifacts: ['images/a.jpg'] }).length, 0)
  assert.equal(extractArtifactRefs('browser_save_image', { ok: true, artifacts: ['../outside.jpg'] }).length, 0)
})

test('统一显式 artifacts 契约适用于任意新工具且支持对象项', () => {
  // 未在旧白名单里的新工具，只要返回 artifacts 就自动登记（顶层与 data 两种位置）
  const topLevel = extractArtifactRefs('image_download', { ok: true, artifacts: ['images/p1.png'] })
  assert.equal(topLevel.length, 1)
  assert.equal(topLevel[0].source, 'image_download')
  assert.equal(topLevel[0].kind, 'image')
  const inData = extractArtifactRefs('custom_export_tool', {
    ok: true,
    data: { artifacts: [{ path: 'charts/a.png' }, { relativePath: 'docs/report.pdf', source: 'custom_export_tool' }] }
  })
  assert.equal(inData.length, 2)
  assert.deepEqual(inData.map((r) => r.relativePath), ['charts/a.png', 'docs/report.pdf'])
  assert.equal(inData[1].kind, 'pdf')
})

test('失败结果与非法路径不产物', () => {
  // 失败结果
  assert.equal(extractArtifactRefs('file_write', { ok: false, error: '拒绝' }).length, 0)
  // 绝对路径被拒绝（产物必须落在工作区内）
  assert.equal(extractArtifactRefs('file_write', { ok: true, data: { path: 'C:/secret/a.md' } }).length, 0)
  // 路径穿越被拒绝
  assert.equal(extractArtifactRefs('file_write', { ok: true, data: { path: '../outside/a.md' } }).length, 0)
  // 空路径被拒绝
  assert.equal(extractArtifactRefs('file_write', { ok: true, data: { path: '' } }).length, 0)
  // 未识别的工具不产物
  assert.equal(extractArtifactRefs('bash_tool', { ok: true, stdout: 'x' }).length, 0)
})

test('mergeArtifactRefs 按相对路径去重', () => {
  // 两批产物存在重叠
  const merged = mergeArtifactRefs([
    [{ relativePath: 'a.md', name: 'a.md', kind: 'text', source: 'file_write' }],
    [
      { relativePath: 'a.md', name: 'a.md', kind: 'text', source: 'file_edit' },
      { relativePath: 'b.png', name: 'b.png', kind: 'image', source: 'browser_screenshot' }
    ]
  ])
  // 只保留首次出现的路径
  assert.equal(merged.length, 2)
  assert.deepEqual(merged.map((r) => r.relativePath), ['a.md', 'b.png'])
  assert.equal(merged[0].source, 'file_write')
})


test('filterDisplayArtifacts 隐藏被最终图片覆盖的浏览器中间截图', () => {
  // 模拟本次古墓照片场景：3 张 .browser/screenshots 中间截图 + 3 张 images/ 最终图片
  const items = [
    { relativePath: '.browser/screenshots/a1.png', name: 'a1.png', kind: 'image', source: 'browser_screenshot' },
    { relativePath: '.browser/screenshots/a2.png', name: 'a2.png', kind: 'image', source: 'browser_screenshot' },
    { relativePath: 'images/01.png', name: '01.png', kind: 'image', source: 'run_python_script' },
    { relativePath: 'images/02.png', name: '02.png', kind: 'image', source: 'run_python_script' },
    { relativePath: 'reports/summary.md', name: 'summary.md', kind: 'text', source: 'file_write' }
  ]
  // 有最终图片时隐藏内部观察截图，只保留最终图片与文档
  const displayed = filterDisplayArtifacts(items)
  assert.deepEqual(displayed.map((r) => r.relativePath), ['images/01.png', 'images/02.png', 'reports/summary.md'])
  // 只有浏览器截图时（用户就是让截图）全部保留
  const shotsOnly = [{ relativePath: 'shots/page.png', name: 'page.png', kind: 'image', source: 'browser_screenshot' }]
  assert.equal(filterDisplayArtifacts(shotsOnly).length, 1)
  // 显式保存到非 .browser 目录的浏览器截图属于用户产物，不被当成内部截图隐藏
  const explicitShot = [
    { relativePath: 'screenshots/page.png', name: 'page.png', kind: 'image', source: 'browser_screenshot' },
    { relativePath: 'images/final.png', name: 'final.png', kind: 'image', source: 'run_python_script' }
  ]
  assert.equal(filterDisplayArtifacts(explicitShot).length, 2)
})
