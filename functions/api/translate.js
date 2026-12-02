// Cloudflare Pages Function – POST /api/translate   { to:"vi"|"ko"|"en", texts:[...], glossary:[...] }
// Dịch nội dung báo cáo công việc hằng ngày (bộ phận Lắp ráp) bằng AI, sát nghĩa kiểu ChatGPT.
//  - Ưu tiên OpenAI (ChatGPT) nếu có biến môi trường OPENAI_API_KEY (tùy chọn OPENAI_MODEL, mặc định gpt-4o-mini)
//  - Nếu không: Cloudflare Workers AI (binding tên "AI") – miễn phí trong hạn mức ngày
//  - Kết quả lưu chung trong D1 (bảng tr_cache) → mỗi câu chỉ dịch 1 lần cho mọi máy
//  - Chưa cấu hình AI → trả 503, trang tự dùng Google Dịch như cũ
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const LANG = { vi: "Vietnamese", ko: "Korean", en: "English" };
const PV = "p1"; // đổi khi sửa prompt → dịch lại

const GLOSSARY = `
선별 / 선별 작업 = tuyển lọc / công việc tuyển lọc (sàng lọc, phân loại hàng) = sorting
선별 작업 지연 = chậm tiến độ công đoạn tuyển lọc = sorting delay
불량 = lỗi / hàng lỗi (NG) = defect
불합격 = không đạt = rejected / failed
합격 = đạt = passed
심사 = thẩm định / đánh giá = review / audit
진행 속도 느림 = tiến độ chậm = slow progress
지연 = chậm trễ / chậm tiến độ = delay
출하 = xuất hàng = shipment
출하 현황 = tình hình xuất hàng = shipping status
입고 = nhập kho / nhập hàng = receiving
투입 = đưa vào sản xuất / đầu vào = input
재작업 = làm lại (rework) = rework
수리 = sửa chữa = repair
설비 = thiết bị = equipment
자재 = vật tư / nguyên vật liệu = materials
부자재 = vật tư phụ (phụ liệu) = sub-materials
소진 = hết (đã dùng hết) = used up / run out
부족 = thiếu = shortage
조립 = lắp ráp = assembly
공정 = công đoạn = process
전공정 / 후공정 = công đoạn trước / công đoạn sau = previous / next process
작업자 = công nhân = operator
인원 / 인력 = nhân lực = manpower
품질 = chất lượng = quality
원인 = nguyên nhân = cause
대책 = đối sách / biện pháp khắc phục = countermeasure
조치 = xử lý = action
영업팀 = phòng kinh doanh = sales team
통보 = thông báo = notify
확인 = xác nhận / kiểm tra = confirm / check
고객 / 고객사 = khách hàng = customer
납기 = thời hạn giao hàng = delivery deadline
생산 계획 = kế hoạch sản xuất = production plan
실적 = thực tế (sản lượng thực tế) = actual
달성률 = tỷ lệ đạt = achievement rate
수율 = tỷ lệ hàng đạt (yield) = yield
양품 = hàng đạt = good product
이물 = dị vật = foreign material
스크래치 = xước = scratch
찍힘 = đâm, vập, mẻ = dent
들뜸 = bong, phồng = lifting
외관 = ngoại quan = appearance / cosmetic
치수 = kích thước = dimension
검사 / 전수검사 = kiểm tra / kiểm tra 100% = inspection / 100% inspection
금형 = khuôn = mold
지그 = jig = jig
비고 = ghi chú = remarks
특이사항 = vấn đề đặc biệt = special notes
`;

function systemPrompt(to) {
  return `You are a senior translator for INTOPS Vina, a Korean-owned factory in Vietnam (Assembly department, smartphone case / cover parts for Samsung).
You translate short entries from the daily work report (production, quality, manpower, equipment, shipping) into ${LANG[to]}.
Rules:
- Translate the MEANING the way an experienced ${to === "vi" ? "Vietnamese" : to === "ko" ? "Korean" : "English-speaking"} production supervisor would write it in a report: natural, concise, professional shop-floor wording. Never translate word-by-word.
- Use the glossary terms below whenever they apply (Korean = Vietnamese = English).
- Keep unchanged: model names and codes (e.g. A576, SM-F971U, GH98-51170A, SATURN14), part names written in Latin capitals (FRONT, REAR, CAM, DECO, UPPER, LOWER), abbreviations (NG, OQC, IQC, OBA, MES, UPH, PC, ERP, BOM, 4M), person names, numbers, units, dates, times, arrows (→) and symbols.
- Keep the same line structure. Do not add explanations, quotes, notes or romanization.
- If an entry is already fully in ${LANG[to]}, return it unchanged.
- Vietnamese written without accents (e.g. "may hong") must be understood correctly.
Glossary:${GLOSSARY}
Answer ONLY with JSON: {"out":["translation 1","translation 2",...]} – exactly one item per input, same order.`;
}

