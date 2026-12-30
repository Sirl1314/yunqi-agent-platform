/** 主进程构建时环境变量类型声明（electron-vite 约定：主进程只注入 MAIN_VITE_ 前缀变量）。 */
interface ImportMetaEnv {
  /** 构建时写入的云端 API 根地址（打包给客户时填写线上域名，例如 https://api.example.com/api/v1） */
  readonly MAIN_VITE_CLOUD_BASE_URL?: string
  /** 构建时写入的更新源地址（留空则按云端接口同源推导 /updates/desktop/win） */
  readonly MAIN_VITE_UPDATE_FEED_URL?: string
}

/** 扩展 import.meta 类型，让主进程可以读取构建时环境变量。 */
interface ImportMeta {
  /** 构建时注入的环境变量集合 */
  readonly env: ImportMetaEnv
}