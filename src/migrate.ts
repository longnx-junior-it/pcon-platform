import { createPool, migrate } from "./db.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = createPool(url);
const applied = await migrate(db);
console.log(applied.length ? "Applied: " + applied.join(", ") : "Nothing to apply");
await db.end();
