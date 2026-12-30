/**
 * 官方市场管理员上传模板（MCP JSON 与 Skill ZIP）：
 * 界面展示、复制文本、下载模板文件全部共用这一份内容，避免说明与实际解析规则不一致。
 */

/** 官方市场上传类型：管理员上传官方 MCP 或官方 Skill。 */
export type OfficialUploadKind = 'mcp' | 'skill'

/** 保存官方模板文件的结果。 */
export interface OfficialTemplateSaveResult {
  /** 是否保存成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 用户是否在保存对话框中取消。 */
  canceled?: boolean
  /** 实际保存的文件绝对路径。 */
  path?: string
}

/** 官方 MCP 模板默认文件名。 */
export const OFFICIAL_MCP_TEMPLATE_FILE = 'yunqi-official-mcp-template.json'

/** 官方 Skill 模板默认文件名。 */
export const OFFICIAL_SKILL_TEMPLATE_FILE = 'yunqi-official-skill-template.zip'

/** 官方 MCP 上传 JSON 模板（可直接上传验证，也可修改后上传多个服务）。 */
export const OFFICIAL_MCP_TEMPLATE = `{
  "mcpServers": {
    "your-mcp-http": {
      "type": "streamable-http",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <替换为真实密钥，上传时只保留键名>"
      },
      "description": "远程 Streamable HTTP MCP 服务",
      "version": "1.0.0",
      "publisher": "信息部",
      "tools": ["query_weather"]
    },
    "your-mcp-stdio": {
      "command": "npx",
      "args": ["-y", "@example/mcp-server"],
      "env": {
        "MCP_API_KEY": "<替换为真实密钥，上传时只保留键名>"
      },
      "description": "本地 stdio MCP 服务",
      "version": "1.0.0",
      "publisher": "信息部",
      "tools": ["search_house"]
    }
  }
}
`

/** 官方 Skill 模板名称，同时作为 ZIP 内顶层目录名与 SKILL.md 的 name。 */
export const OFFICIAL_SKILL_TEMPLATE_NAME = 'your-official-skill'

/** 官方 Skill 包内 SKILL.md 模板。 */
export const OFFICIAL_SKILL_MD_TEMPLATE = `---
name: your-official-skill
description: 用一句话说明这个 Skill 能做什么，以及什么场景下使用
version: 1.0.0
---

# 官方 Skill 名称

## 适用场景
- 说明什么情况下使用这个 Skill

## 执行步骤
1. 写明第一步操作
2. 写明第二步操作

## 输出要求
- 写明最终返回格式或注意事项
`

/** 官方 Skill 包内可选 manifest.json 模板。 */
export const OFFICIAL_SKILL_MANIFEST_TEMPLATE = `{
  "name": "your-official-skill",
  "version": "1.0.0",
  "description": "用一句话说明这个 Skill 能做什么，以及什么场景下使用",
  "tools": []
}
`

/** 官方 Skill ZIP 推荐目录结构说明文本。 */
export const OFFICIAL_SKILL_TREE_TEMPLATE = `your-official-skill/
├─ SKILL.md          # 必需：名称、描述与正文说明
└─ manifest.json     # 可选：版本号、工具白名单等扩展元信息`

