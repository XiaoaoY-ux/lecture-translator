require('dotenv').config()

const express = require('express')
const crypto = require('node:crypto')
const path = require('node:path')

const app = express()
const PORT = process.env.PORT || 3000

// v1 不做分块切分输入：整份课件一次导入。超过这个长度就明确报错，写进报告局限。
// 注意：这里指的是「输入文本长度」，模型调用本身按页分批（见 makeBatches）。
const MAX_CHARS = 60000
const CACHE = new Map()        // 整份结果缓存（按 blocks 哈希）
const BATCH_CACHE = new Map()  // 单批译文缓存（按 batch + glossary 哈希）

// 只允许 public/ 下的资源对外可见；隐藏文件、服务端源码一律 404。
// 同时覆盖 /public/ 前缀，避免被入口回退当成前端路由而返回首页。
app.use((req, res, next) => {
  if (/^\/(?:public\/)?(?:\.|env\b|server\.js|package\.json)/i.test(req.path)) return res.status(404).end()
  next()
})
app.use(express.json({ limit: '4mb' }))
// 平台把入口记成 public/index.html（见 .genie 的 entryHtml），会以 /public/... 请求。
app.use('/public', express.static(path.join(__dirname, 'public')))
app.use(express.static(path.join(__dirname, 'public')))
// 单页应用入口回退：非 /api/、且不是静态资源后缀的 GET 一律交给 index.html。
app.get(/^(?!\/api(?:\/|$))/, (req, res, next) => {
  if (/\.(js|mjs|css|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|otf|map|json|pdf|txt|wasm)$/i.test(req.path)) return next()
  res.sendFile(path.join(__dirname, 'public', 'index.html'))
})

// ── 提示词 ───────────────────────────────────────────────────────
const GLOSSARY_SYSTEM = `你是一名面向「全英文授课 + 全英文考卷」的大一学生的课程术语助理。
输入是一节课的英文课件纯文本。任务：挑出本课核心专业术语，给出统一中文释义。
硬性规则：
1. 只挑课件里真实出现过的词或短语，优先出现 >=2 次、属于本课核心概念、全英文考卷上会直接考到的词。
2. 术语保留英文原形；中文只做简短释义，不要把术语换成中文词当作主词。
3. 不要音标，不要课外例句，不要引入课件之外的知识。
4. 只输出一个 JSON 对象，不要 Markdown、注释或前后缀：{"glossary":[{"term":"English term","zh":"中文释义"}]}
5. glossary 10-15 条。`

const TRANSLATE_SYSTEM = `你是课件逐段翻译助手。输入是课件中一批「内容块」，每块含 id、page、type、en。
任务：为 type 为 heading / para / list 的每一个块给出中文译文，按 id 一一对应。
硬性规则：
1. 英文原文一个字都不改，你只输出中文译文，不要复述 en，不要改动 id。
2. 专业术语保留英文原形、绝不译成中文词（append、list、while loop、index 等原样保留）；中文只用来解释概念。
3. 严格依据原文，不增删信息、不引入课外知识；代码、变量名、注释内容照抄不译。
4. 译文简洁，一句话为主，不要加「这段讲的是」这类前缀，不要加解释性括号堆砌。
5. 必须遵守给定的本课统一术语表，全篇译法保持一致。
6. 只输出 JSON：{"translations":[{"id":"b1","zh":"中文译文"}]}。
   只要为 heading / para / list 的块输出，code / meta 块不要出现在结果里。`

const REVIEW_SYSTEM = `你是一个面向「全英文授课 + 全英文考卷」的大一学生的课后复习助手。
输入是从一节课的英文课件里提取的文本，已按页标注。
任务：严格依据输入文本，生成一份「本节课复习包」，不得引入课件之外的任何知识点。

硬性规则：
1. 专业术语保留英文原形、绝不翻译成中文；中文只用来解释概念。例如 append（追加）、while loop（条件循环）。
2. 每条重点、每张词卡、每条边都必须能在输入文本里找到依据。source_quote 与 example 必须摘自原文，可微调标点，不得编造。
3. key_points 5-8 条；vocab 10-15 个，优先挑出现 >=2 次、属于本课核心概念、且全英文考卷上会直接考到的词；不要音标，不要课外例句。
4. graph.nodes 8-10 个，只取课件里真实出现过的概念；edges 的 label 只能是「属于」「依赖」「对比」三者之一；每个节点写一句中文 explain，供点击展开。
5. 只输出一个 JSON 对象，不要 Markdown、注释或前后缀。JSON 必须包含且只包含这三个字段：key_points、vocab、graph。

JSON 结构：
{
  "key_points": [{"zh":"中文解释","en_terms":["English term"],"source_quote":"原文句子","related_nodes":["n1"]}],
  "vocab": [{"term":"English term","zh":"中文释义","example":"课件原句"}],
  "graph": {"nodes":[{"id":"n1","label":"English term","explain":"一句中文解释"}],"edges":[{"from":"n1","to":"n2","label":"属于|依赖|对比"}]}
}`

