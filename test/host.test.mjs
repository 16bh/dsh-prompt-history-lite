/**
 * 宿主半区的离线自测：不启动 DSH，用假的 ctx / req / res 直接打两个端点。
 * 跑法：node --test test/host.test.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { apply } from '../index.js'

const HISTORY = '/prompt-history-lite/api/history'
const ENHANCE = '/prompt-history-lite/api/enhance'
const ENHANCE_STREAM = '/prompt-history-lite/api/enhance/stream'

function userMessage(text, kind = 'user') {
  return {
    type: 'user/message',
    seq: 0,
    time: 0,
    data: { id: 'm', role: 'user', source: { kind }, content: [{ type: 'text', text }] },
  }
}

function assistantMessage(text) {
  return {
    type: 'assistant/message',
    seq: 0,
    time: 0,
    data: { id: 'a', role: 'assistant', content: [{ type: 'text', text }] },
  }
}

function fakeSession(events, header) {
  return {
    header: { cwd: '/tmp' },
    seq: events.length,
    snapshotEvents: () => events,
    requestHeader: () => header,
  }
}

function fakeCtx(options = {}) {
  const routes = new Map()
  const ctx = {
    effect(fn) {
      return fn()
    },
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler)
        return () => routes.delete(entry.path)
      },
    },
    sessions: {
      get(id) {
        return id === 's1' ? options.session : undefined
      },
    },
    connection: {
      requestRejection: () => (options.rejected === true ? { rejection: 'nope' } : undefined),
    },
    get(name) {
      if (name === 'sessionController') return options.sessionController
      if (name === 'llm') return options.llm
      return undefined
    },
  }
  apply(ctx)
  return routes
}

function fakeReq(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  if (body !== undefined) {
    req.destroy = () => {}
    setImmediate(() => {
      req.emit('data', Buffer.from(body, 'utf8'))
      req.emit('end')
    })
  }
  return req
}

function fakeRes() {
  let settle
  const done = new Promise((resolve) => {
    settle = resolve
  })
  const res = new EventEmitter()
  return Object.assign(res, {
    statusCode: 0,
    headers: {},
    payload: '',
    done,
    setHeader(name, value) {
      this.headers[name] = value
    },
    write(text) {
      this.payload += text
      return true
    },
    end(text) {
      if (text !== undefined) this.payload += text
      this.writableEnded = true
      settle()
    },
  })
}

// 路由处理器是 async 的，但注册时返回 void，所以这里等 res.end 落地再断言。
async function call(routes, method, path, query, body) {
  const handler = routes.get(path)
  assert.ok(handler !== undefined, path + ' 未注册')
  const res = fakeRes()
  handler(fakeReq(method, path + query, body), res)
  await res.done
  return { status: res.statusCode, body: JSON.parse(res.payload === '' ? 'null' : res.payload) }
}

test('历史只取真人发送的提示词，新→旧，连续重复折叠', async () => {
  const events = [
    userMessage('第一条'),
    assistantMessage('好的'),
    userMessage('注入的 AGENTS.md 内容', 'agent'),
    userMessage('第二条'),
    userMessage('第二条'),
    userMessage('第三条'),
  ]
  const routes = fakeCtx({ session: fakeSession(events) })
  const result = await call(routes, 'GET', HISTORY, '?sessionId=s1')
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.value.prompts, ['第三条', '第二条', '第一条'])
})

test('历史：会话不存在返回 404，非法方法返回 405', async () => {
  const routes = fakeCtx({ session: fakeSession([]) })
  assert.equal((await call(routes, 'GET', HISTORY, '?sessionId=nope')).status, 404)
  assert.equal((await call(routes, 'POST', HISTORY, '?sessionId=s1')).status, 405)
})

test('准入失败返回 403', async () => {
  const routes = fakeCtx({ session: fakeSession([]), rejected: true })
  const result = await call(routes, 'GET', HISTORY, '?sessionId=s1')
  assert.equal(result.status, 403)
  assert.equal(result.body.ok, false)
})

test('增强：优先用会话 agent 的实时模型，结果去掉代码围栏', async () => {
  const seen = []
  const llm = {
    async *stream(options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: '```markdown\n## 角色与目标\n改写结果\n```' }
    },
  }
  const sessionController = {
    resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'bitto', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }) } } }),
  }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const body = JSON.stringify({ sessionId: 's1', draft: '帮我看看这段代码' })
  const result = await call(routes, 'POST', ENHANCE, '', body)
  assert.equal(result.status, 200)
  assert.equal(result.body.value.text, '## 角色与目标\n改写结果')
  assert.equal(seen[0].provider, 'bitto')
  assert.equal(seen[0].model, 'deepseek-v4.1-flash')
  // 改写是生成不是推理：会话里选的推理档不再沿用，拿不到档位就不传（适配器默认）
  assert.equal(seen[0].reasoningEffort, undefined)
  // 草稿包在 <draft> 里当数据处理，避免被当成指令执行
  assert.equal(
    seen[0].messages[0].content[0].text,
    '把 <draft> 里的草稿改写一次，只输出改写后的正文。\n<draft>\n帮我看看这段代码\n</draft>',
  )
})

test('增强：agent 拿不到时退回请求头里的 provider/model', async () => {
  const seen = []
  const llm = {
    async *stream(options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: '## 角色与目标\nok' }
    },
  }
  const sessionController = { resolveAgent: async () => ({ error: { code: 'no-agent' } }) }
  const header = { config: { provider: 'bitto', model: 'deepseek-v4.1-flash' } }
  const routes = fakeCtx({ session: fakeSession([], header), llm, sessionController })
  const result = await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: '改写我' }))
  assert.equal(result.status, 200)
  assert.equal(seen[0].model, 'deepseek-v4.1-flash')
})

test('增强：空草稿 400，没有模型服务 503，拿不到路由 409', async () => {
  const routes = fakeCtx({ session: fakeSession([]) })
  assert.equal((await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: '   ' }))).status, 400)
  assert.equal((await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: 'x' }))).status, 503)

  const withLlm = { async *stream() {} }
  const routes2 = fakeCtx({ session: fakeSession([]), llm: withLlm })
  assert.equal((await call(routes2, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: 'x' }))).status, 409)
})

test('增强：输出超过长度上限时中止，不把半截结果当成功返回', async () => {
  const llm = {
    async *stream() {
      for (let i = 0; i < 40; i += 1) {
        yield { type: 'text-delta', index: 0, text: 'x'.repeat(4000) }
      }
    },
  }
  const sessionController = { resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'm' }) } } }) }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const result = await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: 'x' }))
  assert.notEqual(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.match(result.body.error.message, /超过/)
})

test('增强：模型报错返回 502 并带上原因', async () => {
  const llm = {
    async *stream() {
      throw new Error('上游 401')
    },
  }
  const sessionController = { resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'm' }) } } }) }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const result = await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: 'x' }))
  assert.equal(result.status, 502)
  assert.match(result.body.error.message, /上游 401/)
})
test('增强：有档位信息时主动挑最省的推理档', async () => {
  const seen = []
  const llm = {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'minimal' }, { id: 'high' }] } }),
    async *stream(options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: 'ok' }
    },
  }
  const sessionController = {
    resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'bitto', model: 'm', reasoningEffort: 'high' }) } } }),
  }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const result = await call(routes, 'POST', ENHANCE, '', JSON.stringify({ sessionId: 's1', draft: 'x' }))
  assert.equal(result.status, 200)
  assert.equal(seen[0].reasoningEffort, 'minimal')
})

test('流式：逐帧返回 partial，最后一帧是完整的 done', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'A'.repeat(30) }
      yield { type: 'text-delta', index: 0, text: 'B'.repeat(30) }
    },
  }
  const sessionController = {
    resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'm' }) } } }),
  }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const res = fakeRes()
  routes.get(ENHANCE_STREAM)(fakeReq('POST', ENHANCE_STREAM, JSON.stringify({ sessionId: 's1', draft: 'x' })), res)
  await res.done
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8')
  const frames = res.payload.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(frames.slice(0, -1).map((frame) => frame.type), ['partial', 'partial'])
  assert.equal(frames.at(-1).type, 'done')
  assert.equal(frames.at(-1).text, 'A'.repeat(30) + 'B'.repeat(30))
})

test('流式：模型报错时用 error 帧收尾', async () => {
  const llm = {
    async *stream() {
      throw new Error('上游 401')
    },
  }
  const sessionController = {
    resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'm' }) } } }),
  }
  const routes = fakeCtx({ session: fakeSession([]), llm, sessionController })
  const res = fakeRes()
  routes.get(ENHANCE_STREAM)(fakeReq('POST', ENHANCE_STREAM, JSON.stringify({ sessionId: 's1', draft: 'x' })), res)
  await res.done
  const frames = res.payload.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(frames.at(-1).type, 'error')
  assert.match(frames.at(-1).message, /401/)
})

