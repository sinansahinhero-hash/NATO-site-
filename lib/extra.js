import { Router } from "express";
import { db, auth, wrap, bad, canManageGroup } from "./core.js";
import { addLog } from "./logs.js";
import { notify, GREEN, RED } from "./notify.js";

export const router = Router();

router.post("/groups/:key/request", auth, wrap(async (req, res) => {
  const key = req.params.key;
  if (!(await db.query("SELECT 1 FROM org_groups WHERE key=$1", [key])).rowCount) return bad(res, "Böyle bir grup yok.", 404);
  const u = (await db.query("SELECT mc_name FROM users WHERE id=$1", [req.uid])).rows[0];
  if (!u?.mc_name) return bad(res, "Önce Minecraft adını kaydetmelisin.");
  const cur = (await db.query("SELECT status FROM group_requests WHERE user_id=$1 AND group_key=$2", [req.uid, key])).rows[0];
  if (cur?.status === "pending") return bad(res, "İsteğin zaten beklemede.");
  if (cur?.status === "approved") return bad(res, "Bu grubun zaten üyesisin. Çıkmak istersen önce Gruptan ayrıl düğmesini kullan.");
  await db.query(
    `INSERT INTO group_requests (user_id, group_key) VALUES ($1,$2)
     ON CONFLICT (user_id, group_key) DO UPDATE SET status='pending', decided_by=NULL`, [req.uid, key]);
  await addLog("request", req.uid, req.uid, key, null);
  res.json({ ok: true });
}));

router.post("/groups/requests/:id", auth, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const r = (await db.query(
    `SELECT q.user_id, q.group_key, g.label FROM group_requests q
     JOIN org_groups g ON g.key = q.group_key
     WHERE q.id=$1 AND q.status='pending'`, [id])).rows[0];
  if (!r) return bad(res, "İstek bulunamadı.", 404);
  if (!(await canManageGroup(req.uid, r.group_key))) return bad(res, "Yetkin yok.", 403);
  const d = req.body.decision;
  if (!["approved", "rejected"].includes(d)) return bad(res, "Geçersiz karar.");
  await db.query("UPDATE group_requests SET status=$1, decided_by=$2 WHERE id=$3", [d, req.uid, id]);
  await addLog(d === "approved" ? "approve" : "reject", req.uid, r.user_id, r.group_key, null);
  if (d === "approved") {
    await notify(r.user_id, "Grup isteğin onaylandı",
      `**${r.label}** grubuna katılma isteğin onaylandı. Discord'da /update yazarak rollerini alabilirsin.`, GREEN);
  } else {
    await notify(r.user_id, "Grup isteğin reddedildi",
      `**${r.label}** grubuna katılma isteğin reddedildi. İstersen daha sonra tekrar istek atabilirsin.`, RED);
  }
  res.json({ ok: true });
}));

router.post("/groups/:key/leave", auth, wrap(async (req, res) => {
  const key = req.params.key;
  const r = await db.query("DELETE FROM group_requests WHERE user_id=$1 AND group_key=$2 RETURNING 1", [req.uid, key]);
  if (!r.rowCount) return bad(res, "Bu grupta değilsin.", 404);
  await db.query("DELETE FROM user_ranks WHERE user_id=$1 AND rank_id IN (SELECT id FROM ranks WHERE group_key=$2)", [req.uid, key]);
  await addLog("leave", req.uid, req.uid, key, null);
  res.json({ ok: true });
}));

router.get("/profiles", auth, wrap(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const like = q ? "%" + q.replace(/[%_\\]/g, "") + "%" : null;
  const { rows } = await db.query(
    `SELECT id, username, avatar, mc_name FROM users
     WHERE mc_name IS NOT NULL AND ($1::text IS NULL OR mc_name ILIKE $1 OR username ILIKE $1 OR id = $2::text)
     ORDER BY mc_name LIMIT 60`, [like, q || null]);
  res.json(rows.map(u => ({
    id: u.id, username: u.username, mcName: u.mc_name,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png` : null
  })));
}));