function keyConfigured() {
  const k = process.env.DEEPSEEK_API_KEY
  return !!k && !k.startsWith('sk-your-key')
}

// 任何情况下都不把密钥回显到浏览器：上游报错、异常堆栈里可能带掩码或明文 key。
function redact(s) {
  return String(s || '')
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
}

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex') }

async function callDeepSeek(messages, maxTokens = 4000, opts) {
  const json = !opts || opts.json !== false
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      temperature: opts && typeof opts.temperature === 'number' ? opts.temperature : 0.2,
      max_tokens: maxTokens,
      stream: false,
    }),
  })
  if (!r.ok) {
    const detail = await r.text().catch(() => '')
    throw new Error(`DeepSeek HTTP ${r.status}: ${detail.slice(0, 300)}`)
  }
  const j = await r.json()
  const content = j?.choices?.[0]?.message?.content
  if (!content) throw new Error('DeepSeek 返回内容为空')
  return content
}

function parseJson(raw) {
  let cleaned = String(raw || '').trim()
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1) throw new Error('输出中没有 JSON 对象')
  return JSON.parse(cleaned.slice(start, end + 1))
}

function blocksToPlainText(blocks) {
  const byPage = new Map()
  for (const b of blocks) {
    if (!byPage.has(b.page)) byPage.set(b.page, [])
    byPage.get(b.page).push(b.en)
  }
  return Array.from(byPage.entries()).map(([p, ls]) => `[Page ${p}]\n${ls.join('\n')}`).join('\n\n')
}

// 按页打包：每 4 页一批，避免单次输出超过 max_tokens。
function makeBatches(blocks, pagesPerBatch = 4) {
  const byPage = new Map()
  for (const b of blocks) {
    if (!byPage.has(b.page)) byPage.set(b.page, [])
    byPage.get(b.page).push(b)
  }
  const pages = Array.from(byPage.keys()).sort((a, b) => a - b)
  const batches = []
  for (let i = 0; i < pages.length; i += pagesPerBatch) {
    const sel = pages.slice(i, i + pagesPerBatch)
    batches.push({ pages: sel, blocks: sel.flatMap((p) => byPage.get(p)) })
  }
  return batches
}

const TRANSLATABLE = new Set(['heading', 'para', 'list'])

async function buildGlossary(plain) {
  const raw = await callDeepSeek([
    { role: 'system', content: GLOSSARY_SYSTEM },
    { role: 'user', content: `以下是本课课件全文（按页标注）。请输出术语表 JSON。\n\n<lecture>\n${plain}\n</lecture>` },
  ], 2000)
  const d = parseJson(raw)
  const list = Array.isArray(d.glossary) ? d.glossary : []
  return list.filter((g) => g && typeof g.term === 'string' && g.term.trim()).slice(0, 20)
}

async function buildReview(plain, filename) {
  const raw = await callDeepSeek([
    { role: 'system', content: REVIEW_SYSTEM },
    { role: 'user', content: `课件文件名：${filename}\n\n以下是课件全文（按页标注）。请严格依据它生成复习包，输出 JSON。\n\n<lecture>\n${plain}\n</lecture>` },
  ], 4000)
  const d = parseJson(raw)
  if (!d || !Array.isArray(d.key_points) || !Array.isArray(d.vocab) || !d.graph || !Array.isArray(d.graph.nodes)) {
    throw new Error('复习包字段不完整')
  }
  return d
}

