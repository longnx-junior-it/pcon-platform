import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { createSession, hashPassword, hashToken, newToken, userForToken, verifyPassword, type SessionUser } from "./auth.js";
import { withOwner, withTenant, type Db, type Tx } from "./db.js";
import { bodySchema, RESOURCES, selectList, workSchema, type Resource } from "./resources.js";
import { loadSettings, settingsSchema } from "./settings.js";
import { projectSummary } from "./summary.js";

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const ROLES = ["viewer", "supervisor", "engineer", "admin", "owner"] as const;
type Role = (typeof ROLES)[number];
const RANK: Record<Role, number> = { viewer: 0, supervisor: 1, engineer: 1, admin: 2, owner: 3 };
const READ = 0;
const WRITE = 1;
const ADMIN = 2;
const OWNER = 3;

type Ctx = { user: SessionUser; tenantId: string; role: Role };

const email = z.string().trim().toLowerCase().pipe(z.email().max(200));
const password = z.string().min(10).max(200);
const uuid = z.uuid();
const date = z.iso.date();

const projectBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    location: z.string().trim().max(300).default(""),
    investor: z.string().trim().max(200).default(""),
    contractor: z.string().trim().max(200).default(""),
    startDate: date,
    endDate: date,
    legalBasis: z.string().trim().max(500).default(""),
  })
  .refine((p) => p.endDate >= p.startDate, { message: "endDate must not be before startDate", path: ["endDate"] });

const PROJECT_COLS = `id, name, location, investor, contractor, start_date as "startDate", end_date as "endDate", legal_basis as "legalBasis", updated_at as "updatedAt"`;

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "cong-ty";

const WORKS_SQL = `(select coalesce(json_agg(json_build_object('boqItemId', w.boq_item_id, 'qty', w.qty, 'location', w.location, 'source', w.source)), '[]'::json)
  from log_works w where w.log_id = site_logs.id) as works`;
const listSql = (name: string, r: Resource) => selectList(r) + (name === "logs" ? ", " + WORKS_SQL : "");

const API_PATH = /^\/(auth|t|me|health)(\/|$)/;

