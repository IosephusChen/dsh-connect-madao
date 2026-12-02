/**
 * 码道请求体构造。
 *
 * 实测自内核 fR()：
 *   { model, messages, max_tokens, stream, temperature? }
 *
 * 即标准 OpenAI Chat Completions 形状 —— 适配层不需要做结构重写，
 * 只需把上游的 SSE 事件翻译成 OpenAI 的 chunk 形状。
 */

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<{ type: string; text?: string }>
  name?: string
  tool_call_id?: string
  tool_calls?: unknown[]
}

export interface ChatRequestBody {
  model: string
  messages: OpenAIMessage[]
  max_tokens: number
  stream: boolean
  temperature?: number
  top_p?: number
  stop?: string | string[]
  tools?: unknown[]
  tool_choice?: unknown
  /** 思考强度，如 "high" / "max"；仅部分模型支持 */
  strength?: string
  [k: string]: unknown
}

const DEFAULT_MAX_TOKENS = 65536

/**
 * 单次输出上限按模型收敛。
 *
 * 不传就用模型上限，传大了也压回来 —— 网关对超上限的 max_tokens 会直接 400，
 * 而日志里只会看到「参数无效」，看不出是这里的问题。
 */
export function clampMaxTokens(requested: unknown, maxOutput: number | undefined): number {
  const cap =
    typeof maxOutput === 'number' && Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : DEFAULT_MAX_TOKENS
  const value = Number(requested)
  if (!Number.isFinite(value) || value <= 0) return cap
  return Math.min(Math.floor(value), cap)
}

/**
 * 检测消息里是否夹带图片 / 非文本内容。
 *
 * 桥接目前只转发文本：`flattenContent()` 会把 image part 变成空串。
 * 与其静默丢弃（用户以为图发出去了，其实没有），不如明确报错。
 */
/**
 * 规范化 content，保留网关能处理的 part。
 *
 * 实测结论（用 8×8 纯蓝 PNG 验证，model=deepseek-v4.1-flash）：
 *   {type:"image_url", image_url:{url:"data:image/png;base64,…"}}  → 正常识别，回答"蓝色"
 *   {type:"file", filename, mime, url}（码道内部格式）              → 网关返回空
 *   {type:"image", url}                                            → 网关返回空
 *   无图基线                                                        → 回答"无法判断"
 *
 * 也就是说码道网关走的是**标准 OpenAI image_url**，所以这里原样保留它，
 * 只把网关不认识的其他 part（音频、file 等）丢掉。
 */
/** 把单个 content part 转成网关认识的形式；不认识的返回 null。 */
function normalizePart(raw: any): { type: string } | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.type === 'text' && typeof raw.text === 'string') {
    return { type: 'text', text: raw.text }
  }
  if (raw.type === 'image_url' && raw.image_url?.url) {
    return { type: 'image_url', image_url: { url: String(raw.image_url.url) } }
  }
  return null
}

export function normalizeContent(content: unknown): string | Array<{ type: string }> {
  if (typeof content === 'string') return content

  // null 显式转成空字符串。
  // 实测：把 content:null 原样发给网关会让它返回空响应（有 usage 但无内容），
  // 而 content:"" 正常。所以这里不能透传 null。
  if (content === null || content === undefined) return ''

  // 单个 part 对象（非数组）。
  // DSH 会产出这种形态（日志里显示成 assistant:object），早期实现直接返回 ''，
  // 把整段内容丢掉了 —— 那会导致模型上下文缺一块，进而返回空响应。
  if (!Array.isArray(content)) {
    const single = normalizePart(content)
    if (single) return (single as any).type === 'text' ? (single as any).text : [single]
    // 完全不认识的形状：序列化兜底，宁可让网关自己判，也不要静默丢内容
    try {
      const s = JSON.stringify(content)
      return s && s !== '{}' ? s : ''
    } catch {
      return ''
    }
  }

  const parts: Array<{ type: string }> = []
  for (const raw of content as any[]) {
    const p = normalizePart(raw)
    if (p) parts.push(p)
  }

  // 空数组返回空字符串：上游期待字符串，给它 [] 反而可能被判非法
  if (parts.length === 0) return ''

  // 全是文本就折成字符串：更省 token，也兼容只认字符串的上游
  if (parts.every((p: any) => p.type === 'text')) {
    return (parts as any[]).map((p) => p.text).join('')
  }
  return parts
}

