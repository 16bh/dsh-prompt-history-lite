/**
 * dsh-prompt-history-lite — 宿主侧。
 *
 * 只提供两个只读端点，全部计算都在本机 web 服务里完成，客户端按需调用：
 *   GET  /prompt-history-lite/api/history?sessionId=…  该会话里真人发送过的提示词，新→旧
 *   POST /prompt-history-lite/api/enhance              用当前会话的模型把草稿改写成结构化提示词
 *
 * 设计约束（与上游 dsh-prompt-history 的区别）：不缓存快照、不订阅会话事件、
 * 不起定时器；每次请求现算，会话日志本身就是唯一数据源。
 */

export const name = 'dsh-prompt-history-lite'
export const inject = ['webServer', 'sessions', 'connection']

const HISTORY_PATH = '/prompt-history-lite/api/history'
const ENHANCE_PATH = '/prompt-history-lite/api/enhance'

/** 单次最多返回多少条历史，防止超长会话把响应撑大。 */
const MAX_PROMPTS = 100
/** 超过这个长度的历史条目直接跳过（多为整段粘贴的日志）。 */
const MAX_PROMPT_CHARS = 20000
/** 增强请求的草稿上限，与客户端 MAX_DRAFT_CHARS 保持一致。 */
const MAX_DRAFT_CHARS = 12000
/** 增强请求体上限。 */
const MAX_BODY_BYTES = 256 * 1024
/** 增强请求的整体超时。 */
const ENHANCE_TIMEOUT_MS = 60000
/** 增强结果的 token 上限。 */
const MAX_ENHANCE_TOKENS = 2048

const ENHANCE_SYSTEM = [
  '你是提示词改写助手：把用户给出的草稿改写成一条结构化、可直接执行的提示词。',
  '',
  '硬性要求：',
  '1. 只输出改写后的提示词本体。不要任何前后解释，不要代码围栏，不要「以下是改写结果」之类的话。',
  '2. 保留草稿的原意、目标、技术细节、专有名词、路径、命令和语言：中文草稿输出中文，英文草稿输出英文。',
  '3. 不要凭空增加需求、不改变范围、不虚构事实或接口。草稿里缺失的信息用占位符标注，例如 <未提供：运行环境>。',
  '4. 结构固定为下面这些二级标题小节，顺序不变：',
  '   ## 角色与目标',
  '   ## 上下文与约束',
  '   ## 可执行步骤',
  '   ## 输出格式',
  '   ## 验收标准',
  '   只有草稿明确涉及异常场景时，才在末尾追加：',
  '   ## 边界情况',
  '5. 语言紧凑，去掉寒暄和重复。可执行步骤用有序列表，每条只写一个动作。',
].join('\n')

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: HISTORY_PATH,
    handler: (req, res) => void handleHistory(ctx, req, res),
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ENHANCE_PATH,
    handler: (req, res) => void handleEnhance(ctx, req, res),
  }))
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                           */
/* ------------------------------------------------------------------ */

async function handleHistory(ctx, req, res) {
  let admitted
  try {
    admitted = isAdmitted(ctx, req)
  } catch (error) {
    return sendJson(res, 500, failure('internal', describe(error)))
  }
  if (!admitted) return sendJson(res, 403, failure('forbidden', '当前请求未被本机连接放行'))
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, failure('method', '只支持 GET'))
  }

  const session = lookupSession(ctx, queryOf(req).get('sessionId'))
  if (session === undefined) return sendJson(res, 404, failure('no-session', '会话不存在或已关闭'))

  let prompts
  try {
    prompts = readPrompts(session)
  } catch (error) {
    return sendJson(res, 500, failure('internal', describe(error)))
  }
  return sendJson(res, 200, { ok: true, value: { prompts } })
}

async function handleEnhance(ctx, req, res) {
  let admitted
  try {
    admitted = isAdmitted(ctx, req)
  } catch (error) {
    return sendJson(res, 500, failure('internal', describe(error)))
  }
  if (!admitted) return sendJson(res, 403, failure('forbidden', '当前请求未被本机连接放行'))
  if (req.method !== 'POST') return sendJson(res, 405, failure('method', '只支持 POST'))

  let body
  try {
    body = JSON.parse(await readBody(req))
  } catch (error) {
    return sendJson(res, 400, failure('bad-request', describe(error)))
  }

  const draft = typeof body?.draft === 'string' ? body.draft.trim() : ''
  if (draft === '') return sendJson(res, 400, failure('empty', '草稿为空'))
  if (draft.length > MAX_DRAFT_CHARS) {
    return sendJson(res, 400, failure('too-long', '草稿超过 ' + MAX_DRAFT_CHARS + ' 字'))
  }

  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
  const session = lookupSession(ctx, sessionId)
  if (session === undefined) return sendJson(res, 404, failure('no-session', '会话不存在或已关闭'))

  const llm = ctx.get?.('llm') ?? ctx.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    return sendJson(res, 503, failure('no-llm', '当前环境没有可用的模型服务'))
  }

  const route = await resolveRoute(ctx, sessionId, session)
  if (route === undefined) {
    return sendJson(res, 409, failure('no-model', '拿不到当前会话使用的模型，请先在会话里选好模型'))
  }

  let text
  try {
    text = await enhance(llm, route, draft)
  } catch (error) {
    return sendJson(res, 502, failure('enhance-failed', describe(error)))
  }

  const rewritten = unwrapFence(text)
  if (rewritten === '') return sendJson(res, 502, failure('empty-result', '模型没有返回内容'))
  return sendJson(res, 200, { ok: true, value: { text: rewritten } })
}

