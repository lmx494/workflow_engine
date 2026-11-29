/**
 * judge.js — 验收裁判
 *
 * 判定模式由 runStep 的 acceptance 锚定降级链决定（blocking/advisory/none），
 * 本文件只负责"怎么判"：
 *  - pack on 且 step.part：prompt 追加 judgeContractInject（三核对/强制查证，
 *    期望契约项来自目录不是裁判猜）；
 *  - cfg.judgeTools：裁判走工具环（kb_search 对照说明书判卷），
 *    patchToolArgs 同样强制覆盖检索键——裁判也不许查错手册；
 *  - 输出统一 { pass, critique, quality, judgeToolCalls }；
 *    pass:null = 无法判定（调用方按通过处理但不计 pass_rate）。
 */

import { chat as defaultChat, Fail } from './channel.js'
import { judgeContractInject } from './domain-pack.js'
import { runToolLoop, makePatchToolArgs } from './executor.js'
import { toolSpecs } from './tools.js'

function extractJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const src = (fence ? fence[1] : text).trim()
  try { return JSON.parse(src) } catch { /* fall through */ }
  const a = src.indexOf('{'), b = src.lastIndexOf('}')
  if (a >= 0 && b > a) { try { return JSON.parse(src.slice(a, b + 1)) } catch { /* fall through */ } }
  return null
}

const JUDGE_BASE = (step, output, evidenceNote) => {
  const acc = step.acceptance || { must_have: '', quality_bar: '' }
  return [
    '你是严格的验收裁判。判断执行结果是否**满足硬性要求**。宁可误判不合格，不可放行明显缺陷。',
    `【硬性要求——只有这一项决定 pass/fail】\n${acc.must_have || '(无硬性要求：此时一律 pass=true，只写质量建议)'}`,
    acc.quality_bar ? `【质量建议——不决定 pass/fail，只写改进提示】\n${acc.quality_bar}` : '',
    `【任务】${step.title}\n${String(step.input || '').slice(0, 800)}`,
    evidenceNote || `【执行结果】\n${String(output).slice(0, 4000)}`,
    '',
    '逐条核对硬性要求：每条给出证据（引用结果原文片段，≤30字）与结论。',
    '只输出一个 JSON 对象，不要解释文字：',
    '{"pass": true 或 false（仅由硬性要求决定）, "critique": "硬性要求不合格时：具体问题与修正要求≤120字；否则空字符串", "quality": "质量建议的改进提示≤120字；无则空字符串"}',
  ].filter(Boolean).join('\n\n')
}

/* ---------------- 分块送证 ----------------
 * 长产出（>4000 字）不能整段进裁判 prompt——截断后结构核对（如".h 是否声明
 * 全部期望函数"）会拿到不完整证据误判。改为：输出切成若干窗口，并行让裁判
 * 模型逐窗口摘录"与硬性要求相关的原文证据"，再把证据汇总进判定 prompt。
 * 窗口均匀覆盖全文（头/中/尾都不丢），超 MAX_WINDOWS 时抽稀不挤爆预算。
 */
const EVIDENCE_WINDOW = 3600
const EVIDENCE_MAX_WINDOWS = 8
const EVIDENCE_TOTAL_CAP = 9000

function evidenceWindows(text) {
  const s = String(text || '')
  if (s.length <= 4000) return [s]
  const n = Math.min(EVIDENCE_MAX_WINDOWS, Math.max(2, Math.ceil(s.length / EVIDENCE_WINDOW)))
  const win = Math.min(EVIDENCE_WINDOW, Math.floor(s.length / n))
  if (n <= 1 || win <= 0) return [s.slice(0, EVIDENCE_WINDOW)]
  const step = Math.max(1, Math.floor((s.length - win) / (n - 1)))
  const out = []
  for (let k = 0; k < n; k++) {
    const start = Math.min(k * step, s.length - win)
    out.push(s.slice(start, start + win))
  }
  return out
}

const EVIDENCE_PROMPT = (step, acc, i, n, window) => [
  `你是验收证据摘录员。下面是执行结果的第 ${i + 1}/${n} 个片段（可能与硬性要求无关）。`,
  `【硬性要求】\n${acc.must_have || '(无)'}`,
  `【任务】${step.title}`,
  '【片段】',
  window,
  '',
  '只输出与硬性要求直接相关的**原文引用**，每条一行 `[e] ≤80字`；',
  '本片段没有相关内容就只输出 `（本片段无相关证据）`。不要评论、不要总结、不要补充片段外内容。',
].join('\n')