/** 是否存在网关不支持的内容类型（音频、file 等）。 */
export function hasUnsupportedContent(messages: OpenAIMessage[] | undefined): string | null {
  for (const m of messages ?? []) {
    if (!Array.isArray(m?.content)) continue
    for (const part of m.content as Array<{ type?: string }>) {
      const t = part?.type
      if (typeof t === 'string' && t !== 'text' && t !== 'image_url') return t
    }
  }
  return null
}



/**
 * 规范化发往码道的请求体。
 *
 * - messages 的 content 统一成字符串
 * - 强制 stream=true（本插件只做流式；非流式由上层聚合）
 * - 补 max_tokens 默认值
 */
export function buildUpstreamBody(
  req: ChatRequestBody,
  maxOutput?: number,
  overrides: Partial<ChatRequestBody> = {},
): ChatRequestBody {
  const messages = (req.messages ?? []).map((m) => ({
    // 网关不认 `developer` 角色。
    // OpenAI 新规范里 DSH 用 developer 承载系统提示，而码道网关只接受
    // system/user/assistant/tool —— 遇到 developer 会**静默返回空响应**
    // （HTTP 200、finish=stop、content 为空），上层只能看到 EMPTY_RESPONSE，
    // 完全看不出原因。这里统一降级成 system。
    role: m.role === 'developer' ? 'system' : m.role,
    content: normalizeContent(m.content),
    ...(m.name ? { name: m.name } : {}),
    ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
    ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
  }))

  const body: ChatRequestBody = {
    model: req.model,
    messages: messages as OpenAIMessage[],
    max_tokens: clampMaxTokens(
      // DSH 从 0.2.x 起发的是 OpenAI 新名字 `max_completion_tokens`，
      // 老字段 `max_tokens` 往往不传。只认前者会把 32768 丢掉、退回 65536，
      // 于是明明按模型上限发的请求，实际发给网关的却是两倍。
      req.max_tokens ?? (req as { max_completion_tokens?: number }).max_completion_tokens,
      maxOutput,
    ),
    stream: true,
    // stream_options 必须转发。
    //
    // 踩过的坑：这里按白名单重建请求体，把 DSH 传来的
    // `stream_options: { include_usage: true }` 删掉了。而网关只有在
    // 带这个字段时才返回**完整** usage —— 不带就只给
    // prompt/completion/total 三个数字，不含
    // `prompt_tokens_details.cached_tokens`。
    //
    // 后果：DSH 的 Token 用量面板永远显示「缓存命中 0%、缓存读取 0」，
    // 而实际上缓存是工作的（实测同一个 2434 token 的请求，其中 2304
    // 来自缓存，约 95%），只是数字没被返回上来。
    ...(req.stream_options ? { stream_options: req.stream_options } : {}),
    // `store` 必须转发。
    //
    // pi-ai 在 provider 声明 supportsStore 时会发 `store: false`（openai-completions
    // 分支里写死的），含义是「网关不要保存这轮对话」。白名单重建请求体时把它丢掉，
    // 网关就按自己的默认值处理 —— 用户以为已经声明了不留存，实际可能被留存。
    // 这不是性能问题，是数据留存承诺的问题，所以原样透传。
    ...('store' in req ? { store: (req as { store?: unknown }).store } : {}),
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    ...(typeof req.top_p === 'number' ? { top_p: req.top_p } : {}),
    ...(req.stop ? { stop: req.stop } : {}),
    ...(req.tools ? { tools: req.tools } : {}),
    ...(req.tool_choice ? { tool_choice: req.tool_choice } : {}),
    // 思考强度：取值来自 POST /v1/model/thinking-variants 的 strengths
    // （目前只有 GLM-5.2 / glm-5.2-sft-harmony 支持 high|max）
    // 思考强度。
    //
    // 网关认的是 **`reasoning_effort`**，不是 `strength` —— 之前一直发
    // `strength` 字段，网关当未知字段忽略，所以界面上换档位毫无效果。
    //
    // 实测（GLM-5.2，同一道题各跑 3 次取平均）：
    //   reasoning_effort=high → reasoning 1014 字
    //   不传                  → reasoning 1254 字
    //   reasoning_effort=max  → reasoning 1323 字
    // 组内波动 σ≈75，组间差异 240/69，确认字段真的生效。
    //
    // `off` 走网关的 `none`（内核里 forceReasoningNone 也是这么发的）。
    ...(typeof req.strength === 'string' && req.strength
      ? { reasoning_effort: req.strength === 'off' ? 'none' : req.strength }
      : {}),
  }

  return { ...body, ...overrides }
}