/* ------------------------------------------------------------------ */
/* 历史                                                               */
/* ------------------------------------------------------------------ */

/**
 * 从会话事件日志里倒序挑出真人发送过的提示词。
 * 只认 source.kind === 'user' 的 user/message：AGENTS.md、skill 内容、
 * 变更通知、定时任务等注入消息的 source.kind 各有其 producer，不能混进来。
 */
function readPrompts(session) {
  const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  const prompts = []
  for (let index = events.length - 1; index >= 0 && prompts.length < MAX_PROMPTS; index -= 1) {
    const text = spokenPrompt(events[index])
    if (text === '' || text.length > MAX_PROMPT_CHARS) continue
    if (prompts[prompts.length - 1] === text) continue
    prompts.push(text)
  }
  return prompts
}

function spokenPrompt(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'user/message') return ''
  const message = event.data
  if (message === null || typeof message !== 'object') return ''
  const source = message.source
  if (source === null || typeof source !== 'object' || source.kind !== 'user') return ''
  const content = message.content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    }
  }
  return text.trim()
}

/* ------------------------------------------------------------------ */
/* 模型路由                                                           */
/* ------------------------------------------------------------------ */

/**
 * 当前会话实际使用的模型：优先问会话控制器要 agent 的实时选择，
 * 拿不到再从请求头折叠结果里读最近一次调用用的 provider/model。
 */
async function resolveRoute(ctx, sessionId, session) {
  const controller = ctx.get?.('sessionController')
  if (controller !== undefined && controller !== null && typeof controller.resolveAgent === 'function') {
    try {
      const result = await controller.resolveAgent(sessionId)
      const agent = result !== null && typeof result === 'object' && !('error' in result) ? result.agent : undefined
      const selection = readSelection(agent)
      if (selection !== undefined) return selection
    } catch {
      /* 落到请求头兜底 */
    }
  }

  let header
  try {
    header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
  } catch {
    header = undefined
  }
  const config = header?.config
  if (config !== null && typeof config === 'object'
    && typeof config.provider === 'string' && config.provider !== ''
    && typeof config.model === 'string' && config.model !== '') {
    const route = { provider: config.provider, model: config.model }
    if (typeof config.reasoningEffort === 'string' && config.reasoningEffort !== '') {
      route.reasoningEffort = config.reasoningEffort
    }
    return route
  }
  return undefined
}

function readSelection(agent) {
  const model = agent?.model
  if (model === undefined || model === null || typeof model.current !== 'function') return undefined
  const selection = model.current()
  if (selection === null || typeof selection !== 'object') return undefined
  if (typeof selection.provider !== 'string' || selection.provider === '') return undefined
  if (typeof selection.model !== 'string' || selection.model === '') return undefined
  const route = { provider: selection.provider, model: selection.model }
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '') {
    route.reasoningEffort = selection.reasoningEffort
  }
  return route
}

function tooLong(ceiling) {
  return new Error('改写结果超过 ' + ceiling + ' 字，已中止；草稿太长的话先精简再试')
}

async function enhance(llm, route, draft) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), ENHANCE_TIMEOUT_MS)
  const ceiling = MAX_DRAFT_CHARS * 2
  let text = ''
  let overflowed = false
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      system: ENHANCE_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: draft }] }],
      maxTokens: MAX_ENHANCE_TOKENS,
      temperature: 0.3,
      signal: abort.signal,
    })
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type !== 'text-delta' || typeof chunk.text !== 'string') continue
      // 超上限就别把半截结构化提示词当成功结果交出去
      if (text.length + chunk.text.length > ceiling) {
        overflowed = true
        abort.abort()
        break
      }
      text += chunk.text
    }
  } catch (error) {
    if (overflowed) throw tooLong(ceiling)
    if (abort.signal.aborted) throw new Error('模型响应超时，请稍后重试')
    throw error
  } finally {
    clearTimeout(timer)
  }
  if (overflowed) throw tooLong(ceiling)
  return text
}

/**
 * 模型偶尔会把整段结果包进代码围栏，去掉一层；顺带把连续空行收到最多一行，
 * 免得写进输入框后每个列表项之间都空一行。
 */
function unwrapFence(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  const fenced = /^```[A-Za-z0-9_+-]*\n([\s\S]*?)\n```$/.exec(value)
  const body = fenced === null ? value : fenced[1].trim()
  return body.replace(/\n{3,}/g, '\n\n')
}

/* ------------------------------------------------------------------ */
/* HTTP 基础设施                                                      */
/* ------------------------------------------------------------------ */

function lookupSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    return ctx.sessions.get(sessionId) ?? undefined
  } catch {
    return undefined
  }
}

function queryOf(req) {
  try {
    return new URL(req.url ?? '/', 'http://dsh.internal').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * 只放行本机 DSH web 自己的连接。与 dsh-session-workspaces 的准入形状一致：
 * 优先 requestRejection，退化到 admit，两者都没有就直接报错而不是默认放行。
 */
function isAdmitted(ctx, req) {
  const connection = ctx.connection ?? ctx.get?.('connection')
  if (connection === undefined || connection === null) return false
  let authentication
  try {
    authentication = ctx.get?.('connection.authentication')
  } catch {
    authentication = undefined
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req) === undefined
  }
  if (typeof connection.admit === 'function') {
    const verdict = connection.admit(req, authentication)
    return verdict === null || typeof verdict !== 'object' || !('rejection' in verdict)
  }
  throw new TypeError('connection exposes neither requestRejection nor admit')
}

function sendJson(res, status, body) {
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch {
    /* 连接已断开 */
  }
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
