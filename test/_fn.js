const fs = require('node:fs')
const P = 'server.js'
let s = fs.readFileSync(P, 'utf8').toString().replace(/\r\n/g, '\n')

// 1) callDeepSeek 支持纯文本输出（费曼对话不需要 JSON）
s = s.replace(
"async function callDeepSeek(messages, maxTokens = 4000) {",
"async function callDeepSeek(messages, maxTokens = 4000, opts) {\n  const json = !opts || opts.json !== false")
s = s.replace(
"      response_format: { type: 'json_object' },\n      temperature: 0.2,",
"      ...(json ? { response_format: { type: 'json_object' } } : {}),\n      temperature: opts && typeof opts.temperature === 'number' ? opts.temperature : 0.2,")

// 2) 费曼模式的两段提示词 + 路由
const FEYN = `
// ── 费曼学习法：AI 扮演「刚来上课的同学」────────────────────────────
const FEYNMAN_CHAT_SYSTEM = \`你是《人工智能导论》班上的大一同学，这节课你请假没来。现在同学要把这节课讲给你听。
规则：
1. 你只提问和追问，绝不替对方讲、不给答案、不复述课件；每次回复最多 2 句、最多问 1 个具体问题。
2. 用同学口吻（中文），可以显得笨一点、抠细节，例如「你说索引从 0 开始，那第一个元素是几个 0？」
3. 对方讲得笼统时，请他用一个具体例子说明；术语（list、stack、index 等）保留英文。
4. 不要客套，不要说「你说得很好」，就正常提问。\`

const FEYNMAN_REVIEW_SYSTEM = \`你是刚听完同学讲解的大一同学，现在给同伴反馈。严格依据课件内容判断对错。
用纯文本分四段输出（不要表格、不要 Markdown 标题符号）：
【讲清楚的地方】2-3 条，指出他讲对了什么
【含糊或说错的地方】2-3 条，尽量引用他的原话，并说明课件里是怎么说的
【建议怎么补】2-3 条，具体到「下次讲 X 的时候先举一个 Y 的例子」
【我再追问一个】1 个问题
语气像同学，直接、不客套；术语保留英文。\`

app.post('/api/feynman', async (req, res) => {
  const { lecture, messages, mode } = req.body || {}
  if (!keyConfigured()) return res.status(500).json({ ok: false, code: 'KEY_MISSING', error: '服务端还没有配置 DEEPSEEK_API_KEY。' })
  const text = String(lecture || '').slice(0, 12000)
  if (!text) return res.status(400).json({ ok: false, error: '没有课件内容：先生成一次双语课件再练习。' })
  const history = Array.isArray(messages) ? messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').slice(-12) : []
  const review = mode === 'review'
  try {
    const sys = (review ? FEYNMAN_REVIEW_SYSTEM : FEYNMAN_CHAT_SYSTEM) + \`\\n\\n【这节课的课件原文，仅供你判断对错，不要照搬】\\n\` + text
    const out = await callDeepSeek([{ role: 'system', content: sys }, ...history], review ? 1200 : 400, { json: false, temperature: review ? 0.3 : 0.7 })
    return res.json({ ok: true, reply: String(out).trim() })
  } catch (err) {
    return res.status(502).json({ ok: false, error: redact(err.message || '模型调用失败') })
  }
})

`
s = s.replace("app.post('/api/generate', async (req, res) => {", FEYN + "app.post('/api/generate', async (req, res) => {")
fs.writeFileSync(P, s, 'utf8')
console.log('server patched')
