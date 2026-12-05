// Anthropic Messages API köprüsü — yalnızca sunucu tarafı. OpenAI biçimli çağrıyı (aiCagir) Claude'a çevirir,
// yanıtı aynı biçime geri çevirir; böylece muhasebe AI / yönetici asistanı kodu değişmeden Claude ile çalışır.
//
// Ortam değişkenleri:
//   ANTHROPIC_API_KEY   (zorunlu, model claude-* ise)
//   ANTHROPIC_BASE_URL  (opsiyonel, varsayılan https://api.anthropic.com)
//
// Not: Extended thinking bilinçli olarak kapalı. Araç döngüsünde düşünme bloklarının imzalarıyla geri gönderilmesi
// gerekir; mevcut döngü bunu yapmaz. Düşünme gerekirse döngü buna göre güncellenmelidir.

import type { AiMesaj, AiArac, AiAracCagrisi } from '@/lib/ai'

type Secenek = { messages: AiMesaj[]; tools?: AiArac[]; json?: unknown; maxTokens?: number; temperature?: number; timeoutMs?: number; model: string }
type Blok = Record<string, any>

export const claudeMu = (model: string) => /^claude-/i.test(model)

// Tahmini fiyat ($/1M jeton): girdi, çıktı, önbellek okuma, önbellek yazma (5 dk). Resmi fiyat sayfasına göre; model eklenince buraya yazın.
const FIYAT: Record<string, [number, number, number, number]> = {
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
  'claude-opus-5-5': [4, 20, 0.2, 5],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125],
}

class Hata extends Error { durum: number; constructor(m: string, durum = 502) { super(m); this.durum = durum } }

function metinParcalari(c: AiMesaj['content']): Blok[] {
  if (c === null || c === undefined) return []
  if (typeof c === 'string') return c.trim() ? [{ type: 'text', text: c }] : []
  const out: Blok[] = []
  for (const p of c) {
    if (p.type === 'text' && p.text.trim()) out.push({ type: 'text', text: p.text })
    else if (p.type === 'image_url') {
      const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(p.image_url.url)
      if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
    }
  }
  return out
}

