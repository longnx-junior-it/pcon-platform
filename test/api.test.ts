import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createPool, migrate, type Db } from "../src/db.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to an empty test database owned by a non-superuser role");

let db: Db;
let app: FastifyInstance;

type Res = { status: number; body: any };
async function call(method: string, path: string, token?: string, body?: unknown): Promise<Res> {
  const r = await app.inject({ method: method as "GET", url: path, headers: token ? { authorization: "Bearer " + token } : {}, payload: body as object | undefined });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

async function register(company: string, mail: string) {
  const r = await call("POST", "/auth/register", undefined, { email: mail, password: "mat-khau-dai-123", fullName: "Người " + company, companyName: company });
  assert.equal(r.status, 201);
  return { token: r.body.token as string, slug: r.body.tenants[0].slug as string };
}

const project = { name: "Nhà văn phòng 5 tầng", startDate: "2026-10-05", endDate: "2027-04-30" };
let A: { token: string; slug: string };
let B: { token: string; slug: string };
let pidA: string;
const boqId = randomUUID();

before(async () => {
  db = createPool(url);
  await db.query("drop schema public cascade; create schema public;");
  await migrate(db);
  app = buildApp(db);
  A = await register("Công ty Xây dựng An Phát", "a@example.com");
  B = await register("Công ty Bình Minh", "b@example.com");
  const p = await call("POST", `/t/${A.slug}/projects`, A.token, project);
  assert.equal(p.status, 201);
  pidA = p.body.id;
});

after(async () => {
  await app.close();
  await db.end();
});

test("the app connects as a role that Row Level Security applies to", async () => {
  const r = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>("select rolsuper, rolbypassrls from pg_roles where rolname = 'pcon_app'");
  assert.deepEqual(r.rows[0], { rolsuper: false, rolbypassrls: false });
});

test("registration creates a company with a readable slug and an owner", async () => {
  assert.equal(A.slug, "cong-ty-xay-dung-an-phat");
  const me = await call("GET", "/me", A.token);
  assert.equal(me.body.tenants.length, 1);
  assert.equal(me.body.tenants[0].role, "owner");
});

test("requests without a valid session are rejected", async () => {
  assert.equal((await call("GET", "/me")).status, 401);
  assert.equal((await call("GET", `/t/${A.slug}/projects`, "not-a-token")).status, 401);
  const bad = await call("POST", "/auth/login", undefined, { email: "a@example.com", password: "sai-mat-khau" });
  assert.equal(bad.status, 401);
});

test("a new project starts with the default handover checklist", async () => {
  const r = await call("GET", `/t/${A.slug}/projects/${pidA}/handover`, A.token);
  assert.equal(r.body.length, 9);
});

test("one company cannot see or reach another company's data", async () => {
  // B is not a member of A: the tenant looks like it does not exist.
  assert.equal((await call("GET", `/t/${A.slug}/projects`, B.token)).status, 404);
  // B's own tenant has no projects, and A's project id is invisible through it.
  assert.deepEqual((await call("GET", `/t/${B.slug}/projects`, B.token)).body, []);
  assert.equal((await call("GET", `/t/${B.slug}/projects/${pidA}`, B.token)).status, 404);
  assert.equal((await call("GET", `/t/${B.slug}/projects/${pidA}/summary`, B.token)).status, 404);
  const item = { code: "X", name: "x", unit: "m", designQty: 1, unitPrice: 1 };
  assert.equal((await call("PUT", `/t/${B.slug}/projects/${pidA}/boq/${randomUUID()}`, B.token, item)).status, 404);
});

test("a record id owned by one company cannot be overwritten from another", async () => {
  const item = { code: "BT-M", name: "Bê tông móng M300", unit: "m³", designQty: 420, unitPrice: 1650000 };
  assert.equal((await call("PUT", `/t/${A.slug}/projects/${pidA}/boq/${boqId}`, A.token, item)).status, 200);
  const pB = await call("POST", `/t/${B.slug}/projects`, B.token, project);
  const steal = await call("PUT", `/t/${B.slug}/projects/${pB.body.id}/boq/${boqId}`, B.token, { ...item, name: "đã bị sửa" });
  assert.ok(steal.status === 403 || steal.status === 409, "got " + steal.status);
  const mine = await call("GET", `/t/${A.slug}/projects/${pidA}/boq`, A.token);
  assert.equal(mine.body[0].name, "Bê tông móng M300");
});

test("the database itself refuses cross-tenant rows, even if a route forgot to filter", async () => {
  const tenants = await db.query<{ id: string; slug: string }>("select id, slug from tenants");
  const idB = tenants.rows.find((t) => t.slug === B.slug)!.id;
  const tx = await db.connect();
  try {
    await tx.query("begin");
    await tx.query("set local role pcon_app");
    await tx.query("select set_config('app.tenant_id', $1, true)", [idB]);
    assert.equal((await tx.query("select 1 from projects where id = $1", [pidA])).rowCount, 0);
    assert.equal((await tx.query("select 1 from boq_items")).rowCount, 0);
    assert.equal((await tx.query("update projects set name = 'x' where id = $1", [pidA])).rowCount, 0);
    assert.equal((await tx.query("select 1 from tenants")).rowCount, 1);
    const idA = tenants.rows.find((t) => t.slug === A.slug)!.id;
    await assert.rejects(tx.query("insert into issues (tenant_id, project_id, kind, title, severity) values ($1, $2, 'safety', 'x', 'high')", [idA, pidA]), /row-level security/);
  } finally {
    await tx.query("rollback");
    tx.release();
  }
  const tx2 = await db.connect();
  try {
    await tx2.query("begin");
    await tx2.query("set local role pcon_app");
    assert.equal((await tx2.query("select 1 from projects")).rowCount, 0, "no tenant set means no rows");
    await assert.rejects(tx2.query("select password_hash from users"), /permission denied/);
    await tx2.query("rollback");
    await tx2.query("begin");
    await tx2.query("set local role pcon_app");
    await assert.rejects(tx2.query("select 1 from sessions"), /permission denied/);
  } finally {
    await tx2.query("rollback");
    tx2.release();
  }
});

test("roles: invited viewer can read but not write, engineer can write but not manage", async () => {
  const inv = await call("POST", `/t/${A.slug}/members`, A.token, { email: "viewer@example.com", fullName: "Chủ đầu tư", role: "viewer" });
  assert.equal(inv.status, 201);
  assert.ok(inv.body.inviteToken);
  const acc = await call("POST", "/auth/accept-invite", undefined, { token: inv.body.inviteToken, password: "mat-khau-moi-456" });
  assert.equal(acc.status, 200);
  const viewer = acc.body.token as string;
  assert.equal((await call("GET", `/t/${A.slug}/projects`, viewer)).status, 200);
  const issue = { kind: "safety", title: "Thiếu lan can", location: "Tầng 3", severity: "high", status: "open", source: "manual", openedOn: "2026-12-24", note: "" };
  assert.equal((await call("PUT", `/t/${A.slug}/projects/${pidA}/issues/${randomUUID()}`, viewer, issue)).status, 403);
  // The invite token works once.
  assert.equal((await call("POST", "/auth/accept-invite", undefined, { token: inv.body.inviteToken, password: "mat-khau-khac-789" })).status, 400);

  const eng = await call("POST", `/t/${A.slug}/members`, A.token, { email: "ks@example.com", fullName: "Kỹ sư", role: "engineer" });
  const engToken = (await call("POST", "/auth/accept-invite", undefined, { token: eng.body.inviteToken, password: "mat-khau-ky-su-1" })).body.token as string;
  assert.equal((await call("PUT", `/t/${A.slug}/projects/${pidA}/issues/${randomUUID()}`, engToken, issue)).status, 200);
  assert.equal((await call("POST", `/t/${A.slug}/projects`, engToken, project)).status, 403);
  assert.equal((await call("POST", `/t/${A.slug}/members`, engToken, { email: "x@example.com", fullName: "X", role: "admin" })).status, 403);
  // Nobody can demote or remove the owner through the members API.
  const members = await call("GET", `/t/${A.slug}/members`, A.token);
  const owner = members.body.find((m: any) => m.role === "owner");
  assert.equal((await call("DELETE", `/t/${A.slug}/members/${owner.id}`, A.token)).status, 404);
});

test("site logs drive quantities, progress, forecast and alerts", async () => {
  const base = `/t/${A.slug}/projects/${pidA}`;
  const slab = randomUUID();
  await call("PUT", `${base}/boq/${slab}`, A.token, { code: "BT-S", name: "Bê tông dầm sàn", unit: "m³", designQty: 800, unitPrice: 1000000 });
  const t = await call("PUT", `${base}/tasks/${randomUUID()}`, A.token, { name: "Dầm sàn", phase: "construction", startDate: "2026-11-01", endDate: "2026-12-11", boqItemId: slab, manualPct: 0 });
  assert.equal(t.status, 200);
  const logId = randomUUID();
  const log = { logDate: "2026-11-20", rawText: "Đổ 200 khối sàn tầng 2", summary: "", weather: "Nắng", workers: 40, equipment: "", aiStatus: "done", works: [{ boqItemId: slab, qty: 200, location: "Sàn tầng 2", source: "ai" }] };
  assert.equal((await call("PUT", `${base}/logs/${logId}`, A.token, log)).status, 200);
  // Replaying the same PUT (an offline client retrying) must not double the quantity.
  const again = await call("PUT", `${base}/logs/${logId}`, A.token, log);
  assert.equal(again.body.works.length, 1);
  await call("PUT", `${base}/inspections/${randomUUID()}`, A.token, { title: "Nghiệm thu sàn tầng 2", boqItemId: slab, qty: 120, location: "Tầng 2", inspDate: "2026-11-25", status: "passed", checklist: [{ text: "Đúng bản vẽ", ok: true }], minutes: "" });

  const s = (await call("GET", `${base}/summary?today=2026-11-21`, A.token)).body;
  const item = s.boq.find((b: any) => b.code === "BT-S");
  assert.equal(item.doneQty, 200);
  assert.equal(item.acceptedQty, 120);
  const task = s.tasks[0];
  assert.equal(task.actual, 0.25);
  assert.equal(task.planned, 0.5);
  // 200 m³ in 20 days is 10 a day, so the remaining 600 take 60 days: 20 January, 40 days late.
  assert.equal(task.forecastEnd, "2027-01-20");
  assert.equal(task.lateDays, 40);
  assert.equal(s.money.acceptedValue, 120_000_000);
  assert.equal(s.money.unbilledValue, 80_000_000);
  assert.ok(s.alerts.some((a: any) => a.kind === "schedule" && a.severity === "high"));

  const overview = (await call("GET", `/t/${A.slug}/overview?today=2026-11-21`, A.token)).body;
  assert.equal(overview.length, 1);
  assert.equal(overview[0].progress.actual, 0.25);
});

test("labour entries give man-days, cost and productivity per work item", async () => {
  const base = `/t/${A.slug}/projects/${pidA}`;
  const slab = (await call("GET", `${base}/boq`, A.token)).body.find((b: any) => b.code === "BT-S").id;
  const own = randomUUID();
  const sub = randomUUID();
  assert.equal((await call("PUT", `${base}/crews/${own}`, A.token, { name: "Tổ bê tông 1", kind: "own", company: "", trade: "Bê tông", dayRate: 400000 })).status, 200);
  assert.equal((await call("PUT", `${base}/crews/${sub}`, A.token, { name: "Thầu phụ cốp pha", kind: "subcontractor", company: "Công ty Minh Phát", trade: "Cốp pha", dayRate: 450000 })).status, 200);
  const e1 = randomUUID();
  const entry = { workDate: "2026-11-20", crewId: own, boqItemId: slab, headcount: 25, manDays: 25, dayRate: 400000, note: "" };
  assert.equal((await call("PUT", `${base}/labor/${e1}`, A.token, entry)).status, 200);
  // A retried PUT must not count the same day twice.
  assert.equal((await call("PUT", `${base}/labor/${e1}`, A.token, entry)).status, 200);
  assert.equal((await call("PUT", `${base}/labor/${randomUUID()}`, A.token, { workDate: "2026-11-20", crewId: sub, boqItemId: slab, headcount: 15, manDays: 15, dayRate: 450000, note: "Tăng ca nửa buổi tính riêng" })).status, 200);
  assert.equal((await call("PUT", `${base}/labor/${randomUUID()}`, A.token, { workDate: "2026-11-20", crewId: sub, boqItemId: null, headcount: 4, manDays: 2, dayRate: 450000, note: "Dọn mặt bằng" })).status, 200);
  // A crew that does not exist, and another company's crew, are both rejected.
  assert.equal((await call("PUT", `${base}/labor/${randomUUID()}`, A.token, { ...entry, crewId: randomUUID() })).status, 400);
  const pidB = (await call("GET", `/t/${B.slug}/projects`, B.token)).body[0].id;
  const bCrew = randomUUID();
  assert.equal((await call("PUT", `/t/${B.slug}/projects/${pidB}/crews/${bCrew}`, B.token, { name: "Tổ của B", kind: "own", company: "", trade: "", dayRate: 1 })).status, 200);
  assert.equal((await call("PUT", `${base}/labor/${randomUUID()}`, A.token, { ...entry, crewId: bCrew })).status, 400);
  assert.equal((await call("GET", `/t/${B.slug}/projects/${pidB}/labor`, B.token)).body.length, 0);
  assert.equal((await call("PUT", `${base}/labor/${randomUUID()}`, A.token, { ...entry, manDays: -1 })).status, 400);

  const s = (await call("GET", `${base}/summary?today=2026-11-21`, A.token)).body;
  assert.equal(s.labor.manDays, 42);
  assert.equal(s.labor.cost, 25 * 400000 + 17 * 450000);
  assert.deepEqual(s.labor.crews.map((c: any) => [c.name, c.manDays]), [["Tổ bê tông 1", 25], ["Thầu phụ cốp pha", 17]]);
  const item = s.boq.find((b: any) => b.code === "BT-S");
  assert.equal(item.laborManDays, 40);
  // 200 m³ done with 40 man-days: 5 m³ per man-day, 83,750 đồng of labour per m³.
  assert.equal(item.qtyPerManDay, 5);
  assert.equal(item.laborCostPerUnit, (25 * 400000 + 15 * 450000) / 200);
});

test("the change feed returns edits and deletions since a point in time", async () => {
  const base = `/t/${A.slug}/projects/${pidA}`;
  const first = (await call("GET", `${base}/changes`, A.token)).body;
  assert.ok(first.changes.boq.length >= 2);
  const id = randomUUID();
  const rfi = { title: "Cao độ đáy dầm D3", question: "KC-12 và KT-07 lệch 50 mm", answer: "", status: "open", openedOn: "2026-12-22" };
  await call("PUT", `${base}/rfis/${id}`, A.token, rfi);
  assert.equal((await call("DELETE", `${base}/rfis/${id}`, A.token)).status, 204);
  const next = (await call("GET", `${base}/changes?since=${encodeURIComponent(first.serverTime)}`, A.token)).body;
  assert.equal(next.changes.boq.length, 0);
  assert.equal(next.changes.rfis.length, 1);
  assert.ok(next.changes.rfis[0].deletedAt);
  assert.equal((await call("GET", `${base}/rfis`, A.token)).body.length, 0);
});

test("invalid input is rejected with a 400", async () => {
  const base = `/t/${A.slug}/projects/${pidA}`;
  assert.equal((await call("PUT", `${base}/boq/${randomUUID()}`, A.token, { code: "Y", name: "y", unit: "m", designQty: -5, unitPrice: 1 })).status, 400);
  assert.equal((await call("PUT", `${base}/boq/not-a-uuid`, A.token, {})).status, 400);
  assert.equal((await call("POST", `/t/${A.slug}/projects`, A.token, { ...project, endDate: "2020-01-01" })).status, 400);
  assert.equal((await call("POST", "/auth/register", undefined, { email: "a@example.com", password: "mat-khau-dai-123", fullName: "x", companyName: "y" })).status, 409);
});

async function invite(mail: string, role: string): Promise<string> {
  const inv = await call("POST", `/t/${A.slug}/members`, A.token, { email: mail, fullName: mail, role });
  assert.equal(inv.status, 201);
  return (await call("POST", "/auth/accept-invite", undefined, { token: inv.body.inviteToken, password: "mat-khau-moi-456" })).body.token as string;
}

test("each company tunes its own settings, within the platform's limits", async () => {
  const def = (await call("GET", `/t/${A.slug}/settings`, A.token)).body;
  assert.equal(def.alerts.scheduleGapPct, 5);
  assert.deepEqual(def.inspections.approverRoles, ["supervisor", "admin", "owner"]);

  // Alerts can be loosened or tightened, but not switched off.
  assert.equal((await call("PUT", `/t/${A.slug}/settings`, A.token, { alerts: { scheduleGapPct: 50 } })).status, 400);
  assert.equal((await call("PUT", `/t/${A.slug}/settings`, A.token, { alerts: { inspectionWaitDays: 0 } })).status, 400);
  // A read-only role can never be made an approver, and there must be at least one approver.
  assert.equal((await call("PUT", `/t/${A.slug}/settings`, A.token, { inspections: { approverRoles: ["viewer"] } })).status, 400);
  assert.equal((await call("PUT", `/t/${A.slug}/settings`, A.token, { inspections: { approverRoles: [] } })).status, 400);

  const eng = await invite("ks2@example.com", "engineer");
  assert.equal((await call("PUT", `/t/${A.slug}/settings`, eng, { alerts: { scheduleGapPct: 10 } })).status, 403);

  const set = await call("PUT", `/t/${A.slug}/settings`, A.token, { alerts: { scheduleGapPct: 20 }, templates: { handoverDocs: ["Bản vẽ hoàn công", "Biên bản bàn giao"] } });
  assert.equal(set.status, 200);
  assert.equal(set.body.alerts.overrunPct, 3, "unset values keep their defaults");

  // With a 20-point threshold the 25-point slip is still flagged, but no longer as high (that needs 60).
  const s = (await call("GET", `/t/${A.slug}/projects/${pidA}/summary?today=2026-11-21`, A.token)).body;
  assert.equal(s.alerts.find((a: any) => a.kind === "schedule").severity, "medium");

  const p = await call("POST", `/t/${A.slug}/projects`, A.token, { ...project, name: "Dự án dùng mẫu riêng" });
  assert.equal((await call("GET", `/t/${A.slug}/projects/${p.body.id}/handover`, A.token)).body.length, 2);

  // The other company is untouched.
  assert.equal((await call("GET", `/t/${B.slug}/settings`, B.token)).body.alerts.scheduleGapPct, 5);

  // The change is on the audit trail with before and after, and only admins can read the trail.
  const trail = (await call("GET", `/t/${A.slug}/audit?entity=settings`, A.token)).body;
  assert.equal(trail[0].detail.before.alerts.scheduleGapPct, 5);
  assert.equal(trail[0].detail.after.alerts.scheduleGapPct, 20);
  assert.equal((await call("GET", `/t/${A.slug}/audit`, eng)).status, 403);
  assert.equal((await call("GET", `/t/${B.slug}/audit?entity=settings`, B.token)).body.length, 0);
});

test("inspection controls: only approvers conclude, and a passed inspection is locked", async () => {
  const base = `/t/${A.slug}/projects/${pidA}/inspections`;
  const eng = await invite("ks3@example.com", "engineer");
  const sup = await invite("gs@example.com", "supervisor");
  const id = randomUUID();
  const insp = { title: "Nghiệm thu cột tầng 1", boqItemId: null, qty: 60, location: "Tầng 1", inspDate: "2026-12-01", status: "pending", checklist: [], minutes: "" };
  assert.equal((await call("PUT", `${base}/${id}`, eng, insp)).status, 200);
  // The engineer who did the work cannot sign it off.
  const self = await call("PUT", `${base}/${id}`, eng, { ...insp, status: "passed" });
  assert.equal(self.status, 403);
  assert.equal(self.body.error, "not_an_approver");
  assert.equal((await call("PUT", `${base}/${randomUUID()}`, eng, { ...insp, status: "passed" })).status, 403);
  assert.equal((await call("PUT", `${base}/${id}`, sup, { ...insp, status: "passed" })).status, 200);
  // Once passed, neither the engineer nor the supervisor can alter or delete it.
  const edit = await call("PUT", `${base}/${id}`, eng, { ...insp, qty: 600, status: "passed" });
  assert.equal(edit.body.error, "inspection_locked");
  assert.equal((await call("PUT", `${base}/${id}`, sup, { ...insp, status: "pending" })).status, 403);
  assert.equal((await call("DELETE", `${base}/${id}`, eng)).status, 403);
  // An admin can reopen it, and that is audited.
  assert.equal((await call("PUT", `${base}/${id}`, A.token, { ...insp, status: "pending" })).status, 200);

  // A company may choose to let engineers approve.
  await call("PUT", `/t/${A.slug}/settings`, A.token, { inspections: { approverRoles: ["engineer", "supervisor", "admin", "owner"] } });
  assert.equal((await call("PUT", `${base}/${id}`, eng, { ...insp, status: "passed" })).status, 200);
});

test("the risk register feeds the project summary and the company overview", async () => {
  const base = `/t/${A.slug}/projects/${pidA}`;
  const risk = { category: "schedule", title: "Thiếu thợ cốp pha dịp Tết", probability: 4, impact: 5, mitigation: "Ký thêm một tổ đội dự phòng", ownerName: "Chỉ huy trưởng", status: "open", dueDate: "2026-11-10" };
  assert.equal((await call("PUT", `${base}/risks/${randomUUID()}`, A.token, risk)).status, 200);
  await call("PUT", `${base}/risks/${randomUUID()}`, A.token, { ...risk, title: "Giá thép tăng", category: "cost", probability: 2, impact: 3, dueDate: null });
  assert.equal((await call("PUT", `${base}/risks/${randomUUID()}`, A.token, { ...risk, probability: 6 })).status, 400);

  const s = (await call("GET", `${base}/summary?today=2026-11-21`, A.token)).body;
  assert.equal(s.counts.openRisks, 2);
  assert.equal(s.counts.highRisks, 1);
  assert.equal(s.risks[0].score, 20);
  const alert = s.alerts.find((a: any) => a.kind === "risk");
  assert.equal(alert.severity, "high");
  assert.match(alert.detail, /quá hạn/);

  const overview = (await call("GET", `/t/${A.slug}/overview?today=2026-11-21`, A.token)).body;
  const row = overview.find((p: any) => p.id === pidA);
  assert.equal(row.topRisk.title, "Thiếu thợ cốp pha dịp Tết");
  assert.ok(row.highAlerts >= 1);
});
