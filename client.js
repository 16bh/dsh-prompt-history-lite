/**
 * dsh-prompt-history-lite — 客户端侧。
 *
 * 只做三件事：
 *   1. 空输入时按 ↑ 召回上一条发送过的消息（宿主现算，本页首次按 ↑ 时拉一次，浏览结束失效）
 *   2. 输入框动作行的 ✨：调宿主用当前会话模型把草稿改写得更短更准，
 *      流式写进原文/改写对比面板，由用户点「应用」才进草稿
 *   3. 输入框动作行的 📋：常用提示词面板，点一行按光标位置写进草稿，模板可增删改
 *      （存在宿主 ~/.dsh/prompt-history-lite/templates.json，agent 也能读写）
 *   4. 会话里选中文本 → 宿主浮层里点「插入」直接把这段文字写进输入框，不用先复制
 *
 * 性能约束（上游 dsh-prompt-history 卡顿的根因就是这些常驻监听）：
 *   - 只有 1 个 document keydown 监听，随组件卸载移除
 *   - 没有 MutationObserver、没有轮询定时器、不监听 selectionchange/scroll/resize
 *   - 不进 useState 的输入不触发渲染：draft 只经由 useInput 选择器读取
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-history-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const HISTORY_ENDPOINT = 'prompt-history-lite/api/history'
    const ENHANCE_ENDPOINT = 'prompt-history-lite/api/enhance'
    const ENHANCE_STREAM_ENDPOINT = 'prompt-history-lite/api/enhance/stream'
    const TEMPLATES_ENDPOINT = 'prompt-history-lite/api/templates'
    const PREFS_KEY = 'dsh-prompt-history-lite.prefs'
    const STYLE_ID = 'dsh-prompt-history-lite-style'
    const MAX_DRAFT_CHARS = 12000
    const TOAST_MS = 2000
    // 带撤销按钮的提示要留出操作时间，但没有按钮的提示不该一直盖住输入框
    const TOAST_ACTION_MS = 3000
    const COMPOSER_CARD = '[data-composer-card]'
    const EDITOR_HOST = '[data-composer-input]'
    const OPEN_MENU = '[role="listbox"]'
    const TEXT_INTERACTION_ID = 'prompt-history-lite-selection'

    /* ---------------------------------------------------------------- */
    /* 选中文本 → 输入框：按 session 共享 inputActions                   */
    /* ---------------------------------------------------------------- */

    // 输入框动作行（conversation.input.right）拿得到 inputActions；
    // 选区浮层（conversation.chat.text-interaction）拿不到，所以在这里按 session 转交。
    const inputActionsBySession = new Map()
    // 最近一次打开浮层的选区：浮层组件挂载时没有 props.sessionId，靠这份记录找 owner
    let lastSelection = null

    /* ---------------------------------------------------------------- */
    /* 设置：localStorage，两个开关，默认全开                            */
    /* ---------------------------------------------------------------- */

    const prefListeners = new Set()
    let prefsCache = null

    function readPrefs() {
      if (prefsCache !== null) return prefsCache
      let stored = null
      try {
        stored = JSON.parse(window.localStorage.getItem(PREFS_KEY) || 'null')
      } catch (error) {
        stored = null
      }
      const next = { enhance: true, templates: true }
      if (stored !== null && typeof stored === 'object') {
        if (typeof stored.enhance === 'boolean') next.enhance = stored.enhance
        if (typeof stored.templates === 'boolean') next.templates = stored.templates
      }
      prefsCache = next
      return next
    }

    function writePrefs(patch) {
      prefsCache = Object.assign({}, readPrefs(), patch)
      try {
        window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefsCache))
      } catch (error) {
        /* 隐私模式写不进去就只在本次会话生效 */
      }
      prefListeners.forEach(function (listener) {
        try {
          listener()
        } catch (error) {
          /* 单个订阅者出错不影响别人 */
        }
      })
    }

    function subscribePrefs(listener) {
      prefListeners.add(listener)
      return function () {
        prefListeners.delete(listener)
      }
    }

    function usePrefs() {
      const [snapshot, setSnapshot] = useState(readPrefs)
      useEffect(function () {
        return subscribePrefs(function () {
          setSnapshot(readPrefs())
        })
      }, [])
      return snapshot
    }

    /* ---------------------------------------------------------------- */
    /*  模板库：宿主文件是唯一数据源，localStorage 只在老宿主上兜底        */
    /* ---------------------------------------------------------------- */

    const BUILTIN_TEMPLATES = [
      {
        id: 'review',
        title: '代码审查',
        hint: '按严重程度列出问题与改法',
        body: '请审查下面的代码，按严重程度从高到低列出问题。每条包含：位置、问题、为什么是问题、可以直接落地的改法。\n'
          + '重点关注正确性、边界条件、错误处理、并发与资源释放、性能、可读性。不要停在结论上。\n\n'
          + '代码：\n',
      },
      {
        id: 'explain',
        title: '解释代码',
        hint: '一句话说清作用再讲关键步骤',
        body: '解释这段代码做了什么。先一句话说清整体作用，再按执行顺序说明关键步骤，最后指出隐含前提和可能的坑。\n'
          + '读者是有经验的工程师，不要逐行复述语法。\n\n'
          + '代码：\n',
      },
      {
        id: 'test',
        title: '写测试',
        hint: '覆盖正常、边界、异常路径',
        body: '为下面的代码写单元测试，覆盖：正常路径、边界值、异常路径、并发或重复调用。\n'
          + '用项目已有的测试框架与命名风格，只写能跑起来的测试，不要写伪代码或 TODO。\n\n'
          + '代码：\n',
      },
      {
        id: 'edge',
        title: '找边界情况',
        hint: '列出所有可能出错的输入与状态',
        body: '列出这段逻辑里所有可能出错的边界情况：空值、极值、超长输入、编码与时区、并发、幂等与重试、上游超时、部分失败。\n'
          + '每条给出触发条件和预期后果，并标注哪些是真问题、哪些可以忽略。\n\n'
          + '代码：\n',
      },
      {
        id: 'refactor',
        title: '重构建议',
        hint: '按收益排序，带改后片段',
        body: '给出这段代码的重构方案，按收益从高到低排序。每条说明改什么、为什么改、风险在哪里，并给出改后的关键代码片段。\n'
          + '优先消除重复和隐式状态，不动无关代码，不引入新依赖。\n\n'
          + '代码：\n',
      },
    ]

    const TEMPLATES_KEY = 'dsh-prompt-history-lite.templates'
    const MAX_TITLE = 60
    const MAX_HINT = 80
    const MAX_BODY = 8000
    const MAX_TEMPLATES = 200

    function templateId() {
      return 'tpl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
    }

    // 规整一条模板；标题或正文为空就当无效，不落库
    function cleanTemplate(raw) {
      if (raw === null || typeof raw !== 'object') return null
      const title = typeof raw.title === 'string' ? raw.title.trim() : ''
      const text = typeof raw.body === 'string' ? raw.body : ''
      if (title === '' || text.trim() === '') return null
      const hint = typeof raw.hint === 'string' ? raw.hint.trim() : ''
      const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : templateId()
      return {
        id: id,
        title: title.slice(0, MAX_TITLE),
        hint: hint.slice(0, MAX_HINT),
        body: text.slice(0, MAX_BODY),
      }
    }

    // 宿主 ~/.dsh/prompt-history-lite/templates.json 是唯一数据源：
    // 面板每次打开现拉，写走整表 PUT，agent 的 prompt_templates 工具读写同一份。
    let templatesCache = null
    let templatesMode = null
    let templatesLoad = null

    function builtinTemplates() {
      return BUILTIN_TEMPLATES.map(function (item) {
        return { id: item.id, title: item.title, hint: item.hint, body: item.body }
      })
    }

    // 老版本把模板存在这个 key 里；读到数组说明还有东西没迁走
    function readLegacyTemplates() {
      let stored = null
      try {
        stored = JSON.parse(window.localStorage.getItem(TEMPLATES_KEY) || 'null')
      } catch (error) {
        stored = null
      }
      if (!Array.isArray(stored)) return null
      // 存储被外部写脏（扩展、控制台、旧版本）时别把几万条全渲染出来
      return stored.slice(0, MAX_TEMPLATES).map(cleanTemplate).filter(function (item) {
        return item !== null
      })
    }

    function dropLegacyTemplates() {
      try {
        window.localStorage.removeItem(TEMPLATES_KEY)
      } catch (error) {
        /* 删不掉不影响：内容已经和宿主一致 */
      }
    }

    function writeLocalTemplates(next) {
      const capped = next.length > MAX_TEMPLATES ? next.slice(0, MAX_TEMPLATES) : next
      templatesCache = capped
      try {
        window.localStorage.setItem(TEMPLATES_KEY, JSON.stringify(capped))
      } catch (error) {
        /* 隐私模式写不进去就只在本次会话生效 */
      }
      return capped
    }

    // 宿主没有这个路由（老版本）时返回 null，其余错误按异常抛出
    async function fetchTemplates() {
      const response = await fetch(endpoint(TEMPLATES_ENDPOINT), { headers: { accept: 'application/json' } })
      if (response.status === 404) return null
      const payload = await response.json().catch(function () {
        return null
      })
      if (response.ok !== true || payload === null || payload.ok !== true) {
        throw new Error(failureText(payload, response))
      }
      const value = payload.value
      const list = value === null || value === undefined ? undefined : value.templates
      return {
        templates: Array.isArray(list) ? list.map(cleanTemplate).filter(function (item) {
          return item !== null
        }) : [],
        source: value !== null && value !== undefined && value.source === 'file' ? 'file' : 'default',
      }
    }

    async function putTemplates(next) {
      const response = await fetch(endpoint(TEMPLATES_ENDPOINT), {
        method: 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ templates: next }),
      })
      const payload = await response.json().catch(function () {
        return null
      })
      if (response.ok !== true || payload === null || payload.ok !== true) {
        throw new Error(failureText(payload, response))
      }
      // 以宿主规整后的结果为准（去重、截断、字段清洗都可能在那边发生）
      const stored = payload.value
      const list = stored === null || stored === undefined ? undefined : stored.templates
      if (!Array.isArray(list)) return next
      return list.map(cleanTemplate).filter(function (item) {
        return item !== null
      })
    }

    function mergeById(base, preferred) {
      const map = new Map()
      base.forEach(function (item) {
        map.set(item.id, item)
      })
      preferred.forEach(function (item) {
        map.set(item.id, item)
      })
      return Array.from(map.values())
    }

    /**
     * 一次性迁移：把老的 localStorage 模板搬到宿主，搬成功才删本地 key。
     * 宿主还没写过文件（source='default'）就以本地为准，空列表也写进去，
     * 免得删光的起步模板又长回来；宿主已经有文件（另一端口先迁过）就按 id 合并，
     * 本地版本优先。
     */
    async function migrateLegacy(remote) {
      const legacy = readLegacyTemplates()
      if (legacy === null) return remote.templates
      const merged = remote.source === 'default' ? legacy : mergeById(remote.templates, legacy)
      let stored
      try {
        stored = await putTemplates(merged)
      } catch (error) {
        // 没搬成功就留着本地那份，下次打开再试
        return remote.templates
      }
      dropLegacyTemplates()
      return stored
    }

    // 首次加载：先问宿主，宿主不可用才退回本地存储
    function ensureTemplates() {
      if (templatesCache !== null) return Promise.resolve(templatesCache)
      if (templatesLoad !== null) return templatesLoad
      templatesLoad = (async function () {
        let remote = null
        try {
          remote = await fetchTemplates()
        } catch (error) {
          remote = null
        }
        if (remote === null) {
          const legacy = readLegacyTemplates()
          templatesMode = 'local'
          return writeLocalTemplates(legacy === null ? builtinTemplates() : legacy)
        }
        try {
          templatesCache = await migrateLegacy(remote)
        } catch (error) {
          templatesCache = remote.templates
        }
        templatesMode = 'host'
        return templatesCache
      })()
      templatesLoad.then(function () {
        templatesLoad = null
      }, function () {
        templatesLoad = null
      })
      return templatesLoad
    }

    // 面板打开时重拉一次：agent 用 prompt_templates 改完，这里马上能看到
    async function refreshTemplates() {
      if (templatesMode !== 'host') return templatesCache
      try {
        const remote = await fetchTemplates()
        if (remote !== null) templatesCache = remote.templates
      } catch (error) {
        /* 拉不到就先用缓存 */
      }
      return templatesCache
    }

    // 面板可能开着很久，缓存随时会过期（agent 用 prompt_templates 改过、另一台机器同步过）。
    // 每次改之前重拉一次，把操作应用到最新列表上，避免整表 PUT 把别人刚写的条目冲掉。
    async function freshTemplates() {
      if (templatesMode === 'host') {
        try {
          const remote = await fetchTemplates()
          if (remote !== null) {
            templatesCache = remote.templates
            return templatesCache
          }
        } catch (error) {
          /* 拉不到就用缓存，总比改不了强 */
        }
      }
      return ensureTemplates()
    }

    async function persistTemplates(next) {
      if (templatesMode === 'local') return writeLocalTemplates(next)
      templatesCache = await putTemplates(next)
      return templatesCache
    }

    async function saveTemplate(raw) {
      const item = cleanTemplate(raw)
      if (item === null) return null
      const list = (await freshTemplates()).slice()
      const at = list.findIndex(function (one) {
        return one.id === item.id
      })
      if (at === -1) list.push(item)
      else list[at] = item
      await persistTemplates(list)
      return item
    }

    async function removeTemplate(id) {
      const list = (await freshTemplates()).slice()
      const at = list.findIndex(function (one) {
        return one.id === id
      })
      if (at === -1) return null
      await persistTemplates(list.slice(0, at).concat(list.slice(at + 1)))
      return { item: list[at], index: at }
    }

    async function restoreTemplate(item, index) {
      const list = (await freshTemplates()).slice()
      const at = Math.max(0, Math.min(index, list.length))
      list.splice(at, 0, item)
      await persistTemplates(list)
    }

    // 拖动排序：把 id 挪到 targetId 前/后。顺序就是文件里数组的顺序，所以整表写回去
    async function moveTemplate(id, targetId, placeAfter) {
      const list = (await freshTemplates()).slice()
      const from = list.findIndex(function (one) {
        return one.id === id
      })
      if (from === -1 || id === targetId) return null
      const moved = list.splice(from, 1)[0]
      const at = list.findIndex(function (one) {
        return one.id === targetId
      })
      if (at === -1) return null
      list.splice(placeAfter === true ? at + 1 : at, 0, moved)
      await persistTemplates(list)
      return templatesCache
    }

    /* ---------------------------------------------------------------- */
    /* 编辑器：rc.5 的 DOM 钩子与 InputActions                          */
    /* ---------------------------------------------------------------- */

    function editorHost() {
      const card = document.querySelector(COMPOSER_CARD)
      if (card === null) return null
      const textarea = card.querySelector('textarea')
      if (textarea !== null) return textarea
      return card.querySelector(EDITOR_HOST)
    }

    function isEditorTarget(target) {
      if (target === null || target === undefined || typeof target.closest !== 'function') return false
      if (target.closest(COMPOSER_CARD) === null) return false
      return target.tagName === 'TEXTAREA' || target.closest(EDITOR_HOST) !== null
    }

    function focusEditor() {
      const host = editorHost()
      if (host === null || typeof host.focus !== 'function') return
      try {
        host.focus({ preventScroll: true })
      } catch (error) {
        try {
          host.focus()
        } catch (inner) {
          /* 拿不到焦点就算了 */
        }
      }
    }

    function endpoint(path) {
      try {
        return new URL(path, document.baseURI).toString()
      } catch (error) {
        return path
      }
    }

    function messageOf(error) {
      if (error instanceof Error && typeof error.message === 'string') return error.message
      return String(error)
    }

    function failureText(payload, response) {
      const message = payload && payload.error ? payload.error.message : undefined
      if (typeof message === 'string' && message !== '') return message
      const status = response ? response.status : '?'
      return '请求失败（HTTP ' + status + '）'
    }

    // 请求真的失败（路由没加载、未放行、宿主异常）就抛出来，
    // 让上层提示一次；「确实没有历史」仍然安静地返回空数组
    async function fetchHistory(sessionId) {
      if (sessionId === '') return []
      const url = endpoint(HISTORY_ENDPOINT) + '?sessionId=' + encodeURIComponent(sessionId)
      const response = await fetch(url, { headers: { accept: 'application/json' } })
      const payload = await response.json().catch(function () {
        return null
      })
      if (response.ok !== true || payload === null || payload.ok !== true) {
        throw new Error(failureText(payload, response))
      }
      const value = payload.value
      const prompts = value === null || value === undefined ? undefined : value.prompts
      if (!Array.isArray(prompts)) return []
      return prompts.filter(function (item) {
        return typeof item === 'string' && item !== ''
      })
    }

    /* ---------------------------------------------------------------- */
    /* 轻提示：原生 DOM，只在动作后短暂出现                              */
    /* ---------------------------------------------------------------- */

    let toastEl = null
    let toastTimer = 0

    function hideToast() {
      if (toastEl !== null) toastEl.classList.remove('is-on')
    }

    // 提示挂在输入框上方，不压住输入框和发送按钮；量不到输入框时退回底部居中
    function placeToast() {
      if (toastEl === null) return
      const card = document.querySelector(COMPOSER_CARD)
      if (card === null) {
        toastEl.style.left = '50%'
        toastEl.style.top = 'auto'
        toastEl.style.bottom = '48px'
        return
      }
      const rect = card.getBoundingClientRect()
      const gap = 8
      const half = toastEl.offsetWidth / 2
      const centerX = rect.left + rect.width / 2
      const left = Math.min(Math.max(centerX, half + gap), window.innerWidth - half - gap)
      const height = toastEl.offsetHeight
      const above = rect.top - height - gap
      const top = above >= gap ? above : rect.bottom + gap
      toastEl.style.left = Math.round(left) + 'px'
      toastEl.style.bottom = 'auto'
      toastEl.style.top = Math.round(Math.min(Math.max(top, gap), window.innerHeight - height - gap)) + 'px'
    }

    function toast(message, action) {
      if (typeof document === 'undefined') return
      if (toastEl === null) {
        toastEl = document.createElement('div')
        toastEl.className = 'dsh-phl-toast'
        toastEl.setAttribute('role', 'status')
        document.body.appendChild(toastEl)
      }
      while (toastEl.firstChild !== null) toastEl.removeChild(toastEl.firstChild)
      const text = document.createElement('span')
      text.className = 'dsh-phl-toast-text'
      text.textContent = message
      toastEl.appendChild(text)
      if (action !== undefined && action !== null) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'dsh-phl-toast-action'
        button.textContent = action.label
        button.addEventListener('click', function () {
          action.run()
          hideToast()
        })
        toastEl.appendChild(button)
      }
      placeToast()
      toastEl.classList.add('is-on')
      window.clearTimeout(toastTimer)
      const hasAction = action !== undefined && action !== null
      toastTimer = window.setTimeout(hideToast, hasAction ? TOAST_ACTION_MS : TOAST_MS)
    }

    /* ---------------------------------------------------------------- */
    /* ✨ 提示词增强                                                     */
    /* ---------------------------------------------------------------- */

    // 流式一帧一行 NDJSON：partial 是已经写出来的部分，最后一帧一定是 done 或 error
    function parseFrame(line) {
      const text = line.trim()
      if (text === '') return null
      try {
        const frame = JSON.parse(text)
        if (frame === null || typeof frame !== 'object') return null
        return frame
      } catch (error) {
        return null
      }
    }

    /**
     * 边读边画：每收到一帧 partial 就把累计文本交给面板。
     * 返回 undefined 表示这条连接给不了流（老宿主），调用方退回一次性接口。
     */
    async function readEnhanceStream(response, onPartial) {
      const body = response.body
      if (body === null || body === undefined || typeof body.getReader !== 'function') return undefined
      const reader = body.getReader()
      const decoder = new TextDecoder()
      const result = { text: '', error: '' }
      let buffer = ''
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done === true) break
          buffer += decoder.decode(chunk.value, { stream: true })
          let at = buffer.indexOf('\n')
          while (at !== -1) {
            const frame = parseFrame(buffer.slice(0, at))
            buffer = buffer.slice(at + 1)
            at = buffer.indexOf('\n')
            if (frame === null) continue
            if (frame.type === 'partial' && typeof frame.text === 'string') {
              onPartial(frame.text)
            } else if (frame.type === 'done') {
              result.text = typeof frame.text === 'string' ? frame.text : ''
            } else if (frame.type === 'error') {
              result.error = typeof frame.message === 'string' && frame.message !== '' ? frame.message : '改写失败'
            }
          }
        }
      } finally {
        try {
          reader.releaseLock()
        } catch (error) {
          /* 已经结束 */
        }
      }
      return result
    }

    function writeClipboard(text) {
      try {
        if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(text).then(function () {
            return true
          }, function () {
            return false
          })
        }
      } catch (error) {
        /* 落到下面的失败返回 */
      }
      return Promise.resolve(false)
    }

    function enhanceColumn(title, text) {
      const root = document.createElement('div')
      root.className = 'dsh-phl-enh-col'
      const label = document.createElement('span')
      label.className = 'dsh-phl-enh-col-title'
      label.textContent = title
      const body = document.createElement('pre')
      body.className = 'dsh-phl-enh-text'
      body.textContent = text
      root.appendChild(label)
      root.appendChild(body)
      return {
        root: root,
        text: function () {
          return body.textContent
        },
        set: function (next) {
          body.textContent = next
        },
      }
    }

    /** 贴着输入框上方居中摆，宽度跟输入框一致但不超过 760。 */
    function placePanel(panel) {
      let rect = null
      try {
        const card = document.querySelector(COMPOSER_CARD)
        rect = card === null ? null : card.getBoundingClientRect()
      } catch (error) {
        rect = null
      }
      const width = Math.min(760, Math.max(320, rect === null ? 720 : Math.round(rect.width)))
      const bottom = rect === null ? 160 : Math.max(24, Math.round(window.innerHeight - rect.top) + 8)
      panel.style.width = width + 'px'
      panel.style.left = '50%'
      panel.style.bottom = bottom + 'px'
      panel.style.transform = 'translateX(-50%)'
    }

    /**
     * 改写面板：左边原文、右边边流边写，写完了由用户点「应用」才进草稿。
     * 用原生 DOM 而不是 React：流式期间每帧都要改文本，走 React 会连带重渲染整行动作按钮。
     */
    function openEnhancePanel(original, handlers) {
      const panel = document.createElement('div')
      panel.className = 'dsh-phl-enh'
      panel.setAttribute('role', 'dialog')
      panel.setAttribute('aria-label', '提示词改写')

      const head = document.createElement('div')
      head.className = 'dsh-phl-enh-head'
      const title = document.createElement('span')
      title.textContent = '提示词改写'
      const status = document.createElement('span')
      status.className = 'dsh-phl-enh-status'
      status.textContent = '正在改写…'
      head.appendChild(title)
      head.appendChild(status)

      const cols = document.createElement('div')
      cols.className = 'dsh-phl-enh-cols'
      const source = enhanceColumn('原文', original)
      const target = enhanceColumn('改写', '')
      cols.appendChild(source.root)
      cols.appendChild(target.root)

      const foot = document.createElement('div')
      foot.className = 'dsh-phl-enh-foot'
      const hint = document.createElement('span')
      hint.className = 'dsh-phl-enh-hint'
      hint.textContent = '不会自动写进草稿'

      function plainButton(label, className, onClick) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = className
        button.textContent = label
        button.addEventListener('mousedown', function (event) {
          event.preventDefault()
        })
        button.addEventListener('click', function (event) {
          event.preventDefault()
          onClick()
        })
        return button
      }

      const copyButton = plainButton('复制', 'dsh-phl-tool', function () {
        const text = target.text()
        if (text === '') return
        void writeClipboard(text).then(function (ok) {
          toast(ok ? '已复制改写结果' : '复制失败，请手动选中复制')
        })
      })
      copyButton.disabled = true
      const retryButton = plainButton('重试', 'dsh-phl-tool', function () {
        handlers.retry()
      })
      const closeButton = plainButton('关闭', 'dsh-phl-tool', function () {
        handlers.close()
      })
      const applyButton = plainButton('应用', 'dsh-phl-primary', function () {
        const text = target.text()
        if (text === '') return
        handlers.apply(text)
      })
      applyButton.disabled = true

      foot.appendChild(hint)
      foot.appendChild(copyButton)
      foot.appendChild(retryButton)
      foot.appendChild(applyButton)
      foot.appendChild(closeButton)

      panel.appendChild(head)
      panel.appendChild(cols)
      panel.appendChild(foot)
      document.body.appendChild(panel)
      placePanel(panel)

      // 面板开着的时候才挂 Esc，关掉就摘
      function onKeyDown(event) {
        if (event.key !== 'Escape' || event.isComposing === true) return
        event.preventDefault()
        event.stopPropagation()
        handlers.close()
      }
      document.addEventListener('keydown', onKeyDown, true)

      return {
        setPartial: function (text) {
          target.set(text)
          status.removeAttribute('data-fail')
          status.textContent = '改写中…'
        },
        done: function (text) {
          target.set(text)
          status.removeAttribute('data-fail')
          status.textContent = '改写完成'
          hint.textContent = '点「应用」写进草稿，或先复制'
          applyButton.disabled = false
          copyButton.disabled = false
        },
        fail: function (message) {
          status.setAttribute('data-fail', 'true')
          status.textContent = message
          applyButton.disabled = true
          copyButton.disabled = target.text() === ''
        },
        destroy: function () {
          document.removeEventListener('keydown', onKeyDown, true)
          if (panel.parentNode !== null) panel.parentNode.removeChild(panel)
        },
      }
    }

    function EnhanceButton(props) {
      const [busy, setBusy] = useState(false)
      const draftRef = useRef(props.draft)
      const phaseRef = useRef(props.phase)
      const actionsRef = useRef(props.inputActions)
      const sessionRef = useRef(props.sessionId)
      const busyRef = useRef(false)
      const aliveRef = useRef(true)
      const abortRef = useRef(null)
      const panelRef = useRef(null)
      draftRef.current = props.draft
      phaseRef.current = props.phase
      actionsRef.current = props.inputActions
      sessionRef.current = props.sessionId

      function closePanel() {
        const open = panelRef.current
        panelRef.current = null
        if (open !== null) open.destroy()
      }

      // 卸载就掐掉在途请求、收掉面板，别让回调再回来碰已经没了的输入框
      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
          closePanel()
          const inflight = abortRef.current
          abortRef.current = null
          if (inflight !== null && typeof inflight.abort === 'function') inflight.abort()
        }
      }, [])

      const run = useCallback(async function () {
        if (busyRef.current) return
        const text = draftRef.current
        if (text.trim() === '') {
          toast('先在输入框写点内容，再用 ✨ 改写')
          return
        }
        if (text.length > MAX_DRAFT_CHARS) {
          toast('草稿太长（上限 ' + MAX_DRAFT_CHARS + ' 字），先精简一下')
          return
        }
        const phase = phaseRef.current
        if (phase === 'submitting' || phase === 'sending') return

        // 改写可能跑几十秒，期间用户会继续打字甚至换会话；
        // 记下发起时的会话与草稿，回来对不上就不许写进草稿
        const sessionId = sessionRef.current
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        busyRef.current = true
        setBusy(true)
        closePanel()

        function settle() {
          if (controller !== null && abortRef.current === controller) abortRef.current = null
          busyRef.current = false
          if (aliveRef.current !== false) setBusy(false)
        }

        function applyResult(value) {
          if (aliveRef.current === false) return
          const actions = actionsRef.current
          if (actions === null || actions === undefined || typeof actions.setDraft !== 'function') {
            toast('输入框当前不可写，请重试')
            return
          }
          if (sessionRef.current !== sessionId || draftRef.current !== text) {
            toast('草稿已经变了，没有覆盖；需要的话再点一次 ✨')
            closePanel()
            return
          }
          actions.setDraft(value)
          focusEditor()
          closePanel()
          toast('已应用改写', {
            label: '撤销',
            run: function () {
              if (aliveRef.current === false) return
              // 应用之后用户又编辑过，撤销会把新写的内容也吞掉
              if (draftRef.current !== value) {
                toast('草稿已经改过，没有撤销')
                return
              }
              const now = actionsRef.current
              if (now !== null && now !== undefined && typeof now.setDraft === 'function') {
                now.setDraft(text)
                focusEditor()
              }
            },
          })
        }

        async function fetchOnce() {
          const response = await fetch(endpoint(ENHANCE_ENDPOINT), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId, draft: text }),
            ...(controller === null ? {} : { signal: controller.signal }),
          })
          const payload = await response.json().catch(function () {
            return null
          })
          if (payload === null || payload.ok !== true) return { error: failureText(payload, response), text: '' }
          const value = payload.value
          const rewritten = value !== null && typeof value === 'object' && typeof value.text === 'string' ? value.text : ''
          return rewritten === '' ? { error: '模型没有返回内容，请重试', text: '' } : { error: '', text: rewritten }
        }

        const panel = openEnhancePanel(text, {
          apply: applyResult,
          retry: function () {
            void run()
          },
          close: function () {
            closePanel()
            // 关面板就把在途的模型调用一起掐掉，别让它在后台白白烧 token
            if (controller !== null && controller.signal.aborted !== true) controller.abort()
          },
        })
        panelRef.current = panel

        try {
          const response = await fetch(endpoint(ENHANCE_STREAM_ENDPOINT), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId, draft: text }),
            ...(controller === null ? {} : { signal: controller.signal }),
          })
          if (response.ok !== true) {
            // 老宿主没有流式路由：退回一次性接口
            if (response.status === 404) {
              const fallback = await fetchOnce()
              if (aliveRef.current === false) return
              if (fallback.error !== '') panel.fail(fallback.error)
              else panel.done(fallback.text)
              return
            }
            const payload = await response.json().catch(function () {
              return null
            })
            panel.fail(failureText(payload, response))
            return
          }
          const streamed = await readEnhanceStream(response, panel.setPartial)
          if (aliveRef.current === false) return
          if (streamed === undefined) {
            const fallback = await fetchOnce()
            if (aliveRef.current === false) return
            if (fallback.error !== '') panel.fail(fallback.error)
            else panel.done(fallback.text)
            return
          }
          if (streamed.error !== '') {
            panel.fail(streamed.error)
            return
          }
          if (streamed.text === '') {
            panel.fail('模型没有返回内容，请重试')
            return
          }
          panel.done(streamed.text)
        } catch (error) {
          if (aliveRef.current === false) return
          if (controller !== null && controller.signal.aborted === true) return
          panel.fail('改写失败：' + messageOf(error))
        } finally {
          settle()
        }
      }, [])

      return h('button', {
        type: 'button',
        className: 'dsh-phl-btn',
        'data-busy': busy ? 'true' : 'false',
        title: busy ? '正在改写…' : '✨ 用当前会话模型把草稿改写得更短更准',
        'aria-label': '提示词增强',
        disabled: busy,
        onMouseDown: function (event) {
          event.preventDefault()
        },
        onClick: function () {
          void run()
        },
      }, h('span', { className: 'dsh-phl-glyph' }, '✨'))
    }

    /* ---------------------------------------------------------------- */
    /* 📋 常用提示词面板                                                 */
    /* ---------------------------------------------------------------- */

    function TemplatesButton(props) {
      const [open, setOpen] = useState(false)
      const draftRef = useRef(props.draft)
      const actionsRef = useRef(props.inputActions)
      const anchorRef = useRef(null)
      const capturedRef = useRef(null)
      draftRef.current = props.draft
      actionsRef.current = props.inputActions

      // 打开面板的瞬间记住插入位置：草稿没变就按这个位置写，变了再当场取一次
      const captureInsertion = useCallback(function () {
        const actions = actionsRef.current
        if (actions === null || actions === undefined || typeof actions.captureInsertion !== 'function') return null
        try {
          return { draft: draftRef.current, span: actions.captureInsertion() }
        } catch (error) {
          return null
        }
      }, [])

      useEffect(function () {
        if (!open) return undefined

        const panel = document.createElement('div')
        panel.className = 'dsh-phl-panel'
        panel.setAttribute('role', 'dialog')
        panel.setAttribute('aria-label', '常用提示词')

        const head = document.createElement('div')
        head.className = 'dsh-phl-panel-head'
        const headTitle = document.createElement('span')
        headTitle.textContent = '常用提示词'
        const addButton = document.createElement('button')
        addButton.type = 'button'
        addButton.className = 'dsh-phl-tool'
        addButton.textContent = '＋ 新增'
        addButton.title = '新增模板'
        addButton.addEventListener('mousedown', function (event) {
          event.preventDefault()
        })
        addButton.addEventListener('click', function (event) {
          event.preventDefault()
          renderForm(null)
        })
        const headTools = document.createElement('span')
        headTools.className = 'dsh-phl-panel-tools'
        headTools.appendChild(addButton)
        head.appendChild(headTitle)
        head.appendChild(headTools)
        panel.appendChild(head)

        const body = document.createElement('div')
        body.className = 'dsh-phl-body'
        panel.appendChild(body)

        let formOpen = false

        function tool(label, title, run) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'dsh-phl-tool'
          button.textContent = label
          button.title = title
          button.addEventListener('mousedown', function (event) {
            event.preventDefault()
          })
          button.addEventListener('click', function (event) {
            event.preventDefault()
            event.stopPropagation()
            run()
          })
          return button
        }

        // 拖动排序：状态整个面板一份，行只负责报事件
        let dragId = null
        let dropRow = null
        let dropAfter = false
        let dragY = 0
        let dragTimer = null

        function rows() {
          return Array.prototype.slice.call(body.querySelectorAll('.dsh-phl-row'))
        }

        function clearDropMarks() {
          rows().forEach(function (one) {
            one.classList.remove('is-drop-before')
            one.classList.remove('is-drop-after')
          })
          dropRow = null
        }

        function stopDrag() {
          dragId = null
          dropAfter = false
          if (dragTimer !== null) {
            window.clearTimeout(dragTimer)
            dragTimer = null
          }
          clearDropMarks()
          rows().forEach(function (one) {
            one.classList.remove('is-dragging')
            one.draggable = false
          })
        }

        // 拖到列表上/下边缘时自动滚动，长列表也挪得到位
        function tickDragScroll() {
          dragTimer = null
          if (dragId === null) return
          const rect = body.getBoundingClientRect()
          if (dragY < rect.top + 24 && body.scrollTop > 0) body.scrollTop -= 8
          else if (dragY > rect.bottom - 24 && body.scrollTop + body.clientHeight < body.scrollHeight) body.scrollTop += 8
          dragTimer = window.setTimeout(tickDragScroll, 32)
        }

        function wireDrag(row, grip, item) {
          grip.addEventListener('mousedown', function () {
            row.draggable = true
          })
          row.addEventListener('mouseup', function () {
            if (dragId === null) row.draggable = false
          })
          row.addEventListener('dragstart', function (event) {
            if (row.draggable !== true) {
              event.preventDefault()
              return
            }
            dragId = item.id
            row.classList.add('is-dragging')
            if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', item.id)
            }
            dragY = event.clientY
            if (dragTimer === null) dragTimer = window.setTimeout(tickDragScroll, 32)
          })
          row.addEventListener('dragover', function (event) {
            if (dragId === null) return
            event.preventDefault()
            if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'move'
            dragY = event.clientY
            if (item.id === dragId) {
              clearDropMarks()
              return
            }
            const rect = row.getBoundingClientRect()
            const after = event.clientY > rect.top + rect.height / 2
            if (dropRow !== row || dropAfter !== after) {
              clearDropMarks()
              dropRow = row
              dropAfter = after
              row.classList.add(after ? 'is-drop-after' : 'is-drop-before')
            }
          })
          row.addEventListener('drop', function (event) {
            if (dragId === null) return
            event.preventDefault()
            const moving = dragId
            const after = dropAfter
            const anchor = item.id
            stopDrag()
            if (moving === anchor) return
            moveTemplate(moving, anchor, after).then(function () {
              if (panel.isConnected === true) renderList()
            }).catch(function (error) {
              if (panel.isConnected === true) renderList()
              toast('没能保存顺序：' + messageOf(error))
            })
          })
          row.addEventListener('dragend', stopDrag)
        }

        function renderList() {
          formOpen = false
          if (dragId !== null) stopDrag()
          headTitle.textContent = '常用提示词'
          addButton.style.display = ''
          body.textContent = ''

          if (templatesCache === null) {
            const loading = document.createElement('div')
            loading.className = 'dsh-phl-empty'
            loading.textContent = '正在读取模板…'
            body.appendChild(loading)
            ensureTemplates().then(function () {
              if (formOpen === false && panel.isConnected === true) renderList()
            }).catch(function (error) {
              if (formOpen === true || panel.isConnected === false) return
              body.textContent = ''
              const failed = document.createElement('div')
              failed.className = 'dsh-phl-empty'
              failed.textContent = '读取模板失败：' + messageOf(error)
              body.appendChild(failed)
            })
            return
          }

          const list = templatesCache
          if (list.length === 0) {
            const empty = document.createElement('div')
            empty.className = 'dsh-phl-empty'
            empty.textContent = '还没有模板，点右上角「新增」建一条'
            body.appendChild(empty)
            return
          }

          list.forEach(function (item) {
            const row = document.createElement('div')
            row.className = 'dsh-phl-row'

            const grip = document.createElement('span')
            grip.className = 'dsh-phl-grip'
            grip.title = '拖动调整顺序'
            grip.textContent = '⠿'
            row.appendChild(grip)

            const main = document.createElement('button')
            main.type = 'button'
            main.className = 'dsh-phl-row-main'
            main.addEventListener('mousedown', function (event) {
              event.preventDefault()
            })
            const title = document.createElement('span')
            title.className = 'dsh-phl-row-title'
            title.textContent = item.title
            const desc = document.createElement('span')
            desc.className = 'dsh-phl-row-hint'
            desc.textContent = item.hint
            main.appendChild(title)
            main.appendChild(desc)
            main.addEventListener('click', function () {
              insert(item)
            })
            row.appendChild(main)

            const tools = document.createElement('span')
            tools.className = 'dsh-phl-row-tools'
            tools.appendChild(tool('编辑', '编辑这条模板', function () {
              renderForm(item)
            }))
            tools.appendChild(tool('删除', '删除这条模板', function () {
              drop(item)
            }))
            row.appendChild(tools)
            wireDrag(row, grip, item)

            body.appendChild(row)
          })
        }

        function renderForm(item) {
          formOpen = true
          const editing = item !== null && item !== undefined
          headTitle.textContent = editing ? '编辑模板' : '新增模板'
          addButton.style.display = 'none'
          body.textContent = ''

          const form = document.createElement('div')
          form.className = 'dsh-phl-form'

          const titleInput = document.createElement('input')
          titleInput.type = 'text'
          titleInput.className = 'dsh-phl-field'
          titleInput.placeholder = '标题，例如：写发布说明'
          titleInput.maxLength = MAX_TITLE
          titleInput.value = editing ? item.title : ''

          const hintInput = document.createElement('input')
          hintInput.type = 'text'
          hintInput.className = 'dsh-phl-field'
          hintInput.placeholder = '一句话说明，可留空'
          hintInput.maxLength = MAX_HINT
          hintInput.value = editing ? item.hint : ''

          const bodyInput = document.createElement('textarea')
          bodyInput.className = 'dsh-phl-field dsh-phl-field-body'
          bodyInput.rows = 6
          bodyInput.maxLength = MAX_BODY
          bodyInput.placeholder = '正文。点这一行时会把这段文字按光标位置写进草稿。'
          bodyInput.value = editing ? item.body : ''

          const foot = document.createElement('div')
          foot.className = 'dsh-phl-form-foot'
          const save = document.createElement('button')
          save.type = 'button'
          save.className = 'dsh-phl-primary'
          save.textContent = editing ? '保存' : '添加'
          save.addEventListener('click', function () {
            commit()
          })
          foot.appendChild(save)
          foot.appendChild(tool('取消', '返回模板列表', function () {
            renderList()
          }))

          form.appendChild(titleInput)
          form.appendChild(hintInput)
          form.appendChild(bodyInput)
          form.appendChild(foot)
          body.appendChild(form)

          async function commit() {
            const title = titleInput.value.trim()
            const text = bodyInput.value
            if (title === '') {
              toast('模板先要有个标题')
              return
            }
            if (text.trim() === '') {
              toast('模板正文不能为空')
              return
            }
            if (!editing && templatesCache !== null && templatesCache.length >= MAX_TEMPLATES) {
              toast('最多存 ' + MAX_TEMPLATES + ' 条模板，先删几条再添')
              return
            }
            let saved = null
            try {
              saved = await saveTemplate({
                id: editing ? item.id : templateId(),
                title: title,
                hint: hintInput.value.trim(),
                body: text,
              })
            } catch (error) {
              toast('没能保存模板：' + messageOf(error))
              return
            }
            if (saved === null) {
              toast('没能保存模板')
              return
            }
            renderList()
            toast(editing ? '已保存模板「' + saved.title + '」' : '已添加模板「' + saved.title + '」')
          }

          function onFormKey(event) {
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
            if (event.target === bodyInput) return
            event.preventDefault()
            commit()
          }

          titleInput.addEventListener('keydown', onFormKey)
          hintInput.addEventListener('keydown', onFormKey)
        }

        function drop(item) {
          removeTemplate(item.id).then(function (removed) {
            if (removed === null) return
            renderList()
            toast('已删除模板「' + item.title + '」', {
              label: '撤销',
              run: function () {
                restoreTemplate(removed.item, removed.index).then(function () {
                  renderList()
                }).catch(function (error) {
                  toast('撤销失败：' + messageOf(error))
                })
              },
            })
          }).catch(function (error) {
            toast('没能删除模板：' + messageOf(error))
          })
        }

        document.body.appendChild(panel)
        place()
        renderList()
        if (templatesCache !== null) {
          // agent 用 prompt_templates 改过模板的话，打开面板就能看到
          refreshTemplates().then(function () {
            if (formOpen === false && panel.isConnected === true) renderList()
          })
        }

        function place() {
          const anchor = anchorRef.current
          const anchorRect = anchor !== null && typeof anchor.getBoundingClientRect === 'function'
            ? anchor.getBoundingClientRect()
            : undefined
          const card = document.querySelector(COMPOSER_CARD)
          const cardRect = card !== null ? card.getBoundingClientRect() : undefined
          const viewport = window.innerWidth || 1024
          const cardWidth = cardRect === undefined ? 420 : cardRect.width
          const width = Math.min(Math.max(cardWidth, 320), 480)
          panel.style.width = Math.round(width) + 'px'
          const centered = anchorRect === undefined
            ? (cardRect === undefined ? 16 : cardRect.left)
            : anchorRect.left + anchorRect.width / 2 - width / 2
          const left = Math.min(Math.max(centered, 12), Math.max(12, viewport - width - 12))
          panel.style.left = Math.round(left) + 'px'
          panel.style.bottom = anchorRect === undefined
            ? '120px'
            : Math.round((window.innerHeight || 800) - anchorRect.top + 10) + 'px'
        }

        function insert(item) {
          const actions = actionsRef.current
          const canWrite = actions !== null && actions !== undefined
            && typeof actions.insertText === 'function'
            && typeof actions.captureInsertion === 'function'
          let inserted = false
          if (canWrite) {
            const captured = capturedRef.current
            try {
              if (captured !== null && captured.draft === draftRef.current) {
                inserted = actions.insertText(item.body, captured.span) === true
              }
              if (!inserted) {
                inserted = actions.insertText(item.body, actions.captureInsertion()) === true
              }
            } catch (error) {
              inserted = false
            }
          }
          if (!inserted) {
            toast('没能写进输入框：请把光标放进输入框后再试一次')
            return
          }
          setOpen(false)
          focusEditor()
        }

        function onMouseDown(event) {
          if (panel.contains(event.target)) return
          const anchor = anchorRef.current
          if (anchor !== null && anchor.contains(event.target)) return
          setOpen(false)
        }

        function onKeyDown(event) {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          // 正在编辑表单就退回列表，不直接把面板关掉，免得辛苦写的内容一下没了
          if (formOpen) {
            renderList()
            return
          }
          setOpen(false)
        }

        document.addEventListener('mousedown', onMouseDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return function () {
          document.removeEventListener('mousedown', onMouseDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
          panel.remove()
        }
      }, [open])

      return h('button', {
        ref: anchorRef,
        type: 'button',
        className: 'dsh-phl-btn',
        'aria-expanded': open ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        title: '📋 常用提示词模板',
        'aria-label': '常用提示词模板',
        onMouseDown: function (event) {
          event.preventDefault()
        },
        onClick: function () {
          if (open) {
            setOpen(false)
            return
          }
          capturedRef.current = captureInsertion()
          setOpen(true)
        },
      }, h('span', { className: 'dsh-phl-glyph' }, '📋'))
    }

    /* ---------------------------------------------------------------- */
    /* ↑/↓ 历史召回：单监听，空草稿才抢键                                */
    /* ---------------------------------------------------------------- */

    function createBrowse() {
      return { index: -1, saved: '', lastSet: '', prompts: [], loading: false }
    }

    function PromptHistoryActions(props) {
      const noopInput = function () {
        return undefined
      }
      const inputHook = typeof props.useInput === 'function' ? props.useInput : noopInput
      const draft = inputHook(function (state) {
        return state === null || state === undefined ? undefined : state.draft
      }) || ''
      const phase = inputHook(function (state) {
        return state === null || state === undefined ? undefined : state.phase
      }) || 'plain'
      const sessionId = props.sessionId === null || props.sessionId === undefined ? '' : String(props.sessionId)
      const prefs = usePrefs()

      const liveRef = useRef({ draft: draft, phase: phase, inputActions: props.inputActions, sessionId: sessionId })
      liveRef.current = { draft: draft, phase: phase, inputActions: props.inputActions, sessionId: sessionId }

      // 把本会话的 inputActions 交给选区浮层用（浮层自己拿不到）
      const inputActions = props.inputActions
      useEffect(function () {
        if (sessionId === '' || inputActions === null || inputActions === undefined) return undefined
        inputActionsBySession.set(sessionId, inputActions)
        return function () {
          if (inputActionsBySession.get(sessionId) === inputActions) inputActionsBySession.delete(sessionId)
        }
      }, [sessionId, inputActions])

      const browseRef = useRef(null)
      if (browseRef.current === null) browseRef.current = createBrowse()

      // 草稿被自己之外的东西改写 → 结束浏览并丢掉缓存（bash 的语义）
      useEffect(function () {
        const browse = browseRef.current
        if (browse === null || browse.index === -1) return
        if (draft === browse.lastSet) return
        browse.index = -1
        browse.saved = ''
        browse.lastSet = ''
        browse.prompts = []
      }, [draft])

      useEffect(function () {
        const browse = browseRef.current

        function writeDraft(text) {
          const live = liveRef.current
          const actions = live.inputActions
          if (actions === null || actions === undefined || typeof actions.setDraft !== 'function') return
          actions.setDraft(text)
        }

        // 退出浏览：把用户原来的草稿还回去（进入浏览时草稿必须是空的，所以就是清空）
        function leaveBrowse() {
          if (browse === null || browse.index === -1) return
          const saved = browse.saved
          browse.index = -1
          browse.saved = ''
          browse.lastSet = saved
          browse.prompts = []
          writeDraft(saved)
        }

        // delta +1 = 更旧（列表是新→旧），-1 = 更新
        function step(delta) {
          if (browse === null) return
          const next = browse.index + delta
          // 已经翻到最旧的一条，继续按 ↑ 就停在这里（跟 bash 一样）
          if (next >= browse.prompts.length) return
          // 从最新再往回按 ↓，就把用户原来的草稿还给他，退出浏览
          if (next < 0) {
            leaveBrowse()
            return
          }
          browse.index = next
          browse.lastSet = browse.prompts[next]
          writeDraft(browse.prompts[next])
        }

        async function start() {
          if (browse === null || browse.loading === true) return
          if (browse.prompts.length === 0) {
            browse.loading = true
            try {
              browse.prompts = await fetchHistory(liveRef.current.sessionId)
            } catch (error) {
              browse.prompts = []
              toast('读取历史失败：' + messageOf(error))
            } finally {
              browse.loading = false
            }
            // 等响应期间用户可能已经开始打字，那就别覆盖他的草稿
            if (liveRef.current.draft !== '') return
          }
          if (browse.prompts.length === 0) return
          browse.index = 0
          browse.saved = ''
          browse.lastSet = browse.prompts[0]
          writeDraft(browse.prompts[0])
        }

        function onKeyDown(event) {
          if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
          if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
          const key = event.key

          // 浏览到一半按 Esc：直接退出并还原草稿，不用一路按 ↓ 退回去
          if (key === 'Escape') {
            if (browse === null || browse.index === -1) return
            event.preventDefault()
            event.stopPropagation()
            leaveBrowse()
            return
          }

          if (key !== 'ArrowUp' && key !== 'ArrowDown') return

          const live = liveRef.current
          const phase = live.phase
          if (phase === 'submitting' || phase === 'sending' || phase === 'adjudicating') return

          if (browse === null || browse.index === -1) {
            if (key !== 'ArrowUp') return
            if (live.draft !== '') return
            if (!isEditorTarget(event.target)) return
            const card = document.querySelector(COMPOSER_CARD)
            if (card !== null && card.querySelector(OPEN_MENU) !== null) return
            event.preventDefault()
            event.stopPropagation()
            void start()
            return
          }

          if (!isEditorTarget(event.target)) {
            browse.index = -1
            browse.saved = ''
            browse.lastSet = ''
            browse.prompts = []
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (key === 'ArrowUp') step(1)
          else step(-1)
        }

        document.addEventListener('keydown', onKeyDown, true)
        return function () {
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [])

      if (!prefs.enhance && !prefs.templates) return null
      return h(React.Fragment, null,
        prefs.enhance ? h(EnhanceButton, {
          key: 'enhance',
          draft: draft,
          phase: phase,
          inputActions: props.inputActions,
          sessionId: sessionId,
        }) : null,
        prefs.templates ? h(TemplatesButton, {
          key: 'templates',
          draft: draft,
          inputActions: props.inputActions,
        }) : null)
    }

    /* ---------------------------------------------------------------- */
    /* 设置页                                                            */
    /* ---------------------------------------------------------------- */

    function SettingsSection() {
      const prefs = usePrefs()
      return h('div', { className: 'dsh-phl-settings' },
        h('p', { className: 'dsh-phl-settings-note' },
          '空输入时按 ↑ 召回上一条发送过的消息；继续按 ↑ 更早，↓ 回到最新。'),
        option('enhance', '✨ 提示词增强',
          '用当前会话的模型把草稿改写成更短更准的提示词，流式写进原文/改写对比面板，点「应用」才进草稿。', prefs),
        option('templates', '📋 提示词模板',
          '在输入框动作行打开常用提示词面板。内置 5 条起步模板（代码审查 / 解释代码 / 写测试 / 找边界情况 / 重构建议），可以自己增删改、拖动排序。模板存在 ~/.dsh/prompt-history-lite/templates.json，agent 也能通过 prompt_templates 工具读写。', prefs))
    }

    function option(key, title, desc, prefs) {
      return h('label', { className: 'dsh-phl-option', key: key },
        h('input', {
          type: 'checkbox',
          className: 'dsh-phl-check',
          checked: prefs[key] === true,
          onChange: function (event) {
            const patch = {}
            patch[key] = event.target.checked === true
            writePrefs(patch)
          },
        }),
        h('span', { className: 'dsh-phl-option-text' },
          h('span', { className: 'dsh-phl-option-title' }, title),
          h('span', { className: 'dsh-phl-option-desc' }, desc)))
    }

    /* ---------------------------------------------------------------- */
    /* 选中文本浮层：插入 / 引用                                        */
    /* ---------------------------------------------------------------- */

    // 宿主负责选区判定、定位、外部点击/Escape 关闭；这里只画两个按钮。
    function SelectionInsertAction(props) {
      const readText = typeof props.readText === 'function' ? props.readText : null
      const capturedRef = useRef('')
      if (capturedRef.current === '' && readText !== null) {
        const initial = readText()
        if (typeof initial === 'string') capturedRef.current = initial
      }

      function currentText() {
        const now = readText !== null ? readText() : null
        if (typeof now === 'string' && now !== '') {
          capturedRef.current = now
          return now
        }
        return capturedRef.current
      }

      function close() {
        if (typeof props.clearSelection === 'function') props.clearSelection()
        if (typeof props.dismiss === 'function') props.dismiss()
      }

      function run(mode) {
        const text = currentText()
        if (text === '') {
          close()
          return
        }
        const ownerSession = lastSelection === null ? '' : lastSelection.sessionId
        const actions = ownerSession === '' ? undefined : inputActionsBySession.get(ownerSession)
        if (actions === undefined) {
          toast('没能写进输入框：请先点一下输入框，再重新选一次')
          close()
          return
        }
        let inserted = false
        try {
          if (mode === 'quote' && typeof actions.insertQuote === 'function') {
            inserted = actions.insertQuote(text) === true
          } else {
            const span = typeof actions.captureInsertion === 'function' ? actions.captureInsertion() : undefined
            if (span !== undefined && typeof actions.insertText === 'function') {
              inserted = actions.insertText(text, span) === true
            }
          }
        } catch (error) {
          inserted = false
        }
        close()
        if (!inserted) {
          toast('没能写进输入框：请把光标放进输入框后再试一次')
          return
        }
        focusEditor()
      }

      return h('div', { className: 'dsh-phl-surface' },
        h('button', {
          type: 'button',
          className: 'dsh-phl-surface-btn',
          title: '把选中的文字直接写进输入框',
          onMouseDown: function (event) { event.preventDefault() },
          onClick: function () { run('insert') },
        }, '插入'),
        h('button', {
          type: 'button',
          className: 'dsh-phl-surface-btn',
          title: '以引用形式放进输入框，发送时是 Markdown 引用块',
          onMouseDown: function (event) { event.preventDefault() },
          onClick: function () { run('quote') },
        }, '引用'))
    }

    /* ---------------------------------------------------------------- */
    /* 样式                                                             */
    /* ---------------------------------------------------------------- */

    const CSS = [
      '.dsh-phl-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;line-height:1}',
      '.dsh-phl-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-phl-btn:disabled{opacity:.4;cursor:default}',
      '.dsh-phl-glyph{font-size:14px;line-height:1}',
      '.dsh-phl-btn[data-busy="true"] .dsh-phl-glyph{animation:dsh-phl-pulse 1.2s ease-in-out infinite}',
      '@keyframes dsh-phl-pulse{0%,100%{opacity:1}50%{opacity:.35}}',
      '.dsh-phl-panel{position:fixed;z-index:2147483000;display:flex;flex-direction:column;gap:2px;padding:8px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:13px}',
      '.dsh-phl-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 8px 6px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-phl-panel-tools{display:inline-flex;align-items:center;gap:8px;font-weight:400}',
      '.dsh-phl-body{display:flex;flex-direction:column;gap:2px;max-height:min(52vh,360px);overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.dsh-phl-row{display:flex;align-items:center;gap:4px;border-radius:8px}',
      '.dsh-phl-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-phl-grip{display:inline-flex;align-items:center;justify-content:center;width:14px;flex:0 0 auto;padding-left:2px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1;cursor:grab;user-select:none;opacity:.55;transition:opacity .12s ease}',
      '.dsh-phl-row:hover .dsh-phl-grip,.dsh-phl-row:focus-within .dsh-phl-grip{opacity:1}',
      '.dsh-phl-grip:active{cursor:grabbing}',
      '.dsh-phl-row.is-dragging{opacity:.45}',
      '.dsh-phl-row.is-drop-before{box-shadow:0 -2px 0 var(--dsw-alias-border-selected)}',
      '.dsh-phl-row.is-drop-after{box-shadow:0 2px 0 var(--dsw-alias-border-selected)}',
      '.dsh-phl-row-main{display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1 1 auto;min-width:0;padding:7px 8px;border:0;border-radius:8px;background:transparent;text-align:left;cursor:pointer;font:inherit;color:inherit}',
      '.dsh-phl-row-title{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-phl-row-hint{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-phl-row-tools{display:inline-flex;gap:2px;flex:0 0 auto;padding-right:6px;opacity:0;transition:opacity .12s ease}',
      '.dsh-phl-row:hover .dsh-phl-row-tools,.dsh-phl-row:focus-within .dsh-phl-row-tools{opacity:1}',
      '.dsh-phl-tool{border:0;border-radius:6px;padding:4px 7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.2;cursor:pointer}',
      '.dsh-phl-tool:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-phl-empty{padding:12px 8px;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-phl-form{display:flex;flex-direction:column;gap:6px;padding:2px 4px 4px}',
      '.dsh-phl-field{box-sizing:border-box;width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}',
      '.dsh-phl-field::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-phl-field:focus{border-color:var(--dsw-alias-border-selected)}',
      '.dsh-phl-field-body{min-height:92px;resize:vertical;line-height:1.5}',
      '.dsh-phl-form-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px}',
      '.dsh-phl-primary{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:5px 12px;background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.dsh-phl-primary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-phl-enh{position:fixed;z-index:2147483000;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;max-height:min(60vh,520px);padding:12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:13px}',
      '.dsh-phl-enh-head{display:flex;align-items:center;justify-content:space-between;gap:12px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-phl-enh-status{font-weight:400;font-size:11px;color:var(--dsw-alias-label-tertiary);text-align:right}',
      '.dsh-phl-enh-status[data-fail="true"]{color:var(--dsw-alias-state-error-secondary)}',
      '.dsh-phl-enh-cols{display:grid;grid-template-columns:1fr 1fr;gap:10px;min-height:0}',
      '.dsh-phl-enh-col{display:flex;flex-direction:column;gap:4px;min-width:0;min-height:0}',
      '.dsh-phl-enh-col-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-phl-enh-text{margin:0;flex:1 1 auto;min-height:60px;max-height:min(40vh,340px);overflow:auto;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-markdown-code-block);font:inherit;font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary);scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}',
      '.dsh-phl-enh-foot{display:flex;align-items:center;justify-content:flex-end;gap:6px}',
      '.dsh-phl-enh-hint{flex:1 1 auto;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '@media (max-width:720px){.dsh-phl-enh-cols{grid-template-columns:1fr}}',
      '.dsh-phl-primary:disabled{opacity:.45;cursor:default}',
      '.dsh-phl-tool:disabled{opacity:.4;cursor:default;background:transparent}',
      '.dsh-phl-toast{position:fixed;left:50%;bottom:48px;z-index:2147483001;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 48px));padding:9px 14px;border-radius:10px;background:var(--dsw-alias-toast-bg);color:var(--dsw-alias-toast-label);box-shadow:var(--dsw-elevation-prominent);font-size:13px;line-height:1.45;opacity:0;transform:translate(-50%,8px);pointer-events:none;transition:opacity .16s ease,transform .16s ease}',
      '.dsh-phl-toast.is-on{opacity:1;transform:translate(-50%,0)}',
      '.dsh-phl-toast-action{border:0;background:transparent;color:var(--dsw-alias-toast-action);font:inherit;font-weight:600;text-decoration:underline;cursor:pointer;padding:0;pointer-events:auto}',
      '.dsh-phl-surface{display:inline-flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent)}',
      '.dsh-phl-surface-btn{border:0;border-radius:7px;padding:5px 10px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.2;cursor:pointer;white-space:nowrap}',
      '.dsh-phl-surface-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-phl-settings{display:flex;flex-direction:column;gap:10px;padding:4px 0}',
      '.dsh-phl-settings-note{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-phl-option{display:flex;align-items:flex-start;gap:10px;cursor:pointer}',
      '.dsh-phl-check{appearance:none;-webkit-appearance:none;box-sizing:border-box;position:relative;margin:3px 0 0;width:14px;height:14px;flex:0 0 auto;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;background:var(--dsw-alias-bg-layer-1);cursor:pointer}',
      '.dsh-phl-check:checked{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.dsh-phl-check:checked::after{content:"";position:absolute;left:4px;top:1.5px;width:3.5px;height:7px;border:solid var(--dsw-alias-bg-layer-1);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}',
      '.dsh-phl-option-text{display:flex;flex-direction:column;gap:2px}',
      '.dsh-phl-option-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-phl-option-desc{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}',
    ].join('\n')

    function injectStyle() {
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    /* ---------------------------------------------------------------- */
    /* 注册                                                             */
    /* ---------------------------------------------------------------- */

    return {
      inject: ['slots', 'uiConversation'],
      apply(ctx) {
        if (typeof document !== 'undefined' && document.getElementById(STYLE_ID) === null) injectStyle()

        const interactions = ctx.uiConversation === null || ctx.uiConversation === undefined
          ? undefined
          : ctx.uiConversation.interactions

        // 选区手势：宿主已经做好选区判定，这里只决定要不要显示浮层
        ctx.effect(function () {
          if (interactions === undefined || interactions === null
            || typeof interactions.register !== 'function') return undefined
          return interactions.register({
            id: TEXT_INTERACTION_ID,
            onInteraction: function (request) {
              if (request.trigger !== 'selection') return
              const text = request.readText()
              if (typeof text !== 'string' || text.trim() === '') return
              const sessionId = String(request.sessionId)
              if (!inputActionsBySession.has(sessionId)) return
              lastSelection = { sessionId: sessionId, text: text }
              request.open()
            },
          })
        })

        // 浮层本体：keyed slot，key 必须等于上面的 interaction id
        ctx.effect(function () {
          return ctx.slots.inject('conversation.chat.text-interaction', function () {
            return ctx.slots.register(
              { key: 'prompt-history-lite-selection', name: 'conversation.chat.text-interaction' },
              SelectionInsertAction,
            )
          })
        })

        ctx.effect(function () {
          return ctx.slots.inject('conversation.input.right', function () {
            return ctx.slots.register(
              { name: 'conversation.input.right', id: 'dsh-prompt-history-lite' },
              PromptHistoryActions,
            )
          })
        })

        ctx.effect(function () {
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register(
              {
                name: 'settings.section',
                id: 'dsh-prompt-history-lite',
                order: 60,
                label: function () {
                  return '提示词历史 Lite'
                },
              },
              SettingsSection,
            )
          })
        })
      },
    }
  },
})
