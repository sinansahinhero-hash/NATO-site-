import { Router } from "express";
import { db, auth, ownerOnly, wrap, bad, resolveTarget } from "./core.js";
import { notify, GREEN, RED } from "./notify.js";

export const router = Router();

await db.query(`
  CREATE TABLE IF NOT EXISTS plus_members (
    user_id TEXT PRIMARY KEY,
    tier TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    nick TEXT,
    role_name TEXT,
    role_color TEXT,
    role_id TEXT,
    dirty BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS plus_orders (
    id SERIAL PRIMARY KEY,
    buyer_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    tier TEXT NOT NULL,
    period TEXT NOT NULL,
    price INT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by TEXT,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS snow_claims (
    user_id TEXT PRIMARY KEY,
    claimed_at TIMESTAMPTZ DEFAULT now()
  );
`);

const PRICES = { plusplus: { week: 5000, month: 20000 }, plus: { week: 3000, month: 12000 } };
const DAYS = { week: 7, month: 30 };
const NAMES = { plusplus: "NATO Plus+", plus: "NATO Plus" };
const PERIOD = { week: "1 hafta", month: "1 ay" };

async function grant(userId, tier, days) {
  const cur = (await db.query("SELECT tier FROM plus_members WHERE user_id=$1 AND expires_at>now()", [userId])).rows[0];
  if (cur && cur.tier === tier) {
    await db.query(
      "UPDATE plus_members SET expires_at = expires_at + make_interval(days => $2::int), dirty = true WHERE user_id=$1",
      [userId, days]);
  } else {
    await db.query(
      `INSERT INTO plus_members (user_id, tier, expires_at, dirty)
       VALUES ($1,$2, now() + make_interval(days => $3::int), true)
       ON CONFLICT (user_id) DO UPDATE
       SET tier=$2, expires_at = now() + make_interval(days => $3::int), dirty = true`,
      [userId, tier, days]);
  }
}

router.get("/plus/status", auth, wrap(async (req, res) => {
  const m = (await db.query(
    "SELECT tier, expires_at, nick, role_name, role_color FROM plus_members WHERE user_id=$1 AND expires_at>now()",
    [req.uid])).rows[0];
  const sc = (await db.query("SELECT 1 FROM snow_claims WHERE user_id=$1", [req.uid])).rowCount > 0;
  const orders = (await db.query(
    `SELECT o.id, o.tier, o.period, o.price, o.status, o.created_at, o.recipient_id, r.username AS ru, r.mc_name AS rm
     FROM plus_orders o LEFT JOIN users r ON r.id = o.recipient_id
     WHERE o.buyer_id=$1 ORDER BY o.id DESC LIMIT 10`, [req.uid])).rows;
  res.json({
    snowClaimed: sc,
    member: m ? { tier: m.tier, expiresAt: m.expires_at, nick: m.nick, roleName: m.role_name, roleColor: m.role_color } : null,
    orders: orders.map(o => ({
      id: o.id, tier: o.tier, period: o.period, price: o.price, status: o.status, createdAt: o.created_at,
      gift: o.recipient_id !== req.uid, recipient: o.rm ? `${o.rm} (${o.ru})` : (o.ru || "")
    }))
  });
}));

router.post("/plus/orders", auth, wrap(async (req, res) => {
  const tier = req.body.tier, period = req.body.period;
  if (!PRICES[tier] || !DAYS[period]) return bad(res, "Geçersiz seçim.");
  const me = (await db.query("SELECT mc_name FROM users WHERE id=$1", [req.uid])).rows[0];
  if (!me?.mc_name) return bad(res, "Önce Minecraft adını kaydetmelisin.");
  let rec = req.uid;
  const t = String(req.body.target || "").trim();
  if (t) {
    rec = await resolveTarget(t, true);
    if (!rec) return bad(res, "Hediye edilecek kişi bulunamadı. Kişi siteye en az bir kez giriş yapmış olmalı.", 404);
    const r2 = (await db.query("SELECT mc_name FROM users WHERE id=$1", [rec])).rows[0];
    if (!r2?.mc_name) return bad(res, "Bu kişi henüz Minecraft adını kaydetmemiş.");
  }
  const pend = await db.query("SELECT count(*)::int AS n FROM plus_orders WHERE buyer_id=$1 AND status='pending'", [req.uid]);
  if (pend.rows[0].n >= 3) return bad(res, "En fazla 3 bekleyen siparişin olabilir.");
  await db.query(
    "INSERT INTO plus_orders (buyer_id, recipient_id, tier, period, price) VALUES ($1,$2,$3,$4,$5)",
    [req.uid, rec, tier, period, PRICES[tier][period]]);
  res.json({ ok: true });
}));

