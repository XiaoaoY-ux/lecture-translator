/* 课件阅读器（原版版式）
 *
 * 目标：把一份英文课件（bundler 单文件 HTML 或普通 HTML）重建成「和原文件长得一样」的
 * 文档，再把中文译文作为批注行插进原版式里——配色、字体、图片、分栏、页眉页脚都保留。
 *
 * 为什么不能直接用 textContent：那会把整份课件压成一串纯文本，版式全丢。
 * 这里的做法是保留原始 DOM + 原始 CSS，只给「要翻译的元素」打 data-tb 标记，
 * 生成后按标记把中文插回去。
 *
 * 纯函数 + 标准 DOM 操作，不依赖任何框架，可以在 jsdom 里单独测试。
 */
(function (global) {
  'use strict'

  // heading / para / list 需要中文；code 与 meta（页码、页眉）原样保留不译。
  var TRANSLATABLE = new Set(['heading', 'para', 'list'])

  var UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

  // 每页开头的课程页眉（算法课件是 "DSA1 · L03"）。封面 "DSA1 · Lesson 3" 不算页边界。
  var PAGE_MARKER = /^[A-Z]{2,6}\d*\s*[·\-–]\s*L\d+/i

  // 阅读器文档内的基础样式：补未知元素的块级显示、把 section 从「一屏高度」放开成
  // 「按内容高度」，并定义中文批注行的排版。颜色一律 inherit，深底浅底都能读。
  var READER_CSS = [
    'x-dc, helmet { display: block; width: 100%; height: 100%; }',
    'html { -webkit-text-size-adjust: 100%; }',
    'body { margin: 0; }',
    'section { position: relative; }',
    '.tb-bilingual section { height: auto !important; min-height: 720px; overflow: visible !important; }',
    '.tb-original section { height: 100% !important; }',
    '.tb-zh { display: block; margin: .34em 0 0; font-size: .62em; line-height: 1.62; letter-spacing: .01em;',
    '  opacity: .72; font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;',
    '  font-style: normal; font-weight: 400; text-align: inherit; }',
    '.tb-zh::before { content: ""; display: inline-block; width: 1.4em; height: 0;',
    '  border-top: 1px solid currentColor; opacity: .55; vertical-align: middle; margin-right: .45em; }',
    '.tb-zh.tb-missing { opacity: .45; font-style: italic; }',
    'li > .tb-zh { margin-left: 0; }'
  ].join('\n')

  // ── 1. 拆 bundler 单文件 ───────────────────────────────────────────
  // bundler 把真正的 HTML 文档序列化成 JSON 字符串放在
  //   <script type="__bundler/template"> 里，图片/字体以 base64 放在 __bundler/manifest。
  // 普通 HTML 没有这两段，直接当模板用。
  function decodeBundler(raw) {
    var templateHtml = raw
    var kind = 'plain'

    var tpl = /<script\s+type="__bundler\/template"[^>]*>([\s\S]*?)<\/script>/i.exec(raw)
    if (tpl) {
      try {
        var parsed = JSON.parse(tpl[1])
        if (typeof parsed === 'string' && parsed.trim()) {
          templateHtml = parsed
          kind = 'bundle'
        }
      } catch (e) { /* JSON 不合法就退回原 HTML */ }
    }

    var assets = new Map()
    var man = /<script\s+type="__bundler\/manifest"[^>]*>([\s\S]*?)<\/script>/i.exec(raw)
    if (man) {
      try {
        var manifest = JSON.parse(man[1])
        Object.keys(manifest || {}).forEach(function (id) {
          var it = manifest[id]
          if (!it || !it.data) return
          assets.set(id, 'data:' + (it.mime || 'application/octet-stream') + ';base64,' + it.data)
        })
      } catch (e) { /* 资源表坏了，图片会缺失，但不阻断解析 */ }
    }

    return { kind: kind, templateHtml: templateHtml, assets: assets }
  }

  // 把 url("uuid") / src="uuid" 换成 data: URI，重建后的文档才能脱离原文件单独打开。
  function inlineAssets(html, assets) {
    if (!assets || !assets.size) return html
    return html.replace(UUID_RE, function (id) {
      return assets.get(id) || id
    })
  }

  function serialize(doc) {
    return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML
  }

  // ── 2. 结构化提取（同时给元素打 data-tb 标记）────────────────────────
  // 输出块：{ id, page, type, en }，type ∈ heading | para | list | code | meta。
  // 每个 heading/para/list 块对应一个 DOM 元素，元素上写 data-tb="b12 b13"，
  // 生成完成后 applyTranslations 按这个标记把中文插回原位。
  function extractBlocks(doc, pageBySection) {
    var blocks = []
    var page = 1
    var seq = 0
    var maxPage = 1

    function bump() { page += 1; if (page > maxPage) maxPage = page }
    function setPage(n) { page = n; if (n > maxPage) maxPage = n }

    function tag(el, id) {
      var prev = el.getAttribute('data-tb')
      el.setAttribute('data-tb', prev ? prev + ' ' + id : id)
    }

    function push(type, en, opts) {
      opts = opts || {}
      var clean = opts.raw
        ? String(en)
        : String(en).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim()
      if (!clean) return null
      if (opts.pageBump) bump()
      var id = 'b' + (++seq)
      blocks.push({ id: id, page: page, type: type, en: clean })
      if (opts.el && TRANSLATABLE.has(type)) tag(opts.el, id)
      return id
    }

    function pushTyped(s, defaultType, allowBump, el) {
      if (PAGE_MARKER.test(s)) { push('meta', s, { pageBump: allowBump }); return }
      if (/^\d{1,2}$/.test(s) || /^\d{4}$/.test(s) || /^\d{1,2}\s*\/\s*\d{1,2}$/.test(s) ||
          /^Laurent\s+Huang$/i.test(s) || /^Lists$/i.test(s)) {
        push('meta', s); return
      }
      push(defaultType, s, { el: el })
    }

    function pushLines(node, defaultType, allowBump) {
      renderText(node).split(/\r?\n/)
        .map(function (l) { return l.replace(/[ \t]+/g, ' ').trim() })
        .filter(Boolean)
        .forEach(function (line) { pushTyped(line, defaultType, allowBump, node) })
    }

    function walk(node) {
      if (node.nodeType !== 1) return
      var tagName = node.tagName.toLowerCase()
      if (tagName === 'pre') {
        var lines = renderText(node).split(/\r?\n/).map(function (l) { return l.replace(/\s+$/, '') })
        while (lines.length && !lines[0].trim()) lines.shift()
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
        push('code', lines.join('\n'), { raw: true })
        return
      }
      if (/^h[1-6]$/.test(tagName)) { pushLines(node, 'heading', !pageBySection); return }
      if (tagName === 'li') { pushLines(node, 'list', !pageBySection); return }
      if (tagName === 'p' || tagName === 'blockquote') { pushLines(node, 'para', !pageBySection); return }
      Array.prototype.slice.call(node.childNodes).forEach(function (child) {
        if (child.nodeType === 3) {
          var s = String(child.nodeValue || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim()
          if (s) pushTyped(s, 'para', !pageBySection, node)
        } else if (child.nodeType === 1) {
          if (child.tagName && child.tagName.toLowerCase() === 'br') return
          walk(child)
        }
      })
    }

    var sections = Array.prototype.slice.call(doc.querySelectorAll('section'))
    if (pageBySection) {
      sections.forEach(function (sec, idx) { setPage(idx + 1); walk(sec) })
    } else {
      walk(doc.body)
    }
    return { blocks: blocks, pageCount: Math.max(maxPage, page) }
  }

  // textContent 会丢掉 <br>：页眉 "DSA1 · L03<br>Lists" 会粘成一行，
  // <pre> 里的代码行也会全部连在一起。先把 <br> 与块级结束标签还原成换行。
  function renderText(node) {
    var tmp = node.ownerDocument.createElement('div')
    tmp.innerHTML = node.innerHTML
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|li|tr|section|article|header|footer|h[1-6]|blockquote|table)>/gi, '\n')
    return tmp.textContent.replace(/\u00a0/g, ' ')
  }

  // ── 3. 重建文档 ───────────────────────────────────────────────────
  function build(raw) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('没有读到课件内容')

    var parsed = decodeBundler(raw)
    var html = inlineAssets(parsed.templateHtml, parsed.assets)
    var doc = new DOMParser().parseFromString(html, 'text/html')

    // bundler 运行时会重新渲染整页，把我们的注入冲掉；静态重建时脚本一律不要。
    Array.prototype.slice.call(doc.querySelectorAll('script, noscript')).forEach(function (n) { n.remove() })

    // 原文档把 <style> 包在非标准的 <helmet> 里，移到 head 才符合常规解析顺序。
    Array.prototype.slice.call(doc.querySelectorAll('helmet')).forEach(function (h) {
      while (h.firstChild) doc.head.appendChild(h.firstChild)
      h.remove()
    })

    var style = doc.createElement('style')
    style.id = 'tb-reader-style'
    style.textContent = READER_CSS
    doc.head.appendChild(style)

    var sections = Array.prototype.slice.call(doc.querySelectorAll('section'))
    sections.forEach(function (sec, i) {
      if (!sec.id) sec.id = 'tb-page-' + (i + 1)
    })

    var extracted = extractBlocks(doc, sections.length >= 2)
    var pageCount = sections.length >= 2 ? sections.length : extracted.pageCount

    var pages = []
    for (var i = 1; i <= pageCount; i++) {
      var sec = sections[i - 1]
      pages.push({
        page: i,
        label: sec ? (sec.getAttribute('data-label') || '') : '',
        anchor: sec ? sec.id : '',
      })
    }

    return {
      kind: parsed.kind,
      doc: doc,
      html: serialize(doc),
      blocks: extracted.blocks,
      pages: pages,
      pageCount: pageCount,
      assetCount: parsed.assets.size,
    }
  }

  // ── 4. 注入译文 ───────────────────────────────────────────────────
  // mode = 'bilingual'：中文批注行插在每块英文后面；section 高度放开，内容不再被裁。
  // mode = 'original' ：一行都不插，版式与原文件完全一致，中文改由悬停浮层展示。
  // 返回实际插入的中文行数。
  function applyTranslations(doc, blocks, opts) {
    opts = opts || {}
    if (!doc || !doc.documentElement) return 0
    var mode = opts.mode === 'original' ? 'original' : 'bilingual'
    var failedPages = new Set((opts.failedPages || []).map(Number))
    var root = doc.documentElement

    Array.prototype.slice.call(doc.querySelectorAll('.tb-zh')).forEach(function (n) { n.remove() })

    var byId = new Map()
    ;(blocks || []).forEach(function (b) { byId.set(b.id, b) })

    var els = Array.prototype.slice.call(doc.querySelectorAll('[data-tb]'))

    // 先把每块元素的中文汇总成 data-tb-zh，原版模式的悬停浮层直接读它。
    els.forEach(function (el) {
      var ids = String(el.getAttribute('data-tb') || '').split(/\s+/).filter(Boolean)
      var texts = []
      ids.forEach(function (id) {
        var b = byId.get(id)
        if (b && b.zh) texts.push(b.zh)
      })
      if (texts.length) el.setAttribute('data-tb-zh', texts.join(' / '))
      else el.removeAttribute('data-tb-zh')
    })

    root.classList.toggle('tb-bilingual', mode === 'bilingual')
    root.classList.toggle('tb-original', mode === 'original')
    if (mode !== 'bilingual') return 0

    var added = 0
    els.forEach(function (el) {
      var ids = String(el.getAttribute('data-tb') || '').split(/\s+/).filter(Boolean)
      ids.forEach(function (id) {
        var b = byId.get(id)
        if (!b || !TRANSLATABLE.has(b.type)) return
        // 用 span + display:block：放进 <p>/<h1>/<li> 内部都不算非法嵌套，
        // 中文行也不会被 flex 父级当成新的一列推到大标题旁边。
        var note = doc.createElement('span')
        if (b.zh) {
          note.className = 'tb-zh'
          note.textContent = b.zh
        } else if (failedPages.has(Number(b.page))) {
          note.className = 'tb-zh tb-missing'
          note.textContent = '本批译文未完成'
        } else {
          return
        }
        el.appendChild(note)
        added += 1
      })
    })
    return added
  }

  // 导出：克隆一份文档、注入双语、序列化成可独立打开的 HTML。
  function buildExportHtml(doc, blocks, opts) {
    var clone = doc.cloneNode(true)
    applyTranslations(clone, blocks, Object.assign({}, opts, { mode: 'bilingual' }))
    return serialize(clone)
  }

  // ── 5. 保留原版交互的实时注入 ────────────────────────────────────
  // 静态重建会把课件自己的脚本剥掉：抽认卡、哈希表演示、左上角缩略图全没了。
  // 这条路径反过来——原文件一个字不动（脚本、运行时长都在），只在末尾加一段
  // 小脚本：等课件自己渲染完，再按文本把中文插回每一行。
  //
  // 视觉规则：中文按「被插入元素的 computed font-size × 0.42」定字号，并夹在
  // 10–15px；直接继承会在大标题上炸成 80px（踩过）。
  function tbInjector(DATA) {
    // 固定画布（1920×1080）没法塞并排的中文，所以做成「替换式」：
    // 默认显示中文，点右下角按钮切回英文原文；原文存在 data-tb-en 里，切回时还原。
    var LANG = 'zh'
    var busy = false
    var obs = null
    var btn = null
    var applied = 0

    var CSS = [
      '.tb-lang-btn{position:fixed;right:18px;top:18px;z-index:100000;border:0;border-radius:999px;padding:9px 16px;background:#101828;color:#fff;font:13px/1.4 "PingFang SC","Microsoft YaHei",sans-serif;letter-spacing:.04em;box-shadow:0 10px 26px -10px rgba(0,0,0,.7);cursor:pointer;opacity:.94}',
      '.tb-lang-btn:hover{opacity:1}'
    ].join('\n')

    var style = document.createElement('style')
    style.id = 'tb-zh-style'
    style.textContent = CSS

    function norm(s) { return String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() }
    function ensureUI() {
      if (!style.isConnected && document.head) document.head.appendChild(style)
      if (!btn || !document.body.contains(btn)) {
        btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'tb-lang-btn'
        btn.title = '切换中文 / 英文原文'
        btn.addEventListener('click', function () {
          LANG = LANG === 'zh' ? 'en' : 'zh'
          apply()
          paintBtn()
        })
        document.body.appendChild(btn)
        paintBtn()
      }
    }
    function paintBtn() {
      if (btn) btn.textContent = LANG === 'zh' ? '中 → EN' : 'EN → 中'
    }

    // 把「英文原文」还原回去
    function restore() {
      Array.prototype.slice.call(document.querySelectorAll('[data-tb-en]')).forEach(function (el) {
        el.textContent = el.getAttribute('data-tb-en')
        el.removeAttribute('data-tb-en')
      })
    }

    function apply() {
      if (LANG !== 'zh') { restore(); applied = 0; return 0 }
      var sections = document.querySelectorAll('section')
      if (!sections.length) return 0
      var map = new Map()
      for (var i = 0; i < sections.length; i++) {
        var els = sections[i].querySelectorAll('*')
        for (var j = 0; j < els.length; j++) {
          var el = els[j]
          if (el.hasAttribute('data-tb-en')) continue
          var t = norm(el.textContent)
          if (!t) continue
          var arr = map.get(t)
          if (!arr) { arr = []; map.set(t, arr) }
          arr.push(el)
        }
      }
      var done = 0
      for (var k = 0; k < DATA.length; k++) {
        var b = DATA[k]
        var cands = map.get(norm(b.en))
        if (!cands || !cands.length) continue
        for (var m = 0; m < cands.length; m++) {
          var cand = cands[m]
          if (cand.hasAttribute('data-tb-en')) continue
          if (cand.closest('button, a, input, select, textarea')) continue
          var st = getComputedStyle(cand)
          if (st.display === 'inline' || st.display === 'inline-flex' || st.display === 'inline-block' || st.display === 'contents') continue
          var len = norm(cand.textContent).length
          var fs = parseFloat(st.fontSize) || 16
          var isHeading = /^H[1-6]$/.test(cand.tagName)
          if (len < 10 && fs < 20 && !isHeading) continue
          var rect = cand.getBoundingClientRect()
          if (rect.height < 14) continue
          if (rect.width < 180 && len < 20 && !isHeading) continue
          cand.setAttribute('data-tb-en', cand.textContent)
          cand.textContent = b.zh
          done++
          break
        }
      }
      applied = done
      return done
    }

    function refresh() {
      if (busy) return
      busy = true
      if (obs) obs.disconnect()
      try {
        ensureUI()
        if (LANG === 'zh') apply()
      } finally {
        if (obs) obs.observe(document.body, { childList: true, subtree: true })
        busy = false
      }
    }

    function boot() {
      ensureUI()
      refresh()
      obs = new MutationObserver(function () {
        if (busy) return
        clearTimeout(boot._t)
        boot._t = setTimeout(refresh, 400)
      })
      obs.observe(document.body, { childList: true, subtree: true })
      window.__TB = {
        setLang: function (l) { LANG = l === 'en' ? 'en' : 'zh'; refresh(); paintBtn(); return LANG },
        lang: function () { return LANG },
        count: function () { return document.querySelectorAll('[data-tb-en]').length },
        data: DATA.length,
      }
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') setTimeout(boot, 600)
    else window.addEventListener('load', function () { setTimeout(boot, 600) })
  }

  // 把「原文件 + 注入脚本」拼成一份可直接打开的 HTML。
  function buildLive(raw, blocks) {
    var data = (blocks || []).filter(function (b) {
      return TRANSLATABLE.has(b.type) && b.zh && String(b.en).indexOf('{{') < 0
    }).map(function (b) { return { en: b.en, zh: b.zh, page: Number(b.page) || 1 } })

    var payload = JSON.stringify(data).replace(/</g, '\\u003c')
    var tag = '<script id="tb-live-inject">(' + tbInjector.toString() + ')(' + payload + ');</' + 'script>'
    if (/<\/body>/i.test(raw)) return raw.replace(/<\/body>/i, tag + '</body>')
    return raw + tag
  }

  global.TBReader = {
    build: build,
    applyTranslations: applyTranslations,
    buildExportHtml: buildExportHtml,
    buildLive: buildLive,
    tbInjector: tbInjector,
    decodeBundler: decodeBundler,
    TRANSLATABLE: TRANSLATABLE,
    READER_CSS: READER_CSS,
  }
})(window)