/** 长产出 → 分块并行摘录证据；返回可注入判定 prompt 的证据块。 */
async function collectEvidence(cfg, jm, step, output, signal, _chat) {
  const acc = step.acceptance || {}
  const windows = evidenceWindows(output)
  if (windows.length === 1 && String(output).length <= 4000) return null   // 短输出走原路径
  const results = await Promise.all(windows.map((w, i) =>
    _chat(cfg, jm, [{ role: 'user', content: EVIDENCE_PROMPT(step, acc, i, windows.length, w) }],
      cfg.judgeTimeoutMs, signal).catch(() => null)
  ))
  const okIdx = results.map((r, i) => ({ r, i })).filter(x => {
    const t = typeof x.r === 'string' ? x.r : x.r?.content
    return String(t || '').trim()
  })
  // 全部摘录失败 → 退回截断原文（总比交给裁判一堆"证据缺失"标记强）
  if (!okIdx.length) return null
  const parts = []
  results.forEach((r, i) => {
    const t = typeof r === 'string' ? r : r?.content
    const s = String(t || '').trim()
    if (!s) { parts.push(`（第${i + 1}片段摘录失败，证据不完整）`); return }
    parts.push(`── 片段 ${i + 1}/${windows.length} ──\n${s}`)
  })
  let blob = parts.join('\n')
  if (blob.length > EVIDENCE_TOTAL_CAP) blob = blob.slice(0, EVIDENCE_TOTAL_CAP) + '\n…[证据摘录超预算截断]'
  return [
    `【执行结果证据——长产出已分 ${windows.length} 块并行摘录${okIdx.length < windows.length ? `（${windows.length - okIdx.length} 块摘录失败）` : ''}，覆盖全文各段】`,
    blob,
    '核对规则：硬性要求的每一条都必须能在上面证据中找到原文支持才算满足；证据中找不到支持的条目按不满足处理。',
  ].join('\n')
}

function parseVerdict(text) {
  const j = extractJson(text)
  if (!j || typeof j.pass !== 'boolean') return { pass: null, critique: '', quality: '' }
  return { pass: j.pass, critique: String(j.critique || '').slice(0, 300), quality: String(j.quality || '').slice(0, 300) }
}

/**
 * 裁判入口。
 * deps: { chat, pack }
 * 返回 { pass, critique, quality, judgeToolCalls }
 */
export async function judgeStep(cfg, step, output, signal, deps = {}) {
  const _chat = deps.chat || defaultChat
  const pack = deps.pack || null
  const jm = cfg.judgeModel || 'local/qodercn/q37fmodel'

  // pack on + 绑定零件 → 契约注入（结构机械：api 清单来自目录）
  const contract = pack && step.part ? judgeContractInject(pack, step.part) : ''
  // 长产出分块送证：>4000 字先并行摘录证据再判，短输出维持原截断路径
  const evidence = await collectEvidence(cfg, jm, step, output, signal, _chat)
  const prompt = JUDGE_BASE(step, output, evidence) + (contract ? `\n\n${contract}` : '')

  try {
    // 裁判工具环：pack on 且 judgeTools 开 → 先 kb_search 查手册再出 verdict
    if (cfg.judgeTools === true && pack && !pack.empty) {
      const toolList = toolSpecs(cfg.tools?.use || [])
      const patch = makePatchToolArgs(step)
      const r = await runToolLoop(cfg, jm, [{ role: 'user', content: prompt }],
        cfg.judgeToolTimeoutMs || cfg.judgeTimeoutMs, signal, {
          chat: _chat,
          tools: toolList,
          maxRounds: cfg.judgeToolMaxRounds || 3,
          resultMaxChars: cfg.tools?.resultMaxChars,
          patchToolArgs: patch,
        })
      const v = parseVerdict(r.content)
      return { ...v, judgeToolCalls: r.toolCalls }
    }
    const text = await _chat(cfg, jm, [{ role: 'user', content: prompt }], cfg.judgeTimeoutMs, signal)
    return { ...parseVerdict(typeof text === 'string' ? text : text?.content || ''), judgeToolCalls: 0 }
  } catch (e) {
    if (e instanceof Fail && e.reason === 'aborted') throw e
    return { pass: null, critique: '', quality: '', judgeToolCalls: 0 }   // 裁判挂了不阻塞主流程
  }
}
