// 阶段 18C Headless Agent CLI 启动脚本：加载 tsc 编译后的运行器并传入参数、环境变量与标准流。
import { createRequire } from 'node:module'

// 创建 CommonJS require，兼容 .mjs 入口
const require = createRequire(import.meta.url)
// 加载编译后的 Headless 运行器
const cli = require('../node_modules/.cache/headless-cli-build/main/agent/headless-runner.js')
// 创建取消控制器并把 SIGINT/SIGTERM 转成优雅取消
const controller = new AbortController()
// 第一次中断触发取消；再次中断由运行器继续处理
const onSignal = () => controller.abort()
// 监听 Ctrl+C 与终止信号
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)
// 标准输出/错误流
const io = {
  // 写标准输出
  stdout: (text) => process.stdout.write(text),
  // 写标准错误
  stderr: (text) => process.stderr.write(text),
  // 透传取消信号
  signal: controller.signal
}
// 调用 Headless CLI 并等待退出码
cli.runHeadlessCli(process.argv.slice(2), process.env, io).then((code) => {
  // 按结果退出
  process.exit(code)
}).catch((error) => {
  // 未捕获异常输出可读信息
  process.stderr.write(`Headless CLI 异常：${error instanceof Error ? error.message : String(error)}\n`)
  // 退出码 1
  process.exit(1)
})