router.get("/plus/orders", auth, ownerOnly, wrap(async (req, res) => {
  const { rows } = await db.query(
    `SELECT o.id, o.tier, o.period, o.price, o.status, o.created_at, o.buyer_id, o.recipient_id,
            b.username AS bu, b.mc_name AS bm, r.username AS ru, r.mc_name AS rm
     FROM plus_orders o
     LEFT JOIN users b ON b.id = o.buyer_id
     LEFT JOIN users r ON r.id = o.recipient_id
     ORDER BY (o.status='pending') DESC, o.id DESC LIMIT 60`);
  res.json(rows.map(o => ({
    id: o.id, tier: o.tier, period: o.period, price: o.price, status: o.status, createdAt: o.created_at,
    buyer: o.bm ? `${o.bm} (${o.bu})` : o.bu, recipient: o.rm ? `${o.rm} (${o.ru})` : o.ru,
    gift: o.buyer_id !== o.recipient_id
  })));
}));

router.post("/plus/orders/:id/decision", auth, ownerOnly, wrap(async (req, res) => {
  const d = req.body.decision;
  if (!["approved", "rejected"].includes(d)) return bad(res, "Geçersiz karar.");
  const o = (await db.query(
    "UPDATE plus_orders SET status=$1, decided_by=$2, decided_at=now() WHERE id=$3 AND status='pending' RETURNING *",
    [d, req.uid, Number(req.params.id) || 0])).rows[0];
  if (!o) return bad(res, "Sipariş bulunamadı ya da zaten karara bağlanmış.", 404);
  const label = `${NAMES[o.tier]} · ${PERIOD[o.period]}`;
  if (d === "approved") {
    await grant(o.recipient_id, o.tier, DAYS[o.period]);
    await notify(o.recipient_id, "NATO Plus üyeliğin aktif",
      `**${label}** üyeliğin onaylandı. NATO ana sunucusunda birkaç saniye içinde aktif olur. Siteden NATO Plus sayfasına girip takma adını ayarlayabilirsin.`, GREEN);
    if (o.buyer_id !== o.recipient_id) {
      await notify(o.buyer_id, "Hediyen onaylandı", `**${label}** hediye siparişin onaylandı.`, GREEN);
    }
  } else {
    await notify(o.buyer_id, "Plus siparişin reddedildi", `**${label}** siparişin reddedildi.`, RED);
  }
  res.json({ ok: true });
}));

router.post("/plus/settings", auth, wrap(async (req, res) => {
  const m = (await db.query(
    `SELECT m.tier, u.mc_name FROM plus_members m JOIN users u ON u.id = m.user_id
     WHERE m.user_id=$1 AND m.expires_at>now()`, [req.uid])).rows[0];
  if (!m) return bad(res, "Aktif bir NATO Plus üyeliğin yok.", 403);
  const nick = String(req.body.nick || "").replace(/\s+/g, " ").trim();
  const max = 32 - (m.mc_name.length + 3);
  if (nick.length > max) return bad(res, `Takma ad en fazla ${max} karakter olabilir (oyun adınla birlikte toplam 32 sınırı var).`);
  if (/[\u0000-\u001f\u007f]/.test(nick)) return bad(res, "Takma adda geçersiz karakter var.");
  let roleName = null, roleColor = null;
  if (m.tier === "plusplus") {
    roleName = String(req.body.roleName || "").replace(/\s+/g, " ").trim().slice(0, 30) || null;
    const c = String(req.body.roleColor || "");
    roleColor = /^#[0-9a-fA-F]{6}$/.test(c) ? c : null;
  }
  await db.query(
    "UPDATE plus_members SET nick=$2, role_name=$3, role_color=$4, dirty=true WHERE user_id=$1",
    [req.uid, nick || null, roleName, roleColor]);
  res.json({ ok: true });
}));

router.post("/plus/snow", auth, wrap(async (req, res) => {
  const u = (await db.query("SELECT mc_name FROM users WHERE id=$1", [req.uid])).rows[0];
  if (!u?.mc_name) return bad(res, "Önce Minecraft adını kaydetmelisin.");
  const ins = await db.query("INSERT INTO snow_claims (user_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING user_id", [req.uid]);
  if (!ins.rowCount) return bad(res, "Kar hediyeni zaten aldın.", 409);
  await grant(req.uid, "plusplus", 14);
  await notify(req.uid, "Kar hediyesi", "Karı temizledin! 2 haftalık **NATO Plus+** üyeliğin aktif oluyor.", GREEN);
  res.json({ ok: true });
}));
