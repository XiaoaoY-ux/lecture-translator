// 前端冒烟测试：不联网、不调模型，用假的 /api/generate 响应验证
// 「导入 → 生成 → 双语课件壳层 → 复习包两步联动 → 失败标注」整条 UI 链路。
// iframe 里的真实渲染由 test/reader-test.js 用 DOM 单测覆盖（jsdom 不加载 blob iframe）。
const fs = require('node:fs')
const path = require('node:path')
const { JSDOM } = require('jsdom')

const root = path.join(__dirname, '..')
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8')
const readerSrc = fs.readFileSync(path.join(root, 'public/reader.js'), 'utf8')
const appSrc = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8')

const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' })
const { window } = dom
window.__WB_PUBLIC_CONFIG__ = null
const errors = []
window.addEventListener('error', (e) => errors.push(String(e.message)))

// jsdom 没有 blob URL，给个桩；iframe 的加载与渲染不在这里验证。
window.URL.createObjectURL = () => 'blob:mock'
window.URL.revokeObjectURL = () => {}
window.scrollTo = () => {}

const DATA = {
  glossary: [{ term: 'list', zh: '列表' }],
  blocks: [
    { id: 'b1', page: 1, type: 'meta', en: 'DSA1 · L03', zh: null, translated: false },
    { id: 'b2', page: 1, type: 'heading', en: 'Reading and slicing', zh: '读取与切片', translated: true },
    { id: 'b3', page: 1, type: 'para', en: 'A list is an ordered collection of items.', zh: 'list 是有序集合。', translated: true },
    { id: 'b4', page: 1, type: 'code', en: 'colours = ["red"]\nprint(colours[0])', zh: null, translated: false },
    { id: 'b5', page: 2, type: 'heading', en: 'Three ways to loop', zh: '三种循环方式', translated: true },
    { id: 'b6', page: 2, type: 'list', en: 'Use the first loop', zh: null, translated: false },
  ],
  pageCount: 2,
  pageLabels: ['Reading and slicing', 'Three ways to loop'],
  failedPages: [2],
  warnings: [],
  reviewFailed: false,
  batchCount: 2,
  review: {
    key_points: [{ zh: 'list 是有序集合。', en_terms: ['list'], source_quote: 'A list is an ordered collection of items.', related_nodes: ['n1'] }],
    vocab: [{ term: 'list', zh: '列表', example: 'A list is an ordered collection of items.' }],
    graph: { nodes: [{ id: 'n1', label: 'list', explain: '有序集合，索引从 0 开始' }], edges: [] },
  },
}

const fetchCalls = []
window.fetch = async (url, opts) => {
  const u = String(url)
  if (u.includes('/api/health')) return { json: async () => ({ ok: true, keyConfigured: true }) }
  fetchCalls.push({ url: u, body: opts && opts.body ? String(opts.body) : '' })
  return { json: async () => ({ ok: true, data: DATA, cached: false }) }
}

window.eval(readerSrc)
window.eval(appSrc)

const $ = (s) => window.document.querySelector(s)
const $$ = (s) => Array.from(window.document.querySelectorAll(s))
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
const results = []
function check(name, cond, extra) { results.push({ name, pass: !!cond, extra }) }

const SAMPLE = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<x-dc><helmet><style>h2{font-size:40px}</style></helmet>
<section data-label="Reading and slicing">
  <p>DSA1 · L03<br>Lists</p><span>02</span>
  <h2>Reading and slicing</h2>
  <p>A list is an ordered collection of items.</p>
  <pre><span>colours</span> = ["red"]<br><br><span>print</span>(colours[0])</pre>
</section>
<section data-label="Three ways to loop">
  <h2>Three ways to loop</h2>
  <ul><li>Use the first loop</li></ul>