// 单批翻译：带每批缓存 + 解析失败重试 1 次；彻底失败不抛异常，
// 返回 failed:true，让前端把该批的英文原文保留、中文位标「本批未完成」。
async function translateBatch(batch, glossary) {
  const target = batch.blocks.filter((b) => TRANSLATABLE.has(b.type))
  if (!target.length) return { pages: batch.pages, translations: [], failed: false }
  const key = sha(JSON.stringify(target) + '|' + JSON.stringify(glossary))
  if (BATCH_CACHE.has(key)) return BATCH_CACHE.get(key)

  const glossaryText = glossary.map((g) => `${g.term}（${g.zh || '—'}）`).join('、') || '（无）'
  const payload = JSON.stringify({ blocks: target.map((b) => ({ id: b.id, page: b.page, type: b.type, en: b.en })) })
  const user = `本课统一术语表（译文里必须沿用）：${glossaryText}\n\n以下是本批课件内容块（JSON）：\n${payload}\n\n请为每个 id 输出中文译文，只输出 JSON。`
  const base = [{ role: 'system', content: TRANSLATE_SYSTEM }, { role: 'user', content: user }]

  let data = null
  let rawOut = ''
  try {
    rawOut = await callDeepSeek(base, 6000)
    data = parseJson(rawOut)
  } catch (firstError) {
    try {
      const repair = [
        { role: 'system', content: TRANSLATE_SYSTEM },
        { role: 'user', content: `上一次输出不是合法 JSON 或字段不符合要求，请只输出修正后的 JSON 对象。\n\n原始任务：\n${user}\n\n上一次输出：\n${(rawOut || String(firstError.message || '')).slice(0, 2000)}` },
      ]
      data = parseJson(await callDeepSeek(repair, 6000))
    } catch (e) {
      const failed = { pages: batch.pages, translations: [], failed: true }
      BATCH_CACHE.set(key, failed)
      return failed
    }
  }
  const translations = Array.isArray(data && data.translations)
    ? data.translations.filter((t) => t && typeof t.id === 'string' && typeof t.zh === 'string')
    : []
  const hit = new Set(translations.map((t) => t.id))
  const coverage = hit.size / target.length
  if (coverage < 0.5) {
    const failed = { pages: batch.pages, translations: [], failed: true }
    BATCH_CACHE.set(key, failed)
    return failed
  }
  const ok = { pages: batch.pages, translations, failed: false }
  BATCH_CACHE.set(key, ok)
  return ok
}

// ── 轻量限流 ─────────────────────────────────────────────────────
// 公开链接任何人都能点生成，而改造后一次生成约 5-7 次模型调用。
// 全局每分钟 3 次、同 IP 每分钟 1 次「新生成」；命中整份缓存的不计入。
const RATE_WINDOW = 60000
const rateHits = [] // { ts, ip }
function takeRateToken(req) {
  const now = Date.now()
  while (rateHits.length && now - rateHits[0].ts > RATE_WINDOW) rateHits.shift()
  const ip = String(req.ip || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim()
  if (rateHits.length >= 3) return false
  if (rateHits.some((h) => h.ip === ip)) return false
  rateHits.push({ ts: now, ip })
  return true
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, keyConfigured: keyConfigured(), maxChars: MAX_CHARS, mode: 'bilingual-fulltext' })
})


// ── 费曼学习法：AI 扮演「刚来上课的同学」────────────────────────────
const FEYNMAN_CHAT_SYSTEM = `你是《人工智能导论》班上的大一同学，这节课你请假没来。现在同学要把这节课讲给你听。
规则：
1. 你只提问和追问，绝不替对方讲、不给答案、不复述课件；每次回复最多 2 句、最多问 1 个具体问题。
2. 用同学口吻（中文），可以显得笨一点、抠细节，例如「你说索引从 0 开始，那第一个元素是几个 0？」
3. 对方讲得笼统时，请他用一个具体例子说明；术语（list、stack、index 等）保留英文。
4. 不要客套，不要说「你说得很好」，就正常提问。`

const FEYNMAN_CLOSE_SYSTEM = `你是刚听完同学讲解的大一同学。同学已经答满追问轮数，这次不要再提问了。
只回 1-2 句：先用一句话确认你听懂的部分，如果还有没讲到的关键点就点一句，最后提醒他点「讲完了，请你点评」。
不要客套，不要展开讲解，不要用 Markdown。`

const FEYNMAN_REVIEW_SYSTEM = `你是刚听完同学讲解的大一同学，现在给同伴反馈。严格依据课件内容判断对错。
用纯文本分四段输出（不要表格、不要 Markdown 标题符号）：
【讲清楚的地方】2-3 条，指出他讲对了什么
【含糊或说错的地方】2-3 条，尽量引用他的原话，并说明课件里是怎么说的
【建议怎么补】2-3 条，具体到「下次讲 X 的时候先举一个 Y 的例子」
【我再追问一个】1 个问题
语气像同学，直接、不客套；术语保留英文。`

app.post('/api/feynman', async (req, res) => {
  const { lecture, messages, mode, round, maxRounds } = req.body || {}
  if (!keyConfigured()) return res.status(500).json({ ok: false, code: 'KEY_MISSING', error: '服务端还没有配置 DEEPSEEK_API_KEY。' })
  const text = String(lecture || '').slice(0, 12000)
  if (!text) return res.status(400).json({ ok: false, error: '没有课件内容：先生成一次双语课件再练习。' })
  const history = Array.isArray(messages) ? messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').slice(-12) : []
  const review = mode === 'review'
  const limit = Math.max(1, Math.min(6, Number(maxRounds) || 3))
  const answered = Math.max(0, Number(round) || 0)
  const closing = !review && answered >= limit
  try {
    const base = review ? FEYNMAN_REVIEW_SYSTEM : (closing ? FEYNMAN_CLOSE_SYSTEM : FEYNMAN_CHAT_SYSTEM)
    const sys = base + `\n\n【这节课的课件原文，仅供你判断对错，不要照搬】\n` + text
    const out = await callDeepSeek([{ role: 'system', content: sys }, ...history], review ? 1200 : 400, { json: false, temperature: review ? 0.3 : 0.7 })
    return res.json({ ok: true, reply: String(out).trim(), closing: closing })
  } catch (err) {
    return res.status(502).json({ ok: false, error: redact(err.message || '模型调用失败') })
  }
})

