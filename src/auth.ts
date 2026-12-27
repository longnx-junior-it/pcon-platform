import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_DAYS = 30;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const [algo, salt, key] = (stored ?? "").split("$");
  if (algo !== "scrypt" || !salt || !key) {
    // Spend comparable time so a missing account is not distinguishable by timing.
    await scrypt(password, Buffer.alloc(16), 64);
    return false;
  }
  const want = Buffer.from(key, "base64url");
  const got = await scrypt(password, Buffer.from(salt, "base64url"), want.length);
  return timingSafeEqual(want, got);
}

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = newToken();
  await db.query("insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))", [
    hashToken(token),
    userId,
    SESSION_DAYS,
  ]);
  return token;
}

export type SessionUser = { id: string; email: string; fullName: string };

export async function userForToken(db: Db, token: string): Promise<SessionUser | null> {
  const r = await db.query<{ id: string; email: string; full_name: string }>(
    "select u.id, u.email, u.full_name from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now()",
    [hashToken(token)],
  );
  const u = r.rows[0];
  return u ? { id: u.id, email: u.email, fullName: u.full_name } : null;
}
