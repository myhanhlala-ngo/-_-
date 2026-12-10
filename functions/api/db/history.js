// Cloudflare Pages Function – GET /api/db/history
// Read-only: các bản cũ của từng ngày báo cáo (bảng report_history, không bị dọn; 'lock' = bản chốt khi khóa mục).
//   ?list=1            → danh sách bản cũ gần đây (không kèm dữ liệu) + ngày đang bị xóa
//   ?day=YYYY-MM-DD    → danh sách bản cũ của 1 ngày
//   ?id=123            → dữ liệu đầy đủ của 1 bản
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

export async function onRequestGet({ request, env }) {
  if (env.APP_TOKEN && request.headers.get("x-app-token") !== env.APP_TOKEN) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }
  try {
    const url = new URL(request.url);
    const id = Number(url.searchParams.get("id") || 0);
    if (id) {
      const row = await env.DB.prepare(
        `SELECT id,item_key AS day,data_json,version,saved_at,updated_by FROM report_history WHERE id=? AND scope IN ('day','lock')`
      ).bind(id).first();
      if (!row) return json({ ok: false, error: "Not found" }, 404);
      return json({ ok: true, item: { ...row, data: row.data_json ? JSON.parse(row.data_json) : null, data_json: undefined } });
    }
    const day = url.searchParams.get("day") || "";
    const cols = `id,item_key AS day,scope,version,saved_at,updated_by,length(data_json) AS size,
      CASE WHEN data_json IS NULL OR data_json='null' THEN 1 ELSE 0 END AS empty`;
    const rows = day
      ? await env.DB.prepare(`SELECT ${cols} FROM report_history WHERE scope IN ('day','lock') AND item_key=? ORDER BY id DESC LIMIT 300`).bind(day).all()
      : await env.DB.prepare(`SELECT ${cols} FROM report_history WHERE scope IN ('day','lock') ORDER BY id DESC LIMIT 400`).all();
    const del = await env.DB.prepare(
      `SELECT day,saved_at,updated_by FROM report_days WHERE data_json IS NULL OR data_json='null' ORDER BY saved_at DESC LIMIT 60`
    ).all();
    return json({ ok: true, items: rows.results || [], deleted: del.results || [] });
  } catch (error) {
    return json({ ok: false, error: String(error?.message || error) }, 500);
  }
}