app.post('/api/generate', async (req, res) => {
  const { blocks, pageLabels, filename } = req.body || {}
  if (!Array.isArray(blocks) || !blocks.length) {
    return res.status(400).json({ ok: false, error: '没有收到结构化课件内容，请重新导入文件。' })
  }
  const safeName = typeof filename === 'string' ? filename.slice(0, 120) : 'lecture'
  const plain = blocksToPlainText(blocks)
  if (plain.length > MAX_CHARS) {
    return res.status(400).json({
      ok: false,
      code: 'TOO_LONG',
      error: `这份课件提取后 ${plain.length} 字符，超过 v1 上限 ${MAX_CHARS} 字符。请把「暂不支持超长课件」写进报告局限，或换一份较短的课件演示。`,
    })
  }
  if (!keyConfigured()) {
    return res.status(500).json({
      ok: false,
      code: 'KEY_MISSING',
      error: '服务端还没有配置 DEEPSEEK_API_KEY。请在项目根目录的 .env 里填入你自己的 Key（参考 .env.example），然后重启服务。',
    })
  }

  const wholeKey = sha(JSON.stringify(blocks))
  if (CACHE.has(wholeKey)) return res.json({ ok: true, data: CACHE.get(wholeKey), cached: true })
  if (!takeRateToken(req)) {
    return res.status(429).json({ ok: false, code: 'RATE_LIMIT', error: '演示站点繁忙，请稍后再试（每分钟最多 3 次新生成）。' })
  }

  try {
    // 阶段一：术语表与复习包并发；阶段二：各翻译批并发。总时长约两个调用阶段。
    // 用 allSettled：术语表或复习包失败不能拖垮主产物（完整双语课件），
    // 只降级那一块并如实标注，符合「不白屏、不假装成功」。
    const [g, r] = await Promise.allSettled([buildGlossary(plain), buildReview(plain, safeName)])
    const warnings = []
    let glossary = []
    let review = { key_points: [], vocab: [], graph: { nodes: [], edges: [] } }
    if (g.status === 'fulfilled') glossary = g.value
    else { warnings.push('术语表生成失败，本批译文改用默认术语处理'); console.warn('[glossary]', redact(g.reason && g.reason.message)) }
    if (r.status === 'fulfilled') review = r.value
    else { warnings.push('复习包生成失败，第二标签页暂不可用'); console.warn('[review]', redact(r.reason && r.reason.message)) }
    const batches = makeBatches(blocks)
    const results = await Promise.all(batches.map((b) => translateBatch(b, glossary)))

    const zhMap = new Map()
    const failedPages = []
    for (const r of results) {
      if (r.failed) failedPages.push(...r.pages)
      for (const t of r.translations) zhMap.set(t.id, t.zh)
    }
    const fullBlocks = blocks.map((b) => {
      if (!TRANSLATABLE.has(b.type)) return { ...b, zh: null, translated: false }
      const zh = zhMap.get(b.id)
      return { ...b, zh: zh || null, translated: !!zh }
    })
    const pageCount = Math.max(...blocks.map((b) => Number(b.page) || 1))
    const data = {
      glossary,
      blocks: fullBlocks,
      pageCount,
      pageLabels: Array.isArray(pageLabels) ? pageLabels : [],
      review,
      failedPages,
      warnings,
      reviewFailed: r.status !== 'fulfilled',
      sourceChars: plain.length,
      batchCount: batches.length,
    }
    CACHE.set(wholeKey, data)
    return res.json({ ok: true, data, cached: false, chars: plain.length, batches: batches.length })
  } catch (err) {
    return res.status(502).json({
      ok: false,
      code: 'MODEL_FAILED',
      error: redact(err.message || '模型调用失败'),
      // 原始文本由前端负责降级展示，这里不伪造任何生成结果。
      rawText: plain.slice(0, 20000),
    })
  }
})

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[review-workbench] listening on http://localhost:${PORT}`)
  console.log(`[review-workbench] DeepSeek key configured: ${keyConfigured()}`)
  console.log('[review-workbench] mode: 逐页逐段中英对照全文 + 复习包（分批并发）')
})
