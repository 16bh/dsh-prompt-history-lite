/**
 * 宿主半区的离线自测：不启动 DSH，用假的 ctx / req / res 直接打端点。
 * 模板库用 DSH_PROMPT_HISTORY_LITE_DIR 指到临时目录，不碰真的 ~/.dsh。
 * 跑法：node --test test/host.test.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

const HISTORY = '/prompt-history-lite/api/history'
const ENHANCE = '/prompt-history-lite/api/enhance'
const ENHANCE_STREAM = '/prompt-history-lite/api/enhance/stream'
const TEMPLATES = '/prompt-history-lite/api/templates'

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
  const tools = new Map()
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
      if (name === 'tools') {
        return {
          register(entry) {
            tools.set(entry.name, entry)
            return () => tools.delete(entry.name)
          },
        }
      }
      return undefined
    },
  }
  apply(ctx)
  routes.tools = tools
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


/* ------------------------------------------------------------------ */
/* 模板库                                                             */
/* ------------------------------------------------------------------ */

async function freshStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'phl-templates-'))
  process.env.DSH_PROMPT_HISTORY_LITE_DIR = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { file: join(dir, 'templates.json') }
}

test('模板：文件还不存在时返回 5 条起步模板，且不落盘', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  const result = await call(routes, 'GET', TEMPLATES)
  assert.equal(result.status, 200)
  assert.equal(result.body.value.source, 'default')
  assert.deepEqual(result.body.value.templates.map((one) => one.id), ['review', 'explain', 'test', 'edge', 'refactor'])
  await assert.rejects(readFile(file, 'utf8'))
})

test('模板：PUT 整表替换后落盘，再读回来是 file', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  const put = await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({
    templates: [{ id: 'a', title: ' A ', hint: 'h', body: '正文' }, { title: '', body: '没有标题，丢掉' }],
  }))
  assert.equal(put.status, 200)
  assert.equal(put.body.value.source, 'file')
  assert.deepEqual(put.body.value.templates, [{ id: 'a', title: 'A', hint: 'h', body: '正文' }])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [{ id: 'a', title: 'A', hint: 'h', body: '正文' }])
  assert.deepEqual((await call(routes, 'GET', TEMPLATES)).body.value.source, 'file')
})

test('模板：顺序按提交的数组原样保存，拖动排序靠的就是这一点', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  const one = { id: 'a', title: 'A', hint: '', body: 'a' }
  const two = { id: 'b', title: 'B', hint: '', body: 'b' }
  const three = { id: 'c', title: 'C', hint: '', body: 'c' }
  assert.equal((await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({ templates: [one, two, three] }))).status, 200)
  const moved = await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({ templates: [three, one, two] }))
  assert.equal(moved.status, 200)
  assert.deepEqual(moved.body.value.templates.map((item) => item.id), ['c', 'a', 'b'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).map((item) => item.id), ['c', 'a', 'b'])
  assert.deepEqual((await call(routes, 'GET', TEMPLATES)).body.value.templates.map((item) => item.id), ['c', 'a', 'b'])
})

test('模板：重复 id 只留最靠前的一条，双机合并冲突后不会长出两条', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  await writeFile(file, JSON.stringify([
    { id: 'a', title: '本机改的 A', hint: '', body: 'a' },
    { id: 'b', title: 'B', hint: '', body: 'b' },
    { id: 'a', title: '另一台机器改的 A', hint: '', body: 'a2' },
  ]), 'utf8')
  const got = (await call(routes, 'GET', TEMPLATES)).body.value
  assert.equal(got.source, 'file')
  assert.deepEqual(got.templates.map((item) => item.id), ['a', 'b'])
  assert.equal(got.templates[0].title, '本机改的 A')
})

test('模板：删光后写空数组，起步模板不会长回来', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  assert.equal((await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({ templates: [] }))).status, 200)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [])
  assert.deepEqual((await call(routes, 'GET', TEMPLATES)).body.value, { templates: [], source: 'file' })
})

test('模板：坏请求 400、坏文件按空库读、非 GET/PUT 405', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  assert.equal((await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({ templates: [{ title: '', body: 'x' }] }))).status, 400)
  assert.equal((await call(routes, 'PUT', TEMPLATES, '', JSON.stringify({ templates: 'nope' }))).status, 400)
  assert.equal((await call(routes, 'PUT', TEMPLATES, '', '{')).status, 400)
  assert.equal((await call(routes, 'POST', TEMPLATES, '', '{}')).status, 405)
  // 写坏的库不能让面板整个打不开
  await writeFile(file, '{oops', 'utf8')
  assert.deepEqual((await call(routes, 'GET', TEMPLATES)).body.value, { templates: [], source: 'file' })
})

test('模板：准入失败返回 403', async (t) => {
  await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]), rejected: true })
  assert.equal((await call(routes, 'GET', TEMPLATES)).status, 403)
})

test('模板工具：list/add/update/remove 和面板共用同一个文件', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  const tool = routes.tools.get('prompt_templates')
  assert.ok(tool !== undefined, 'prompt_templates 未注册')

  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 5)
  assert.equal(listed.source, 'default')

  const added = await tool.execute({ action: 'add', title: '发布说明', hint: '按版本生成', body: '写发布说明' })
  assert.equal(added.action, 'add')
  assert.equal(added.total, 6)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 6)

  const updated = await tool.execute({ action: 'update', id: added.template.id, hint: '改过的说明' })
  assert.equal(updated.template.title, '发布说明')
  assert.equal(updated.template.body, '写发布说明')
  assert.equal(updated.template.hint, '改过的说明')

  const removed = await tool.execute({ action: 'remove', id: added.template.id })
  assert.equal(removed.total, 5)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 5)

  await assert.rejects(tool.execute({ action: 'update', id: 'nope', title: 'x' }), /no template/)
  await assert.rejects(tool.execute({ action: 'add', title: '只有标题' }), /non-empty body/)
  await assert.rejects(tool.execute({ action: 'bogus' }), /unknown action/)
})

test('模板工具：并发写串行化，不会互相覆盖', async (t) => {
  const { file } = await freshStore(t)
  const routes = fakeCtx({ session: fakeSession([]) })
  const tool = routes.tools.get('prompt_templates')
  await Promise.all([
    tool.execute({ action: 'add', title: 'A', body: 'a' }),
    tool.execute({ action: 'add', title: 'B', body: 'b' }),
    tool.execute({ action: 'add', title: 'C', body: 'c' }),
  ])
  const stored = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(stored.slice(5).map((one) => one.title), ['A', 'B', 'C'])
})
