// 阶段 71：仓库统一 ESLint 扁平配置（桌面端 + 运营后台 TypeScript / Vue SFC）。
// 起步基线只启用明确的高风险规则；存量风格类告警逐步收紧，避免一次性淹没现有代码。
import js from '@eslint/js'
// TypeScript 官方推荐规则集（非类型感知，保证 CI 速度）
import tseslint from 'typescript-eslint'
// Vue SFC 基础规则集
import pluginVue from 'eslint-plugin-vue'
// 浏览器 / Node 全局变量定义
import globals from 'globals'

export default [
  {
    // 忽略构建产物、缓存、测试夹具与外部资源目录
    ignores: [
      '**/node_modules/**',
      '**/out/**',
      '**/dist/**',
      '**/resources/**',
      '**/.cache/**',
      'desktop/tests/**',
      'e2e-report-*/**',
      '**/*.d.ts'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    // 只约束两个前端工程源码
    files: ['desktop/src/**/*.{ts,tsx,vue}', 'admin-web/src/**/*.{ts,tsx,vue}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node
      },
      parserOptions: {
        // Vue 文件内部脚本交给 TypeScript 解析器
        parser: tseslint.parser,
        ecmaVersion: 'latest',
        sourceType: 'module'
      }
    },
    rules: {
      // 类型系统已负责未定义变量检查，避免与全局声明重复误报
      'no-undef': 'off',
      // 存量代码存在显式 any，先不作为阻断项，后续按模块收敛
      '@typescript-eslint/no-explicit-any': 'off',
      // 未使用变量交给 tsc / vue-tsc 与评审处理，避免历史文件阻断 CI
      '@typescript-eslint/no-unused-vars': 'off',
      // 空接口 / 空对象类型在 Vue props 与工具类型中常见
      '@typescript-eslint/no-empty-object-type': 'off',
      // CommonJS require 在 Electron 配置脚本中仍会用到
      '@typescript-eslint/no-require-imports': 'off',
      // 单文件组件名不强制多词，避免存量路由视图全部报错
      'vue/multi-word-component-names': 'off',
      // 允许空 catch 兜底（代码里常见静默容错）
      'no-empty': 'off',
      // 允许正则中不必要的转义（存量规则表达式较多）
      'no-useless-escape': 'off',
      // 存量代码存在先赋值后覆盖的写法，首批基线不阻断
      'no-useless-assignment': 'off',
      // 既有 catch 路径未统一挂 cause，先不阻断
      'preserve-caught-error': 'off',
      // 路径/文件名清洗正则中刻意使用控制字符范围，保留现状
      'no-control-regex': 'off',
      // Vue 事件修饰符精确性作为存量提示关闭
      'vue/use-v-on-exact': 'off'
    }
  }
]