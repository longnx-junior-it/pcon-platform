import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { createPool, migrate } from "./db.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = createPool(url);
const applied = await migrate(db);
if (applied.length) console.log("Applied migrations:", applied.join(", "));
const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web");
const app = buildApp(db, { logger: true, webDir });
await app.listen({ host: process.env.HOST ?? "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
