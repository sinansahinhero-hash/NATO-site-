import { db } from "./core.js";

await db.query(`CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  color INT NOT NULL DEFAULT 16756736,
  sent BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
)`);

export const GREEN = 3066993, RED = 15025229, GOLD = 16756736;

export async function notify(userId, title, body, color = GOLD) {
  try {
    await db.query("INSERT INTO notifications (user_id, title, body, color) VALUES ($1,$2,$3,$4)", [userId, title, body, color]);
  } catch (e) {
    console.error("Bildirim yazılamadı:", e.message);
  }
}
