/*!
 * Mudrik AI — website chat widget
 *
 * <script src="https://YOUR-APP/widget.js"
 *         data-webhook="https://YOUR-APP/api/webhook/website/CHANNEL_ID"
 *         data-lang="ar"            (optional: ar | en — defaults to the page language)
 *         data-color="#031E25"      (optional: accent color)
 *         data-position="right"     (optional: right | left)
 *         data-title="..."          (optional: header title — defaults to the business name)
 *         async></script>
 */
(function () {
  'use strict'

  var script = document.currentScript
  if (!script) return
  var webhook = script.getAttribute('data-webhook')
  if (!webhook) {
    console.warn('[Mudrik] Missing data-webhook attribute on widget script.')
    return
  }

  // Avoid mounting twice if the snippet is pasted more than once
  window.__advertemaWidgets = window.__advertemaWidgets || {}
  if (window.__advertemaWidgets[webhook]) return
  window.__advertemaWidgets[webhook] = true

  var pageLang = (document.documentElement.getAttribute('lang') || '').toLowerCase()
  var lang = script.getAttribute('data-lang') || (pageLang.indexOf('ar') === 0 ? 'ar' : 'en')
  if (lang !== 'ar' && lang !== 'en') lang = 'en'
  var color = script.getAttribute('data-color') || '#031E25'
  if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) color = '#031E25'
  var side = script.getAttribute('data-position') === 'left' ? 'left' : 'right'
  var customTitle = script.getAttribute('data-title')

  var TEXT = {
    ar: {
      open: 'افتح المحادثة',
      close: 'إغلاق',
      greeting: 'أهلاً بك! كيف يمكننا مساعدتك اليوم؟',
      placeholder: 'اكتب رسالتك...',
      send: 'إرسال',
      online: 'متصل الآن',
      error: 'حدثت مشكلة في الاتصال. حاول مرة أخرى بعد قليل.',
      busy: 'أرسلت رسائل كثيرة بسرعة. انتظر دقيقة ثم حاول مرة أخرى.',
      unavailable: 'الخدمة غير متاحة حالياً. سيتواصل معك فريقنا قريباً.',
      powered: 'مدعوم من Mudrik AI',
    },
    en: {
      open: 'Open chat',
      close: 'Close',
      greeting: 'Hi there! How can we help you today?',
      placeholder: 'Type your message...',
      send: 'Send',
      online: 'Online now',
      error: 'Connection problem. Please try again in a moment.',
      busy: "You're sending messages too fast. Please wait a minute.",
      unavailable: 'Chat is unavailable right now. Our team will get back to you soon.',
      powered: 'Powered by Mudrik AI',
    },
  }[lang]

  var storageKey = 'advertema:' + webhook
  var MAX_STORED = 50

  function loadState() {
    try {
      var raw = window.localStorage.getItem(storageKey)
      if (raw) return JSON.parse(raw)
    } catch {
      // storage unavailable (private mode, blocked cookies) — run without persistence
    }
    return null
  }

  function saveState() {
    try {
      state.messages = state.messages.slice(-MAX_STORED)
      window.localStorage.setItem(storageKey, JSON.stringify(state))
    } catch {
      // storage unavailable (private mode, blocked cookies) — run without persistence
    }
  }

  function randomId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID()
    var s = ''
    for (var i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16)
    return s
  }

  var state = loadState() || { visitorId: randomId(), conversationId: null, messages: [] }
  if (!state.messages) state.messages = []

  // The widget's tokens: the dashboard's palette (app/globals.css), restated
  // here because this file runs on clients' sites, outside the app's CSS.
  // The accent is the client's data-color; the default is the brand ink.
  var TOKENS =
    '--accent:' + color + ';--on-accent:#fff;' +
    '--surface:#fff;--canvas:#F4F8F9;--ink:#031E25;--muted:#4F5F63;--border:#E6EDEF;--input:#93A5AA;' +
    // The error tone: dusty rose ink on a rose wash (6.6:1)
    '--notice-bg:#f5e4e7;--notice-ink:#8e2f45;--unread:#8e2f45;' +
    '--shadow:0 1px 2px rgba(3,30,37,.04),0 8px 24px rgba(3,30,37,.05);' +
    // Glass: the panel sits on any client's site, so its fill is set for the
    // worst backdrop (pure black): 0.9 keeps muted text at 4.8:1
    '--glass:rgba(255,255,255,.9);--glass-solid:#fff;--glass-border:#E6EDEF;' +
    '--glass-shadow:0 1px 2px rgba(3,30,37,.04),0 8px 24px rgba(3,30,37,.05);' +
    '--fast:160ms;--base:280ms;--slow:480ms;--spring-d:700ms;--slide:28px;' +
    '--ease:cubic-bezier(.22,1,.36,1);--spring:cubic-bezier(.34,1.56,.64,1)'

  var CSS =
    ':host{all:initial}' +
    '*{box-sizing:border-box;font-family:inherit}' +
    '.root{' + TOKENS + ';position:fixed;bottom:20px;' + side + ':20px;z-index:2147483000;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,Arial,sans-serif;font-size:14px;line-height:1.5;color:var(--ink)}' +
    '.bubble{width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;background:var(--accent);color:var(--on-accent);display:flex;align-items:center;justify-content:center;box-shadow:var(--shadow);transition:transform var(--base) var(--spring)}' +
    '.bubble:hover{transform:scale(1.08)}' +
    '.bubble:active{transform:scale(.95)}' +
    '.bubble{position:relative}' +
    '.bubble.unread::after{content:"";position:absolute;top:2px;inset-inline-end:2px;width:12px;height:12px;border-radius:50%;background:var(--unread);border:2px solid var(--surface);animation:pop var(--base) var(--spring) both}' +
    '.bubble:focus-visible,.icon-btn:focus-visible,.send:focus-visible{outline:2px solid var(--accent);outline-offset:2px}' +
    '.bubble svg{width:26px;height:26px}' +
    '.panel{position:absolute;bottom:72px;' + side + ':0;width:370px;max-width:calc(100vw - 40px);height:540px;max-height:calc(100vh - 110px);background:var(--glass);border:1px solid var(--glass-border);border-radius:16px;box-shadow:var(--glass-shadow);-webkit-backdrop-filter:blur(20px) saturate(1.7);backdrop-filter:blur(20px) saturate(1.7);display:flex;flex-direction:column;overflow:hidden;transform-origin:bottom ' + side + ';animation:open var(--spring-d) var(--spring) both,fade var(--base) var(--ease) both}' +
    '@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){.panel{background:var(--glass-solid)}}' +
    '.panel[hidden]{display:none}' +
    '.header{background:var(--accent);color:var(--on-accent);padding:12px 16px;display:flex;align-items:center;gap:10px}' +
    '.mark{display:block;height:28px;width:38px;flex-shrink:0}' +
    '.head-text{flex:1;min-width:0}' +
    '.title{font-weight:700;font-size:15px;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.status{font-size:12px;opacity:.85;margin:0}' +
    '.icon-btn{background:transparent;border:0;color:inherit;cursor:pointer;padding:4px;border-radius:6px;display:flex}' +
    '.icon-btn:hover{background:rgba(255,255,255,.15)}' +
    '.icon-btn svg{width:20px;height:20px}' +
    '.messages{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:8px}' +
    '.msg{max-width:82%;padding:9px 12px;border-radius:14px;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere}' +
    // Each message springs in from its own side (mirrored in Arabic); a long history animates only its last few
    '.msg:nth-last-child(-n+9){animation:slide var(--spring-d) var(--spring) both,fade var(--base) var(--ease) both}' +
    '.msg.user{align-self:flex-end;background:var(--accent);color:var(--on-accent);border-end-end-radius:4px;--from:var(--slide);transform-origin:right bottom}' +
    '.msg.assistant,.msg.agent{align-self:flex-start;background:var(--surface);border:1px solid var(--border);border-end-start-radius:4px;--from:calc(var(--slide) * -1);transform-origin:left bottom}' +
    '[dir=rtl] .msg.user{--from:calc(var(--slide) * -1);transform-origin:left bottom}' +
    '[dir=rtl] .msg.assistant,[dir=rtl] .msg.agent{--from:var(--slide);transform-origin:right bottom}' +
    '.msg.notice{align-self:center;background:var(--notice-bg);color:var(--notice-ink);font-size:13px;text-align:center}' +
    '.typing{align-self:flex-start;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:12px 14px;display:flex;gap:4px;animation:rise var(--base) var(--ease) both}' +
    '.typing span{width:6px;height:6px;border-radius:50%;background:var(--muted);animation:blink 1.2s infinite}' +
    '.typing span:nth-child(2){animation-delay:.2s}.typing span:nth-child(3){animation-delay:.4s}' +
    '@keyframes blink{0%,80%,100%{opacity:.3}40%{opacity:1}}' +
    '@keyframes open{from{transform:translateY(16px) scale(.92)}}' +
    '@keyframes fade{from{opacity:0}}' +
    '@keyframes rise{from{opacity:0;transform:translateY(6px)}}' +
    '@keyframes slide{from{transform:translateX(var(--from)) scale(.94)}}' +
    '@keyframes pop{from{opacity:0;transform:scale(.6)}}' +
    // A damped spring (the dashboard's --motion-spring) where linear() exists
    '@supports (animation-timing-function:linear(0,1)){.root{--spring:linear(0,0.061,0.211,0.403,0.602,0.782,0.929,1.037,1.106,1.14,1.147,1.135,1.111,1.082,1.053,1.028,1.007,0.992,0.983,0.979,0.978,0.981,0.984,0.989,0.993,0.997,0.999,1.001,1)}}' +
    '.form{display:flex;gap:8px;padding:10px;border-top:1px solid var(--border)}' +
    '.input{flex:1;resize:none;border:1px solid var(--input);border-radius:10px;padding:9px 12px;font-size:14px;max-height:110px;outline:none;color:var(--ink);background:var(--surface)}' +
    '.input:focus{border-color:var(--accent)}' +
    '.send{border:0;border-radius:10px;background:var(--accent);color:var(--on-accent);padding:0 14px;cursor:pointer;display:flex;align-items:center;transition:transform var(--fast) var(--ease),opacity var(--fast)}' +
    '.send:not(:disabled):active{transform:scale(.94)}' +
    '.send:disabled{opacity:.5;cursor:default}' +
    '.send svg{width:18px;height:18px}' +
    '[dir=rtl] .send svg{transform:scaleX(-1)}' +
    '.footer{text-align:center;font-size:11px;color:var(--muted);padding:0 0 8px}' +
    '@media (max-width:480px){.root{bottom:12px;' + side + ':12px}.panel{width:calc(100vw - 24px);max-width:none;height:calc(100vh - 100px)}}' +
    '@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}'

  // public/brand/mudrik-mark.svg, inlined: a CSS mask pointing at our host
  // would be a cross-origin load from the client's site. 28px tall, never less.
  var MARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="677.51 151.44 337.58 250.33" width="100%" height="100%" fill="currentColor" focusable="false"><path d="M 1005.050781 401.644531 L 979.085938 401.75 L 979.085938 178.945312 L 1005.253906 153.308594 C 1006.8125 151.78125 1009.472656 151.4375 1011.238281 152.164062 C 1013.089844 152.921875 1015.09375 154.859375 1015.09375 157.511719 L 1015.082031 391.515625 C 1015.078125 396.882812 1010.324219 401.621094 1005.050781 401.644531 "/><path d="M 712.5625 401.535156 L 688.054688 401.699219 C 682.382812 401.738281 677.511719 397.144531 677.511719 391.125 L 677.511719 157.40625 C 677.511719 154.914062 679.742188 152.949219 681.285156 152.339844 C 683.125 151.609375 686.046875 152.195312 687.636719 153.742188 L 712.558594 178.058594 Z M 712.5625 401.535156 "/><path d="M 903.640625 401.761719 L 903.625 252.902344 L 938.710938 218.617188 L 938.734375 401.738281 Z M 903.640625 401.761719 "/><path d="M 788.011719 401.75 L 752.949219 401.726562 L 752.957031 217.546875 L 788.007812 251.761719 Z M 788.011719 401.75 "/><path d="M 863.28125 401.738281 L 828.367188 401.769531 L 828.371094 291.464844 C 838.105469 301.167969 852.78125 301.773438 863.273438 292.742188 Z M 863.28125 401.738281 "/></svg>'

  var ICON_CHAT =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>'
  var ICON_CLOSE =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
  var ICON_SEND =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/></svg>'

  function el(tag, className, attrs) {
    var node = document.createElement(tag)
    if (className) node.className = className
    if (attrs) for (var k in attrs) node.setAttribute(k, attrs[k])
    return node
  }

  function mount(info) {
    var host = el('div', null, { id: 'advertema-chat-widget' })
    var shadow = host.attachShadow({ mode: 'open' })
    var style = el('style')
    style.textContent = CSS
    shadow.appendChild(style)

    var root = el('div', 'root', { dir: lang === 'ar' ? 'rtl' : 'ltr', lang: lang })

    var panel = el('div', 'panel', { role: 'dialog', 'aria-label': customTitle || info.client.name })
    panel.hidden = true

    var header = el('div', 'header')
    var mark = el('span', 'mark', { 'aria-hidden': 'true' })
    mark.innerHTML = MARK_SVG
    header.appendChild(mark)
    var headText = el('div', 'head-text')
    var title = el('p', 'title')
    title.textContent = customTitle || info.client.name
    var status = el('p', 'status')
    status.textContent = TEXT.online
    headText.appendChild(title)
    headText.appendChild(status)
    var closeBtn = el('button', 'icon-btn', { type: 'button', 'aria-label': TEXT.close })
    closeBtn.innerHTML = ICON_CLOSE
    header.appendChild(headText)
    header.appendChild(closeBtn)

    var list = el('div', 'messages', { role: 'log', 'aria-live': 'polite' })

    var form = el('form', 'form')
    var input = el('textarea', 'input', { rows: '1', placeholder: TEXT.placeholder, 'aria-label': TEXT.placeholder, maxlength: '2000' })
    var sendBtn = el('button', 'send', { type: 'submit', 'aria-label': TEXT.send })
    sendBtn.innerHTML = ICON_SEND
    form.appendChild(input)
    form.appendChild(sendBtn)

    var footer = el('div', 'footer')
    footer.textContent = TEXT.powered

    panel.appendChild(header)
    panel.appendChild(list)
    panel.appendChild(form)
    panel.appendChild(footer)

    var bubble = el('button', 'bubble', { type: 'button', 'aria-label': TEXT.open, 'aria-expanded': 'false' })
    bubble.innerHTML = ICON_CHAT

    root.appendChild(panel)
    root.appendChild(bubble)
    shadow.appendChild(root)
    document.body.appendChild(host)

    var typing = null
    var sending = false

    function addMessage(role, content) {
      var node = el('div', 'msg ' + role)
      node.textContent = content // textContent keeps replies from injecting HTML
      list.appendChild(node)
      list.scrollTop = list.scrollHeight
    }

    function setTyping(on) {
      if (on && !typing) {
        typing = el('div', 'typing', { 'aria-hidden': 'true' })
        typing.appendChild(el('span'))
        typing.appendChild(el('span'))
        typing.appendChild(el('span'))
        list.appendChild(typing)
        list.scrollTop = list.scrollHeight
      } else if (!on && typing) {
        typing.remove()
        typing = null
      }
    }

    // The client's configured welcome message, if the server sent one
    addMessage('assistant', info.welcomeMessage || TEXT.greeting)
    for (var i = 0; i < state.messages.length; i++) {
      addMessage(state.messages[i].role, state.messages[i].content)
    }

    // Human agents reply from the dashboard asynchronously. A DB trigger
    // broadcasts each agent message over Supabase Realtime to a topic only this
    // visitor knows (conversation id + their random visitor id).
    function showAgentMessage(m) {
      if (!m || !m.id) return
      state.seenAgent = state.seenAgent || []
      if (m.created_at && (!state.agentCursor || m.created_at > state.agentCursor)) {
        state.agentCursor = m.created_at
      }
      if (state.seenAgent.indexOf(m.id) !== -1) return
      state.seenAgent.push(m.id)
      state.seenAgent = state.seenAgent.slice(-100)
      addMessage('agent', m.content)
      state.messages.push({ role: 'agent', content: m.content })
      if (panel.hidden) bubble.classList.add('unread')
      saveState()
    }

    // One-off catch-up for replies sent while this visitor was disconnected
    function syncMissedReplies() {
      if (!state.conversationId) return
      var url =
        webhook +
        (webhook.indexOf('?') === -1 ? '?' : '&') +
        'conversationId=' + encodeURIComponent(state.conversationId) +
        '&visitorId=' + encodeURIComponent(state.visitorId) +
        (state.agentCursor ? '&after=' + encodeURIComponent(state.agentCursor) : '')
      fetch(url)
        .then(function (res) {
          return res.json()
        })
        .then(function (data) {
          if (!data || !data.ok || !data.messages) return
          for (var j = 0; j < data.messages.length; j++) showAgentMessage(data.messages[j])
        })
        .catch(function () {})
    }

    // Minimal Phoenix-protocol client for Supabase Realtime broadcast, so the
    // widget doesn't have to ship supabase-js
    var socket = null
    var socketTopic = null
    var heartbeat = null
    var reconnectDelay = 1000
    var ref = 0

    function send(ws, message) {
      ref += 1
      message.ref = String(ref)
      ws.send(JSON.stringify(message))
    }

    function connectRealtime() {
      var rt = info.realtime
      if (!rt || !rt.url || !rt.apiKey || !state.conversationId || !window.WebSocket) return
      var topic = 'realtime:widget:' + state.conversationId + ':' + state.visitorId
      if (socket && socketTopic === topic) return
      if (socket) socket.close()

      var ws = new WebSocket(rt.url + '?apikey=' + encodeURIComponent(rt.apiKey) + '&vsn=1.0.0')
      socket = ws
      socketTopic = topic

      ws.onopen = function () {
        reconnectDelay = 1000
        send(ws, {
          topic: topic,
          event: 'phx_join',
          payload: { config: { broadcast: { self: false }, presence: { key: '' }, private: false } },
        })
        clearInterval(heartbeat)
        heartbeat = setInterval(function () {
          if (ws.readyState === 1) send(ws, { topic: 'phoenix', event: 'heartbeat', payload: {} })
        }, 25000)
        syncMissedReplies()
      }

      ws.onmessage = function (e) {
        var msg
        try {
          msg = JSON.parse(e.data)
        } catch {
          return
        }
        if (msg.topic === topic && msg.event === 'broadcast' && msg.payload && msg.payload.event === 'agent_message') {
          showAgentMessage(msg.payload.payload)
        }
      }

      ws.onclose = function () {
        clearInterval(heartbeat)
        if (socket !== ws) return // replaced by a newer connection
        socket = null
        socketTopic = null
        setTimeout(connectRealtime, reconnectDelay)
        reconnectDelay = Math.min(reconnectDelay * 2, 30000)
      }
    }

    connectRealtime()

    function setOpen(open) {
      panel.hidden = !open
      if (open) bubble.classList.remove('unread')
      bubble.setAttribute('aria-expanded', String(open))
      bubble.innerHTML = open ? ICON_CLOSE : ICON_CHAT
      bubble.setAttribute('aria-label', open ? TEXT.close : TEXT.open)
      if (open) {
        list.scrollTop = list.scrollHeight
        input.focus()
      }
    }

    bubble.addEventListener('click', function () {
      setOpen(panel.hidden)
    })
    closeBtn.addEventListener('click', function () {
      setOpen(false)
      bubble.focus()
    })
    panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        setOpen(false)
        bubble.focus()
      }
    })

    input.addEventListener('input', function () {
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 110) + 'px'
    })
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        if (form.requestSubmit) form.requestSubmit()
        else form.dispatchEvent(new Event('submit', { cancelable: true }))
      }
    })

    form.addEventListener('submit', function (e) {
      e.preventDefault()
      var text = input.value.trim()
      if (!text || sending) return

      sending = true
      sendBtn.disabled = true
      input.value = ''
      input.style.height = 'auto'
      addMessage('user', text)
      state.messages.push({ role: 'user', content: text })
      saveState()
      setTyping(true)

      fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: text,
          visitorId: state.visitorId,
          conversationId: state.conversationId,
        }),
      })
        .then(function (res) {
          return res.json().catch(function () {
            return { ok: false }
          })
        })
        .then(function (data) {
          if (data.conversationId && data.conversationId !== state.conversationId) {
            state.conversationId = data.conversationId
            connectRealtime()
          }
          if (data.ok) {
            // reply is null once a human agent has taken over the chat
            if (data.reply) {
              addMessage('assistant', data.reply)
              state.messages.push({ role: 'assistant', content: data.reply })
            }
          } else if (data.error === 'rate_limited') {
            addMessage('notice', TEXT.busy)
          } else if (data.error === 'limit_reached' || data.error === 'inactive' || data.error === 'ai_unavailable') {
            addMessage('notice', TEXT.unavailable)
          } else {
            addMessage('notice', TEXT.error)
          }
          saveState()
        })
        .catch(function () {
          addMessage('notice', TEXT.error)
        })
        .then(function () {
          setTyping(false)
          sending = false
          sendBtn.disabled = false
          input.focus()
        })
    })
  }

  function start() {
    fetch(webhook, { method: 'GET' })
      .then(function (res) {
        return res.json()
      })
      .then(function (info) {
        if (!info || !info.ok) {
          console.warn('[Mudrik] Chat channel is not available:', info && info.error)
          return
        }
        mount(info)
      })
      .catch(function (err) {
        console.warn('[Mudrik] Could not reach chat server.', err)
      })
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start)
  } else {
    start()
  }
})()
