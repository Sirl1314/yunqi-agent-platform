// 第三方文档解析库没有自带 TypeScript 声明，这里补充最小接口定义，避免业务代码用 any

declare module 'pdf-parse/lib/pdf-parse.js' {
  interface PdfParseResult {
    // 提取出的纯文本
    text: string
    // 总页数
    numpages: number
    // PDF 元信息
    info?: Record<string, unknown>
  }
  // pdf-parse 直接接收文件字节缓冲，返回解析结果
  const pdfParse: (data: Buffer, options?: Record<string, unknown>) => Promise<PdfParseResult>
  export default pdfParse
}

declare module 'mammoth' {
  interface MammothResult {
    // 提取出的纯文本
    value: string
    // 转换过程中的提示信息
    messages: Array<{ type: string; message: string }>
  }
  // 提取 .docx 原始文本，不执行宏、不解析外链
  function extractRawText(input: { path: string }): Promise<MammothResult>
  const mammoth: { extractRawText: typeof extractRawText }
  export default mammoth
}

// 阶段 18D-3：html-to-docx 没有自带类型声明，补充最小接口用于导出 Word 报告
declare module 'html-to-docx' {
  interface HtmlToDocxOptions {
    // 页面方向
    orientation?: 'portrait' | 'landscape'
    // 页边距（CSS 长度单位）
    margins?: { top?: string; bottom?: string; left?: string; right?: string }
    // 文档标题
    title?: string
    // 文档语言
    lang?: string
  }
  // 输入完整 HTML 字符串，返回 DOCX 字节缓冲
  function HTMLtoDOCX(htmlString: string, headerHTMLString?: string | null, options?: HtmlToDocxOptions, footerHTMLString?: string | null): Promise<Buffer>
  export default HTMLtoDOCX
}