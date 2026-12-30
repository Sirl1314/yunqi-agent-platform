/**
 * IPC 结构化克隆安全工具。
 *
 * 背景：Electron 的 contextBridge / ipcRenderer.invoke / ipcMain.handle 都要求跨边界的值可被克隆。
 * Vue 3 的 reactive() / ref() 生成的是 Proxy，函数、Symbol、DOM 节点等也不可克隆，直接传参会抛
 * 「An object could not be cloned.」。所有跨 IPC 边界的入参与返回值统一先过 toPlainIpcData。
 */

/** 判断值是否是结构化克隆原生支持的原始类型（函数与 Symbol 不算）。 */
function isPlainPrimitive(value: unknown): boolean {
  // null 可克隆
  if (value === null) return true
  // 取运行时类型
  const type = typeof value
  // 字符串、数字、布尔、BigInt、undefined 都可直接交给结构化克隆
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint' || type === 'undefined'
}

/** 递归把值重建为纯数据；seen 用于记录已经处理过的对象，避免循环引用无限递归。 */
function sanitizeValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  // 原始类型直接返回
  if (isPlainPrimitive(value)) return value
  // Symbol 不可克隆，丢弃为 undefined
  if (typeof value === 'symbol') return undefined
  // 函数不可克隆，丢弃为 undefined
  if (typeof value === 'function') return undefined
  // 到这里一定是对象，转成 object 便于后续判断
  const obj = value as object
  // 已处理过的对象（循环引用）直接复用转换结果
  const cached = seen.get(obj)
  // 命中缓存就返回
  if (cached !== undefined) return cached
  // Date 可克隆，复制一份新的避免跨边界共享可变引用
  if (obj instanceof Date) return new Date(obj.getTime())
  // RegExp 可克隆，按源码与标志复制
  if (obj instanceof RegExp) return new RegExp(obj.source, obj.flags)
  // ArrayBuffer 可克隆，按字节复制
  if (obj instanceof ArrayBuffer) return obj.slice(0)
  // ArrayBufferView（TypedArray / DataView）可克隆，复制成独立的 Uint8Array
  if (ArrayBuffer.isView(obj)) {
    // 取原始字节区间
    const view = obj as ArrayBufferView
    // 复制区间字节生成新的视图，切断与原内存的共享
    return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength))
  }
  // 数组：逐项净化，Proxy 数组在这里被还原成普通数组
  if (Array.isArray(obj)) {
    // 先登记结果，供循环引用回填
    const out: unknown[] = []
    // 登记引用
    seen.set(obj, out)
    // 逐下标读取并净化（通过 Proxy 的 get 陷阱读取真实元素）
    for (let index = 0; index < obj.length; index += 1) {
      // 递归净化当前元素
      out[index] = sanitizeValue(obj[index], seen)
    }
    // 返回新普通数组
    return out
  }
  // Map：逐项净化键值后重建
  if (obj instanceof Map) {
    // 新建普通 Map
    const out = new Map<unknown, unknown>()
    // 先登记结果
    seen.set(obj, out)
    // 遍历原始条目
    obj.forEach((mapValue, mapKey) => {
      // 键值都净化后再写入
      out.set(sanitizeValue(mapKey, seen), sanitizeValue(mapValue, seen))
    })
    // 返回新 Map
    return out
  }
  // Set：逐项净化后重建
  if (obj instanceof Set) {
    // 新建普通 Set
    const out = new Set<unknown>()
    // 先登记结果
    seen.set(obj, out)
    // 遍历原始元素
    obj.forEach((setValue) => {
      // 净化后写入
      out.add(sanitizeValue(setValue, seen))
    })
    // 返回新 Set
    return out
  }
  // 普通对象 / Vue Proxy / 类实例：按自有可枚举字符串键重建纯对象，剥离原型并穿透 Proxy
  const out: Record<string, unknown> = {}
  // 先登记结果，供循环引用回填
  seen.set(obj, out)
  // 取对象自有可枚举的字符串键（Proxy 会走 ownKeys 陷阱拿到真实字段）
  const keys = Object.keys(obj as Record<string, unknown>)
  // 逐字段复制
  for (const key of keys) {
    // 读取字段值（Proxy 会走 get 陷阱，拿到深层响应式包装后的值）
    const child = (obj as Record<string, unknown>)[key]
    // 递归净化字段值
    const plainChild = sanitizeValue(child, seen)
    // 净化后为 undefined 的字段（函数 / Symbol / 原值就是 undefined）不写入，和 JSON 序列化行为一致
    if (plainChild !== undefined) out[key] = plainChild
  }
  // 返回纯对象
  return out
}

/**
 * 把跨 IPC 边界的任意值转换成结构化克隆安全的纯数据。
 * 优先原生 structuredClone 快路径；遇到 Proxy 等不可克隆值抛错后走重建兜底。
 */
export function toPlainIpcData<T>(value: T): T {
  // 原生克隆成功说明本身已安全，直接返回克隆结果（也顺带切断了与原对象的引用）
  try {
    return structuredClone(value) as T
  } catch {
    // 遇到 Proxy / 函数等不可克隆值，递归重建为普通对象 / 数组 / Map / Set
    return sanitizeValue(value, new WeakMap()) as T
  }
}