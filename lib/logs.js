import { Router } from "express";
import { db, auth, wrap, bad, OWNER_ID, getPerms } from "./core.js";

export const router = Router();

await db.query(`
  CREATE TABLE IF NOT EXISTS logs (
    id SERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    actor_id TEXT,
    target_id TEXT,
    group_key TEXT,
    detail TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  );
  ALTER TABLE tickets ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
  ALTER TABLE tickets ADD COLUMN IF NOT EXISTS closed_by TEXT;
  CREATE TABLE IF NOT EXISTS ticket_archive (
    log_id INT PRIMARY KEY,
    data JSONB NOT NULL
  );
`);

export async function addLog(kind, actorId, targetId, groupKey, detail) {
  try {
    await db.query(
      "INSERT INTO logs (kind, actor_id, target_id, group_key, detail) VALUES ($1,$2,$3,$4,$5)",
      [kind, actorId || null, targetId || null, groupKey || null, detail || null]
    );
  } catch (e) {
    console.error("Log yazılamadı:", e.message);
  }
}

const who = (mc, name) => (mc ? `${mc} (${name})` : (name || "Bilinmiyor"));

// Kapatılalı 1 dakikayı geçen talepleri arşivleyip siler.
export async function cleanupTickets() {
  const { rows } = await db.query(
    "SELECT id FROM tickets WHERE status='closed' AND closed_at IS NOT NULL AND closed_at < now() - interval '60 seconds' LIMIT 20"
  );
  for (const r of rows) {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const t = (await c.query(
        `SELECT t.*, o.username AS ou, o.mc_name AS om, x.username AS cu, x.mc_name AS cm
         FROM tickets t
         LEFT JOIN users o ON o.id = t.owner_id
         LEFT JOIN users x ON x.id = t.closed_by
         WHERE t.id=$1 AND t.status='closed' FOR UPDATE OF t SKIP LOCKED`, [r.id])).rows[0];
      if (!t) { await c.query("ROLLBACK"); continue; }
      const msgs = (await c.query(
        "SELECT author_name, is_staff, body, created_at FROM ticket_messages WHERE ticket_id=$1 ORDER BY id", [t.id])).rows;
      const count = msgs.filter(m => m.author_name !== "Sistem").length;
      const opener = who(t.om, t.ou);
      const closer = who(t.cm, t.cu);
      const detail = `#${t.id} ${t.subject} · açan: ${opener} · kapatan: ${closer} · ${count} mesaj`;
      const lg = (await c.query(
        "INSERT INTO logs (kind, actor_id, target_id, detail) VALUES ('ticket',$1,$2,$3) RETURNING id",
        [t.closed_by, t.owner_id, detail])).rows[0];
      await c.query("INSERT INTO ticket_archive (log_id, data) VALUES ($1,$2)", [lg.id, JSON.stringify({
        id: t.id, subject: t.subject, category: t.category, opener, closer, count,
        messages: msgs.map(m => ({ author: m.author_name, isStaff: m.is_staff, body: m.body, at: m.created_at }))
      })]);
      await c.query("DELETE FROM tickets WHERE id=$1", [t.id]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      console.error("Talep silinemedi:", e.message);
    } finally {
      c.release();
    }
  }
}

async function canView(uid) {
  if (uid === OWNER_ID) return true;
  return (await getPerms(uid)).includes("log");
}

router.get("/logs", auth, wrap(async (req, res) => {
  if (!(await canView(req.uid))) return bad(res, "Logları görme yetkin yok.", 403);
  await cleanupTickets();
  const kind = String(req.query.kind || "all");
  const kinds = kind === "group" ? ["request", "approve", "reject", "kick", "leave"]
    : kind === "rank" ? ["rank_give", "rank_take"]
    : kind === "ticket" ? ["ticket"] : null;
  const q = String(req.query.q || "").trim();
  const like = q ? "%" + q.replace(/[%_\\]/g, "") + "%" : null;
  const { rows } = await db.query(
    `SELECT l.id, l.kind, l.detail, l.created_at, l.group_key,
            a.username AS actor_name, a.mc_name AS actor_mc,
            t.username AS target_name, t.mc_name AS target_mc,
            g.label AS group_label
     FROM logs l
     LEFT JOIN users a ON a.id = l.actor_id
     LEFT JOIN users t ON t.id = l.target_id
     LEFT JOIN org_groups g ON g.key = l.group_key
     WHERE ($1::text[] IS NULL OR l.kind = ANY($1::text[]))
       AND ($2::text IS NULL OR a.username ILIKE $2 OR a.mc_name ILIKE $2 OR t.username ILIKE $2 OR t.mc_name ILIKE $2
            OR l.detail ILIKE $2 OR g.label ILIKE $2 OR l.actor_id = $3::text OR l.target_id = $3::text)
     ORDER BY l.id DESC LIMIT 150`, [kinds, like, q || null]);
  res.json(rows.map(r => ({
    id: r.id,
    kind: r.kind,
    detail: r.detail,
    at: r.created_at,
    group: r.group_label || r.group_key || "",
    actor: who(r.actor_mc, r.actor_name),
    target: who(r.target_mc, r.target_name)
  })));
}));

router.get("/logs/:id/messages", auth, wrap(async (req, res) => {
  if (!(await canView(req.uid))) return bad(res, "Logları görme yetkin yok.", 403);
  const r = (await db.query("SELECT data FROM ticket_archive WHERE log_id=$1", [Number(req.params.id) || 0])).rows[0];
  if (!r) return bad(res, "Kayıt bulunamadı.", 404);
  res.json(r.data);
}));
