(function () {
  'use strict'

  var $ = function (s) { return document.querySelector(s) }
  var $$ = function (s) { return Array.from(document.querySelectorAll(s)) }
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  var TB = window.TBReader
  var TR = TB.TRANSLATABLE

  // ── 云服务：只用一个 client，配置全部来自 publicConfig ──────────────
  var cfg = window.__WB_PUBLIC_CONFIG__
  var cloud = null
  var cloudReady = false
  if (cfg && cfg.endpoint && cfg.publishableKey && window.WorkBuddyCloud) {
    try {
      cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
        endpoint: cfg.endpoint,
        oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
        publishableKey: cfg.publishableKey,
      })
      cloudReady = true
    } catch (e) {
      console.warn('[cloud] init failed:', e && e.message)
    }
  }

  var state = {
    kind: 'html',          // html | pdf | text
    mode: 'bilingual',     // bilingual | original
    built: null,           // TBReader.build 的结果（原版文档 + 块）
    frame: null,
    scale: 1,
    blocks: [],
    pages: [],
    pageCount: 0,
    filename: '',
    data: null,
    currentPage: 1,
    pdf: null,
    session: null,
    guest: false,
    authMode: 'login',
    pendingOtp: null,
    overviewWords: [],
    overviewPacks: [],
  }

  // ── 通用 UI ───────────────────────────────────────────────────────
  var elapsedTimer = null
  function setStatus(msg, isError, rawText) {
    var el = $('#status')
    el.classList.remove('hidden', 'err')
    if (isError) el.classList.add('err')
    el.innerHTML = ''
    var p = document.createElement('div')
    p.textContent = msg
    el.appendChild(p)
    if (rawText) {
      var d = document.createElement('details')
      d.style.marginTop = '8px'
      var sm = document.createElement('summary')
      sm.textContent = '查看原始提取文本（生成失败时的降级内容）'
      sm.style.cursor = 'pointer'
      var pre = document.createElement('pre')
      pre.textContent = rawText.slice(0, 12000)
      pre.style.cssText = 'white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto;font-size:11px;margin:8px 0 0'
      d.appendChild(sm); d.appendChild(pre); el.appendChild(d)
    }
  }
  function hideStatus() { $('#status').classList.add('hidden') }
  function startElapsed(prefix) {
    stopElapsed()
    var t0 = Date.now()
    setStatus(prefix + '（已用 0 秒）')
    elapsedTimer = setInterval(function () {
      setStatus(prefix + '（已用 ' + Math.round((Date.now() - t0) / 1000) + ' 秒）')
    }, 1000)
  }
  function stopElapsed() { if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null } }

  function showBanner(msg, isError) {
    var b = $('#cloud-banner')
    b.classList.remove('hidden', 'err')
    if (isError) b.classList.add('err')
    b.textContent = msg
  }
  function setAccount(signedIn) {
    $('#account-label').textContent = signedIn ? '已登录' : '未登录'
    $('#btn-login').classList.toggle('hidden', signedIn)
    $('#btn-signout').classList.toggle('hidden', !signedIn)
    $('#btn-save').classList.toggle('hidden', !signedIn)
  }

  // ── 指标行 / 卡片状态 / 引擎状态 / 最近记录 ──────────────────────
  function setStatEl(sel, text) {
    var el = $(sel)
    if (!el) return
    el.textContent = text
    el.classList.toggle('is-empty', text === '—')
  }
  function setStats(o) {
    if (!$('#stat-pages')) return
    if (o.pages != null) setStatEl('#stat-pages', String(o.pages))
    if (o.blocks != null) setStatEl('#stat-blocks', String(o.blocks))
    if (o.coverage != null) setStatEl('#stat-coverage', o.coverage + '%')
    if (o.time != null) setStatEl('#stat-time', (o.time / 1000).toFixed(1) + 's')
  }
  function resetStats() {
    if (!$('#stat-pages')) return
    ;['#stat-pages', '#stat-blocks', '#stat-coverage', '#stat-time'].forEach(function (s) { setStatEl(s, '—') })
  }
  function setCardStatus(kind, text) {
    var el = $('#card-status')
    if (!el) return
    el.classList.toggle('is-busy', kind === 'busy')
    el.innerHTML = '<i></i>' + esc(text)
  }
  async function pingEngine() {
    var dot = $('#engine-dot'); var label = $('#engine-status')
    if (!dot || !label) return
    try {
      var r = await fetch('/api/health')
      var j = await r.json()
      var ok = !!(j && j.keyConfigured)
      label.textContent = ok ? 'deepseek-chat · online' : 'api key 未配置'
      dot.classList.toggle('is-off', !ok)
    } catch (e) {
      label.textContent = 'backend offline'
      dot.classList.add('is-off')
    }
  }

  async function loadRecents() {
    var box = $('#recent-list')
    if (!box) return
    if (!cloudReady || !state.session) { box.innerHTML = '<p class="side-empty">登录后显示最近记录</p>'; return }
    try {
      var r = await db().from('lessons').select('id,name,created_at').order('created_at', { ascending: false })
      var rows = (r.data || []).slice(0, 4)
      if (!rows.length) { box.innerHTML = '<p class="side-empty">还没有保存过课件</p>'; return }
      box.innerHTML = ''
      rows.forEach(function (l) {
        var b = document.createElement('button')
        b.type = 'button'
        b.className = 'recent-item'
        b.textContent = l.name
        b.title = l.name
        b.addEventListener('click', function () { openRecent(l) })
        box.appendChild(b)
      })
    } catch (e) {
      box.innerHTML = '<p class="side-empty">读取失败</p>'
    }
  }

  async function openRecent(lesson) {
    try {
      var r = await db().from('review_packs').select('payload').eq('lesson_id', lesson.id)
      var p = r.data && r.data[0] && r.data[0].payload
      if (!p) { setStatus('这条记录没有存档内容。', true); return }
      $$('.navlink').forEach(function (x) { x.classList.toggle('is-active', x.dataset.view === 'workbench') })
      $('#view-workbench').classList.remove('hidden')
      $('#view-overview').classList.add('hidden')
      openPack(p, { name: lesson.name, source_name: '云端记录' })
    } catch (e) {
      setStatus('打开记录失败：' + e.message, true)
    }
  }

  // ── 视图切换 ─────────────────────────────────────────────────────
  $$('.navlink').forEach(function (t) {
    t.addEventListener('click', function () {
      $$('.navlink').forEach(function (x) { x.classList.toggle('is-active', x === t) })
      var v = t.dataset.view
      $('#view-workbench').classList.toggle('hidden', v !== 'workbench')
      $('#view-overview').classList.toggle('hidden', v !== 'overview')
      if (v === 'overview') loadCourses()
    })
  })

  // 结果区两个子视图：双语课件（默认）/ 复习包
  $$('.rtab').forEach(function (t) {
    t.addEventListener('click', function () {
      $$('.rtab').forEach(function (x) { x.classList.toggle('is-active', x === t) })
      var v = t.dataset.rtab
      $('#rview-reader').classList.toggle('hidden', v !== 'reader')
      $('#rview-review').classList.toggle('hidden', v !== 'review')
      if (v === 'reader' && state.kind === 'html' && state.frame) layoutReader()
    })
  })

  // ── 认证 ─────────────────────────────────────────────────────────
  function showAuth() { $('#auth-view').classList.remove('hidden') }
  function hideAuth() { $('#auth-view').classList.add('hidden') }
  function showAuthError(msg) { $('#auth-error').textContent = msg }

  $('#btn-login').addEventListener('click', function () { showAuthError(''); showAuth() })
  $('#auth-view').addEventListener('click', function (e) { if (e.target === $('#auth-view')) hideAuth() })

  $$('.auth-tab').forEach(function (t) {
    t.addEventListener('click', function () {
      state.authMode = t.dataset.mode
      $$('.auth-tab').forEach(function (x) { x.classList.toggle('is-active', x === t) })
      $('#otp-field').classList.toggle('hidden', state.authMode !== 'signup')
      $('#auth-password').setAttribute('autocomplete', state.authMode === 'signup' ? 'new-password' : 'current-password')
      $('#btn-auth-submit').textContent = state.authMode === 'signup' ? '注册并登录' : '登录'
      showAuthError('')
    })
  })

  $('#btn-send-code').addEventListener('click', async function () {
    var email = $('#auth-email').value.trim()
    if (!email) return showAuthError('请先填写邮箱')
    var btn = $('#btn-send-code')
    btn.disabled = true
    var sent = await cloud.auth.sendOtp({ email })
    btn.disabled = false
    if (sent.error) return showAuthError(sent.error.message || '验证码发送失败')
    state.pendingOtp = { email: email, verificationId: sent.data.verificationId, isExistingUser: sent.data.isExistingUser }
    showAuthError('验证码已发送，请查收邮箱后填写。')
  })

  $('#btn-auth-submit').addEventListener('click', async function () {
    var email = $('#auth-email').value.trim()
    var password = $('#auth-password').value
    if (!email || !password) return showAuthError('请填写邮箱和密码')
    showAuthError('')
    var btn = $('#btn-auth-submit')
    btn.disabled = true
    try {
      if (state.authMode === 'login') {
        var r = await cloud.auth.signInWithPassword({ email: email, password: password })
        if (r.error || !r.data) return showAuthError('邮箱或密码不正确')
        await onSignedIn(r.data)
      } else {
        var pending = state.pendingOtp
        var token = $('#auth-code').value.trim()
        if (!pending || pending.email !== email) return showAuthError('请先为当前邮箱获取验证码')
        if (!token) return showAuthError('请填写邮箱验证码')
        var completed = await cloud.auth.verifyOtp({
          email: pending.email,
          verificationId: pending.verificationId,
          isExistingUser: pending.isExistingUser,
          token: token,
          password: pending.isExistingUser ? undefined : password,
        })
        if (completed.error) return showAuthError(completed.error.message || '验证失败，请重试')
        var s = await cloud.auth.getSession()
        if (!s.data) return showAuthError('验证成功但未建立会话，请再登录一次')
        await onSignedIn(s.data)
      }
    } catch (e) {
      showAuthError(e.message || '操作失败，请重试')
    } finally {
      btn.disabled = false
    }
  })

  $('#btn-guest').addEventListener('click', function () {
    state.guest = true
    hideAuth()
    showBanner('游客模式：本次生成不会保存到课程，考前总览需要登录后使用。')
  })

  $('#btn-signout').addEventListener('click', async function () {
    await cloud.auth.signOut()
    state.session = null
    state.guest = false
    setAccount(false)
    showAuth()
  })

  async function onSignedIn(session) {
    state.session = session
    state.guest = false
    setAccount(true)
    hideAuth()
    $('#cloud-banner').classList.add('hidden')
    await loadCourses()
    await loadRecents()
  }

  // ── 文件导入 ─────────────────────────────────────────────────────
  function guessLesson(name) {
    var m = name.match(/(?:L|lesson|lecture|course)[_\s-]*(\d{1,2})/i)
    return m ? ((/course/i.test(m[0]) ? 'Course ' : 'L') + m[1].padStart(2, '0')) : name.replace(/\.(html?|pdf)$/i, '')
  }

  var dropzone = $('#dropzone')
  ;['dragenter', 'dragover'].forEach(function (ev) {
    dropzone.addEventListener(ev, function (e) { e.preventDefault(); dropzone.classList.add('is-over') })
  })
  ;['dragleave', 'drop'].forEach(function (ev) {
    dropzone.addEventListener(ev, function (e) { e.preventDefault(); dropzone.classList.remove('is-over') })
  })
  dropzone.addEventListener('drop', function (e) {
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]
    if (f) ingest(f)
  })
  $('#file-input').addEventListener('change', function (e) {
    var f = e.target.files[0]
    if (f) ingest(f)
  })

  async function ingest(file) {
    resetResult()
    setStatus('正在解析 ' + file.name + ' …')
    try {
      var blocks, pageCount, pages
      if (/\.pdf$/i.test(file.name)) {
        var out = await readPdf(file)
        state.kind = 'pdf'
        state.pdf = out.pdf
        state.built = null
        state.frame = null
        blocks = out.blocks
        pageCount = out.pageCount
        pages = []
        for (var i = 1; i <= pageCount; i++) pages.push({ page: i, label: '', anchor: 'pdf-page-' + i })
        $('#reader-note').textContent = 'PDF：上为原页面图，下为逐句译文（版式只保真到页面图）'
      } else {
        var text = await file.text()
        var built = TB.build(text)
        state.kind = 'html'
        state.pdf = null
        state.built = built
        blocks = built.blocks
        pageCount = built.pageCount
        pages = built.pages
        $('#reader-note').textContent = built.kind === 'bundle'
          ? '已重建原版版式 · 术语保留英文 · 代码块不译'
          : '普通 HTML 课件 · 术语保留英文 · 代码块不译'
      }
      state.blocks = blocks
      state.pageCount = pageCount
      state.pages = pages
      state.filename = file.name
      state.data = null

      if (!$('#lesson-input').value.trim()) $('#lesson-input').value = guessLesson(file.name)

      var translatable = 0, codeBlocks = 0
      blocks.forEach(function (b) {
        if (b.type === 'code') codeBlocks += 1
        else if (TR.has(b.type)) translatable += 1
      })
      $('#file-hint').textContent = file.name + ' · ' + blocks.length + ' 个内容块 / ' + pageCount + ' 页 · ' + translatable + ' 块待译 · ' + codeBlocks + ' 个代码块原样保留'
      $('#btn-generate').disabled = false
      resetStats()
      setStats({ pages: pageCount, blocks: translatable })
      setCardStatus('idle', '待生成')
      setStatus('解析完成：' + pageCount + ' 页、' + translatable + ' 块待译、' + codeBlocks + ' 个代码块原样保留。点「生成双语课件」开始翻译。')
    } catch (err) {
      $('#btn-generate').disabled = true
      setStatus('解析失败：' + err.message, true)
    }
  }

  // PDF 没有 DOM，只能靠行距、缩进、等宽字体与代码特征做启发式分组。
  async function readPdf(file) {
    if (!window.pdfjsLib) throw new Error('PDF 解析组件未加载')
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js'
    var pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise
    var blocks = []
    var seq = 0
    var CODE_LINE = /^\s*(?:for|while|if|def|class|import|from|return|print)\b|\bprint\s*\(|#\s*->|\b(?:len|range|enumerate)\s*\(/
    for (var i = 1; i <= pdf.numPages; i++) {
      var page = await pdf.getPage(i)
      var tc = await page.getTextContent()
      var rows = []
      var lastY = null, buf = [], mono = false
      var flush = function () { if (buf.length) { rows.push({ text: buf.join(' '), mono: mono }); buf = []; mono = false } }
      tc.items.forEach(function (it) {
        if (!it.str) return
        var y = Math.round(it.transform[5])
        if (lastY !== null && Math.abs(y - lastY) > 3) flush()
        buf.push(it.str); lastY = y
        if (/mono|courier|consol/i.test(String(it.fontName || ''))) mono = true
      })
      flush()
      for (var r = 0; r < rows.length; r++) {
        var rawLine = rows[r].text.replace(/\u00a0/g, ' ')
        var t = rawLine.replace(/[ \t]+/g, ' ').trim()
        if (!t) continue
        var add = function (type, en) { blocks.push({ id: 'b' + (++seq), page: i, type: type, en: en }) }
        if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(t) || /^\d{4}$/.test(t)) { add('meta', t); continue }
        if (rows[r].mono || /^\s{2,}\S/.test(rawLine) || CODE_LINE.test(t)) { add('code', rawLine.replace(/\s+$/, '')); continue }
        if (t.length <= 60 && /^[A-Z0-9][A-Za-z0-9\s\-_:.,()]*$/.test(t) && !/[.!?]$/.test(t)) { add('heading', t); continue }
        add('para', t)
      }
    }
    if (!blocks.length) throw new Error('这份 PDF 没有文字层（可能是扫描件），暂不支持')
    return { pdf: pdf, blocks: blocks, pageCount: pdf.numPages }
  }

  function resetResult() {
    state.data = null
    state.frame = null
    hideTip()
    if ($('#reader-stage')) {
      $('#reader-stage').innerHTML = ''
      $('#reader-stage').style.height = ''
    }
    $('#result').classList.add('hidden')
    $('#empty-state').classList.remove('hidden')
    $('#toc').classList.add('hidden')
    $('#partial-warning').classList.add('hidden')
    state.lastMs = null
    resetStats()
    setCardStatus('idle', '空闲')
  }

  // ── 生成 ─────────────────────────────────────────────────────────
  $('#btn-generate').addEventListener('click', async function () {
    if (!state.blocks || !state.blocks.length) { setStatus('请先导入课件。', true); return }
    var btn = $('#btn-generate')
    btn.disabled = true
    var labels = state.pages.map(function (p) { return p.label })
    var t0 = Date.now()
    setCardStatus('busy', '生成中')
    startElapsed('正在翻译：① 术语表 + 复习包 ② 按页分批并发翻译')
    try {
      var r = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blocks: state.blocks, pageLabels: labels, filename: state.filename }),
      })
      var j = await r.json()
      stopElapsed()
      if (!j.ok) {
        setCardStatus('error', '生成失败')
        setStatus('生成失败：' + j.error + (j.code === 'KEY_MISSING' ? '（见运行说明里的 .env 步骤）' : ''), true, j.rawText)
        return
      }
      state.data = j.data
      state.currentPage = 1
      state.lastMs = Date.now() - t0
      renderAll()
      var d = j.data
      var tr = countTranslated(d.blocks), tt = countTranslatable(d.blocks)
      setStats({ coverage: tt ? Math.round((tr / tt) * 100) : 0, time: state.lastMs })
      setCardStatus('ready', tt ? '就绪 · ' + tr + '/' + tt : '就绪')
      var bad = d.failedPages && d.failedPages.length ? '，' + d.failedPages.length + ' 页未完成' : ''
      var cached = j.cached ? ' · 命中缓存' : ''
      var saved = cloudReady && state.session ? ' · 正在保存到课程…' : ''
      setStatus('生成完成：' + d.pageCount + ' 页、已译 ' + tr + '/' + tt + ' 块' + bad + cached + saved)
      if (cloudReady && state.session) {
        try {
          var info = await savePack()
          setStatus('生成完成并已保存到「' + info.courseName + ' / ' + info.lessonName + '」：' + d.pageCount + ' 页、已译 ' + tr + '/' + tt + ' 块' + bad + cached)
          loadRecents()
        } catch (e) {
          setStatus('生成完成，但保存失败：' + e.message + '。你仍可使用本次结果。', true)
        }
      }
    } catch (e) {
      stopElapsed()
      setStatus('请求失败：' + e.message, true)
    } finally {
      btn.disabled = false
    }
  })

  // ── 阅读器（原版版式）────────────────────────────────────────────
  var countTranslated = function (blocks) { return blocks.filter(function (b) { return b.translated }).length }
  var countTranslatable = function (blocks) { return blocks.filter(function (b) { return TR.has(b.type) }).length }

  function renderAll() {
    var d = state.data
    if (!d) return
    $('#empty-state').classList.add('hidden')
    $('#result').classList.remove('hidden')
    var course = $('#course-input').value.trim() || '未命名课程'
    var lesson = $('#lesson-input').value.trim() || state.filename
    $('#result-title').textContent = course + ' · ' + lesson
    var tr = countTranslated(d.blocks), tt = countTranslatable(d.blocks)
    $('#result-meta').textContent = state.filename + ' · ' + d.pageCount + ' 页 / ' + d.blocks.length + ' 个内容块 · 已译 ' + tr + '/' + tt + ' 块 · ' + (d.batchCount || '—') + ' 批并发'
    setStats({ pages: d.pageCount, blocks: tt, coverage: tt ? Math.round((tr / tt) * 100) : 0 })

    var pw = $('#partial-warning')
    if (d.failedPages && d.failedPages.length) {
      pw.classList.remove('hidden')
      pw.textContent = '第 ' + d.failedPages.join('、') + ' 页翻译未完成：这些页只显示英文原文，中文位已标注。可稍后重新生成，只会重跑失败的批次。'
    } else {
      pw.classList.add('hidden')
    }

    if (state.kind === 'pdf') mountPdfReader()
    else if (state.built) mountHtmlReader()
    else mountTextReader()

    renderReview()
    updateModeButton()
    buildToc()
    updatePageUI()
  }

  function mountHtmlReader() {
    var stage = $('#reader-stage')
    stage.innerHTML = ''
    stage.classList.remove('is-pdf')
    stage.classList.add('is-frame')
    if (state.frame) {
      try { URL.revokeObjectURL(state.frame.src) } catch (e) { /* ignore */ }
    }
    var viewport = document.createElement('div')
    viewport.className = 'reader-viewport'
    var frame = document.createElement('iframe')
    frame.className = 'reader-frame'
    frame.title = '双语课件'
    frame.addEventListener('load', function () {
      bindFrameHover(frame.contentDocument)
      applyReader()
      updatePageUI()
    })
    viewport.appendChild(frame)
    stage.appendChild(viewport)
    frame.src = URL.createObjectURL(new Blob([state.built.html], { type: 'text/html' }))
    state.frame = frame
  }

  function applyReader() {
    var frame = state.frame
    if (!frame || !frame.contentDocument) return
    var d = state.data
    TB.applyTranslations(frame.contentDocument, d ? d.blocks : [], {
      mode: state.mode,
      failedPages: d ? d.failedPages : [],
    })
    layoutReader()
  }

  function layoutReader() {
    var frame = state.frame
    var stage = $('#reader-stage')
    var viewport = stage.querySelector('.reader-viewport')
    if (!frame || !viewport || !frame.contentDocument) return
    var doc = frame.contentDocument
    if (!doc.documentElement) return
    frame.style.transform = 'none'
    frame.style.width = '1280px'
    frame.style.height = '720px'
    var h = Math.max(doc.documentElement.scrollHeight, 720)
    frame.style.height = h + 'px'
    h = Math.max(doc.documentElement.scrollHeight, 720)
    frame.style.height = h + 'px'

    var avail = stage.clientWidth || 960
    if (!stage.clientWidth) return // 面板还没显示（在复习包标签页），等切回来再排版
    // 窄屏不把字号缩到看不清：给一个下限，改成横向滑动。
    var scale = Math.max(avail / 1280, avail < 700 ? 0.62 : 0.35)
    scale = Math.min(scale, 1.15)
    state.scale = scale
    frame.style.transformOrigin = 'top left'
    frame.style.transform = 'scale(' + scale + ')'
    viewport.style.width = Math.round(1280 * scale) + 'px'
    viewport.style.height = Math.round(h * scale) + 'px'
    stage.style.height = Math.round(h * scale) + 'px'
    stage.style.overflowX = 1280 * scale > avail ? 'auto' : 'hidden'
  }

  function updateModeButton() {
    $('#btn-mode').textContent = state.mode === 'bilingual' ? '切到原版' : '切到双语'
  }

  $('#btn-mode').addEventListener('click', function () {
    state.mode = state.mode === 'bilingual' ? 'original' : 'bilingual'
    updateModeButton()
    hideTip()
    if (state.kind === 'html' && state.frame) applyReader()
    else if (state.kind === 'text') mountTextReader()
    else if (state.kind === 'pdf') renderPdfPairs()
  })

  // 原版模式完全不动版式，中文靠悬停浮层给出。
  var tipEl = null
  function showTip(text, el) {
    if (!tipEl) tipEl = $('#tb-tip')
    if (!text) return hideTip()
    var r = el.getBoundingClientRect()
    var stage = $('#reader-stage').getBoundingClientRect()
    var s = state.scale
    tipEl.textContent = text
    tipEl.classList.remove('hidden')
    tipEl.style.maxWidth = '380px'
    var left = stage.left + r.left * s
    left = Math.max(12, Math.min(left, window.innerWidth - 400))
    var top = stage.top + r.bottom * s + 10
    if (top > window.innerHeight - 120) top = Math.max(12, stage.top + r.top * s - 60)
    tipEl.style.left = left + 'px'
    tipEl.style.top = top + 'px'
  }
  function hideTip() { if (tipEl || $('#tb-tip')) { ($('#tb-tip')).classList.add('hidden') } }

  function bindFrameHover(doc) {
    if (!doc || doc.__tbHoverBound) return
    doc.__tbHoverBound = true
    doc.addEventListener('mouseover', function (e) {
      if (state.mode !== 'original') return
      var el = e.target && e.target.closest ? e.target.closest('[data-tb-zh]') : null
      if (!el) return hideTip()
      showTip(el.getAttribute('data-tb-zh'), el)
    })
    doc.addEventListener('mouseleave', hideTip)
    doc.addEventListener('mouseout', function (e) { if (!e.relatedTarget) hideTip() })
  }

  // ── 页导航 ───────────────────────────────────────────────────────
  function pageTop(n) {
    var stage = $('#reader-stage')
    if (!stage) return 0
    if (state.kind === 'pdf' || state.kind === 'text') {
      var el = document.getElementById((state.kind === 'pdf' ? 'pdf-page-' : 'text-page-') + n)
      return el ? el.getBoundingClientRect().top + window.scrollY : 0
    }
    var frame = state.frame
    var p = state.pages[n - 1]
    if (!frame || !frame.contentDocument || !p || !p.anchor) return 0
    var sec = frame.contentDocument.getElementById(p.anchor)
    if (!sec) return 0
    return stage.getBoundingClientRect().top + window.scrollY + sec.getBoundingClientRect().top * state.scale
  }

  function gotoPage(n) {
    n = Math.max(1, Math.min(state.pageCount || 1, n))
    var top = pageTop(n)
    window.scrollTo({ top: Math.max(0, top - 104), behavior: 'smooth' })
    state.currentPage = n
    updatePageUI()
  }

  function updatePageUI() {
    var total = state.pageCount || 1
    var n = Math.max(1, Math.min(total, state.currentPage || 1))
    var p = state.pages[n - 1]
    $('#page-indicator').textContent = '第 ' + n + ' / ' + total + ' 页' + (p && p.label ? ' · ' + p.label : '')
    var cp = $('#card-page')
    if (cp) cp.textContent = 'PAGE ' + String(n).padStart(2, '0') + ' / ' + String(total).padStart(2, '0')
    $('#btn-prev').disabled = n <= 1
    $('#btn-next').disabled = n >= total
    $$('#toc .toc-item').forEach(function (b) { b.classList.toggle('is-current', Number(b.dataset.page) === n) })
  }

  $('#btn-prev').addEventListener('click', function () { gotoPage((state.currentPage || 1) - 1) })
  $('#btn-next').addEventListener('click', function () { gotoPage((state.currentPage || 1) + 1) })

  var scrollScheduled = false
  window.addEventListener('scroll', function () {
    if (scrollScheduled) return
    scrollScheduled = true
    requestAnimationFrame(function () {
      scrollScheduled = false
      if (!state.data || !state.pageCount) return
      var y = window.scrollY + 150
      var cur = 1
      for (var i = 1; i <= state.pageCount; i++) {
        var top = pageTop(i)
        if (top && top <= y) cur = i
      }
      if (cur !== state.currentPage) {
        state.currentPage = cur
        updatePageUI()
      }
      hideTip()
    })
  }, { passive: true })

  var resizeTimer = null
  window.addEventListener('resize', function () {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(function () {
      if (state.kind === 'html' && state.frame) layoutReader()
    }, 160)
  })

  document.addEventListener('keydown', function (e) {
    if (e.target && /input|textarea|select/i.test(e.target.tagName)) return
    if (e.key === 'ArrowLeft') gotoPage((state.currentPage || 1) - 1)
    if (e.key === 'ArrowRight') gotoPage((state.currentPage || 1) + 1)
  })

  // 页目录
  $('#btn-toc').addEventListener('click', function () { $('#toc').classList.toggle('hidden') })
  $('#toc').addEventListener('click', function (e) {
    var b = e.target.closest('.toc-item')
    if (!b) return
    gotoPage(Number(b.dataset.page))
    $('#toc').classList.add('hidden')
  })

  function buildToc() {
    var toc = $('#toc')
    if (!state.pages || !state.pages.length) { toc.classList.add('hidden'); return }
    toc.innerHTML = state.pages.map(function (p) {
      return '<button class="toc-item" type="button" data-page="' + p.page + '">' +
        '<span class="toc-num">' + String(p.page).padStart(2, '0') + '</span>' +
        '<span class="toc-label">' + esc(p.label || '第 ' + p.page + ' 页') + '</span></button>'
    }).join('')
  }

  // ── 导出 ─────────────────────────────────────────────────────────
  $('#btn-export').addEventListener('click', function () {
    if (!state.data || !state.built) { setStatus('PDF 课件暂不支持导出双语 HTML。', true); return }
    var html = TB.buildExportHtml(state.built.doc, state.data.blocks, { failedPages: state.data.failedPages })
    var name = (state.filename || 'lecture').replace(/\.(html?|pdf)$/i, '') + '.bilingual.html'
    download(new Blob([html], { type: 'text/html;charset=utf-8' }), name)
  })

  function download(blob, name) {
    var url = URL.createObjectURL(blob)
    var a = document.createElement('a')
    a.href = url
    a.download = name
    a.click()
    setTimeout(function () { URL.revokeObjectURL(url) }, 4000)
  }

  // ── PDF 阅读器：页面图 + 逐句译文 ─────────────────────────────────
  async function mountPdfReader() {
    var stage = $('#reader-stage')
    stage.innerHTML = ''
    stage.classList.add('is-pdf')
    stage.classList.remove('is-frame')
    stage.style.height = ''
    stage.style.overflowX = ''
    var pdf = state.pdf
    if (!pdf) return
    for (var i = 1; i <= pdf.numPages; i++) {
      var fig = document.createElement('figure')
      fig.className = 'pdf-page'
      fig.id = 'pdf-page-' + i
      var canvas = document.createElement('canvas')
      canvas.className = 'pdf-canvas'
      var pairs = document.createElement('div')
      pairs.className = 'pdf-pairs'
      pairs.id = 'pdf-pairs-' + i
      fig.appendChild(canvas)
      fig.appendChild(pairs)
      stage.appendChild(fig)
      renderPdfPage(pdf, i, canvas)
    }
    renderPdfPairs()
  }

  async function renderPdfPage(pdf, num, canvas) {
    try {
      var page = await pdf.getPage(num)
      var base = page.getViewport({ scale: 1 })
      var vp = page.getViewport({ scale: 820 / base.width })
      canvas.width = Math.round(vp.width)
      canvas.height = Math.round(vp.height)
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise
    } catch (e) {
      canvas.replaceWith(document.createTextNode('第 ' + num + ' 页渲染失败：' + e.message))
    }
  }

  function renderPdfPairs() {
    if (!state.data) return
    var failed = state.data.failedPages || []
    for (var i = 1; i <= state.pageCount; i++) {
      var el = document.getElementById('pdf-pairs-' + i)
      if (!el) continue
      var bs = state.data.blocks.filter(function (b) { return Number(b.page) === i && b.type !== 'meta' })
      el.innerHTML = bs.map(function (b) {
        if (b.type === 'code') {
          return '<div class="pdf-pair is-code"><pre>' + esc(b.en) + '</pre></div>'
        }
        var zh = b.zh
          ? '<p class="pdf-zh">' + esc(b.zh) + '</p>'
          : (failed.indexOf(i) >= 0 ? '<p class="pdf-zh is-missing">本批译文未完成</p>' : '')
        if (state.mode === 'original') return '<div class="pdf-pair"><p class="pdf-en">' + esc(b.en) + '</p></div>'
        return '<div class="pdf-pair"><p class="pdf-en">' + esc(b.en) + '</p>' + zh + '</div>'
      }).join('')
    }
  }

  // ── 文本存档阅读器（云端旧记录没有原版文档，只能文本对照）──────────
  function mountTextReader() {
    var stage = $('#reader-stage')
    stage.innerHTML = ''
    stage.classList.add('is-text')
    stage.classList.remove('is-pdf', 'is-frame')
    stage.style.height = ''
    stage.style.overflowX = ''
    var d = state.data
    if (!d) return
    var html = ''
    for (var i = 1; i <= state.pageCount; i++) {
      var bs = d.blocks.filter(function (b) { return Number(b.page) === i })
      var body = bs.map(function (b) {
        if (b.type === 'code') return '<pre class="txt-code">' + esc(b.en) + '</pre>'
        if (b.type === 'meta') return '<p class="txt-meta">' + esc(b.en) + '</p>'
        var zh = b.zh ? '<p class="txt-zh">' + esc(b.zh) + '</p>' : ''
        return '<div class="txt-block"><p class="txt-en">' + esc(b.en) + '</p>' + zh + '</div>'
      }).join('')
      html += '<section class="txt-page" id="text-page-' + i + '"><h3 class="txt-page-head">第 ' + i + ' 页</h3>' + body + '</section>'
    }
    stage.innerHTML = html
  }

  // ── 复习包 ───────────────────────────────────────────────────────
  function reviewData() {
    var r = state.data && state.data.review
    return r && typeof r === 'object' ? r : { key_points: [], vocab: [], graph: { nodes: [], edges: [] } }
  }

  function renderReview() {
    var d = state.data
    var rw = $('#review-warning')
    if (d && d.reviewFailed) {
      rw.classList.remove('hidden')
      rw.textContent = '复习包这次没有生成成功，双语课件不受影响；可稍后重新生成。'
    } else {
      rw.classList.add('hidden')
    }
    renderPoints()
    renderGraph()
    renderVocab()
    $('#detail').innerHTML = '<p class="detail-placeholder">点击左侧任意一条重点，或图中任意节点，这里会展开对应的英文原句与解释。</p>'
  }

  function renderPoints() {
    var el = $('#points')
    el.innerHTML = ''
    var pts = reviewData().key_points || []
    if (!pts.length) { el.innerHTML = '<p class="detail-placeholder">复习包没有生成成功，双语课件不受影响。</p>'; return }
    pts.forEach(function (p, i) {
      var d = document.createElement('div')
      d.className = 'point'
      d.dataset.index = i
      var terms = (p.en_terms || []).map(function (t) { return '<span class="term">' + esc(t) + '</span>' }).join('')
      d.innerHTML = '<span class="num">' + String(i + 1).padStart(2, '0') + '</span>' +
        '<span class="zh">' + esc(p.zh) + '</span>' +
        '<div class="terms">' + terms + '</div>'
      d.addEventListener('click', function () { selectPoint(i) })
      el.appendChild(d)
    })
  }

  function graphNodes() { return (reviewData().graph.nodes || []).slice(0, 10) }

  function nodePos(nodes, W, H) {
    var cx = W / 2, cy = H / 2, r = Math.min(W, H) * 0.35
    var pos = {}
    nodes.forEach(function (n, i) {
      var a = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(nodes.length, 1)
      pos[n.id] = { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) }
    })
    return pos
  }

  function renderGraph() {
    var el = $('#graph')
    var nodes = graphNodes()
    if (!nodes.length) { el.innerHTML = '<p class="detail-placeholder">复习包没有生成成功，双语课件不受影响。</p>'; return }
    var edges = (reviewData().graph.edges || []).filter(function (e) { return e.from != null && e.to != null })
    var W = 660, H = 320
    var pos = nodePos(nodes, W, H)
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="本节课概念关系图">'
    edges.forEach(function (e) {
      var a = pos[e.from], b = pos[e.to]
      if (!a || !b) return
      svg += '<line class="gedge" x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) + '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) + '" />'
      var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2
      svg += '<text class="gedge-label" x="' + mx.toFixed(1) + '" y="' + (my - 4).toFixed(1) + '">' + esc(e.label || '') + '</text>'
    })
    nodes.forEach(function (n) {
      var p = pos[n.id]
      var label = String(n.label || n.id || '')
      var short = label.length > 16 ? label.slice(0, 15) + '…' : label
      svg += '<g class="gnode" data-id="' + esc(n.id) + '"><circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="34" />' +
        '<text x="' + p.x.toFixed(1) + '" y="' + p.y.toFixed(1) + '">' + esc(short) + '</text></g>'
    })
    svg += '</svg>'
    el.innerHTML = svg
    $$('#graph .gnode').forEach(function (g) { g.addEventListener('click', function () { selectNode(g.dataset.id) }) })
  }

  function renderVocab() {
    var el = $('#vocab')
    el.innerHTML = ''
    var vs = reviewData().vocab || []
    if (!vs.length) { el.innerHTML = '<p class="detail-placeholder">复习包没有生成成功，双语课件不受影响。</p>'; return }
    vs.forEach(function (v) {
      var d = document.createElement('div')
      d.className = 'vcard'
      d.innerHTML = '<div class="t">' + esc(v.term) + '</div><div class="z">' + esc(v.zh) + '</div><div class="e">' + esc(v.example) + '</div>'
      el.appendChild(d)
    })
  }

  function clearHighlights() {
    $$('.point.is-active').forEach(function (x) { x.classList.remove('is-active') })
    $$('#graph .gnode.is-active').forEach(function (x) { x.classList.remove('is-active') })
  }

  // 模型偶尔会引用不存在的节点 id（实测某条重点写了 n11，而图谱只有 n1–n10）。
  // 先剔除无效引用；若一个有效节点都没有，再按 en_terms 与节点 label 做大小写不敏感匹配补一个。
  function relatedNodeIds(p) {
    var nodes = graphNodes()
    var valid = new Set(nodes.map(function (n) { return String(n.id) }))
    var ids = new Set((p.related_nodes || []).map(String))
    var cleaned = new Set(Array.from(ids).filter(function (id) { return valid.has(id) }))
    if (!cleaned.size) {
      var terms = new Set((p.en_terms || []).map(function (t) { return String(t).toLowerCase() }))
      nodes.forEach(function (n) {
        if (terms.has(String(n.label || '').toLowerCase())) cleaned.add(String(n.id))
      })
    }
    return cleaned
  }

  function selectPoint(i) {
    if (!state.data) return
    var p = (reviewData().key_points || [])[i]
    if (!p) return
    clearHighlights()
    var el = $('.point[data-index="' + i + '"]')
    if (el) el.classList.add('is-active')
    var related = relatedNodeIds(p)
    $$('#graph .gnode').forEach(function (g) { g.classList.toggle('is-active', related.has(g.dataset.id)) })
    var terms = new Set((p.en_terms || []).map(function (t) { return String(t).toLowerCase() }))
    var linked = (reviewData().vocab || []).filter(function (v) { return terms.has(String(v.term).toLowerCase()) })
    $('#detail').innerHTML =
      '<h4>' + esc(p.zh) + '</h4>' +
      '<div class="label">课件中的英文原句</div>' +
      '<blockquote class="quote">' + esc(p.source_quote || '（本条未附原文）') + '</blockquote>' +
      '<div class="label">本节术语（保留英文）</div>' +
      '<div class="terms">' + ((p.en_terms || []).map(function (t) { return '<span class="term">' + esc(t) + '</span>' }).join('') || '—') + '</div>' +
      '<div class="label">关联词卡</div>' +
      '<div class="linked-vocab">' + (linked.map(function (v) { return '<span class="chip">' + esc(v.term) + ' · ' + esc(v.zh) + '</span>' }).join('') || '—') + '</div>'
  }

  function selectNode(id) {
    if (!state.data) return
    var n = graphNodes().filter(function (x) { return String(x.id) === String(id) })[0]
    if (!n) return
    clearHighlights()
    $$('#graph .gnode').forEach(function (g) { g.classList.toggle('is-active', g.dataset.id === String(id)) })
    var linkedPoints = (reviewData().key_points || []).map(function (p, i) { return { p: p, i: i } })
      .filter(function (x) { return relatedNodeIds(x.p).has(String(id)) })
    linkedPoints.forEach(function (x) {
      var el = $('.point[data-index="' + x.i + '"]')
      if (el) el.classList.add('is-active')
    })
    $('#detail').innerHTML =
      '<h4>' + esc(n.label) + '</h4>' +
      '<div class="label">概念解释（预生成，点击不再调用模型）</div>' +
      '<blockquote class="quote">' + esc(n.explain || '（该节点暂无解释）') + '</blockquote>' +
      '<div class="label">出现在这些重点里</div>' +
      '<div class="linked-points">' + (linkedPoints.map(function (x) { return '· ' + esc(x.p.zh) }).join('<br>') || '—') + '</div>'
  }

  // ── 云端保存与考前总览 ───────────────────────────────────────────
  function db() { return cloud.database }

  async function savePack() {
    var s = await cloud.auth.getSession()
    if (!s.data) throw new Error('尚未登录')
    var courseName = $('#course-input').value.trim() || '未命名课程'
    var lessonName = $('#lesson-input').value.trim() || state.filename

    var cs = await db().from('courses').select('id').eq('name', courseName)
    if (cs.error) throw cs.error
    var courseId = cs.data && cs.data[0] && cs.data[0].id
    if (!courseId) {
      var rc = await db().from('courses').insert({ name: courseName }).select()
      if (rc.error) throw rc.error
      courseId = rc.data && rc.data[0] && rc.data[0].id
    }
    if (!courseId) throw new Error('课程创建失败')

    var ls = await db().from('lessons').select('id').eq('course_id', courseId).eq('name', lessonName)
    if (ls.error) throw ls.error
    var lessonId = ls.data && ls.data[0] && ls.data[0].id
    if (!lessonId) {
      var rl = await db().from('lessons').insert({ course_id: courseId, name: lessonName, source_name: state.filename }).select()
      if (rl.error) throw rl.error
      lessonId = rl.data && rl.data[0] && rl.data[0].id
    }
    if (!lessonId) throw new Error('课次创建失败')

    var ps = await db().from('review_packs').select('id').eq('lesson_id', lessonId)
    if (ps.error) throw ps.error
    if (ps.data && ps.data.length) {
      var u = await db().from('review_packs').update({ payload: state.data }).eq('id', ps.data[0].id).select()
      if (u.error) throw u.error
      if (!u.data || u.data.length === 0) throw new Error('无权更新该记录')
    } else {
      var ins = await db().from('review_packs').insert({ lesson_id: lessonId, payload: state.data })
      if (ins.error) throw ins.error
    }
    return { courseName: courseName, lessonName: lessonName }
  }

  $('#btn-save').addEventListener('click', async function () {
    if (!state.data) return
    try {
      var info = await savePack()
      setStatus('已保存到「' + info.courseName + ' / ' + info.lessonName + '」。')
      loadRecents()
    } catch (e) {
      setStatus('保存失败：' + e.message, true)
    }
  })

  async function loadCourses() {
    if (!cloudReady || !state.session) return
    var r = await db().from('courses').select('id,name,created_at').order('created_at', { ascending: false })
    if (r.error) { $('#overview-body').innerHTML = '<p class="detail-placeholder">读取课程失败：' + esc(r.error.message) + '</p>'; return }
    var sel = $('#course-select')
    sel.innerHTML = '<option value="">— 请选择课程 —</option>'
    ;(r.data || []).forEach(function (c) {
      var o = document.createElement('option')
      o.value = c.id
      o.textContent = c.name
      sel.appendChild(o)
    })
    if (!(r.data || []).length) $('#overview-body').innerHTML = '<p class="detail-placeholder">还没有保存过课件。生成一份双语课件后会自动保存到课程。</p>'
  }

  $('#course-select').addEventListener('change', function (e) { if (e.target.value) renderOverview(Number(e.target.value)) })

  async function renderOverview(courseId) {
    var body = $('#overview-body')
    body.innerHTML = '<p class="detail-placeholder">正在汇总…</p>'
    var le = await db().from('lessons').select('id,name,source_name,created_at').eq('course_id', courseId).order('created_at')
    if (le.error) { body.innerHTML = '<p class="detail-placeholder">读取失败：' + esc(le.error.message) + '</p>'; return }
    var lessons = le.data || []
    var ids = lessons.map(function (l) { return l.id })
    var packs = []
    if (ids.length) {
      var r = await db().from('review_packs').select('lesson_id,payload').in('lesson_id', ids)
      if (r.error) { body.innerHTML = '<p class="detail-placeholder">读取失败：' + esc(r.error.message) + '</p>'; return }
      packs = r.data || []
    }
    var map = new Map()
    var byLesson = new Map()
    var pointCount = 0
    var pageCount = 0
    packs.forEach(function (p) {
      var lesson = lessons.filter(function (l) { return l.id === p.lesson_id })[0]
      var payload = p.payload || {}
      var rv = payload.review || {}
      byLesson.set(p.lesson_id, { payload: payload, lesson: lesson })
      pageCount += payload.pageCount || 0
      pointCount += (rv.key_points || []).length
      ;(rv.vocab || []).forEach(function (v) {
        var k = String(v.term || '').toLowerCase()
        if (!k) return
        if (!map.has(k)) map.set(k, { term: v.term, zh: v.zh || '', example: v.example || '', lessons: new Set() })
        if (lesson) map.get(k).lessons.add(lesson.name)
      })
    })
    state.overviewPacks = lessons
      .map(function (l) { return byLesson.has(l.id) ? { lesson: l, payload: byLesson.get(l.id).payload } : null })
      .filter(Boolean)
    state.overviewWords = Array.from(map.values())
      .map(function (w) { return { term: w.term, zh: w.zh, example: w.example, lessons: Array.from(w.lessons) } })
      .sort(function (a, b) { return String(a.term).localeCompare(String(b.term)) })
    $('#btn-export-csv').disabled = state.overviewWords.length === 0

    var rows = state.overviewWords.map(function (w) {
      return '<tr><td>' + esc(w.term) + '</td><td>' + esc(w.zh) + '</td><td>' + esc(w.example) + '</td><td>' + esc(w.lessons.join('、') || '—') + '</td></tr>'
    }).join('')
    var chips = lessons.map(function (l) {
      var has = byLesson.has(l.id)
      var pp = has ? (byLesson.get(l.id).payload.pageCount || 0) : 0
      return '<button class="lesson-chip' + (has ? '' : ' is-off') + '" type="button" data-lesson="' + l.id + '"' + (has ? '' : ' disabled') + '>' +
        esc(l.name) + (has ? ' · ' + pp + ' 页' : ' · 无内容') + '</button>'
    }).join('')

    body.innerHTML =
      '<div class="stat-row">' +
        '<div class="stat"><b>' + lessons.length + '</b><span>课次</span></div>' +
        '<div class="stat"><b>' + pageCount + '</b><span>累计页数</span></div>' +
        '<div class="stat"><b>' + pointCount + '</b><span>累计重点</span></div>' +
        '<div class="stat"><b>' + state.overviewWords.length + '</b><span>去重核心词</span></div>' +
      '</div>' +
      '<div class="lesson-list">' + (chips || '—') + '</div>' +
      (state.overviewWords.length
        ? '<table class="wordtable"><thead><tr><th>English term</th><th>中文释义</th><th>课件原句</th><th>出自课次</th></tr></thead><tbody>' + rows + '</tbody></table>'
        : '<p class="detail-placeholder">这门课还没有词卡。</p>')
  }

  // 从考前总览打开某一课次：云端存档只有文本，没有原版文档，按文本对照呈现。
  function openPack(payload, lesson) {
    state.kind = 'text'
    state.data = payload
    state.blocks = payload.blocks || []
    state.pageCount = payload.pageCount || 1
    state.pages = []
    for (var i = 1; i <= state.pageCount; i++) {
      state.pages.push({ page: i, label: (payload.pageLabels || [])[i - 1] || '', anchor: 'text-page-' + i })
    }
    state.built = null
    state.frame = null
    state.mode = 'bilingual'
    updateModeButton()
    if (lesson) {
      $('#lesson-input').value = lesson.name
      state.filename = lesson.source_name || '云端记录'
    }
    $$('.navlink').forEach(function (x) { x.classList.toggle('is-active', x.dataset.view === 'workbench') })
    $('#view-workbench').classList.remove('hidden')
    $('#view-overview').classList.add('hidden')
    $$('.rtab').forEach(function (x) { x.classList.toggle('is-active', x.dataset.rtab === 'reader') })
    $('#rview-reader').classList.remove('hidden')
    $('#rview-review').classList.add('hidden')
    state.currentPage = 1
    renderAll()
    setStatus('已从云端存档打开：只保留文本对照，原版版式请重新导入源课件。')
  }

  $('#overview-body').addEventListener('click', function (e) {
    var chip = e.target.closest('.lesson-chip')
    if (!chip || chip.disabled) return
    var id = Number(chip.dataset.lesson)
    var hit = state.overviewPacks.filter(function (x) { return Number(x.lesson.id) === id })[0]
    if (!hit) return
    openPack(hit.payload, hit.lesson)
  })

  $('#btn-export-csv').addEventListener('click', function () {
    if (!state.overviewWords.length) return
    var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"' }
    var csv = '\ufeff' + ['English term', '中文释义', '课件原句', '出自课次'].map(q).join(',') + '\n' +
      state.overviewWords.map(function (w) { return [w.term, w.zh, w.example, w.lessons.join(' / ')].map(q).join(',') }).join('\n')
    var name = ($('#course-select').selectedOptions[0] ? $('#course-select').selectedOptions[0].textContent : 'course').replace(/[^\w\u4e00-\u9fa5-]/g, '_')
    download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name + '_词汇表.csv')
  })

  // ── 启动 ─────────────────────────────────────────────────────────
  async function startup() {
    pingEngine()
    if (!cloudReady) {
      setAccount(false)
      loadRecents()
      return
    }
    try {
      var r = await cloud.auth.getSession()
      if (r.error || !r.data) { setAccount(false); loadRecents(); return }
      await onSignedIn(r.data)
    } catch (e) {
      setAccount(false)
      loadRecents()
    }
  }

  startup()
})()
