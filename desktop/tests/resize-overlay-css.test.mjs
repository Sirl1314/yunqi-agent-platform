/**
 * 阶段 78：侧栏/工作台分隔条拖拽样式回归测试（纯静态检查，不调用模型、不启动 Electron）。
 * 背景：Vue scoped CSS 中 `:global(body.xxx) .child::after` 会被编译成 `body.xxx { ...伪元素属性... }`，
 * 导致拖拽时 body 变成 1px 宽的绝对定位层，整个窗口内容塌缩成空白/纯黑/纯白。
 * 本测试守住两条底线：1) 渲染层任何 .vue 文件不得出现 `:global(...)` 后继续拼接后代/伪类的写法；
 * 2) 侧栏与工作台分隔条的拖拽高亮必须走元素自身类名（.is-resizing），且模板已绑定对应状态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前测试文件所在目录
const testDir = dirname(fileURLToPath(import.meta.url))
// 渲染层源码根目录
const rendererRoot = join(testDir, '../src/renderer/src')
// 布局组件路径
const layoutPath = join(rendererRoot, 'layouts/AppLayout.vue')

/** 递归收集目录下所有 .vue 文件路径。 */
function collectVueFiles(dir) {
  // 结果列表
  const files = []
  // 逐项遍历
  for (const name of readdirSync(dir)) {
    // 拼接完整路径
    const full = join(dir, name)
    // 目录则继续递归
    if (statSync(full).isDirectory()) files.push(...collectVueFiles(full))
    // 只收集 .vue 单文件组件
    else if (name.endsWith('.vue')) files.push(full)
  }
  // 返回全部文件
  return files
}

test('78 拖拽分隔条样式：渲染层不得使用 :global(...) 后接后代/伪类的 scoped CSS 写法', () => {
  // 匹配 :global(...) 后面紧跟非逗号/非左花括号字符的危险写法（占位替换成反斜杠写法避免误匹配）
  const dangerousGlobal = /:global\([^)]*\)\s*[^\s,{]/
  // 遍历全部 Vue 单文件组件
  for (const file of collectVueFiles(rendererRoot)) {
    // 读取源码
    const source = readFileSync(file, 'utf8')
    // 若命中危险写法则直接失败并给出文件位置
    const match = source.match(dangerousGlobal)
    // 断言不存在
    assert.equal(match, null, `发现可能被 Vue 作用域编译吞掉后缀的全局选择器：${file} -> ${match?.[0]}`)
  }
})

test('78 拖拽分隔条样式：侧栏与工作台分隔条拖拽高亮均使用元素自身类名绑定', () => {
  // 读取 AppLayout 源码
  const source = readFileSync(layoutPath, 'utf8')
  // 侧栏拖拽状态已绑定到分隔条元素
  assert.ok(source.includes(`:class="{ 'is-resizing': isResizingSidebar }"`), '侧栏分隔条缺少 is-resizing 类绑定')
  // 工作台拖拽状态已绑定到分隔条元素
  assert.ok(source.includes(`:class="{ 'is-resizing': isWorkbenchResizing }"`), '工作台分隔条缺少 is-resizing 类绑定')
  // 侧栏分隔条拖拽高亮规则存在
  assert.ok(source.includes('.sidebar-resizer.is-resizing::after'), '缺少侧栏分隔条拖拽高亮规则')
  // 工作台分隔条拖拽高亮规则存在
  assert.ok(source.includes('.workbench-resizer.is-resizing::after'), '缺少工作台分隔条拖拽高亮规则')
  // 不允许残留旧的全局后代选择器写法（避免回退到会塌缩页面的版本）
  assert.ok(!source.includes(':global(body.is-resizing-sidebar) .sidebar-resizer'), '仍残留旧的侧栏全局后代选择器')
  // 工作台同理
  assert.ok(!source.includes(':global(body.is-resizing-workbench) .workbench-resizer'), '仍残留旧的工作台全局后代选择器')
})