export function buildApp(db: Db, opts: { logger?: boolean; webDir?: string } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    // Company data must never sit in a shared or browser HTTP cache.
    if (API_PATH.test(req.url)) reply.header("cache-control", "no-store");
    else
      reply.header(
        "content-security-policy",
        "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
  });

  if (opts.webDir && existsSync(opts.webDir)) {
    app.register(fastifyStatic, { root: opts.webDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !API_PATH.test(req.url)) return reply.sendFile("index.html");
      return reply.status(404).send({ error: "not_found" });
    });
  }

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "invalid_input", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (e.code === "42501") return reply.status(403).send({ error: "forbidden" });
    if (e.code === "23505") return reply.status(409).send({ error: "conflict" });
    if (e.code === "23503" || e.code === "23514" || e.code === "22P02") return reply.status(400).send({ error: "invalid_input" });
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message });
    app.log.error(err);
    return reply.status(500).send({ error: "internal_error" });
  });

  async function requireUser(req: FastifyRequest): Promise<SessionUser> {
    const h = req.headers.authorization ?? "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    const user = token ? await userForToken(db, token) : null;
    if (!user) throw new HttpError(401, "unauthenticated");
    return user;
  }

  /** Resolves the tenant in the URL and the caller's role in it. Non-members get 404, as if it did not exist. */
  async function tenantCtx(req: FastifyRequest, minRank: number): Promise<Ctx> {
    const user = await requireUser(req);
    const { slug } = z.object({ slug: z.string().max(60) }).parse(req.params);
    const r = await db.query<{ id: string; status: string; role: Role }>(
      "select t.id, t.status, m.role from tenants t join memberships m on m.tenant_id = t.id where t.slug = $1 and m.user_id = $2",
      [slug, user.id],
    );
    const row = r.rows[0];
    if (!row) throw new HttpError(404, "not_found");
    if (row.status !== "active") throw new HttpError(403, "tenant_suspended");
    if (RANK[row.role] < minRank) throw new HttpError(403, "forbidden");
    return { user, tenantId: row.id, role: row.role };
  }

  const inTenant = <T>(c: Ctx, fn: (tx: Tx) => Promise<T>) => withTenant(db, c.tenantId, c.user.id, fn);

  async function requireProject(tx: Tx, req: FastifyRequest): Promise<string> {
    const { pid } = z.object({ pid: uuid }).parse(req.params);
    const r = await tx.query("select 1 from projects where id = $1", [pid]);
    if (!r.rowCount) throw new HttpError(404, "not_found");
    return pid;
  }

  const audit = (tx: Tx, action: string, entity: string, id: string | null, detail: unknown = null) =>
    tx.query("insert into audit_log (tenant_id, user_id, action, entity, entity_id, detail) values (app_tenant(), app_user(), $1, $2, $3, $4)", [
      action,
      entity,
      id,
      detail === null ? null : JSON.stringify(detail),
    ]);

  /**
   * Controls on inspections that no company setting can remove: only an
   * approver role may conclude one, and a passed inspection, which payment
   * quantities rest on, can only be changed or deleted by an admin.
   */
  async function guardInspection(tx: Tx, c: Ctx, id: string, nextStatus: string | null) {
    const prev = (await tx.query<{ status: string }>("select status from inspections where id = $1 and deleted_at is null", [id])).rows[0]?.status ?? "pending";
    if (prev === "passed" && RANK[c.role] < ADMIN) throw new HttpError(403, "inspection_locked");
    if (nextStatus !== null && nextStatus !== prev && nextStatus !== "pending") {
      const cfg = await loadSettings(tx);
      if (!(cfg.inspections.approverRoles as string[]).includes(c.role)) throw new HttpError(403, "not_an_approver");
    }
  }

  const myTenants = async (userId: string) =>
    (
      await db.query(
        "select t.id, t.slug, t.name, t.plan, m.role from tenants t join memberships m on m.tenant_id = t.id where m.user_id = $1 and t.status = 'active' order by t.name",
        [userId],
      )
    ).rows;

  app.get("/health", async () => ({ ok: true }));

  // ---------- Accounts ----------
  app.post("/auth/register", async (req, reply) => {
    const b = z.object({ email, password, fullName: z.string().trim().min(1).max(200), companyName: z.string().trim().min(1).max(200) }).parse(req.body);
    const hash = await hashPassword(b.password);
    const out = await withOwner(db, async (tx) => {
      const exists = await tx.query("select 1 from users where email = $1", [b.email]);
      if (exists.rowCount) throw new HttpError(409, "email_taken");
      const u = await tx.query<{ id: string }>("insert into users (email, full_name, password_hash) values ($1, $2, $3) returning id", [b.email, b.fullName, hash]);
      const base = slugify(b.companyName);
      const taken = new Set((await tx.query<{ slug: string }>("select slug from tenants where slug = $1 or slug like $2", [base, base + "-%"])).rows.map((r) => r.slug));
      let slug = base;
      for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
      const t = await tx.query<{ id: string }>("insert into tenants (name, slug) values ($1, $2) returning id", [b.companyName, slug]);
      await tx.query("insert into memberships (tenant_id, user_id, role) values ($1, $2, 'owner')", [t.rows[0]!.id, u.rows[0]!.id]);
      return { userId: u.rows[0]!.id, tenant: { id: t.rows[0]!.id, slug, name: b.companyName, plan: "trial", role: "owner" } };
    });
    const token = await createSession(db, out.userId);
    return reply.status(201).send({ token, user: { id: out.userId, email: b.email, fullName: b.fullName }, tenants: [out.tenant] });
  });

  app.post("/auth/login", async (req) => {
    const b = z.object({ email, password: z.string().max(200) }).parse(req.body);
    const r = await db.query<{ id: string; full_name: string; password_hash: string | null }>("select id, full_name, password_hash from users where email = $1", [b.email]);
    const u = r.rows[0];
    if (!(await verifyPassword(b.password, u?.password_hash ?? null)) || !u) throw new HttpError(401, "invalid_credentials");
    return { token: await createSession(db, u.id), user: { id: u.id, email: b.email, fullName: u.full_name }, tenants: await myTenants(u.id) };
  });

  app.post("/auth/logout", async (req, reply) => {
    await requireUser(req);
    await db.query("delete from sessions where token_hash = $1", [hashToken((req.headers.authorization ?? "").slice(7))]);
    return reply.status(204).send();
  });

  app.post("/auth/accept-invite", async (req) => {
    const b = z.object({ token: z.string().min(20).max(200), password }).parse(req.body);
    const hash = await hashPassword(b.password);
    const r = await db.query<{ id: string; email: string; full_name: string }>(
      "update users set password_hash = $1, invite_token_hash = null where invite_token_hash = $2 returning id, email, full_name",
      [hash, hashToken(b.token)],
    );
    const u = r.rows[0];
    if (!u) throw new HttpError(400, "invalid_invite");
    return { token: await createSession(db, u.id), user: { id: u.id, email: u.email, fullName: u.full_name }, tenants: await myTenants(u.id) };
  });

  app.get("/me", async (req) => {
    const user = await requireUser(req);
    return { user, tenants: await myTenants(user.id) };
  });

  // ---------- Company members ----------
  app.get("/t/:slug/members", async (req) => {
    const c = await tenantCtx(req, READ);
    return inTenant(c, async (tx) => (await tx.query(`select u.id, u.email, u.full_name as "fullName", m.role from memberships m join users u on u.id = m.user_id order by u.full_name`)).rows);
  });

  app.post("/t/:slug/members", async (req, reply) => {
    const c = await tenantCtx(req, ADMIN);
    const b = z.object({ email, fullName: z.string().trim().min(1).max(200), role: z.enum(["admin", "engineer", "supervisor", "viewer"]) }).parse(req.body);
    const out = await withOwner(db, async (tx) => {
      let u = (await tx.query<{ id: string; password_hash: string | null }>("select id, password_hash from users where email = $1", [b.email])).rows[0];
      let inviteToken: string | null = null;
      if (!u || !u.password_hash) {
        inviteToken = newToken();
        u = (
          await tx.query<{ id: string; password_hash: string | null }>(
            `insert into users (email, full_name, invite_token_hash) values ($1, $2, $3)
             on conflict (email) do update set invite_token_hash = excluded.invite_token_hash returning id, password_hash`,
            [b.email, b.fullName, hashToken(inviteToken)],
          )
        ).rows[0]!;
      }
      const m = await tx.query("insert into memberships (tenant_id, user_id, role) values ($1, $2, $3) on conflict do nothing", [c.tenantId, u.id, b.role]);
      if (!m.rowCount) throw new HttpError(409, "already_member");
      // audit_log is tenant-locked even for the owning role, so name the tenant for this transaction.
      await tx.query("select set_config('app.tenant_id', $1, true)", [c.tenantId]);
      await tx.query("insert into audit_log (tenant_id, user_id, action, entity, entity_id) values ($1, $2, 'add', 'member', $3)", [c.tenantId, c.user.id, u.id]);
      return { id: u.id, email: b.email, role: b.role, inviteToken };
    });
    return reply.status(201).send(out);
  });

  app.patch("/t/:slug/members/:userId", async (req) => {
    const c = await tenantCtx(req, ADMIN);
    const { userId } = z.object({ userId: uuid }).parse(req.params);
    const b = z.object({ role: z.enum(["admin", "engineer", "supervisor", "viewer"]) }).parse(req.body);
    return inTenant(c, async (tx) => {
      const r = await tx.query("update memberships set role = $1 where user_id = $2 and role <> 'owner' returning user_id", [b.role, userId]);
      if (!r.rowCount) throw new HttpError(404, "not_found");
      await audit(tx, "role:" + b.role, "member", userId);
      return { id: userId, role: b.role };
    });
  });

  app.delete("/t/:slug/members/:userId", async (req, reply) => {
    const c = await tenantCtx(req, ADMIN);
    const { userId } = z.object({ userId: uuid }).parse(req.params);
    await inTenant(c, async (tx) => {
      const r = await tx.query("delete from memberships where user_id = $1 and role <> 'owner'", [userId]);
      if (!r.rowCount) throw new HttpError(404, "not_found");
      await audit(tx, "remove", "member", userId);
    });
    return reply.status(204).send();
  });

  // ---------- Company settings and audit trail ----------
  app.get("/t/:slug/settings", async (req) => {
    const c = await tenantCtx(req, READ);
    return inTenant(c, loadSettings);
  });

  app.put("/t/:slug/settings", async (req) => {
    const c = await tenantCtx(req, ADMIN);
    const next = settingsSchema.parse(req.body);
    return inTenant(c, async (tx) => {
      const before = await loadSettings(tx);
      await tx.query(
        `insert into tenant_settings (tenant_id, settings, updated_by) values (app_tenant(), $1, app_user())
         on conflict (tenant_id) do update set settings = excluded.settings, updated_by = excluded.updated_by, updated_at = now()`,
        [JSON.stringify(next)],
      );
      await audit(tx, "update", "settings", null, { before, after: next });
      return next;
    });
  });

  app.get("/t/:slug/audit", async (req) => {
    const c = await tenantCtx(req, ADMIN);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), entity: z.string().max(40).optional() }).parse(req.query);
    return inTenant(
      c,
      async (tx) =>
        (
          await tx.query(
            `select a.id, a.at, a.action, a.entity, a.entity_id as "entityId", a.detail, u.full_name as "userName"
             from audit_log a left join users u on u.id = a.user_id
             where ($2::text is null or a.entity = $2) order by a.id desc limit $1`,
            [q.limit, q.entity ?? null],
          )
        ).rows,
    );
  });

  // ---------- Projects ----------
  app.get("/t/:slug/projects", async (req) => {
    const c = await tenantCtx(req, READ);
    return inTenant(c, async (tx) => (await tx.query(`select ${PROJECT_COLS} from projects order by start_date desc, name`)).rows);
  });

  app.post("/t/:slug/projects", async (req, reply) => {
    const c = await tenantCtx(req, ADMIN);
    const b = projectBody.parse(req.body);
    const row = await inTenant(c, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `insert into projects (tenant_id, name, location, investor, contractor, start_date, end_date, legal_basis)
         values (app_tenant(), $1, $2, $3, $4, $5, $6, $7) returning ${PROJECT_COLS}`,
        [b.name, b.location, b.investor, b.contractor, b.startDate, b.endDate, b.legalBasis],
      );
      const id = r.rows[0]!.id;
      const cfg = await loadSettings(tx);
      await tx.query("insert into handover_docs (tenant_id, project_id, name) select app_tenant(), $1, unnest($2::text[])", [id, cfg.templates.handoverDocs]);
      await audit(tx, "create", "project", id);
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.get("/t/:slug/projects/:pid", async (req) => {
    const c = await tenantCtx(req, READ);
    return inTenant(c, async (tx) => {
      const pid = await requireProject(tx, req);
      return (await tx.query(`select ${PROJECT_COLS} from projects where id = $1`, [pid])).rows[0];
    });
  });

  app.put("/t/:slug/projects/:pid", async (req) => {
    const c = await tenantCtx(req, ADMIN);
    const b = projectBody.parse(req.body);
    return inTenant(c, async (tx) => {
      const pid = await requireProject(tx, req);
      const r = await tx.query(
        `update projects set name = $2, location = $3, investor = $4, contractor = $5, start_date = $6, end_date = $7, legal_basis = $8, updated_at = now()
         where id = $1 returning ${PROJECT_COLS}`,
        [pid, b.name, b.location, b.investor, b.contractor, b.startDate, b.endDate, b.legalBasis],
      );
      await audit(tx, "update", "project", pid);
      return r.rows[0];
    });
  });

  app.delete("/t/:slug/projects/:pid", async (req, reply) => {
    const c = await tenantCtx(req, OWNER);
    await inTenant(c, async (tx) => {
      const pid = await requireProject(tx, req);
      await tx.query("delete from projects where id = $1", [pid]);
      await audit(tx, "delete", "project", pid);
    });
    return reply.status(204).send();
  });

  app.get("/t/:slug/projects/:pid/summary", async (req) => {
    const c = await tenantCtx(req, READ);
    const q = z.object({ today: date.optional() }).parse(req.query);
    return inTenant(c, async (tx) => projectSummary(tx, await requireProject(tx, req), q.today ?? new Date().toISOString().slice(0, 10), (await loadSettings(tx)).alerts));
  });

  /** Company-wide view: every project with its progress and alert count. */
  app.get("/t/:slug/overview", async (req) => {
    const c = await tenantCtx(req, READ);
    const q = z.object({ today: date.optional() }).parse(req.query);
    const today = q.today ?? new Date().toISOString().slice(0, 10);
    return inTenant(c, async (tx) => {
      const projects = (await tx.query<{ id: string; name: string; endDate: string }>(`select id, name, end_date as "endDate" from projects order by name`)).rows;
      const cfg = (await loadSettings(tx)).alerts;
      const out = [];
      for (const p of projects) {
        const s = await projectSummary(tx, p.id, today, cfg);
        out.push({ ...p, progress: s.progress, money: s.money, counts: s.counts, alerts: s.alerts.length, highAlerts: s.alerts.filter((a) => a.severity === "high").length, topRisk: s.risks[0] ?? null });
      }
      return out;
    });
  });

  /** Everything changed in a project since `since`, deletions included, for offline clients to catch up. */
  app.get("/t/:slug/projects/:pid/changes", async (req) => {
    const c = await tenantCtx(req, READ);
    const q = z.object({ since: z.iso.datetime({ offset: true }).optional() }).parse(req.query);
    return inTenant(c, async (tx) => {
      const pid = await requireProject(tx, req);
      const serverTime = (await tx.query<{ now: Date }>("select now()")).rows[0]!.now.toISOString();
      const changes: Record<string, unknown[]> = {};
      for (const [name, r] of Object.entries(RESOURCES)) {
        changes[name] = (
          await tx.query(`select ${listSql(name, r)} from ${r.table} where project_id = $1 and ($2::timestamptz is null or updated_at > $2) order by updated_at`, [pid, q.since ?? null])
        ).rows;
      }
      return { serverTime, changes };
    });
  });

  // ---------- Project records (BOQ, tasks, logs, inspections, issues, RFIs, handover) ----------
  for (const [name, r] of Object.entries(RESOURCES)) {
    const base = `/t/:slug/projects/:pid/${name}`;
    const cols = Object.values(r.fields).map((f) => f.col);
    const schema = name === "logs" ? bodySchema(r).extend({ works: z.array(workSchema).max(200).optional() }) : bodySchema(r);

    app.get(base, async (req) => {
      const c = await tenantCtx(req, READ);
      return inTenant(c, async (tx) => {
        const pid = await requireProject(tx, req);
        return (await tx.query(`select ${listSql(name, r)} from ${r.table} where project_id = $1 and deleted_at is null order by updated_at`, [pid])).rows;
      });
    });

    // PUT with a client-generated id is an idempotent upsert, so an offline client can replay it safely.
    app.put(base + "/:id", async (req) => {
      const c = await tenantCtx(req, WRITE);
      const { id } = z.object({ id: uuid }).parse(req.params);
      const body = schema.parse(req.body) as Record<string, unknown>;
      return inTenant(c, async (tx) => {
        const pid = await requireProject(tx, req);
        if (name === "inspections") await guardInspection(tx, c, id, String(body.status));
        const values = Object.entries(r.fields).map(([k, f]) => (f.json ? JSON.stringify(body[k]) : body[k]));
        const res = await tx.query(
          `insert into ${r.table} (id, tenant_id, project_id, ${cols.join(", ")})
           values ($1, app_tenant(), $2, ${cols.map((_, i) => "$" + (i + 3)).join(", ")})
           on conflict (id) do update set ${cols.map((col) => `${col} = excluded.${col}`).join(", ")}, updated_at = now(), deleted_at = null
           where ${r.table}.project_id = excluded.project_id
           returning id`,
          [id, pid, ...values],
        );
        if (!res.rowCount) throw new HttpError(409, "conflict");
        if (name === "logs" && Array.isArray(body.works)) {
          await tx.query("delete from log_works where log_id = $1", [id]);
          for (const w of body.works as z.infer<typeof workSchema>[]) {
            await tx.query("insert into log_works (tenant_id, log_id, boq_item_id, qty, location, source) values (app_tenant(), $1, $2, $3, $4, $5)", [id, w.boqItemId, w.qty, w.location, w.source]);
          }
        }
        await audit(tx, "upsert", name, id);
        return (await tx.query(`select ${listSql(name, r)} from ${r.table} where id = $1`, [id])).rows[0];
      });
    });

    app.delete(base + "/:id", async (req, reply) => {
      const c = await tenantCtx(req, WRITE);
      const { id } = z.object({ id: uuid }).parse(req.params);
      await inTenant(c, async (tx) => {
        const pid = await requireProject(tx, req);
        if (name === "inspections") await guardInspection(tx, c, id, null);
        const res = await tx.query(`update ${r.table} set deleted_at = now(), updated_at = now() where id = $1 and project_id = $2 and deleted_at is null`, [id, pid]);
        if (!res.rowCount) throw new HttpError(404, "not_found");
        await audit(tx, "delete", name, id);
      });
      return reply.status(204).send();
    });
  }

  return app;
}
