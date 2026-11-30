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

  // ── 只存复习包（不含课件 HTML），几十 KB 一份，放 localStorage ──
  var SAVED_KEY = 'tb.review.v1'
  var SAVED_MAX = 4 * 1024 * 1024

  function loadSaved() {
    try {
      var raw = localStorage.getItem(SAVED_KEY)
      var list = raw ? JSON.parse(raw) : []
      return Array.isArray(list) ? list : []
    } catch (e) { return [] }
  }
  function writeSaved(list) {
    try { localStorage.setItem(SAVED_KEY, JSON.stringify(list)); return true } catch (e) { return false }
  }

  var state = {
    kind: 'html',          // html | pdf | text
    mode: 'bilingual',     // bilingual | original
    built: null,           // TBReader.build 的结果（原版文档 + 块）
    rawHtml: '',           // 原始课件文本：导出时拼「原文件 + 注入脚本」用
    frame: null,
    scale: 1,
    blocks: [],
    pages: [],
    pageCount: 0,
    filename: '',
    lessonAuto: true,
    courseAuto: true,
    data: null,
    currentPage: 1,
    pdf: null,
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
      var ctrl = new AbortController()
      var timer = setTimeout(function () { ctrl.abort() }, 8000)
      var r = await fetch('/api/health', { signal: ctrl.signal })
      clearTimeout(timer)
      var j = await r.json()
      var ok = !!(j && j.keyConfigured)
      label.textContent = ok ? 'deepseek-chat · online' : 'api key 未配置'
      dot.classList.toggle('is-off', !ok)
    } catch (e) {
      label.textContent = '后端无响应'
      dot.classList.add('is-off')
    }
  }

  // ── 视图切换 ─────────────────────────────────────────────────────
  $$('.navlink').forEach(function (t) {
    t.addEventListener('click', function () {
      $$('.navlink').forEach(function (x) { x.classList.toggle('is-active', x === t) })
      var v = t.dataset.view
      $('#view-workbench').classList.remove('hidden')
    })
  })

  // 结果区两个子视图：双语课件（默认）/ 复习包
  $$('.rtab').forEach(function (t) {
    t.addEventListener('click', function () {
      $$('.rtab').forEach(function (x) { x.classList.toggle('is-active', x === t) })
      var v = t.dataset.rtab
      $('#rview-reader').classList.toggle('hidden', v !== 'reader')
      $('#rview-review').classList.toggle('hidden', v !== 'review')
      $('#rview-feynman').classList.toggle('hidden', v !== 'feynman')
      if (v === 'reader' && state.kind === 'html' && state.frame) layoutReader()
      if (v === 'feynman' && !feyn.messages.length) feynSeed()
    })
  })

  // ── 文件导入 ─────────────────────────────────────────────────────
  function guessCourse(name) {
    var m = /course[_\- ]?(\d{1,2})/i.exec(name || '')
    if (m) return 'Course ' + m[1]
    m = /(?:^|[^a-z])(dsa|python|math|ai)[_\- ]?(\d{1,2})?/i.exec(name || '')
    if (m) return m[1].toUpperCase() + (m[2] ? ' ' + m[2] : '')
    return ''
  }

  function guessLesson(name) {
    var c = /course[_\-\s]?(\d{1,2})/i.exec(name || '')
    if (c) return 'L' + String(c[1]).padStart(2, '0')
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
  $('#lesson-input').addEventListener('input', function () { state.lessonAuto = false })

  $('#course-input').addEventListener('input', function () { state.courseAuto = false })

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
        $('#btn-pdf-view').classList.remove('hidden')
        $('#btn-pdf-view').textContent = '看原文'
        state.pdfOriginal = false
        pages = []
        for (var i = 1; i <= pageCount; i++) pages.push({ page: i, label: '', anchor: 'pdf-page-' + i })
        $('#reader-note').textContent = 'PDF：左边是原页面图，右边是逐段译文；PDF 暂不支持导出双语 HTML'
      } else {
        var text = await file.text()
        var built = TB.build(text)
        state.kind = 'html'
        state.pdf = null
        state.built = built
        state.rawHtml = text
        blocks = built.blocks
        pageCount = built.pageCount
        pages = built.pages
        $('#reader-note').textContent = built.kind === 'bundle'
          ? '原版交互与缩略图已保留 · 用课件右上角「中 → EN」切中英文 · 术语保留英文'
          : '普通 HTML 课件 · 术语保留英文 · 代码块不译'
      }
      state.blocks = blocks
      state.pageCount = pageCount
      state.pages = pages
      state.filename = file.name
      state.data = null

      var guessed = guessLesson(file.name)
      if (!$('#lesson-input').value.trim() || state.lessonAuto) {
        $('#lesson-input').value = guessed
        state.lessonAuto = true
      }
      var courseGuess = guessCourse(file.name)
      if (courseGuess && (!$('#course-input').value.trim() || state.courseAuto)) {
        $('#course-input').value = courseGuess
        state.courseAuto = true
      }

      var translatable = 0, codeBlocks = 0
      blocks.forEach(function (b) {
        if (b.type === 'code') codeBlocks += 1
        else if (TR.has(b.type)) translatable += 1
      })
      $('#file-hint').textContent = file.name + ' · ' + blocks.length + ' 个内容块 / ' + pageCount + ' 页 · ' + translatable + ' 块待译 · ' + codeBlocks + ' 个代码块原样保留'
      $('#btn-generate').disabled = false
      // 新导入：恢复完整标签与工具条
      $$('.rtab').forEach(function (t) { t.classList.remove('hidden') })
      $$('.rtab').forEach(function (t) { t.classList.toggle('is-active', t.dataset.rtab === 'reader') })
      $('#rview-reader').classList.remove('hidden')
      $('#rview-review').classList.add('hidden')
      $('#rview-feynman').classList.add('hidden')
      $('#btn-fullscreen').classList.remove('hidden')
      $('#btn-export').classList.toggle('hidden', state.kind === 'pdf')
      $('#btn-toc').classList.remove('hidden')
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
    var sizes = []
    var seq = 0
    var CODE_LINE = /^\s*(?:for|while|if|def|class|import|from|return|print)\b|\bprint\s*\(|#\s*->|\b(?:len|range|enumerate)\s*\(/
    for (var i = 1; i <= pdf.numPages; i++) {
      var page = await pdf.getPage(i)
      var vp = page.getViewport({ scale: 1 })
      sizes.push({ w: vp.width, h: vp.height })
      var tc = await page.getTextContent()
      var items = tc.items.filter(function (it) { return it.str && it.str.trim() }).map(function (it) {
        var m = pdfjsLib.Util.transform(vp.transform, it.transform)
        return {
          str: it.str,
          x: m[4],
          baseline: m[5],
          w: Math.abs(it.width || 0),
          h: it.height || Math.abs(m[3]) || 10,
          mono: /mono|courier|consol/i.test(String(it.fontName || '')),
        }
      })
      items.sort(function (a, b) {
        if (Math.abs(a.baseline - b.baseline) > 2) return a.baseline - b.baseline
        return a.x - b.x
      })
      var rows = []
      var cur = null
      items.forEach(function (it) {
        var farX = cur && (it.x - cur.x1) > Math.max(36, it.h * 3)
        if (!cur || farX || Math.abs(it.baseline - cur.baseline) > Math.max(2.5, it.h * 0.4)) {
          cur = { baseline: it.baseline, h: it.h, text: it.str, mono: it.mono, x0: it.x, x1: it.x + (it.w || it.h * 0.55) }
          rows.push(cur)
        } else {
          var gap = it.x - cur.x1
          cur.text += (gap > it.h * 0.25 ? ' ' : '') + it.str
          cur.x1 = Math.max(cur.x1, it.x + (it.w || it.h * 0.55))
          cur.h = Math.max(cur.h, it.h)
          if (it.mono) cur.mono = true
        }
      })
      var lineBlocks = []
      rows.forEach(function (row) {
        var rawLine = row.text.replace(/\u00a0/g, ' ')
        var t = rawLine.replace(/[ \t]+/g, ' ').trim()
        if (!t) return
        var type = 'para'
        var en = t
        if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(t) || /^\d{4}$/.test(t)) type = 'meta'
        else if (/^[A-Za-z][A-Za-z .]{0,20}[·•]\s*\d{1,3}$/.test(t)) type = 'meta'
        else if (/^(True|False)(\s+(True|False))+$/.test(t)) type = 'code'
        else {
          var codeish = t.length < 120 && (
            /^[\w.\[\]]+\s*=\s*[^=]/.test(t) ||
            /\b(?:print|input|len|range|enumerate|type|def|return)\s*\(/.test(t) ||
            /#\s*\S/.test(t) ||
            /\b[A-Za-z]*Error\b|Traceback/.test(t) ||
            /^[\w ]+\s\/\/\s|\s\*\*\s/.test(t) ||
            /:=/.test(t) ||
            /(True|False)(\s+(True|False)){2,}/.test(t) ||
            /^[A-Za-z][A-Za-z ]{0,24}:\s*\d+\s*$/.test(t)
          )
          if (row.mono || /^\s{2,}\S/.test(rawLine) || CODE_LINE.test(t) || codeish) { type = 'code'; en = rawLine.replace(/\s+$/, '') }
          else if (t.length <= 60 && /^[A-Z0-9][A-Za-z0-9\s\-_:.,()]*$/.test(t) && !/[.!?]$/.test(t)) type = 'heading'
        }
        lineBlocks.push({ type: type, en: en, x0: row.x0, x1: row.x1, baseline: row.baseline, h: row.h })
      })

      // 把同列相邻的正文行并成一段（翻译更完整，也不会重复）
      var paras = []
      lineBlocks.forEach(function (lb) {
        var prev = paras[paras.length - 1]
        var overlap = prev && Math.min(prev.x1, lb.x1) - Math.max(prev.x0, lb.x0) > 0
        var gap = prev ? lb.baseline - prev.baseline : 999
        var mergeable = prev && prev.type === 'para' && lb.type === 'para' && overlap && gap > 0 && gap < lb.h * 2.6
        if (mergeable) {
          prev.en = prev.en + ' ' + lb.en
          prev.x1 = Math.max(prev.x1, lb.x1)
          prev.bottom = lb.baseline
          prev.h = Math.max(prev.h, lb.h)
        } else {
          paras.push({ type: lb.type, en: lb.en, x0: lb.x0, x1: lb.x1, top: lb.baseline - lb.h, bottom: lb.baseline, h: lb.h })
        }
      })

      paras.forEach(function (para) {
        var pos = { x: para.x0, w: Math.max(8, para.x1 - para.x0), top: para.top, bottom: para.bottom, h: Math.max(6, para.h) }
        blocks.push({ id: 'b' + (++seq), page: i, type: para.type, en: para.en, pos: pos })
      })
    }
    if (!blocks.length) throw new Error('这份 PDF 没有文字层（可能是扫描件），暂不支持')
    return { pdf: pdf, blocks: blocks, pageCount: pdf.numPages, sizes: sizes }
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
  // 生成请求：150 秒超时；网络层失败由调用方重试一次
  async function postGenerate(body) {
    var ctrl = new AbortController()
    var timer = setTimeout(function () { ctrl.abort() }, 150000)
    try {
      var r = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        signal: ctrl.signal,
      })
      return await r.json()
    } finally {
      clearTimeout(timer)
    }
  }

  $('#btn-generate').addEventListener('click', async function () {
    if (!state.blocks || !state.blocks.length) { setStatus('请先导入课件。', true); return }
    var btn = $('#btn-generate')
    btn.disabled = true
    var labels = state.pages.map(function (p) { return p.label })
    var t0 = Date.now()
    setCardStatus('busy', '生成中')
    startElapsed('正在翻译：① 术语表 + 复习包 ② 按页分批并发翻译')
    try {
      var body = JSON.stringify({ blocks: state.blocks, pageLabels: labels, filename: state.filename })
      var j
      try {
        j = await postGenerate(body)
      } catch (e1) {
        // 免费实例刚被唤醒 / 网络抖动时，连接可能直接被掐断，重试一次通常就好
        setStatus('连接中断，正在自动重试一次（免费实例刚唤醒时常见）…')
        await new Promise(function (r2) { setTimeout(r2, 1500) })
        j = await postGenerate(body)
      }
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
      var base = '生成完成：' + d.pageCount + ' 页、已译 ' + tr + '/' + tt + ' 块' + bad + cached
      setStatus(base + ' · 可以切到「费曼练习」讲给我听了')
    } catch (e) {
      stopElapsed()
      setStatus('请求失败：' + (e && e.name === 'AbortError' ? '生成超时（超过 150 秒）' : (e && e.message)) + '。免费实例刚唤醒时可能发生，稍等几秒再点一次「生成双语课件」。', true)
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

    $('#result').classList.toggle('is-live', state.kind === 'html' && !!state.rawHtml)
    if (state.kind === 'pdf') mountPdfReader()
    else if (state.built) mountHtmlReader()
    else mountTextReader()

    renderReview()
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
    var frame = document.createElement('iframe')
    frame.className = 'reader-frame is-live'
    frame.title = '双语课件（保留原版交互）'
    frame.addEventListener('load', function () {
      applyReader()
    })
    stage.appendChild(frame)
    var html = ''
    if (state.rawHtml && state.data) {
      // 原文件 + 注入脚本：缩略图、翻页、演示交互都在，中文由脚本替换
      html = TB.buildLive(state.rawHtml, state.data.blocks)
    } else if (state.built) {
      html = state.built.html
    }
    frame.src = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    state.frame = frame
  }

  function applyReader() {
    var frame = state.frame
    if (!frame) return
    var win = frame.contentWindow
    // 实时文档：调用它自己的语言开关（zh / en 原文）
    if (win && win.__TB && typeof win.__TB.setLang === 'function') {
      // 语言切换由课件内右上角按钮自己管，这里只确保它已经启动
      try { if (win.__TB.lang() !== 'zh') win.__TB.setLang('zh') } catch (e) { /* ignore */ }
      return
    }
    // 兜底：没有运行时的普通 HTML 走静态注入
    var d = state.data
    if (!frame.contentDocument) return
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
    var el = null
    if (state.kind === 'pdf') el = document.getElementById('pdf-page-' + n)
    else if (state.kind === 'text') el = document.getElementById('text-page-' + n)
    if (el) {
      // 浏览器自己找滚动容器：普通模式滚窗口，全屏滚卡片内部
      try {
        el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      } catch (e) {
        window.scrollTo({ top: Math.max(0, pageTop(n) - 104), behavior: 'smooth' })
      }
    } else {
      window.scrollTo({ top: Math.max(0, pageTop(n) - 104), behavior: 'smooth' })
    }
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
    // 实时阅读器里翻页由课件自己处理（点进课件后按方向键），外层不要再抢
    if (state.kind === 'html' && state.rawHtml) return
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
  // ── 全屏：把整张卡片（含工具条）放大到整个屏幕，课件自带缩略图跟着变大 ──
  $('#btn-fullscreen').addEventListener('click', function () {
    var card = $('#result')
    if (!card) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(function () {})
      return
    }
    var req = card.requestFullscreen || card.webkitRequestFullscreen
    if (!req) { setStatus('这个浏览器不支持全屏，可以按 F11。', true); return }
    var p = req.call(card)
    if (p && p.catch) p.catch(function () { setStatus('浏览器拒绝了全屏请求，可以按 F11。', true) })
  })

  document.addEventListener('fullscreenchange', function () {
    var on = !!document.fullscreenElement
    var btn = $('#btn-fullscreen')
    if (btn) btn.textContent = on ? '退出全屏' : '全屏'
    if (on && state.frame) setTimeout(function () { if (state.kind === 'html') applyReader() }, 120)
  })

  // PDF：图下中文 ←→ 只看原文
  $('#btn-pdf-view').addEventListener('click', function () {
    state.pdfOriginal = !state.pdfOriginal
    $('#btn-pdf-view').textContent = state.pdfOriginal ? '显示中文' : '看原文'
    for (var n = 1; n <= state.pageCount; n++) paintPdfPage(n)
  })

  $('#btn-export').addEventListener('click', function () {
    if (!state.data) { setStatus('先生成一份双语课件再导出。', true); return }
    var html, name = (state.filename || 'lecture').replace(/\.(html?|pdf)$/i, '') + '.bilingual.html'
    if (state.rawHtml) {
      // 导出「原文件 + 注入脚本」：交互、缩略图、翻页都还在，中文进右侧对照面板
      html = TB.buildLive(state.rawHtml, state.data.blocks)
    } else if (state.built) {
      html = TB.buildExportHtml(state.built.doc, state.data.blocks, { failedPages: state.data.failedPages })
    } else {
      setStatus('这条是本机纯文本记录，没有原始课件文件，无法导出。想导出的话，点上面的「导入英文课件」重新选那份 HTML，生成一次即可（有缓存，几秒）。', true)
      return
    }
    download(new Blob([html], { type: 'text/html;charset=utf-8' }), name)
    setStatus('已导出：' + name + '（保留原版交互与缩略图；默认中文，点右上角「中 → EN」可切回英文原文）')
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
      fig.appendChild(canvas)
      stage.appendChild(fig)
    }
    for (var k = 1; k <= pdf.numPages; k++) {
      await renderPdfPage(pdf, k, document.querySelector('#pdf-page-' + k + ' canvas'))
      paintPdfPage(k)
    }
  }

  async function renderPdfPage(pdf, num, canvas) {
    try {
      var page = await pdf.getPage(num)
      var base = page.getViewport({ scale: 1 })
      var targetW = Math.min(1600, Math.max(1100, Math.round((window.devicePixelRatio || 1) * 900)))
      var vp = page.getViewport({ scale: targetW / base.width })
      canvas.width = Math.round(vp.width)
      canvas.height = Math.round(vp.height)
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise
      var orig = document.createElement('canvas')
      orig.width = canvas.width
      orig.height = canvas.height
      orig.getContext('2d').drawImage(canvas, 0, 0)
      canvas._orig = orig
    } catch (e) {
      if (canvas) canvas.replaceWith(document.createTextNode('第 ' + num + ' 页渲染失败：' + e.message))
    }
  }

  // 半透明底 + 中文叠在原文位置
  function paintPdfPage(num) {
    var canvas = document.querySelector('#pdf-page-' + num + ' canvas')
    if (!canvas || !canvas._orig) return
    var ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(canvas._orig, 0, 0)
    if (state.pdfOriginal || !state.data) return
    var size = (state.pdfSizes || [])[num - 1] || { w: 960, h: 540 }
    var scale = canvas.width / size.w
    var blocks = (state.data.blocks || []).filter(function (b) {
      return Number(b.page) === num && b.pos && b.zh && b.type !== 'code' && b.type !== 'meta'
    })
    blocks.forEach(function (b) {
      var text = String(b.zh).replace(/^译\s*/, '').trim()
      if (!text || text === String(b.en).trim()) return
      var x = b.pos.x * scale
      var top = (b.pos.top || b.pos.baseline) * scale
      var boxH = Math.max(9, (b.pos.bottom - b.pos.top) * scale + b.pos.h * scale * 0.5)
      var maxW = Math.max(30, Math.min((size.w - b.pos.x - 2) * scale, b.pos.w * scale * 1.6))
      var fs = Math.max(9, b.pos.h * scale * 0.92)
      ctx.font = '500 ' + fs.toFixed(1) + 'px "Microsoft YaHei","微软雅黑",sans-serif'
      var lines = wrapPdfText(ctx, text, maxW)
      while (lines.length * fs * 1.3 > boxH * 1.05 && fs > 7) {
        fs -= 0.6
        ctx.font = '500 ' + fs.toFixed(1) + 'px "Microsoft YaHei","微软雅黑",sans-serif'
        lines = wrapPdfText(ctx, text, maxW)
      }
      // 取这一块区域里出现最多的颜色当底色（渐变/条纹也能贴合）
      var rgb = [250, 250, 250]
      try {
        var bwPx = Math.max(4, Math.min(canvas.width - x, Math.max(maxW, 40)))
        var bhPx = Math.max(4, Math.min(canvas.height - top, boxH))
        var imgData = ctx.getImageData(Math.max(0, Math.round(x)), Math.max(0, Math.round(top)), Math.round(bwPx), Math.round(bhPx)).data
        var counts = {}
        var bestN = 0
        for (var pi = 0; pi < imgData.length; pi += 4 * 5) {
          var key = (imgData[pi] >> 4) + ',' + (imgData[pi + 1] >> 4) + ',' + (imgData[pi + 2] >> 4)
          counts[key] = (counts[key] || 0) + 1
          if (counts[key] > bestN) { bestN = counts[key]; rgb = [imgData[pi], imgData[pi + 1], imgData[pi + 2]] }
        }
      } catch (e) { /* ignore */ }
      var textW = 0
      lines.forEach(function (ln) { textW = Math.max(textW, ctx.measureText(ln).width) })
      var enW = 0
      try { enW = ctx.measureText(String(b.en)).width * 1.12 } catch (e) { /* ignore */ }
      // 同一水平线上所有非代码块的右边界，避免只盖住句子的一半
      var lineRight = b.pos.x + b.pos.w
      blocks.forEach(function (o) {
        if (o === b) return
        if (Math.abs((o.pos.top || o.pos.baseline) - (b.pos.top || b.pos.baseline)) <= 10) {
          lineRight = Math.max(lineRight, o.pos.x + o.pos.w)
        }
      })
      var rightW = (lineRight - b.pos.x) * scale
      if (enW > 0 && rightW > enW * 1.3) rightW = 0
      var maskW = Math.min(canvas.width - x + 3, Math.max(textW, enW, rightW, 30) + 10)
      var lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255
      ctx.save()
      ctx.fillStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')'
      var r = Math.min(boxH / 2, Math.max(3, fs * 0.28))
      roundRect(ctx, Math.max(0, x - 3), Math.max(0, top - 1), maskW, Math.min(canvas.height - top + 1, boxH), r)
      ctx.fill()
      ctx.restore()
      ctx.save()
      ctx.fillStyle = lum > 0.55 ? '#0f172a' : '#f8fafc'
      ctx.shadowColor = lum > 0.55 ? 'rgba(255,255,255,.55)' : 'rgba(0,0,0,.55)'
      ctx.shadowBlur = 3
      ctx.textBaseline = 'top'
      lines.forEach(function (ln, idx) {
        ctx.fillText(ln, x, top + 1 + idx * fs * 1.3)
      })
      ctx.restore()
    })
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath()
    ctx.moveTo(x + r, y)
    ctx.lineTo(x + w - r, y)
    ctx.quadraticCurveTo(x + w, y, x + w, y + r)
    ctx.lineTo(x + w, y + h - r)
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
    ctx.lineTo(x + r, y + h)
    ctx.quadraticCurveTo(x, y + h, x, y + h - r)
    ctx.lineTo(x, y + r)
    ctx.quadraticCurveTo(x, y, x + r, y)
    ctx.closePath()
  }

  function wrapPdfText(ctx, text, maxW) {
    var out = []
    var cur = ''
    for (var i = 0; i < text.length; i++) {
      var ch = text[i]
      if (ctx.measureText(cur + ch).width > maxW && cur) { out.push(cur); cur = ch }
      else cur += ch
    }
    if (cur) out.push(cur)
    return out
  }

  function renderPdfCaptions() {}

  function renderPdfPairs() {}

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

  // ── 复习包存档（只存重点 / 词卡 / 图谱）────────────────────────────
  function saveReviewPack() {
    if (!state.data || !state.data.review) throw new Error('还没有复习包可保存')
    var course = $('#course-input').value.trim() || '未命名课程'
    var lesson = $('#lesson-input').value.trim() || state.filename || '未命名课次'
    var rec = {
      id: 'r' + Date.now(),
      course: course,
      lesson: lesson,
      filename: state.filename || '',
      savedAt: new Date().toISOString(),
      pageCount: state.data.pageCount || 0,
      review: state.data.review,
      glossary: state.data.glossary || [],
    }
    var list = loadSaved().filter(function (x) { return !(x.course === course && x.lesson === lesson) })
    list.unshift(rec)
    while (list.length > 1 && JSON.stringify(list).length > SAVED_MAX) list.pop()
    if (!writeSaved(list)) throw new Error('本机存储空间不足，先删几条旧记录')
    renderSaved()
    return rec
  }

  function renderSaved() {
    var box = $('#saved-list')
    if (!box) return
    var list = loadSaved()
    var clearBtn = $('#btn-clear-saved')
    if (clearBtn) clearBtn.classList.toggle('hidden', !list.length)
    if (!list.length) { box.innerHTML = '<p class="side-empty">还没保存复习包</p>'; return }
    box.innerHTML = ''
    list.slice(0, 12).forEach(function (r) {
      var row = document.createElement('div')
      row.className = 'saved-row'
      var b = document.createElement('button')
      b.type = 'button'
      b.className = 'saved-item'
      b.textContent = r.lesson
      b.title = r.course + ' / ' + r.lesson + '（仅复习包）'
      b.addEventListener('click', function () { openSaved(r) })
      var del = document.createElement('button')
      del.type = 'button'
      del.className = 'saved-del'
      del.textContent = '×'
      del.title = '删除这条'
      del.addEventListener('click', function (e) {
        e.stopPropagation()
        var next = loadSaved().filter(function (x) { return x.id !== r.id })
        writeSaved(next)
        renderSaved()
        setStatus('已删除本机复习包：' + r.course + ' / ' + r.lesson)
      })
      row.appendChild(b)
      row.appendChild(del)
      box.appendChild(row)
    })
  }

  $('#btn-clear-saved').addEventListener('click', function () {
    var list = loadSaved()
    if (!list.length) { setStatus('本机没有可清空的复习包。'); return }
    if (!confirm('清空本机保存的全部复习包（' + list.length + ' 份）？此操作不可撤销。')) return
    writeSaved([])
    renderSaved()
    setStatus('已清空本机复习包（共 ' + list.length + ' 份）。课件本身没存过，不受影响。')
  })

  function openSaved(rec) {
    if (!rec || !rec.review) return
    state.kind = 'review'
    state.rawHtml = ''
    state.built = null
    state.frame = null
    state.data = {
      blocks: [],
      pageCount: rec.pageCount || 0,
      pageLabels: [],
      review: rec.review,
      glossary: rec.glossary || [],
      failedPages: [],
      warnings: [],
      reviewFailed: false,
    }
    $('#empty-state').classList.add('hidden')
    $('#result').classList.remove('hidden')
    $('#result').classList.remove('is-live')
    $('#result-title').textContent = rec.course + ' · ' + rec.lesson
    var when = ''
    try { when = new Date(rec.savedAt).toLocaleString() } catch (e) { when = '' }
    $('#result-meta').textContent = '仅复习包（未保存课件）· 保存于 ' + when
    $('#reader-note').textContent = '这是本机保存的复习包；课件本身没保存，想看原文请重新导入源文件。'
    state.pages = []
    state.pageCount = 0
    // 只保留复习包标签
    $$('.rtab').forEach(function (t) {
      var isReview = t.dataset.rtab === 'review'
      t.classList.toggle('hidden', t.dataset.rtab === 'reader')
      t.classList.toggle('is-active', isReview)
    })
    $('#rview-reader').classList.add('hidden')
    $('#rview-review').classList.remove('hidden')
    $('#rview-feynman').classList.add('hidden')
    $('#btn-fullscreen').classList.add('hidden')
    $('#btn-export').classList.add('hidden')
    $('#toc').classList.add('hidden')
    $('#btn-toc').classList.add('hidden')
    renderReview()
    updatePageUI()
    resetStats()
    setStatEl('#stat-pages', String(rec.pageCount || 0))
    setCardStatus('ready', '仅复习包')
  }

  $('#btn-save').addEventListener('click', function () {
    try {
      var rec = saveReviewPack()
      setStatus('已保存复习包：' + rec.course + ' / ' + rec.lesson + '（左侧栏可随时打开）')
    } catch (e) {
      setStatus('保存失败：' + e.message, true)
    }
  })

  // ── 费曼学习法：你当老师，AI 扮演没来上课的同学 ──────────────────
  var feyn = { messages: [], busy: false, turns: 0 }
  var FEYN_MAX_TURNS = 3

  function lectureText() {
    if (!state.data) return ''
    var byPage = {}
    ;(state.data.blocks || []).forEach(function (b) {
      if (b.type === 'meta' || b.type === 'code') return
      if (!byPage[b.page]) byPage[b.page] = []
      byPage[b.page].push(b.en)
    })
    var parts = []
    Object.keys(byPage).sort(function (a, b) { return a - b }).forEach(function (p) {
      parts.push('[Page ' + p + ']')
      parts.push(byPage[p].join('\n'))
    })
    return parts.join('\n').slice(0, 12000)
  }

  function feynSeed() {
    feyn.messages = [{ role: 'assistant', content: '同学，这节课我请假没来。你能用自己的话，把这节课讲给我听吗？想到哪讲到哪，我会追问你。' }]
    feyn.turns = 0
    var ta = $('#feyn-text')
    if (ta) ta.disabled = false
    updateFeynUI()
    renderFeyn()
  }

  // 答满 3 轮就锁住输入，把注意力引到「点评」上，避免 AI 无限追问
  function updateFeynUI() {
    var send = $('#btn-feyn-send')
    var review = $('#btn-feyn-review')
    var hint = $('#feyn-hint')
    var ta = $('#feyn-text')
    var left = Math.max(0, FEYN_MAX_TURNS - feyn.turns)
    var done = feyn.turns >= FEYN_MAX_TURNS
    var reviewed = feyn.messages.some(function (m) { return m.review })
    if (send) send.disabled = done
    if (ta) ta.disabled = done
    if (review) review.classList.toggle('is-cta', done && !reviewed)
    if (!hint) return
    if (reviewed) {
      hint.textContent = '点评已生成。想再练一遍，点右上角「重新开始」。'
      hint.classList.add('is-done')
    } else if (done) {
      hint.textContent = '已经答满 ' + FEYN_MAX_TURNS + ' 轮，他不再追问了。点「讲完了，请你点评」，听听哪里讲清楚了、哪里还含糊。'
      hint.classList.add('is-done')
    } else {
      hint.textContent = '已经讲 ' + feyn.turns + ' / ' + FEYN_MAX_TURNS + ' 轮，还剩 ' + left + ' 轮追问。答满后他就不再追问了。'
      hint.classList.remove('is-done')
    }
  }

  function renderFeyn() {
    var log = $('#feyn-log')
    if (!log) return
    log.innerHTML = ''
    feyn.messages.forEach(function (m) {
      var d = document.createElement('div')
      d.className = 'feyn-msg ' + (m.role === 'user' ? 'is-me' : 'is-ai')
      if (m.review) d.classList.add('is-review')
      var who = document.createElement('span')
      who.className = 'who'
      who.textContent = m.role === 'user' ? '我' : '同学'
      var body = document.createElement('div')
      body.className = 'body'
      // 模型偶尔会用 ** 强调，纯文本气泡里直接去掉星号
      body.textContent = String(m.content).replace(/\*\*/g, '')
      d.appendChild(who)
      d.appendChild(body)
      log.appendChild(d)
    })
    log.scrollTop = log.scrollHeight
    updateFeynUI()
  }

  async function feynAsk(mode) {
    if (feyn.busy) return
    if (!state.data) { setStatus('先生成一次双语课件，再开始讲解。', true); return }
    feyn.busy = true
    var btn = $('#btn-feyn-send')
    if (btn) btn.disabled = true
    try {
      var r = await fetch('/api/feynman', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lecture: lectureText(),
          messages: feyn.messages.map(function (m) { return { role: m.role, content: m.content } }),
          mode: mode,
          round: mode === 'chat' ? feyn.turns + 1 : feyn.turns,
          maxRounds: FEYN_MAX_TURNS,
        }),
      })
      var j = await r.json()
      if (!j.ok) { setStatus('同学没听清：' + j.error, true); return }
      feyn.messages.push({ role: 'assistant', content: j.reply, review: mode === 'review' })
      if (mode === 'chat') feyn.turns = Math.min(FEYN_MAX_TURNS, feyn.turns + 1)
      renderFeyn()
    } catch (e) {
      setStatus('请求失败：' + (e && e.message) + '。稍等两秒再发一次。', true)
    } finally {
      feyn.busy = false
      updateFeynUI()
    }
  }

  $('#btn-feyn-send').addEventListener('click', async function () {
    var ta = $('#feyn-text')
    var v = ta.value.trim()
    if (!v || feyn.busy) return
    if (feyn.turns >= FEYN_MAX_TURNS) { updateFeynUI(); return }
    feyn.messages.push({ role: 'user', content: v })
    ta.value = ''
    renderFeyn()
    await feynAsk('chat')
  })

  $('#btn-feyn-review').addEventListener('click', async function () {
    if (!feyn.messages.length || feyn.busy) return
    feyn.messages.push({ role: 'user', content: '我讲完了，请你提问和点评。' })
    renderFeyn()
    await feynAsk('review')
  })

  $('#btn-feyn-start').addEventListener('click', function () { feynSeed() })

  // ── 启动 ─────────────────────────────────────────────────────────
  function startup() {
    pingEngine()
    renderSaved()
  }

  startup()
})()
