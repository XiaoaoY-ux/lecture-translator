// reader.js 单元测试：不联网、不调模型，用合成的 bundler 课件验证
// 「拆包 → 资源内联 → 原版文档重建 → 中文注入」整条链路。
const fs = require('node:fs')
const path = require('node:path')
const { JSDOM } = require('jsdom')

const root = path.join(__dirname, '..')
const readerSrc = fs.readFileSync(path.join(root, 'public/reader.js'), 'utf8')

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only', url: 'http://localhost/' })
const { window } = dom
window.eval(readerSrc)
const TB = window.TBReader

const results = []
function check(name, cond, extra) { results.push({ name, pass: !!cond, extra }) }

// 真实的 bundler 文件会把 JSON 里的 "<" 转义成 \u003c，否则内层 </script> 会提前闭合外层脚本。
const embedJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c')

// ── 合成一份 bundler 单文件课件 ────────────────────────────────────
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const IMG_ID = 'f100fe4e-1db1-4025-bf89-0786decc1f63'
const TEMPLATE = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<x-dc><helmet><style>body{font-family:sans-serif} h1{font-size:44px}</style></helmet>
<section data-label="Reading and slicing">
  <div style="padding:40px"><span>DSA1 · L03</span><span>02</span>
  <h1>Reading and slicing</h1>
  <p>A list is an ordered collection of items.</p>
  <pre>colours = ["red"]\nprint(colours[0])</pre>
  <img src="${IMG_ID}" alt="logo"></div>
</section>
<section data-label="1 · Working with a list">
  <h2>Three ways to loop</h2>
  <ul><li>Use the first loop</li></ul>
  <script>window.__should_be_removed = true</script>
</section>
</x-dc></body></html>`

const MANIFEST = { [IMG_ID]: { mime: 'image/png', compressed: false, data: PNG } }
const FILE = `<html><head><script type="__bundler/manifest">${embedJson(MANIFEST)}</script></head>
<body><div id="__bundler_loading"></div>
<script type="__bundler/template">${embedJson(TEMPLATE)}</script>
<script>console.log('runtime')</script></body></html>`

// ── 1. build ────────────────────────────────────────────────────────
const built = TB.build(FILE)
check('识别为 bundler 课件', built.kind === 'bundle', built.kind)
check('图片内联成 data URI', built.html.includes('data:image/png;base64,' + PNG.slice(0, 20)), '')
check('保留原样内联样式', built.html.includes('padding:40px') && built.html.includes('font-size:44px'))
check('脚本被移除', !built.html.includes('__should_be_removed') && !built.html.includes('console.log'))
check('页数 = 2', built.pageCount === 2, built.pageCount)
check('页标签取自 data-label', built.pages[0].label === 'Reading and slicing' && built.pages[1].label === '1 · Working with a list', JSON.stringify(built.pages.map((p) => p.label)))
check('每页有锚点', built.pages[0].anchor === 'tb-page-1' && built.pages[1].anchor === 'tb-page-2')

const byType = (t) => built.blocks.filter((b) => b.type === t)
check('标题识别为 heading', byType('heading').length === 2, byType('heading').map((b) => b.en).join(' | '))
check('正文识别为 para', byType('para').length === 1, byType('para').map((b) => b.en).join(' | '))
check('列表项识别为 list', byType('list').length === 1 && byType('list')[0].page === 2)
check('代码块原样保留不译', byType('code').length === 1 && byType('code')[0].en.includes('\n'))
check('页眉与页码归为 meta（不译）', byType('meta').length === 2, byType('meta').map((b) => b.en).join(' | '))
check('代码块不带 data-tb 标记', built.doc.querySelectorAll('pre[data-tb]').length === 0)
check('可译元素都打了 data-tb', built.doc.querySelectorAll('[data-tb]').length === 4, built.doc.querySelectorAll('[data-tb]').length)

// ── 2. 注入译文 ────────────────────────────────────────────────────
const blocks = built.blocks.map((b, i) => (TB.TRANSLATABLE.has(b.type) ? Object.assign({}, b, { zh: '中文' + i, translated: true }) : Object.assign({}, b, { zh: null, translated: false })))

const doc = built.doc
const added = TB.applyTranslations(doc, blocks, { mode: 'bilingual', failedPages: [] })
check('双语模式插入全部中文行', added === 4, added)
check('.tb-zh 数量与可译块一致', doc.querySelectorAll('.tb-zh').length === 4)
const li = doc.querySelector('li')
check('li 的中文放在 li 内部（跟随项目符号缩进）', !!li.querySelector('.tb-zh'))
const h1 = doc.querySelector('h1')
check('标题的中文放在标题元素内部', !!h1.querySelector('.tb-zh'))
check('根节点标记双语态', doc.documentElement.classList.contains('tb-bilingual'))
check('中文汇总写入 data-tb-zh（供原版悬停用）', h1.getAttribute('data-tb-zh') === h1.querySelector('.tb-zh').textContent)

// ── 3. 原版模式 ────────────────────────────────────────────────────
TB.applyTranslations(doc, blocks, { mode: 'original' })
check('原版模式一行中文都不插', doc.querySelectorAll('.tb-zh').length === 0)
check('原版模式标记正确', doc.documentElement.classList.contains('tb-original'))
check('原版模式仍保留悬停原文案', !!doc.querySelector('h1').getAttribute('data-tb-zh'))

// ── 4. 失败批标注 ─────────────────────────────────────────────────
const half = blocks.map((b) => (b.page === 2 ? Object.assign({}, b, { zh: null, translated: false }) : b))
const doc2 = TB.build(FILE).doc
TB.applyTranslations(doc2, half, { mode: 'bilingual', failedPages: [2] })
const missing = doc2.querySelectorAll('.tb-zh.tb-missing')
check('失败页的块标注「本批译文未完成」', missing.length === 2 && /本批译文未完成/.test(missing[0].textContent), missing.length)

// ── 5. 导出 ────────────────────────────────────────────────────────
const exported = TB.buildExportHtml(TB.build(FILE).doc, blocks, { failedPages: [] })
check('导出 HTML 自带中文与样式', exported.includes('class="tb-zh"') && exported.includes('tb-reader-style'))
check('导出 HTML 可独立打开（资源已内联）', exported.includes('data:image/png;base64,'))

// ── 6. 普通 HTML（非 bundler）──────────────────────────────────────
const PLAIN = '<html><body><h1>Plain deck</h1><p>Some text here.</p></body></html>'
const plain = TB.build(PLAIN)
check('普通 HTML 走 plain 分支', plain.kind === 'plain')
check('普通 HTML 也能取到块', plain.blocks.length === 2, plain.blocks.map((b) => b.type).join(','))
check('普通 HTML 页面高度按块页数给', plain.pageCount >= 1)

// ── 输出 ──────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.pass)
for (const r of results) {
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${!r.pass && r.extra !== undefined ? '  -> ' + String(r.extra).slice(0, 160) : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
