// 阶段 16E 真实模型评测 CLI 启动脚本：加载 tsc 编译后的 CLI 模块并传入命令行参数与当前环境变量。
import { createRequire } from 'node:module'

// 创建 CommonJS require，兼容 .mjs 入口
const require = createRequire(import.meta.url)
// 加载编译后的 CLI 模块（由 package.json 的 eval:real 脚本先执行 tsc 生成）
const cli = require('../node_modules/.cache/real-eval-cli-build/main/agent/real-eval-cli.js')
// 调用 CLI 并等待退出码
cli.runRealEvalCli(process.argv.slice(2), process.env).then((code) => {
  // 按门禁/运行结果退出
  process.exit(code)
}).catch((error) => {
  // 未捕获异常输出后以非零退出
  process.stderr.write(`真实评测 CLI 异常：${error instanceof Error ? error.message : String(error)}\n`)
  // 退出码 1
  process.exit(1)
})