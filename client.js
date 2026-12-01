/**
 * dsh-prompt-history-lite — 客户端侧。
 *
 * 只做三件事：
 *   1. 空输入时按 ↑ 召回上一条发送过的消息（宿主现算，本页首次按 ↑ 时拉一次，浏览结束失效）
 *   2. 输入框动作行的 ✨：调宿主用当前会话模型把草稿改写成结构化提示词
 *   3. 输入框动作行的 📋：常用提示词面板，点一行按光标位置写进草稿，模板可增删改（localStorage）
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
    const PREFS_KEY = 'dsh-prompt-history-lite.prefs'
    const STYLE_ID = 'dsh-prompt-history-lite-style'
    const MAX_DRAFT_CHARS = 12000
    const TOAST_MS = 6000
    const COMPOSER_CARD = '[data-composer-card]'
    const EDITOR_HOST = '[data-composer-input]'
    const OPEN_MENU = '[role="listbox"]'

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
    /*  模板库：localStorage 持久化，首次用五条起步模板                    */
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

    let templatesCache = null

    // 从没写过 → 用起步模板；写过就是用户自己的，删光了也不回填
    function readTemplates() {
      if (templatesCache !== null) return templatesCache
      let stored = null
      try {
        stored = JSON.parse(window.localStorage.getItem(TEMPLATES_KEY) || 'null')
      } catch (error) {
        stored = null
      }
      if (Array.isArray(stored)) {
        // 存储被外部写脏（扩展、控制台、旧版本）时别把几万条全渲染出来
        templatesCache = stored.slice(0, MAX_TEMPLATES).map(cleanTemplate).filter(function (item) {
          return item !== null
        })
      } else {
        templatesCache = BUILTIN_TEMPLATES.map(function (item) {
          return { id: item.id, title: item.title, hint: item.hint, body: item.body }
        })
      }
      return templatesCache
    }

    function writeTemplates(next) {
      const capped = next.length > MAX_TEMPLATES ? next.slice(0, MAX_TEMPLATES) : next
      templatesCache = capped
      try {
        window.localStorage.setItem(TEMPLATES_KEY, JSON.stringify(capped))
      } catch (error) {
        /* 隐私模式写不进去就只在本次会话生效 */
      }
    }

    function saveTemplate(raw) {
      const item = cleanTemplate(raw)
      if (item === null) return null
      const list = readTemplates().slice()
      const at = list.findIndex(function (one) {
        return one.id === item.id
      })
      if (at === -1) list.push(item)
      else list[at] = item
      writeTemplates(list)
      return item
    }

    function removeTemplate(id) {
      const list = readTemplates()
      const at = list.findIndex(function (one) {
        return one.id === id
      })
      if (at === -1) return null
      writeTemplates(list.slice(0, at).concat(list.slice(at + 1)))
      return { item: list[at], index: at }
    }

    function restoreTemplate(item, index) {
      const list = readTemplates().slice()
      const at = Math.max(0, Math.min(index, list.length))
      list.splice(at, 0, item)
      writeTemplates(list)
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
      toastEl.classList.add('is-on')
      window.clearTimeout(toastTimer)
      toastTimer = window.setTimeout(hideToast, TOAST_MS)
    }

    /* ---------------------------------------------------------------- */
    /* ✨ 提示词增强                                                     */
    /* ---------------------------------------------------------------- */

    function EnhanceButton(props) {
      const [busy, setBusy] = useState(false)
      const draftRef = useRef(props.draft)
      const phaseRef = useRef(props.phase)
      const actionsRef = useRef(props.inputActions)
      const sessionRef = useRef(props.sessionId)
      const busyRef = useRef(false)
      const aliveRef = useRef(true)
      const abortRef = useRef(null)
      draftRef.current = props.draft
      phaseRef.current = props.phase
      actionsRef.current = props.inputActions
      sessionRef.current = props.sessionId

      // 卸载就掐掉在途请求，别让回调再回来碰已经没了的输入框
      useEffect(function () {
        aliveRef.current = true
        return function () {
          aliveRef.current = false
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

        // 请求可能跑几十秒，期间用户会继续打字甚至会话都换了；
        // 记下发起时的会话与草稿，回来对不上就不许覆盖
        const sessionId = sessionRef.current
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller

        busyRef.current = true
        setBusy(true)
        try {
          const response = await fetch(endpoint(ENHANCE_ENDPOINT), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId, draft: text }),
            ...(controller === null ? {} : { signal: controller.signal }),
          })
          const payload = await response.json().catch(function () {
            return null
          })
          if (payload === null || payload.ok !== true) {
            toast(failureText(payload, response))
            return
          }
          const value = payload.value
          const rewritten = value !== null && typeof value === 'object' && typeof value.text === 'string' ? value.text : ''
          if (rewritten === '') {
            toast('模型没有返回内容，请重试')
            return
          }
          if (aliveRef.current === false) return
          if (sessionRef.current !== sessionId || draftRef.current !== text) {
            toast('草稿已经变了，没有覆盖；需要的话再点一次 ✨')
            return
          }
          const actions = actionsRef.current
          if (actions === null || actions === undefined || typeof actions.setDraft !== 'function') {
            toast('输入框当前不可写，请重试')
            return
          }
          actions.setDraft(rewritten)
          focusEditor()
          toast('已改写为结构化提示词', {
            label: '撤销',
            run: function () {
              if (aliveRef.current === false) return
              // 改写完用户又编辑过，撤销会把新写的内容也吞掉
              if (draftRef.current !== rewritten) {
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
        } catch (error) {
          if (aliveRef.current === false) return
          if (controller !== null && controller.signal.aborted === true) return
          toast('改写失败：' + messageOf(error))
        } finally {
          if (controller !== null && abortRef.current === controller) abortRef.current = null
          busyRef.current = false
          if (aliveRef.current !== false) setBusy(false)
        }
      }, [])

      return h('button', {
        type: 'button',
        className: 'dsh-phl-btn',
        'data-busy': busy ? 'true' : 'false',
        title: busy ? '正在改写…' : '✨ 用当前会话模型把草稿改写成结构化提示词',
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

        function renderList() {
          formOpen = false
          headTitle.textContent = '常用提示词'
          addButton.style.display = ''
          body.textContent = ''

          const list = readTemplates()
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

          function commit() {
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
            if (!editing && readTemplates().length >= MAX_TEMPLATES) {
              toast('最多存 ' + MAX_TEMPLATES + ' 条模板，先删几条再添')
              return
            }
            const saved = saveTemplate({
              id: editing ? item.id : templateId(),
              title: title,
              hint: hintInput.value.trim(),
              body: text,
            })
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
          const removed = removeTemplate(item.id)
          if (removed === null) return
          renderList()
          toast('已删除模板「' + item.title + '」', {
            label: '撤销',
            run: function () {
              restoreTemplate(removed.item, removed.index)
              renderList()
            },
          })
        }

        renderList()

        document.body.appendChild(panel)
        place()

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
          '用当前会话的模型把草稿改写成结构化提示词：角色与目标、上下文与约束、可执行步骤、输出格式、验收标准。', prefs),
        option('templates', '📋 提示词模板',
          '在输入框动作行打开常用提示词面板。内置 5 条起步模板（代码审查 / 解释代码 / 写测试 / 找边界情况 / 重构建议），可以自己增删改。', prefs))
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
    /* 样式                                                             */
    /* ---------------------------------------------------------------- */

    const CSS = [
      '.dsh-phl-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#5b5b5b);cursor:pointer;line-height:1}',
      '.dsh-phl-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06))}',
      '.dsh-phl-btn:disabled{opacity:.4;cursor:default}',
      '.dsh-phl-glyph{font-size:14px;line-height:1}',
      '.dsh-phl-btn[data-busy="true"] .dsh-phl-glyph{animation:dsh-phl-pulse 1.2s ease-in-out infinite}',
      '@keyframes dsh-phl-pulse{0%,100%{opacity:1}50%{opacity:.35}}',
      '.dsh-phl-panel{position:fixed;z-index:2147483000;display:flex;flex-direction:column;gap:2px;padding:8px;border-radius:12px;border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.1));background:var(--dsw-alias-bg-elevated,#fff);box-shadow:0 12px 32px rgba(0,0,0,.16);font-size:13px}',
      '.dsh-phl-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 8px 6px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}',
      '.dsh-phl-panel-tools{display:inline-flex;align-items:center;gap:8px;font-weight:400}',
      '.dsh-phl-body{display:flex;flex-direction:column;gap:2px;max-height:min(52vh,360px);overflow-y:auto}',
      '.dsh-phl-row{display:flex;align-items:center;gap:4px;border-radius:8px}',
      '.dsh-phl-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}',
      '.dsh-phl-row-main{display:flex;flex-direction:column;align-items:flex-start;gap:2px;flex:1 1 auto;min-width:0;padding:7px 8px;border:0;border-radius:8px;background:transparent;text-align:left;cursor:pointer;font:inherit;color:inherit}',
      '.dsh-phl-row-title{font-weight:500;color:var(--dsw-alias-label-primary,#111)}',
      '.dsh-phl-row-hint{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.dsh-phl-row-tools{display:inline-flex;gap:2px;flex:0 0 auto;padding-right:6px;opacity:0;transition:opacity .12s ease}',
      '.dsh-phl-row:hover .dsh-phl-row-tools,.dsh-phl-row:focus-within .dsh-phl-row-tools{opacity:1}',
      '.dsh-phl-tool{border:0;border-radius:6px;padding:4px 7px;background:transparent;color:var(--dsw-alias-label-secondary,#5b5b5b);font:inherit;font-size:11px;line-height:1.2;cursor:pointer}',
      '.dsh-phl-tool:hover{background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.1))}',
      '.dsh-phl-empty{padding:12px 8px;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.dsh-phl-form{display:flex;flex-direction:column;gap:6px;padding:2px 4px 4px}',
      '.dsh-phl-field{box-sizing:border-box;width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.14));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:inherit;font-size:13px;outline:none}',
      '.dsh-phl-field:focus{border-color:var(--dsw-alias-label-secondary,#5b5b5b)}',
      '.dsh-phl-field-body{min-height:92px;resize:vertical;line-height:1.5}',
      '.dsh-phl-form-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px}',
      '.dsh-phl-primary{border:1px solid var(--dsw-alias-border-secondary,rgba(0,0,0,.14));border-radius:8px;padding:5px 12px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111);font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.dsh-phl-primary:hover{background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.1))}',
      '.dsh-phl-toast{position:fixed;left:50%;bottom:48px;z-index:2147483001;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 48px));padding:9px 14px;border-radius:10px;background:var(--dsw-alias-bg-inverse,#1f1f1f);color:var(--dsw-alias-label-inverse,#fff);box-shadow:0 10px 28px rgba(0,0,0,.22);font-size:13px;line-height:1.45;opacity:0;transform:translate(-50%,8px);pointer-events:none;transition:opacity .16s ease,transform .16s ease}',
      '.dsh-phl-toast.is-on{opacity:1;transform:translate(-50%,0);pointer-events:auto}',
      '.dsh-phl-toast-action{border:0;background:transparent;color:inherit;font:inherit;font-weight:600;text-decoration:underline;cursor:pointer;padding:0}',
      '.dsh-phl-settings{display:flex;flex-direction:column;gap:10px;padding:4px 0}',
      '.dsh-phl-settings-note{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.dsh-phl-option{display:flex;align-items:flex-start;gap:10px;cursor:pointer}',
      '.dsh-phl-check{margin:3px 0 0;width:14px;height:14px;flex:0 0 auto}',
      '.dsh-phl-option-text{display:flex;flex-direction:column;gap:2px}',
      '.dsh-phl-option-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,#111)}',
      '.dsh-phl-option-desc{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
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
      inject: ['slots'],
      apply(ctx) {
        if (typeof document !== 'undefined' && document.getElementById(STYLE_ID) === null) injectStyle()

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