/** OpenAI biçimli mesaj listesini Anthropic biçimine çevirir (sistem ayrı, ardışık aynı rol birleşir, araç sonuçları user bloğu). */
export function mesajlariCevir(messages: AiMesaj[]) {
  const sistem: string[] = []
  const out: { role: 'user' | 'assistant'; content: Blok[] }[] = []
  const ekle = (role: 'user' | 'assistant', bloklar: Blok[]) => {
    if (!bloklar.length) return
    const son = out[out.length - 1]
    if (son && son.role === role) son.content.push(...bloklar); else out.push({ role, content: bloklar })
  }
  for (const m of messages) {
    if (m.role === 'system') { const t = typeof m.content === 'string' ? m.content : (m.content || []).map(p => (p.type === 'text' ? p.text : '')).join('\n'); if (t.trim()) sistem.push(t) }
    else if (m.role === 'user') ekle('user', metinParcalari(m.content))
    else if (m.role === 'assistant') {
      const b = metinParcalari(m.content)
      for (const c of m.tool_calls || []) {
        let input: unknown = {}
        try { input = JSON.parse(c.function.arguments || '{}') } catch { /* boş */ }
        b.push({ type: 'tool_use', id: c.id, name: c.function.name, input: input && typeof input === 'object' ? input : {} })
      }
      ekle('assistant', b)
    } else if (m.role === 'tool') ekle('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content || '(boş)' }])
  }
  // tool_result blokları kullanıcı mesajında metinden önce gelmelidir
  for (const m of out) if (m.role === 'user') m.content.sort((a, b) => (a.type === 'tool_result' ? 0 : 1) - (b.type === 'tool_result' ? 0 : 1))
  return { sistem: sistem.join('\n\n'), mesajlar: out }
}

async function kullanimKaydet(model: string, u: any, sureMs: number) {
  try {
    const girdi = +u?.input_tokens || 0, cikti = +u?.output_tokens || 0, okuma = +u?.cache_read_input_tokens || 0, yazma = +u?.cache_creation_input_tokens || 0
    const f = FIYAT[model] || FIYAT['claude-sonnet-5-5']
    const usd = (girdi * f[0] + cikti * f[1] + okuma * f[2] + yazma * f[3]) / 1e6
    console.log('[ai-kullanim]', model, { girdi, cikti, okuma, yazma, usd: +usd.toFixed(5), sureMs })
    const { supabaseAdmin } = await import('@/lib/notify')
    await supabaseAdmin().from('ai_kullanim').insert({ saglayici: 'anthropic', model, girdi_jeton: girdi, cikti_jeton: cikti, onbellek_okuma_jeton: okuma, onbellek_yazma_jeton: yazma, usd_tahmini: usd, sure_ms: sureMs })
  } catch { /* maliyet kaydı cevabı asla bozmaz */ }
}

export async function claudeCagirTek(o: Secenek): Promise<{ content: string | null; tool_calls?: AiAracCagrisi[]; refusal?: string | null }> {
  if (o.json) throw new Hata('AI modeli isteği reddedildi.') // JSON-şema çıktısı Claude yolunda yok → çağıran yedek modele düşer
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) { console.error('[ai] ANTHROPIC_API_KEY tanımlı değil, yedek modele geçiliyor'); throw new Hata('AI modeli isteği reddedildi.') }
  const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')
  const { sistem, mesajlar } = mesajlariCevir(o.messages)
  if (!mesajlar.length || mesajlar[0].role !== 'user') throw new Hata('AI modeli isteği reddedildi.')

  const body: Record<string, unknown> = {
    model: o.model,
    max_tokens: o.maxTokens ?? 900,
    messages: mesajlar,
  }
  if (sistem) body.system = [{ type: 'text', text: sistem, cache_control: { type: 'ephemeral' } }]
  if (o.tools?.length) {
    body.tools = o.tools.map((t, i, a) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters, ...(i === a.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }))
    body.tool_choice = { type: 'auto' }
  }
  if (o.temperature !== undefined) body.temperature = o.temperature

  const istek = () => fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(o.timeoutMs ?? 45000),
  })
  const t0 = Date.now()
  let res: Response
  try {
    res = await istek()
    if (res.status === 400 && body.temperature !== undefined) { // bazı yeni modeller temperature'ı kabul etmeyebilir: bir kez onsuz dene
      const t = await res.clone().text().catch(() => '')
      if (/temperature/i.test(t)) { delete body.temperature; res = await istek() }
    }
  } catch (e: any) {
    throw new Hata(e?.name === 'TimeoutError' ? 'AI yanıtı zaman aşımına uğradı.' : 'AI servisine ulaşılamadı.', 504)
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '')
    console.error('[ai] Anthropic hata', res.status, t.slice(0, 500))
    if (res.status === 401 || res.status === 403) throw new Hata('Anthropic API anahtarı geçersiz.', 502)
    if (res.status === 400 || res.status === 404) throw new Hata('AI modeli isteği reddedildi.')
    if (res.status === 429 || res.status === 529) throw new Hata('Claude kotası/istek limiti doldu, biraz sonra tekrar deneyin.', 429)
    throw new Hata('AI isteği başarısız oldu.')
  }
  const j: any = await res.json()
  await kullanimKaydet(o.model, j?.usage, Date.now() - t0)
  const bloklar: Blok[] = Array.isArray(j?.content) ? j.content : []
  const metin = bloklar.filter(b => b.type === 'text').map(b => b.text).join('').trim()
  const araclar: AiAracCagrisi[] = bloklar.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, type: 'function' as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }))
  if (j?.stop_reason === 'refusal') return { content: null, refusal: metin || 'AI bu isteği reddetti.' }
  if (!metin && !araclar.length) throw new Hata('AI boş yanıt döndürdü.')
  return { content: metin || null, ...(araclar.length ? { tool_calls: araclar } : {}) }
}