function parseOut(raw, n) {
  let o = raw;
  if (typeof o === "string") {
    const m = o.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { o = JSON.parse(m[0]); } catch (e) { return null; }
  }
  const out = o && (Array.isArray(o.out) ? o.out : Array.isArray(o) ? o : null);
  if (!out || out.length !== n) return null;
  return out.map(x => (typeof x === "string" ? x : x == null ? "" : String(x)));
}

async function runOpenAI(env, to, texts, extra) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.OPENAI_API_KEY },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.2, response_format: { type: "json_object" },
      messages: [{ role: "system", content: systemPrompt(to) + extra }, { role: "user", content: JSON.stringify({ texts }) }]
    })
  });
  if (!r.ok) throw new Error("openai " + r.status);
  const j = await r.json();
  return parseOut(j?.choices?.[0]?.message?.content || "", texts.length);
}

async function runWorkersAI(env, to, texts, extra) {
  const model = env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const res = await env.AI.run(model, {
    messages: [{ role: "system", content: systemPrompt(to) + extra }, { role: "user", content: JSON.stringify({ texts }) }],
    max_tokens: 2048, temperature: 0.2
  });
  return parseOut(res && (res.response !== undefined ? res.response : res), texts.length);
}

export async function onRequestPost({ request, env }) {
  if (env.APP_TOKEN && request.headers.get("x-app-token") !== env.APP_TOKEN) return json({ ok: false, error: "Unauthorized" }, 401);
  if (!env.OPENAI_API_KEY && !env.AI) return json({ ok: false, error: "AI translation is not configured" }, 503);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Bad JSON" }, 400); }
  const to = LANG[body?.to] ? body.to : null;
  const texts = Array.isArray(body?.texts) ? body.texts.slice(0, 20).map(t => String(t ?? "").slice(0, 2000)) : [];
  if (!to || !texts.length) return json({ ok: false, error: "Bad request" }, 400);
  const glos = Array.isArray(body?.glossary) ? body.glossary.slice(0, 40).map(x => String(x).slice(0, 200)) : [];
  const extra = glos.length ? "\nExtra glossary for this batch (Vietnamese = Korean = English):\n" + glos.join("\n") : "";
  const eng = env.OPENAI_API_KEY ? "openai" : "wai";
  const key = t => `${PV}|${eng}|${to}|${t}`;
  const out = new Array(texts.length).fill(null);

  // cache chung (D1)
  let db = env.DB || null;
  if (db) {
    try {
      await db.prepare(`CREATE TABLE IF NOT EXISTS tr_cache (k TEXT PRIMARY KEY, out TEXT NOT NULL, at INTEGER NOT NULL)`).run();
      for (let i = 0; i < texts.length; i++) {
        const row = await db.prepare("SELECT out FROM tr_cache WHERE k=?").bind(key(texts[i])).first();
        if (row) out[i] = row.out;
      }
    } catch (e) { db = null; }
  }
  const need = texts.map((t, i) => (out[i] == null && t.trim() ? i : -1)).filter(i => i >= 0);
  texts.forEach((t, i) => { if (!t.trim()) out[i] = t; });
  if (need.length) {
    const src = need.map(i => texts[i]);
    let res = null, err = "";
    for (let attempt = 0; attempt < 2 && !res; attempt++) {
      try { res = eng === "openai" ? await runOpenAI(env, to, src, extra) : await runWorkersAI(env, to, src, extra); }
      catch (e) { err = String(e?.message || e); }
    }
    if (!res && src.length > 1) {                       // lô lỗi định dạng → dịch từng câu
      res = [];
      for (const t of src) {
        let one = null;
        try { one = eng === "openai" ? await runOpenAI(env, to, [t], extra) : await runWorkersAI(env, to, [t], extra); } catch (e) { err = String(e?.message || e); }
        res.push(one ? one[0] : null);
      }
    }
    if (res) {
      const now = Date.now();
      for (let k = 0; k < need.length; k++) {
        const v = res[k];
        if (typeof v === "string" && v.trim()) {
          out[need[k]] = v.trim();
          if (db) { try { await db.prepare("INSERT OR REPLACE INTO tr_cache(k,out,at) VALUES(?,?,?)").bind(key(texts[need[k]]), v.trim(), now).run(); } catch (e) { } }
        }
      }
    }
    if (!res && out.every(x => x == null)) return json({ ok: false, error: err || "AI error" }, 502);
  }
  return json({ ok: true, engine: eng, out });
}

export async function onRequestGet({ env }) {
  return json({ ok: !!(env.OPENAI_API_KEY || env.AI), engine: env.OPENAI_API_KEY ? "openai" : env.AI ? "workers-ai" : "none" }, env.OPENAI_API_KEY || env.AI ? 200 : 503);
}