/** 计算 ZIP 所需 CRC32 校验值。 */
function crc32(bytes: Uint8Array): number {
  // 初始值按标准取反
  let crc = 0xffffffff
  // 逐字节计算
  for (let i = 0; i < bytes.length; i += 1) {
    // 当前字节混入 CRC
    crc ^= bytes[i]
    // 每位按多项式 0xEDB88320 计算
    for (let bit = 0; bit < 8; bit += 1) {
      // 最低位为 1 时右移后异或多项式，否则只右移
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  // 最终取反并转无符号 32 位
  return (crc ^ 0xffffffff) >>> 0
}

/** 把普通数组拼接成连续字节。 */
function joinBytes(parts: Uint8Array[]): Uint8Array {
  // 统计总长度
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  // 分配目标数组
  const result = new Uint8Array(total)
  // 当前写入位置
  let offset = 0
  // 逐段复制
  for (const part of parts) {
    // 写入当前段
    result.set(part, offset)
    // 推进偏移
    offset += part.length
  }
  // 返回拼接结果
  return result
}

/** 打包进 ZIP 的单个文件（路径使用正斜杠相对路径）。 */
export interface StoreZipFile {
  /** ZIP 内相对路径，例如 `my-skill/SKILL.md` */
  name: string
  /** 文件原始字节 */
  data: Uint8Array
}

/**
 * 生成仅 store（无压缩）的 ZIP 二进制，无第三方依赖：
 * 模板下载、官方 Skill 从本地目录/链接/Git 上传共用同一个打包实现，
 * 生成的 ZIP 结构符合云端与本地解包器校验。
 */
export function buildStoreZip(files: StoreZipFile[]): Uint8Array {
  // 生成安全 DOS 时间与日期
  const now = new Date()
  // DOS 时间：时、分、秒除以 2
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((Math.floor(now.getSeconds() / 2)) & 0x1f)
  // DOS 日期：年份从 1980 起算
  const year = Math.max(1980, now.getFullYear())
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f)
  // 本地文件与数据段集合
  const localParts: Uint8Array[] = []
  // 中央目录条目集合
  const centralParts: Uint8Array[] = []
  // 中央目录开始前累计的本地数据偏移
  let localOffset = 0
  // UTF-8 编码器
  const encoder = new TextEncoder()
  // 逐个文件写入
  for (const file of files) {
    // 文件名与内容编码
    const nameBytes = encoder.encode(file.name)
    // 文件内容字节
    const dataBytes = file.data
    // 计算 CRC32
    const crc = crc32(dataBytes)
    // 构建 30 字节本地文件头
    const localHeader = new Uint8Array(30)
    const lv = new DataView(localHeader.buffer)
    // 本地文件头签名
    lv.setUint32(0, 0x04034b50, true)
    // 解压所需版本 2.0
    lv.setUint16(4, 20, true)
    // 通用标志：UTF-8 文件名
    lv.setUint16(6, 0x0800, true)
    // 压缩方式：0 = store
    lv.setUint16(8, 0, true)
    // 修改时间与日期
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    // CRC 与原始/压缩后大小
    lv.setUint32(14, crc, true)
    lv.setUint32(18, dataBytes.length, true)
    lv.setUint32(22, dataBytes.length, true)
    // 文件名长度与扩展字段长度
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    // 写入本地头、文件名与内容
    localParts.push(localHeader, nameBytes, dataBytes)
    // 构建 46 字节中央目录条目
    const centralHeader = new Uint8Array(46)
    const cv = new DataView(centralHeader.buffer)
    // 中央目录签名
    cv.setUint32(0, 0x02014b50, true)
    // 创建版本与解压所需版本
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    // 通用标志与压缩方式
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    // 修改时间与日期
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    // CRC 与大小
    cv.setUint32(16, crc, true)
    cv.setUint32(20, dataBytes.length, true)
    cv.setUint32(24, dataBytes.length, true)
    // 文件名长度、扩展/注释长度
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    // 起始磁盘、内部属性与外部属性
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    // 本地文件头偏移
    cv.setUint32(42, localOffset, true)
    // 写入中央目录头与文件名
    centralParts.push(centralHeader, nameBytes)
    // 累加当前本地条目字节数（本地头 + 文件名 + 内容）
    localOffset += localHeader.length + nameBytes.length + dataBytes.length
  }
  // 合并中央目录内容并计算其大小
  const centralDirectory = joinBytes(centralParts)
  // 构建 22 字节 EOCD
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  // EOCD 签名
  ev.setUint32(0, 0x06054b50, true)
  // 当前磁盘与中央目录所在磁盘
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  // 本磁盘条目数与总条目数
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  // 中央目录大小与偏移
  ev.setUint32(12, centralDirectory.length, true)
  ev.setUint32(16, localOffset, true)
  // 注释长度 0
  ev.setUint16(20, 0, true)
  // 拼接本地数据、中央目录与 EOCD
  return joinBytes([...localParts, centralDirectory, eocd])
}

/**
 * 生成官方 Skill 模板 ZIP（仅 store 无压缩，无第三方依赖）。
 * 压缩包内含 your-official-skill/SKILL.md 与 manifest.json，可直接用于验证上传链路。
 */
export function buildOfficialSkillTemplateZip(): Uint8Array {
  // UTF-8 编码器
  const encoder = new TextEncoder()
  // 复用通用 ZIP 打包器写入模板文件
  return buildStoreZip([
    { name: `${OFFICIAL_SKILL_TEMPLATE_NAME}/SKILL.md`, data: encoder.encode(OFFICIAL_SKILL_MD_TEMPLATE) },
    { name: `${OFFICIAL_SKILL_TEMPLATE_NAME}/manifest.json`, data: encoder.encode(OFFICIAL_SKILL_MANIFEST_TEMPLATE) }
  ])
}