</section>
</x-dc></body></html>`
const embedJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c')
const MANIFEST = {}
const FILE_TEXT = `<html><head><script type="__bundler/manifest">${embedJson(MANIFEST)}</script></head>` +
  `<body><script type="__bundler/template">${embedJson(SAMPLE)}</script></body></html>`

;(async () => {
  await tick(50)

  // ── 外壳 ────────────────────────────────────────────────────────
  check('没有登录抽屉（本机存储模式）', !$('#auth-view'))
  check('首屏显示「本机存储」提示', /本机存储/.test($('#store-hint').textContent))
  check('首次进入显示空状态', !$('#empty-state').classList.contains('hidden'))
  check('导航有「翻译 / 考前总览」两页', $$('.navlink').length === 2 && $$('.navlink')[0].textContent.trim() === '翻译')

  // ── 导入 ────────────────────────────────────────────────────────
  const input = $('#file-input')
  const file = new window.File([FILE_TEXT], 'L03-slides.html', { type: 'text/html' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new window.Event('change'))
  await tick(120)

  check('导入后提示解析结果', /2 页/.test($('#file-hint').textContent) && /待译/.test($('#file-hint').textContent), $('#file-hint').textContent)
  check('导入后可以生成', !$('#btn-generate').disabled)
  check('课次自动从文件名推断', $('#lesson-input').value === 'L03', $('#lesson-input').value)

  // ── 生成 ────────────────────────────────────────────────────────
  $('#btn-generate').dispatchEvent(new window.Event('click'))
  await tick(150)

  check('生成请求带上了结构化块', fetchCalls.length === 1 && /"blocks"/.test(fetchCalls[0].body))
  check('结果区出现', !$('#result').classList.contains('hidden'))
  check('标题是课程 · 课次', /DSA1 · L03/.test($('#result-title').textContent), $('#result-title').textContent)
  check('元信息显示已译进度', /已译 3\/4 块/.test($('#result-meta').textContent), $('#result-meta').textContent)
  check('指标行显示页数', $('#stat-pages').textContent === '2', $('#stat-pages').textContent)
  check('指标行显示待译块数', $('#stat-blocks').textContent === '4', $('#stat-blocks').textContent)
  check('指标行显示覆盖率', $('#stat-coverage').textContent === '75%', $('#stat-coverage').textContent)
  check('卡片页码显示 PAGE 01 / 02', $('#card-page').textContent === 'PAGE 01 / 02', $('#card-page').textContent)
  check('卡片状态显示就绪', /就绪/.test($('#card-status').textContent), $('#card-status').textContent)
  check('侧栏引擎状态为在线', /online/.test($('#engine-status').textContent), $('#engine-status').textContent)
  check('失败页有明确提示', !$('#partial-warning').classList.contains('hidden') && /第 2 页/.test($('#partial-warning').textContent), $('#partial-warning').textContent)
  check('创建了原版版式阅读器容器', !!$('#reader-stage .reader-frame'))
  check('页目录按页生成', $$('#toc .toc-item').length === 2, $$('#toc .toc-item').length)
  check('页码指示器显示第 1 页', /第 1 \/ 2 页/.test($('#page-indicator').textContent), $('#page-indicator').textContent)
  check('默认显示中文（按钮提示切到英文）', $('#btn-mode').textContent.trim() === '切到英文', $('#btn-mode').textContent)

  // ── 复习包 ──────────────────────────────────────────────────────
  $$('.rtab')[1].dispatchEvent(new window.Event('click'))
  check('切换到复习包', !$('#rview-review').classList.contains('hidden'))

  check('重点渲染 1 条', $$('#points .point').length === 1)
  check('词卡渲染 1 张', $$('#vocab .vcard').length === 1)
  check('图谱渲染 1 节点', $$('#graph .gnode').length === 1)

  $('#points .point').dispatchEvent(new window.Event('click'))
  await tick(30)
  check('点重点显示英文原句', /A list is an ordered/.test($('#detail').textContent), $('#detail').textContent.slice(0, 80))
  check('点重点点亮图谱节点', $('#graph .gnode').classList.contains('is-active'))

  $('#graph .gnode').dispatchEvent(new window.Event('click'))
  await tick(30)
  check('点节点显示解释', /有序集合/.test($('#detail').textContent), $('#detail').textContent.slice(0, 80))

  // ── 模式切换 / 页导航 ───────────────────────────────────────────
  $$('.rtab')[0].dispatchEvent(new window.Event('click'))
  $('#btn-mode').dispatchEvent(new window.Event('click'))
  check('可切到英文原文', $('#btn-mode').textContent.trim() === '切到中文', $('#btn-mode').textContent)

  $('#btn-next').dispatchEvent(new window.Event('click'))
  await tick(30)
  check('下一页可用', /第 2 \/ 2 页/.test($('#page-indicator').textContent), $('#page-indicator').textContent)

  // ── 无运行时错误 ────────────────────────────────────────────────
  check('无运行时错误', errors.length === 0, errors.join(' | '))

  const failed = results.filter((r) => !r.pass)
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${!r.pass && r.extra !== undefined ? '  -> ' + String(r.extra).slice(0, 160) : ''}`)
  }
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  process.exit(failed.length ? 1 : 0)
})()
