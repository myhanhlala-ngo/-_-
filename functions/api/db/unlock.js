// Cloudflare Pages Function – POST /api/db/unlock
// Duyệt / từ chối yêu cầu MỞ KHÓA một mục đã chốt của báo cáo ngày.
// Chỉ người có MÃ DUYỆT (biến môi trường UNLOCK_PIN trên Cloudflare) mới mở khóa được.
// Lưu báo cáo bình thường (/api/db) KHÔNG BAO GIỜ gỡ được khóa – chỉ endpoint này gỡ.
//
// body: { day:"YYYY-MM-DD", sec:"s", action:"approve"|"reject", pin:"…", by:"tên người duyệt", note:"ghi chú" }
//   GET  /api/db/unlock          → { ok, configured }  (đã cài mã duyệt chưa)
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const LOCK_KEYS = ["p", "am", "q", "e", "s", "n", "w", "x"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function sha(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function pinOk(env, pin) {
  const want = String(env.UNLOCK_PIN || "");
  if (!want || !pin) return false;
  return (await sha(pin)) === (await sha(want));   // so sánh qua hash – không lộ độ dài / thời gian
}

export async function onRequestGet({ request, env }) {
  if (env.APP_TOKEN && request.headers.get("x-app-token") !== env.APP_TOKEN) return json({ ok: false, error: "Unauthorized" }, 401);
  return json({ ok: true, configured: !!env.UNLOCK_PIN });
}

export async function onRequestPost({ request, env }) {
  if (env.APP_TOKEN && request.headers.get("x-app-token") !== env.APP_TOKEN) return json({ ok: false, error: "Unauthorized" }, 401);
  if (!env.DB) return json({ ok: false, error: "D1 binding DB missing" }, 500);
  if (!env.UNLOCK_PIN) return json({ ok: false, error: "NO_PIN", message: "Máy chủ chưa cài mã duyệt (UNLOCK_PIN)" }, 400);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "Bad JSON" }, 400); }
  const day = String(body.day || ""), sec = String(body.sec || ""), action = body.action === "reject" ? "reject" : "approve";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !LOCK_KEYS.includes(sec)) return json({ ok: false, error: "Bad request" }, 400);
  if (!await pinOk(env, body.pin)) {
    await sleep(800);                                        // chống dò mã
    return json({ ok: false, error: "BAD_PIN", message: "Sai mã duyệt" }, 403);
  }
  const by = String(body.by || "").slice(0, 120) || "admin";
  const note = String(body.note || "").slice(0, 200);
  const db = env.DB;

  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await db.prepare("SELECT data_json, version FROM report_days WHERE day=?").bind(day).first();
    const D = row && row.data_json ? JSON.parse(row.data_json) : null;
    if (!D) return json({ ok: false, error: "NO_DAY", message: "Không tìm thấy ngày báo cáo" }, 404);
    const req = D.unlockReq && D.unlockReq[sec] ? D.unlockReq[sec] : null;
    const lock = D.locks && D.locks[sec] ? D.locks[sec] : null;
    if (action === "approve" && !lock) return json({ ok: true, already: true });
    const at = Date.now();
    D.lockLog = Array.isArray(D.lockLog) ? D.lockLog : [];
    if (action === "approve") {
      delete D.locks[sec];
      if (!Object.keys(D.locks).length) delete D.locks;
      D.lockLog.push({ _id: at.toString(36) + "u" + sec, sec, act: "unlock", by: req ? req.by : by, why: req ? req.why : note, ok: by, okNote: note, at });
    } else {
      D.lockLog.push({ _id: at.toString(36) + "r" + sec, sec, act: "reject", by: req ? req.by : "", why: req ? req.why : "", ok: by, okNote: note, at });
    }
    if (D.unlockReq) { delete D.unlockReq[sec]; if (!Object.keys(D.unlockReq).length) delete D.unlockReq; }
    const nextJson = JSON.stringify(D);
    const res = await db.batch([
      db.prepare(`INSERT INTO report_history(scope,item_key,data_json,version,saved_at,updated_by)
                  SELECT 'day', day, data_json, version, saved_at, updated_by FROM report_days WHERE day=? AND data_json=?`).bind(day, row.data_json),
      db.prepare(`UPDATE report_days SET data_json=?, version=version+1, saved_at=?, updated_by=? WHERE day=? AND data_json=?`)
        .bind(nextJson, at, by + " (duyệt mở khóa)", day, row.data_json),
      db.prepare(`INSERT INTO report_audit(report_day,editor,field_path,old_value,new_value,created_at,revision) VALUES(?,?,?,?,?,?,?)`)
        .bind(day, by, `days.${day}.locks.${sec}`, JSON.stringify(lock), action === "approve" ? "null" : JSON.stringify(lock), at, Number(row.version || 0) + 1)
    ]);
    if (Number(res[1]?.meta?.changes || 0) === 1) {
      // tăng revision chung để các máy khác tự tải bản mới
      await db.prepare("UPDATE report_meta SET version=version+1, saved_at=? WHERE id=1").bind(at).run();
      return json({ ok: true, action, day, sec });
    }
  }
  return json({ ok: false, error: "BUSY", message: "Máy chủ đang bận, thử lại" }, 409);
}
