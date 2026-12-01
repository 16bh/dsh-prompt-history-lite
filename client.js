/**
 * dsh-prompt-history-lite — 客户端侧。
 *
 * 只做三件事：
 *   1. 空输入时按 ↑ 召回上一条发送过的消息（宿主现算，本页首次按 ↑ 时拉一次，浏览结束失效）
 *   2. 输入框动作行的 ✨：调宿主用当前会话模型把草稿改写成结构化提示词
 *   3. 输入框动作行的 📋：常用提示词面板，点一行按光标位置写进草稿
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
    /*  五条起步模板：写死，不做增删改                                    */
    /* ---------------------------------------------------------------- */

    const TEMPLATES = [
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

    async function fetchHistory(sessionId) {
      try {
        const url = endpoint(HISTORY_ENDPOINT) + '?sessionId=' + encodeURIComponent(sessionId)
        const response = await fetch(url, { headers: { accept: 'application/json' } })
        const payload = await response.json()
        if (payload === null || payload.ok !== true || payload.value === undefined || payload.value === null) return []
        const prompts = payload.value.prompts
        if (!Array.isArray(prompts)) return []
        return prompts.filter(function (item) {
          return typeof item === 'string' && item !== ''
        })
      } catch (error) {
        return []
      }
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
      draftRef.current = props.draft
      phaseRef.current = props.phase
      actionsRef.current = props.inputActions
      sessionRef.current = props.sessionId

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

        busyRef.current = true
        setBusy(true)
        try {
          const response = await fetch(endpoint(ENHANCE_ENDPOINT), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionRef.current, draft: text }),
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
              const now = actionsRef.current
              if (now !== null && now !== undefined && typeof now.setDraft === 'function') {
                now.setDraft(text)
                focusEditor()
              }
            },
          })
        } catch (error) {
          toast('改写失败：' + messageOf(error))
        } finally {
          busyRef.current = false
          setBusy(false)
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
        head.textContent = '常用提示词'
        const hint = document.createElement('span')
        hint.className = 'dsh-phl-panel-hint'
        hint.textContent = '点一行插入草稿'
        head.appendChild(hint)
        panel.appendChild(head)

        TEMPLATES.forEach(function (item) {
          const row = document.createElement('button')
          row.type = 'button'
          row.className = 'dsh-phl-row'
          row.addEventListener('mousedown', function (event) {
            event.preventDefault()
          })
          const title = document.createElement('span')
          title.className = 'dsh-phl-row-title'
          title.textContent = item.title
          const desc = document.createElement('span')
          desc.className = 'dsh-phl-row-hint'
          desc.textContent = item.hint
          row.appendChild(title)
          row.appendChild(desc)
          row.addEventListener('click', function () {
            insert(item)
          })
          panel.appendChild(row)
        })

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

        // delta +1 = 更旧（列表是新→旧），-1 = 更新
        function step(delta) {
          if (browse === null) return
          const next = browse.index + delta
          // 已经翻到最旧的一条，继续按 ↑ 就停在这里（跟 bash 一样）
          if (next >= browse.prompts.length) return
          // 从最新再往回按 ↓，就把用户原来的草稿还给他，退出浏览
          if (next < 0) {
            const saved = browse.saved
            browse.index = -1
            browse.lastSet = saved
            browse.prompts = []
            writeDraft(saved)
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
          '在输入框动作行打开常用提示词面板：代码审查 / 解释代码 / 写测试 / 找边界情况 / 重构建议。', prefs))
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
      '.dsh-phl-panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:2px 8px 6px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}',
      '.dsh-phl-panel-hint{font-weight:400;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
      '.dsh-phl-row{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;padding:7px 8px;border:0;border-radius:8px;background:transparent;text-align:left;cursor:pointer}',
      '.dsh-phl-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}',
      '.dsh-phl-row-title{font-weight:500;color:var(--dsw-alias-label-primary,#111)}',
      '.dsh-phl-row-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}',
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
