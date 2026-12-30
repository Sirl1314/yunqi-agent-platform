/**
 * 阶段 30：主进程集中配置（云端 API 根地址 + 桌面端更新源地址）。
 * 取值优先级：运行时环境变量 > 构建时 MAIN_VITE_* 变量 > 本地开发默认值。
 * 更新源默认与云端 API 同源（静态目录 /updates/desktop/win），一台云服务器即可同时提供接口与更新包。
 */
import { normalizeCloudBaseUrl, resolveUpdateFeedUrl } from '../shared/updater'

/** 本地开发默认的云端 API 根地址（仅在未配置任何环境变量时使用）。 */
const DEFAULT_CLOUD_BASE_URL = 'http://localhost:8000/api/v1'

/** 从一组候选值里取第一个非空字符串并去首尾空白，全部为空返回空串。 */
function firstNonEmpty(...values: Array<string | undefined>): string {
  // 依次检查候选值
  for (const value of values) {
    // 只接受非空字符串
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  // 没有可用值
  return ''
}

/**
 * 云端 API 根地址。
 * 客户安装包在打包时通过 MAIN_VITE_CLOUD_BASE_URL 写入线上地址；
 * 本地调试可用运行时环境变量 YUNQI_CLOUD_BASE_URL 临时覆盖。
 */
export const CLOUD_BASE_URL = normalizeCloudBaseUrl(
  firstNonEmpty(process.env['YUNQI_CLOUD_BASE_URL'], import.meta.env.MAIN_VITE_CLOUD_BASE_URL, DEFAULT_CLOUD_BASE_URL),
  DEFAULT_CLOUD_BASE_URL
)

/**
 * 桌面端更新源地址（electron-updater generic provider 根地址，其下放 latest.yml 与安装包）。
 * 默认与云端 API 同源；特殊部署可用 YUNQI_UPDATE_FEED_URL / MAIN_VITE_UPDATE_FEED_URL 单独指定。
 */
export const UPDATE_FEED_URL = resolveUpdateFeedUrl(
  CLOUD_BASE_URL,
  firstNonEmpty(process.env['YUNQI_UPDATE_FEED_URL'], import.meta.env.MAIN_VITE_UPDATE_FEED_URL)
)