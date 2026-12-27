// PCon Platform web client. Plain ES modules, no build step.
// Data flow: every write goes to a local, per-user and per-company store first and is queued;
// the queue is replayed against the API when the network is there (PUT is an idempotent upsert).

/* ============ Helpers ============ */
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (x, d = 0) => (Number(x) || 0).toLocaleString("vi-VN", { maximumFractionDigits: d });
const money = (v) => (Math.abs(v) >= 1e9 ? num(v / 1e9, 2) + " tỷ" : num(v / 1e6, 0) + " tr");
const pct = (x) => num((Number(x) || 0) * 100, 0) + "%";
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
};
const fmtD = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "");
const clamp = (x) => Math.max(0, Math.min(1, x));
const dayNum = (s) => Math.round(Date.parse(s + "T00:00:00Z") / 864e5);
let toastT;
function toast(m) {
  const t = $("#toast");
  t.textContent = m;
  t.style.display = "block";
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.style.display = "none"), 4500);
}
const store = {
  get(k) {
    try {
      return JSON.parse(localStorage.getItem(k) || "null");
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
      return true;
    } catch {
      return false;
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
  keys(prefix) {
    try {
      return Object.keys(localStorage).filter((k) => k.startsWith(prefix));
    } catch {
      return [];
    }
  },
};

/* ============ Labels ============ */
const ROLE = { owner: "Chủ sở hữu", admin: "Quản trị", engineer: "Kỹ sư", supervisor: "Giám sát", viewer: "Người xem" };
const RANK = { viewer: 0, supervisor: 1, engineer: 1, admin: 2, owner: 3 };
const PHASE = { design: "Thiết kế", construction: "Thi công", finishing: "Hoàn thiện", handover: "Bàn giao" };
const SEV = { high: ["bad", "Cao"], medium: ["warn", "Trung bình"], low: ["ok", "Thấp"] };
const INSP = { pending: ["warn", "Chờ nghiệm thu"], passed: ["ok", "Đạt"], failed: ["bad", "Không đạt"] };
const RISK_CAT = { schedule: "Tiến độ", cost: "Chi phí", quality: "Chất lượng", safety: "An toàn", legal: "Pháp lý", other: "Khác" };
const RISK_ST = { open: "Đang mở", mitigating: "Đang xử lý", closed: "Đã đóng" };
const ERR = {
  unauthenticated: "Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.",
  invalid_credentials: "Email hoặc mật khẩu không đúng.",
  email_taken: "Email này đã có tài khoản.",
  forbidden: "Vai trò của bạn không được làm việc này.",
  not_an_approver: "Vai trò của bạn không được kết luận nghiệm thu.",
  inspection_locked: "Nghiệm thu đã đạt bị khoá. Chỉ quản trị mới sửa được.",
  already_member: "Người này đã là thành viên.",
  invalid_invite: "Lời mời không hợp lệ hoặc đã dùng.",
  conflict: "Dữ liệu bị trùng, ví dụ mã đã tồn tại.",
  invalid_input: "Dữ liệu nhập chưa hợp lệ.",
  not_found: "Không tìm thấy.",
  tenant_suspended: "Công ty này đang bị tạm khoá.",
};
const errText = (e) => (e && e.offline ? "Không có mạng." : ERR[e && e.code] || "Có lỗi xảy ra. Hãy thử lại.");

/* ============ Session and API ============ */
const S = {
  session: store.get("pcon.session"), // { token, user }
  tenants: [],
  slug: store.get("pcon.tenant"),
  settings: null,
  overview: null,
  projects: null,
  project: null, // the open project's local store
  admin: {},
  ui: {},
  loading: false,
};
const tenant = () => S.tenants.find((t) => t.slug === S.slug) || null;
const rank = () => RANK[tenant()?.role] ?? 0;
const canWrite = () => rank() >= 1;
const isAdmin = () => rank() >= 2;

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(S.session ? { authorization: "Bearer " + S.session.token } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw { offline: true };
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && S.session && !path.startsWith("/auth/")) signOut(false);
    throw { status: res.status, code: data && data.error, issues: data && data.issues };
  }
  return data;
}

/* ============ Per-company local store with a write queue ============ */
const KINDS = ["boq", "tasks", "logs", "inspections", "issues", "rfis", "risks", "handover"];
const cacheKey = (pid) => `pcon.data.${S.session.user.id}.${S.slug}.${pid}`;
const pendingCount = () => (S.project ? S.project.queue.length : 0);

function openLocal(pid) {
  const c = store.get(cacheKey(pid)) || {};
  return { pid, info: c.info || null, data: c.data || Object.fromEntries(KINDS.map((k) => [k, []])), summary: c.summary || null, summaryAt: c.summaryAt || null, serverTime: c.serverTime || null, queue: c.queue || [], rejected: [] };
}
function persistProject() {
  const p = S.project;
  if (!p) return;
  const ok = store.set(cacheKey(p.pid), { info: p.info, data: p.data, summary: p.summary, summaryAt: p.summaryAt, serverTime: p.serverTime, queue: p.queue });
  if (!ok) toast("Trình duyệt không cho lưu trên máy. Thay đổi chưa gửi sẽ mất khi đóng trang.");
}
function applyLocal(kind, rec, remove) {
  const list = S.project.data[kind];
  const i = list.findIndex((x) => x.id === rec.id);
  if (remove) {
    if (i >= 0) list.splice(i, 1);
  } else if (i >= 0) list[i] = rec;
  else list.push(rec);
}
let flushing = false;
async function flush() {
  const p = S.project;
  if (!p || flushing || !navigator.onLine) return;
  flushing = true;
  try {
    while (p.queue.length) {
      const q = p.queue[0];
      try {
        await api(q.method, `/t/${S.slug}/projects/${p.pid}/${q.kind}/${q.id}`, q.body);
      } catch (e) {
        if (e.offline || e.status >= 500 || e.status === 401) break;
        // The server refused this change for good (validation, role, lock). Drop it and tell the user.
        p.rejected.push({ kind: q.kind, reason: errText(e) });
        p.serverTime = null; // forces a full reload so the local copy matches the server again
      }
      p.queue.shift();
      persistProject();
    }
  } finally {
    flushing = false;
  }
}
async function pull() {
  const p = S.project;
  if (!p || !navigator.onLine || p.queue.length) return;
  const base = `/t/${S.slug}/projects/${p.pid}`;
  try {
    const full = !p.serverTime;
    const [info, ch, summary] = await Promise.all([api("GET", base), api("GET", base + "/changes" + (full ? "" : "?since=" + encodeURIComponent(p.serverTime))), api("GET", base + "/summary?today=" + today())]);
    if (S.project !== p) return;
    if (full) for (const k of KINDS) p.data[k] = [];
    for (const k of KINDS) for (const rec of ch.changes[k] || []) applyLocal(k, rec, !!rec.deletedAt);
    Object.assign(p, { info, summary, summaryAt: new Date().toISOString(), serverTime: ch.serverTime });
    persistProject();
  } catch (e) {
    if (e.status === 404) {
      store.del(cacheKey(p.pid));
      S.project = null;
      location.hash = "#/";
      toast("Dự án không còn tồn tại hoặc bạn không có quyền.");
    }
  }
}
async function syncNow() {
  await flush();
  await pull();
  const p = S.project;
  if (p && p.rejected.length) {
    toast(`Máy chủ từ chối ${p.rejected.length} thay đổi: ${p.rejected[0].reason}`);
    p.rejected = [];
  }
  render();
}
function saveRec(kind, rec) {
  rec.id ||= crypto.randomUUID();
  const { id, updatedAt, deletedAt, ...body } = rec;
  applyLocal(kind, rec, false);
  const q = S.project.queue;
  const i = q.findIndex((x) => x.kind === kind && x.id === id && x.method === "PUT");
  if (i >= 0) q[i].body = body;
  else q.push({ method: "PUT", kind, id, body });
  persistProject();
  render();
  syncNow();
}
function removeRec(kind, id) {
  const p = S.project;
  applyLocal(kind, { id }, true);
  const neverSent = p.queue.some((x) => x.kind === kind && x.id === id) && !p.serverTime;
  p.queue = p.queue.filter((x) => !(x.kind === kind && x.id === id));
  if (!neverSent) p.queue.push({ method: "DELETE", kind, id });
  persistProject();
  render();
  syncNow();
}
const rec = (kind, id) => S.project.data[kind].find((x) => x.id === id);

/* ============ Session flow ============ */
function signOut(callApi = true) {
  if (callApi && S.session) api("POST", "/auth/logout").catch(() => {});
  // Leave nothing of this user's company data on a shared device.
  if (S.session) for (const k of store.keys(`pcon.data.${S.session.user.id}.`)) store.del(k);
  store.del("pcon.session");
  Object.assign(S, { session: null, tenants: [], settings: null, overview: null, projects: null, project: null, admin: {} });
  location.hash = "#/";
  render();
}
function signedIn(r) {
  S.session = { token: r.token, user: r.user };
  store.set("pcon.session", S.session);
  S.tenants = r.tenants;
  store.set("pcon.tenants." + r.user.id, r.tenants);
  if (!tenant()) setTenant(r.tenants[0]?.slug || null);
}
function setTenant(slug) {
  S.slug = slug;
  store.set("pcon.tenant", slug);
  Object.assign(S, { settings: null, overview: null, projects: null, project: null, admin: {} });
}
async function loadTenant() {
  if (!tenant()) return;
  try {
    const [overview, settings] = await Promise.all([api("GET", `/t/${S.slug}/overview?today=${today()}`), api("GET", `/t/${S.slug}/settings`)]);
    S.overview = overview;
    S.settings = settings;
    store.set(`pcon.home.${S.session.user.id}.${S.slug}`, { overview, settings });
  } catch (e) {
    const c = store.get(`pcon.home.${S.session.user.id}.${S.slug}`);
    if (c) Object.assign(S, c);
    else S.overview = S.overview || [];
  }
}
async function boot() {
  if (S.session) {
    try {
      const me = await api("GET", "/me");
      S.tenants = me.tenants;
      store.set("pcon.tenants." + S.session.user.id, me.tenants);
    } catch (e) {
      if (S.session) S.tenants = store.get("pcon.tenants." + S.session.user.id) || [];
    }
    if (S.session && !tenant()) setTenant(S.tenants[0]?.slug || null);
  }
  await route();
}

/* ============ Routing ============ */
function parseHash() {
  const p = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (p[0] === "p" && p[1]) return { view: "project", pid: p[1], tab: p[2] || "tong-quan" };
  if (p[0] === "admin") return { view: "admin", tab: p[1] || "thanh-vien" };
  if (p[0] === "invite" && p[1]) return { view: "invite", token: p[1] };
  return { view: "home" };
}
async function route() {
  const r = parseHash();
  S.route = r;
  if (!S.session) return render();
  if (r.view === "project") {
    if (!S.project || S.project.pid !== r.pid) {
      S.project = openLocal(r.pid);
      render();
      if (!S.settings) await loadTenant();
      await syncNow();
      return;
    }
  } else if (r.view === "admin") {
    S.project = null;
    render();
    await loadAdmin(r.tab);
  } else {
    S.project = null;
    render();
    await loadTenant();
  }
  render();
}
async function loadAdmin(tab) {
  if (!isAdmin()) return;
  try {
    if (tab === "thanh-vien") S.admin.members = await api("GET", `/t/${S.slug}/members`);
    if (tab === "cau-hinh") S.settings = await api("GET", `/t/${S.slug}/settings`);
    if (tab === "nhat-ky") S.admin.audit = await api("GET", `/t/${S.slug}/audit?limit=100`);
  } catch (e) {
    toast(errText(e));
  }
}
addEventListener("hashchange", route);
addEventListener("online", () => syncNow());
addEventListener("offline", () => render());

/* ============ Views ============ */
const pill = (cls, text) => `<span class="pill ${cls}">${esc(text)}</span>`;
const sevPill = (s) => pill(SEV[s]?.[0] || "plain", SEV[s]?.[1] || s);
const field = (label, html) => `<label>${label}${html}</label>`;
const opts = (map, sel) => Object.entries(map).map(([k, v]) => `<option value="${esc(k)}" ${k === sel ? "selected" : ""}>${esc(Array.isArray(v) ? v[1] : v)}</option>`).join("");
const boqOpts = (sel, none = true) => (none ? `<option value="">Không gắn mã</option>` : "") + S.project.data.boq.map((b) => `<option value="${b.id}" ${b.id === sel ? "selected" : ""}>${esc(b.code)} · ${esc(b.name)}</option>`).join("");
const boqOf = (id) => S.project.data.boq.find((b) => b.id === id);
const delBtn = (kind, id) => (canWrite() ? `<button class="btn sm ghost" data-act="del" data-kind="${kind}" data-id="${id}" aria-label="Xoá">×</button>` : "");

function vAuth() {
  const r = S.route;
  if (r.view === "invite")
    return `<div class="auth"><div class="card"><div class="brand">PCon Platform</div><h2>Nhận lời mời</h2><p class="muted">Đặt mật khẩu để vào công ty đã mời bạn.</p>
    <form data-form="accept"><input type="hidden" name="token" value="${esc(r.token)}">${field("Mật khẩu (ít nhất 10 ký tự)", `<input name="password" type="password" minlength="10" required autocomplete="new-password">`)}<button class="btn pri">Vào hệ thống</button></form></div></div>`;
  const reg = S.ui.register;
  return `<div class="auth"><div class="card"><div class="brand">PCon Platform<small>Kiểm soát công trường cho mọi công ty xây dựng</small></div>
  <h2>${reg ? "Đăng ký công ty" : "Đăng nhập"}</h2>
  <form data-form="${reg ? "register" : "login"}">
    ${reg ? field("Tên công ty", `<input name="companyName" required maxlength="200">`) + field("Họ tên của bạn", `<input name="fullName" required maxlength="200" autocomplete="name">`) : ""}
    ${field("Email", `<input name="email" type="email" required autocomplete="email">`)}
    ${field(reg ? "Mật khẩu (ít nhất 10 ký tự)" : "Mật khẩu", `<input name="password" type="password" ${reg ? 'minlength="10"' : ""} required autocomplete="${reg ? "new-password" : "current-password"}">`)}
    <button class="btn pri">${reg ? "Tạo công ty" : "Đăng nhập"}</button>
  </form>
  <button class="btn ghost" data-act="toggle-register">${reg ? "Đã có tài khoản? Đăng nhập" : "Công ty mới? Đăng ký"}</button>
  ${reg ? `<p class="note">Mỗi công ty có không gian dữ liệu riêng, tách biệt hoàn toàn với công ty khác.</p>` : ""}</div></div>`;
}

function shell(content) {
  const t = tenant(), r = S.route, n = pendingCount(), on = navigator.onLine;
  const link = (href, bub, label, cur) => `<a href="${href}" ${cur ? 'aria-current="page"' : ""}><span class="bub">${bub}</span>${label}</a>`;
  return `<div class="app"><aside class="axis">
    <div class="brand">PCon<small>${esc(t ? t.name : "Chưa có công ty")}</small></div>
    ${S.tenants.length > 1 ? `<select id="tenant-pick" data-chg="tenant" aria-label="Chọn công ty">${S.tenants.map((x) => `<option value="${esc(x.slug)}" ${x.slug === S.slug ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>` : ""}
    <nav aria-label="Điều hướng">
      ${link("#/", "A", "Các dự án", r.view === "home")}
      ${isAdmin() ? `<div class="stage">Quản trị</div>${link("#/admin/thanh-vien", "B", "Thành viên", r.view === "admin" && r.tab === "thanh-vien")}${link("#/admin/cau-hinh", "C", "Cấu hình", r.view === "admin" && r.tab === "cau-hinh")}${link("#/admin/nhat-ky", "D", "Nhật ký thao tác", r.view === "admin" && r.tab === "nhat-ky")}` : ""}
    </nav>
    <div class="status">
      <span class="pill ${on ? "ok" : "warn"}">${on ? "Trực tuyến" : "Ngoại tuyến"}</span>
      ${n ? `<span class="pill warn">${n} thay đổi chờ gửi</span>` : S.project ? `<span class="pill plain">Đã đồng bộ</span>` : ""}
      <div class="who"><span>${esc(S.session.user.fullName)} · ${esc(ROLE[t?.role] || "")}</span><button class="btn sm ghost" data-act="signout">Đăng xuất</button></div>
    </div></aside><main>${content}</main></div>`;
}
const head = (bub, title, lede) => `<div class="vh"><span class="bub">${bub}</span><h1>${esc(title)}</h1></div><p class="lede">${lede}</p>`;

function vHome() {
  if (!tenant()) return head("A", "Chưa có công ty", "Tài khoản của bạn chưa thuộc công ty nào. Hãy nhờ quản trị công ty mời bạn.");
  const list = S.overview;
  const rows = (list || []).map((p) => {
    const gap = p.progress.actual - p.progress.planned;
    return `<tr><td><a class="rowlink" href="#/p/${p.id}">${esc(p.name)}</a><div class="small muted">Bàn giao ${fmtD(p.endDate)}</div></td>
      <td style="min-width:130px"><div class="bar"><i style="width:${clamp(p.progress.actual) * 100}%"></i></div><span class="small muted">${pct(p.progress.actual)} thực tế, ${pct(p.progress.planned)} kế hoạch</span></td>
      <td class="n" style="color:var(--${gap < -0.03 ? "bad" : "ok"})">${gap >= 0 ? "+" : "−"}${num(Math.abs(gap) * 100, 1)}</td>
      <td class="n">${p.highAlerts ? pill("bad", p.highAlerts + " mức cao") : p.alerts ? pill("warn", p.alerts + " cảnh báo") : pill("ok", "Ổn")}</td>
      <td>${p.topRisk ? `${esc(p.topRisk.title)} <span class="code">${p.topRisk.score}/25</span>` : `<span class="muted">Chưa ghi</span>`}</td>
      <td class="n">${money(p.money.acceptedValue)}</td><td class="n">${money(p.money.unbilledValue)}</td></tr>`;
  }).join("");
  const tot = (list || []).reduce((a, p) => ({ c: a.c + p.money.contractValue, a: a.a + p.money.acceptedValue, u: a.u + p.money.unbilledValue, h: a.h + p.highAlerts }), { c: 0, a: 0, u: 0, h: 0 });
  return head("A", "Các dự án", `Toàn bộ công trình của ${esc(tenant().name)} trên một màn hình, xếp để thấy ngay dự án nào cần can thiệp.`) + `
  <div class="grid g4" style="margin-bottom:14px">
    <div class="card kpi"><span>Số dự án</span><b>${list ? list.length : "…"}</b></div>
    <div class="card kpi"><span>Cảnh báo mức cao</span><b style="color:var(--${tot.h ? "bad" : "ok"})">${tot.h}</b></div>
    <div class="card kpi"><span>Đã nghiệm thu</span><b>${money(tot.a)}</b><em>trên ${money(tot.c)} hợp đồng</em></div>
    <div class="card kpi"><span>Làm rồi chưa nghiệm thu</span><b>${money(tot.u)}</b><em>vốn đang kẹt</em></div>
  </div>
  <div class="card" style="margin-bottom:14px"><div class="tw"><table><thead><tr><th>Dự án</th><th>Tiến độ</th><th class="n">Lệch (điểm %)</th><th class="n">Cảnh báo</th><th>Rủi ro lớn nhất</th><th class="n">Đã nghiệm thu</th><th class="n">Vốn kẹt</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="7" class="muted">${list ? "Chưa có dự án nào." : "Đang tải…"}</td></tr>`}</tbody></table></div></div>
  ${isAdmin() ? `<div class="card"><h2>Tạo dự án</h2><form data-form="project" class="fields">
    ${field("Tên công trình", `<input name="name" required maxlength="200">`)}${field("Địa điểm", `<input name="location" maxlength="300">`)}
    ${field("Chủ đầu tư", `<input name="investor" maxlength="200">`)}${field("Nhà thầu", `<input name="contractor" maxlength="200">`)}
    ${field("Khởi công", `<input name="startDate" type="date" required value="${today()}">`)}${field("Hoàn thành", `<input name="endDate" type="date" required>`)}
    <button class="btn pri">Tạo dự án</button></form></div>` : ""}`;
}

/* ---- Project ---- */
const TABS = [["tong-quan", "Tổng quan"], ["khoi-luong", "Khối lượng"], ["tien-do", "Tiến độ"], ["nhat-ky", "Nhật ký"], ["ton-tai", "Tồn tại"], ["nghiem-thu", "Nghiệm thu"], ["rui-ro", "Rủi ro"], ["ban-giao", "Bàn giao"]];
function vProject() {
  const p = S.project, tab = S.route.tab, info = p.info;
  if (!info) return `<p class="muted">${navigator.onLine ? "Đang tải dự án…" : "Dự án này chưa từng được mở trên máy này nên chưa có bản lưu để xem ngoại tuyến."}</p>`;
  const fn = { "tong-quan": tOverview, "khoi-luong": tBoq, "tien-do": tTasks, "nhat-ky": tLogs, "ton-tai": tIssues, "nghiem-thu": tInsp, "rui-ro": tRisks, "ban-giao": tHandover }[tab] || tOverview;
  return `<div class="crumb"><a href="#/">Các dự án</a> / ${esc(info.name)}</div>
  <div class="vh"><span class="bub">${esc(info.name.slice(0, 1).toUpperCase())}</span><h1>${esc(info.name)}</h1></div>
  <p class="lede">${esc(info.location || "")}${info.location ? ". " : ""}Khởi công ${fmtD(info.startDate)}, bàn giao ${fmtD(info.endDate)}.</p>
  <nav class="tabs" aria-label="Các phần của dự án">${TABS.map(([k, l]) => `<a href="#/p/${p.pid}/${k}" ${k === tab ? 'aria-current="page"' : ""}>${l}</a>`).join("")}</nav>
  ${pendingCount() ? `<div class="banner"><span>Có <b>${pendingCount()}</b> thay đổi đang lưu trên máy, sẽ gửi khi có mạng. Số liệu tổng hợp bên dưới chưa tính các thay đổi này.</span></div>` : ""}
  ${fn()}`;
}
function tOverview() {
  const s = S.project.summary;
  if (!s) return `<p class="muted">Chưa có số liệu tổng hợp. Cần có mạng để tính lần đầu.</p>`;
  const gap = s.progress.actual - s.progress.planned;
  return `<div class="grid g4" style="margin-bottom:14px">
    <div class="card kpi"><span>Tiến độ thực tế</span><b>${pct(s.progress.actual)}</b><em>Kế hoạch ${pct(s.progress.planned)}</em></div>
    <div class="card kpi"><span>Lệch kế hoạch</span><b style="color:var(--${gap < -0.03 ? "bad" : "ok"})">${gap >= 0 ? "+" : "−"}${num(Math.abs(gap) * 100, 1)}</b><em>điểm phần trăm</em></div>
    <div class="card kpi"><span>Đã nghiệm thu</span><b>${money(s.money.acceptedValue)}</b><em>vốn kẹt ${money(s.money.unbilledValue)}</em></div>
    <div class="card kpi"><span>Rủi ro mức cao</span><b style="color:var(--${s.counts.highRisks ? "bad" : "ok"})">${s.counts.highRisks}</b><em>${s.counts.openIssues} tồn tại, ${s.counts.pendingInspections} nghiệm thu chờ</em></div>
  </div>
  <div class="grid g2"><div class="card"><h2>Cần xử lý</h2>
    ${s.alerts.length ? `<ul class="list">${s.alerts.map((a) => `<li><span class="sev ${a.severity === "high" ? "cao" : a.severity === "medium" ? "trung-binh" : "thap"}"></span><div class="item"><b>${esc(a.title)}</b><div class="small muted">${esc(a.detail)}</div></div></li>`).join("")}</ul>` : `<p class="muted">Không có cảnh báo.</p>`}
    <p class="note" style="margin-top:10px">Số liệu tính lúc ${new Date(S.project.summaryAt).toLocaleString("vi-VN")} theo ngưỡng cảnh báo của công ty.</p></div>
  <div class="card"><h2>Rủi ro hàng đầu</h2>${s.risks.length ? `<ul class="list">${s.risks.slice(0, 5).map((r) => `<li><div class="item"><b>${esc(r.title)}</b><div class="small muted">${esc(RISK_CAT[r.category])} · ${esc(r.ownerName || "chưa giao")}${r.dueDate ? " · hạn " + fmtD(r.dueDate) : ""}</div></div><span class="code">${r.score}/25</span></li>`).join("")}</ul>` : `<p class="muted">Sổ rủi ro còn trống. Thêm ở thẻ Rủi ro.</p>`}</div></div>`;
}
function tBoq() {
  const sum = new Map((S.project.summary?.boq || []).map((b) => [b.id, b]));
  const rows = S.project.data.boq.map((b) => {
    const s = sum.get(b.id), d = s ? s.doneQty : 0, a = s ? s.acceptedQty : 0, r = b.designQty ? d / b.designQty : 0;
    return `<tr><td><span class="code">${esc(b.code)}</span></td><td>${esc(b.name)}</td><td>${esc(b.unit)}</td><td class="n">${num(b.designQty, 1)}</td><td class="n">${num(d, 1)}</td><td style="min-width:110px"><div class="bar"><i class="${r > 1.03 ? "over" : ""}" style="width:${clamp(r) * 100}%"></i></div><span class="small muted">${pct(r)}</span></td><td class="n">${num(a, 1)}</td><td class="n">${num(b.unitPrice)}</td><td class="n">${money(a * b.unitPrice)}</td><td>${delBtn("boq", b.id)}</td></tr>`;
  }).join("");
  return `<div class="card" style="margin-bottom:14px"><div class="tw"><table><thead><tr><th>Mã</th><th>Hạng mục</th><th>ĐV</th><th class="n">Thiết kế</th><th class="n">Đã làm</th><th>Tỷ lệ</th><th class="n">Nghiệm thu</th><th class="n">Đơn giá (đ)</th><th class="n">Giá trị NT</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="10" class="muted">Chưa có hạng mục.</td></tr>`}</tbody></table></div></div>
  ${canWrite() ? `<div class="card"><h2>Thêm hạng mục</h2><form data-form="boq" class="fields">${field("Mã", `<input name="code" required maxlength="20" placeholder="BT-M">`)}${field("Tên hạng mục", `<input name="name" required>`)}${field("Đơn vị", `<input name="unit" required maxlength="20" placeholder="m³">`)}${field("Khối lượng thiết kế", `<input name="designQty" type="number" step="any" min="0" required>`)}${field("Đơn giá (đồng)", `<input name="unitPrice" type="number" step="any" min="0" required>`)}<button class="btn">Thêm</button></form></div>` : ""}`;
}
function tTasks() {
  const info = S.project.info, span = Math.max(1, dayNum(info.endDate) - dayNum(info.startDate)), pos = (d) => clamp((dayNum(d) - dayNum(info.startDate)) / span) * 100;
  const sum = new Map((S.project.summary?.tasks || []).map((t) => [t.id, t]));
  const rows = [...S.project.data.tasks].sort((a, b) => a.startDate.localeCompare(b.startDate)).map((t) => {
    const s = sum.get(t.id), a = s ? s.actual : clamp(t.manualPct / 100), pl = s ? s.planned : 0, l = pos(t.startDate), w = Math.max(1.5, pos(t.endDate) - l), b = boqOf(t.boqItemId);
    return `<div class="gr"><div><b>${esc(t.name)}</b><div class="small muted">${esc(PHASE[t.phase])} · ${fmtD(t.startDate)} đến ${fmtD(t.endDate)}${b ? ` · <span class="code">${esc(b.code)}</span>` : ""}</div>${s && s.lateDays > 0 ? `<div class="small" style="color:var(--bad)">Dự báo xong ${fmtD(s.forecastEnd)}, trễ ${s.lateDays} ngày</div>` : ""}</div>
    <div class="track" title="Kế hoạch ${pct(pl)}, thực tế ${pct(a)}"><div class="plan" style="left:${l}%;width:${w}%"><i class="${pl - a > 0.05 ? "late" : ""}" style="width:${a * 100}%"></i></div><div class="today" style="left:${pos(today())}%"></div></div>
    <div class="row" style="justify-content:flex-end;gap:6px"><b>${s ? pct(a) : "chờ"}</b>${delBtn("tasks", t.id)}</div></div>`;
  }).join("");
  return `<div class="card" style="margin-bottom:14px"><div class="gantt">${rows || `<p class="muted">Chưa có công việc.</p>`}</div><p class="note" style="margin-top:12px">Thanh viền là kế hoạch, phần tô đậm là thực tế, vạch cam là hôm nay. Công việc gắn mã khối lượng tự cập nhật theo nhật ký.</p></div>
  ${canWrite() ? `<div class="card"><h2>Thêm công việc</h2><form data-form="task" class="fields">${field("Tên công việc", `<input name="name" required>`)}${field("Giai đoạn", `<select name="phase">${opts(PHASE, "construction")}</select>`)}${field("Bắt đầu", `<input name="startDate" type="date" required value="${today()}">`)}${field("Kết thúc", `<input name="endDate" type="date" required>`)}${field("Mã khối lượng", `<select name="boqItemId">${boqOpts("")}</select>`)}${field("% thủ công (khi không gắn mã)", `<input name="manualPct" type="number" min="0" max="100" value="0">`)}<button class="btn">Thêm</button></form></div>` : ""}`;
}
function tLogs() {
  const logs = [...S.project.data.logs].sort((a, b) => b.logDate.localeCompare(a.logDate));
  const draft = S.ui.works || [];
  return `${canWrite() ? `<div class="card stack" style="margin-bottom:14px"><h2>Ghi nhật ký</h2><form data-form="log" class="stack">
    <div class="fields">${field("Ngày", `<input name="logDate" type="date" required value="${today()}">`)}${field("Thời tiết", `<input name="weather" maxlength="100">`)}${field("Số công nhân", `<input name="workers" type="number" min="0" value="0">`)}</div>
    ${field("Nội dung", `<textarea name="rawText" required maxlength="8000" placeholder="Công việc trong ngày, vướng mắc, máy móc">${esc(S.ui.logText || "")}</textarea>`)}
    <div><div class="small muted" style="font-weight:600;margin-bottom:6px">Khối lượng trong ngày</div>
      <div class="row">${draft.map((w, k) => `<span class="code">${esc(boqOf(w.boqItemId)?.code || "?")} ${num(w.qty, 2)} ${esc(boqOf(w.boqItemId)?.unit || "")}${w.location ? " · " + esc(w.location) : ""} <button type="button" data-act="work-del" data-id="${k}" aria-label="Bỏ dòng" style="border:0;background:none;cursor:pointer">×</button></span>`).join("") || `<span class="small muted">Chưa có dòng nào.</span>`}</div>
      ${S.project.data.boq.length ? `<div class="fields" style="margin-top:8px">${field("Mã", `<select id="w-boq">${boqOpts("", false)}</select>`)}${field("Khối lượng", `<input id="w-qty" type="number" step="any" min="0">`)}${field("Vị trí", `<input id="w-loc" maxlength="200">`)}<button type="button" class="btn sm" data-act="work-add">Thêm dòng</button></div>` : `<p class="small muted">Thêm hạng mục ở thẻ Khối lượng để ghi khối lượng theo mã.</p>`}</div>
    <div><button class="btn pri">Lưu nhật ký</button></div></form>
    <p class="note">Mất mạng vẫn lưu được. Nhật ký nằm trên máy và tự gửi khi có mạng.</p></div>` : ""}
  <div class="card"><h2>Các ngày đã ghi</h2><ul class="list">${logs.map((l) => `<li><div class="item"><b>${fmtD(l.logDate)}</b> <span class="small muted">${l.workers ? num(l.workers) + " công nhân" : ""}${l.weather ? " · " + esc(l.weather) : ""}</span><div>${esc(l.summary || l.rawText)}</div>
    ${(l.works || []).length ? `<div class="row" style="margin-top:6px">${l.works.map((w) => `<span class="code">${esc(boqOf(w.boqItemId)?.code || "?")} ${num(w.qty, 2)} ${esc(boqOf(w.boqItemId)?.unit || "")}${w.location ? " · " + esc(w.location) : ""}</span>`).join("")}</div>` : ""}</div>${delBtn("logs", l.id)}</li>`).join("") || `<li class="muted">Chưa có nhật ký.</li>`}</ul></div>`;
}
function tIssues() {
  const list = [...S.project.data.issues].sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.openedOn.localeCompare(a.openedOn));
  return `<div class="grid g2"><div class="card"><h2>Danh sách</h2><ul class="list">${list.map((i) => `<li><span class="sev ${i.status === "open" ? { high: "cao", medium: "trung-binh", low: "thap" }[i.severity] : ""}"></span><div class="item"><b>${esc(i.title)}</b> ${i.status === "open" ? sevPill(i.severity) : pill("ok", "Đã đóng")}<div class="small muted">${i.kind === "safety" ? "An toàn" : "Chất lượng"} · ${esc(i.location || "chưa ghi vị trí")} · ${fmtD(i.openedOn)}</div></div>
    <div class="row">${canWrite() ? `<button class="btn sm" data-act="issue-toggle" data-id="${i.id}">${i.status === "open" ? "Đóng" : "Mở lại"}</button>` : ""}${delBtn("issues", i.id)}</div></li>`).join("") || `<li class="muted">Không có tồn tại nào.</li>`}</ul></div>
  ${canWrite() ? `<div class="card"><h2>Ghi tồn tại mới</h2><form data-form="issue" class="fields"><label style="grid-column:1/-1">Mô tả<input name="title" required></label>${field("Loại", `<select name="kind"><option value="quality">Chất lượng</option><option value="safety">An toàn</option></select>`)}${field("Mức độ", `<select name="severity">${opts(SEV, "medium")}</select>`)}${field("Vị trí", `<input name="location" placeholder="Tầng, trục">`)}<button class="btn">Ghi</button></form></div>` : ""}</div>`;
}
function tInsp() {
  const approver = (S.settings?.inspections.approverRoles || []).includes(tenant().role);
  const list = [...S.project.data.inspections].sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || b.inspDate.localeCompare(a.inspDate));
  return `<div class="stack">${list.map((i) => {
    const b = boqOf(i.boqItemId), locked = i.status === "passed" && !isAdmin(), open = S.ui.insp === i.id;
    return `<div class="card"><div class="row sp"><div><b>${esc(i.title)}</b> ${pill(INSP[i.status][0], INSP[i.status][1])}${i.status === "passed" ? " " + pill("plain", "Đã khoá") : ""}<div class="small muted">${fmtD(i.inspDate)} · ${esc(i.location)} · ${num(i.qty, 2)} ${esc(b?.unit || "")} ${b ? `<span class="code">${esc(b.code)}</span>` : ""}</div></div>
      <div class="row"><button class="btn sm" data-act="insp-open" data-id="${i.id}">${open ? "Thu gọn" : "Mở"}</button>${locked ? "" : delBtn("inspections", i.id)}</div></div>
      ${open ? `<div class="stack" style="margin-top:12px"><div class="stack" style="gap:6px">${i.checklist.map((c, k) => `<label style="flex-direction:row;align-items:center;gap:8px;font-weight:400;color:var(--ink);font-size:14px"><input type="checkbox" data-chg="check" data-id="${i.id}" data-k="${k}" ${c.ok ? "checked" : ""} ${locked || !canWrite() ? "disabled" : ""} style="width:auto">${esc(c.text)}</label>`).join("")}</div>
      ${approver && !locked ? `<div class="row"><button class="btn sm" data-act="insp-set" data-id="${i.id}" data-v="passed">Kết luận đạt</button><button class="btn sm" data-act="insp-set" data-id="${i.id}" data-v="failed">Không đạt</button>${isAdmin() ? `<button class="btn sm ghost" data-act="insp-set" data-id="${i.id}" data-v="pending">Mở lại</button>` : ""}</div>` : `<p class="note">${locked ? "Nghiệm thu đã đạt bị khoá vì khối lượng thanh toán dựa vào đây. Chỉ quản trị mới mở lại được." : "Vai trò của bạn không được kết luận nghiệm thu. Người có vai trò duyệt sẽ kết luận."}</p>`}</div>` : ""}</div>`;
  }).join("") || `<div class="card muted">Chưa có yêu cầu nghiệm thu.</div>`}
  ${canWrite() ? `<div class="card"><h2>Tạo yêu cầu nghiệm thu</h2><form data-form="insp" class="fields">${field("Đối tượng nghiệm thu", `<input name="title" required>`)}${field("Mã khối lượng", `<select name="boqItemId">${boqOpts("")}</select>`)}${field("Khối lượng", `<input name="qty" type="number" step="any" min="0" required>`)}${field("Vị trí", `<input name="location">`)}${field("Ngày", `<input name="inspDate" type="date" required value="${today()}">`)}<button class="btn">Tạo</button></form></div>` : ""}</div>`;
}
function tRisks() {
  const hi = S.settings?.alerts.highRiskScore || 15;
  const list = [...S.project.data.risks].sort((a, b) => (a.status === "closed" ? 1 : 0) - (b.status === "closed" ? 1 : 0) || b.probability * b.impact - a.probability * a.impact);
  const rows = list.map((r) => {
    const sc = r.probability * r.impact, cls = r.status === "closed" ? "plain" : sc >= hi ? "bad" : sc >= 8 ? "warn" : "ok";
    return `<tr><td><b>${esc(r.title)}</b><div class="small muted">${esc(RISK_CAT[r.category])}${r.mitigation ? " · Biện pháp: " + esc(r.mitigation) : ""}</div></td><td class="n">${r.probability}</td><td class="n">${r.impact}</td><td class="n"><span class="pill plain ${cls}">${sc}</span></td><td>${esc(r.ownerName || "")}</td><td>${fmtD(r.dueDate)}</td>
    <td>${canWrite() ? `<select data-chg="risk-status" data-id="${r.id}" aria-label="Trạng thái" style="min-width:120px">${opts(RISK_ST, r.status)}</select>` : esc(RISK_ST[r.status])}</td><td>${delBtn("risks", r.id)}</td></tr>`;
  }).join("");
  return `<div class="card" style="margin-bottom:14px"><div class="tw"><table><thead><tr><th>Rủi ro</th><th class="n">Xác suất</th><th class="n">Tác động</th><th class="n">Điểm</th><th>Phụ trách</th><th>Hạn</th><th>Trạng thái</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="8" class="muted">Sổ rủi ro còn trống.</td></tr>`}</tbody></table></div>
    <p class="note" style="margin-top:10px">Điểm bằng xác suất nhân tác động, tối đa 25. Từ ${hi} điểm trở lên là mức cao và tự nổi lên ở tổng quan công ty.</p></div>
  ${canWrite() ? `<div class="card"><h2>Thêm rủi ro</h2><form data-form="risk" class="fields"><label style="grid-column:1/-1">Mô tả rủi ro<input name="title" required></label>${field("Nhóm", `<select name="category">${opts(RISK_CAT, "schedule")}</select>`)}${field("Xác suất (1 đến 5)", `<input name="probability" type="number" min="1" max="5" value="3" required>`)}${field("Tác động (1 đến 5)", `<input name="impact" type="number" min="1" max="5" value="3" required>`)}${field("Người phụ trách", `<input name="ownerName" maxlength="200">`)}${field("Hạn xử lý", `<input name="dueDate" type="date">`)}<label style="grid-column:1/-1">Biện pháp giảm thiểu<input name="mitigation" maxlength="2000"></label><button class="btn">Thêm</button></form></div>` : ""}`;
}
function tHandover() {
  const list = S.project.data.handover, done = list.filter((h) => h.done).length;
  return `<div class="grid g2"><div class="card"><h2>Hồ sơ hoàn thành (${done}/${list.length})</h2><div class="stack" style="gap:8px">${list.map((h) => `<div class="row sp"><label style="flex-direction:row;align-items:center;gap:8px;font-weight:400;color:var(--ink);font-size:14px;flex:1"><input type="checkbox" data-chg="hand" data-id="${h.id}" ${h.done ? "checked" : ""} ${canWrite() ? "" : "disabled"} style="width:auto">${esc(h.name)}</label>${delBtn("handover", h.id)}</div>`).join("") || `<p class="muted">Chưa có danh mục.</p>`}</div>
    ${canWrite() ? `<form data-form="hand" class="row" style="margin-top:12px"><input name="name" required placeholder="Thêm loại hồ sơ" style="flex:1"><button class="btn">Thêm</button></form>` : ""}</div>
  <div class="card"><h2>Điều kiện bàn giao</h2><ul class="list"><li><span>Hồ sơ đã đủ</span><b>${done}/${list.length}</b></li><li><span>Tồn tại chưa đóng</span><b>${S.project.data.issues.filter((i) => i.status === "open").length}</b></li><li><span>Nghiệm thu chưa đạt</span><b>${S.project.data.inspections.filter((i) => i.status !== "passed").length}</b></li></ul><p class="note">Danh mục hồ sơ lấy từ mẫu của công ty khi tạo dự án. Quản trị sửa mẫu ở mục Cấu hình.</p></div></div>`;
}

/* ---- Admin ---- */
function vAdmin() {
  if (!isAdmin()) return head("B", "Quản trị", "Chỉ quản trị và chủ sở hữu công ty vào được mục này.");
  const tab = S.route.tab;
  if (tab === "cau-hinh") {
    const s = S.settings;
    if (!s) return `<p class="muted">Đang tải…</p>`;
    const roles = ["engineer", "supervisor", "admin", "owner"];
    return head("C", "Cấu hình", "Chỉnh cách làm việc riêng của công ty. Mỗi ô có giới hạn của nền tảng, và mọi thay đổi đều được ghi vào nhật ký thao tác.") + `<form data-form="settings" class="stack">
      <div class="card"><h2>Ngưỡng cảnh báo</h2><div class="fields">
        ${field("Chậm tiến độ từ (điểm %, 1 đến 20)", `<input name="scheduleGapPct" type="number" min="1" max="20" step="any" required value="${s.alerts.scheduleGapPct}">`)}
        ${field("Vượt khối lượng từ (%, 0 đến 15)", `<input name="overrunPct" type="number" min="0" max="15" step="any" required value="${s.alerts.overrunPct}">`)}
        ${field("Nghiệm thu chờ quá (ngày, 1 đến 14)", `<input name="inspectionWaitDays" type="number" min="1" max="14" required value="${s.alerts.inspectionWaitDays}">`)}
        ${field("Rủi ro mức cao từ (điểm, 8 đến 20)", `<input name="highRiskScore" type="number" min="8" max="20" required value="${s.alerts.highRiskScore}">`)}</div></div>
      <div class="card"><h2>Ai được kết luận nghiệm thu</h2><div class="row">${roles.map((r) => `<label style="flex-direction:row;align-items:center;gap:6px;font-weight:400;color:var(--ink);font-size:14px"><input type="checkbox" name="role-${r}" ${s.inspections.approverRoles.includes(r) ? "checked" : ""} style="width:auto">${ROLE[r]}</label>`).join("")}</div><p class="note" style="margin-top:8px">Bỏ chọn Kỹ sư để người thi công không tự duyệt việc của mình. Người xem không bao giờ được duyệt.</p></div>
      <div class="card grid g2">${field("Mẫu hồ sơ bàn giao (mỗi dòng một loại)", `<textarea name="handoverDocs" style="min-height:200px" required>${esc(s.templates.handoverDocs.join("\n"))}</textarea>`)}${field("Mẫu danh mục kiểm tra nghiệm thu (mỗi dòng một mục)", `<textarea name="inspectionChecklist" style="min-height:200px" required>${esc(s.templates.inspectionChecklist.join("\n"))}</textarea>`)}</div>
      <div><button class="btn pri">Lưu cấu hình</button></div></form>`;
  }
  if (tab === "nhat-ky") {
    const a = S.admin.audit;
    const ACT = { create: "Tạo", update: "Sửa", upsert: "Ghi", delete: "Xoá", add: "Thêm", remove: "Gỡ" };
    return head("D", "Nhật ký thao tác", "Ai đã làm gì trong công ty, mới nhất ở trên. Không ai sửa hay xoá được nhật ký này.") + `<div class="card"><div class="tw"><table><thead><tr><th>Thời điểm</th><th>Người</th><th>Thao tác</th><th>Đối tượng</th></tr></thead><tbody>${(a || []).map((x) => `<tr><td class="small">${new Date(x.at).toLocaleString("vi-VN")}</td><td>${esc(x.userName || "")}</td><td>${esc(ACT[x.action] || x.action)}</td><td><span class="code">${esc(x.entity)}</span>${x.detail ? ` <span class="small muted">có lưu giá trị trước và sau</span>` : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">${a ? "Chưa có thao tác nào." : "Đang tải…"}</td></tr>`}</tbody></table></div></div>`;
  }
  const m = S.admin.members;
  return head("B", "Thành viên", "Mời người vào công ty và giao vai trò. Người được mời chỉ thấy dữ liệu của công ty này.") + `
  <div class="card" style="margin-bottom:14px"><div class="tw"><table><thead><tr><th>Họ tên</th><th>Email</th><th>Vai trò</th><th></th></tr></thead><tbody>${(m || []).map((u) => `<tr><td>${esc(u.fullName)}</td><td>${esc(u.email)}</td><td>${u.role === "owner" ? ROLE.owner : `<select data-chg="member-role" data-id="${u.id}" aria-label="Vai trò">${["admin", "engineer", "supervisor", "viewer"].map((r) => `<option value="${r}" ${r === u.role ? "selected" : ""}>${ROLE[r]}</option>`).join("")}</select>`}</td><td>${u.role === "owner" ? "" : `<button class="btn sm ghost" data-act="member-del" data-id="${u.id}">Gỡ</button>`}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">Đang tải…</td></tr>`}</tbody></table></div></div>
  ${S.ui.invite ? `<div class="banner"><span>Gửi đường dẫn này cho <b>${esc(S.ui.invite.email)}</b> để họ đặt mật khẩu. Đường dẫn chỉ dùng được một lần.<br><span class="code" style="white-space:normal;overflow-wrap:anywhere">${esc(S.ui.invite.link)}</span></span><button class="btn sm" data-act="copy-invite">Sao chép</button></div>` : ""}
  <div class="card"><h2>Mời thành viên</h2><form data-form="member" class="fields">${field("Họ tên", `<input name="fullName" required maxlength="200">`)}${field("Email", `<input name="email" type="email" required>`)}${field("Vai trò", `<select name="role">${["engineer", "supervisor", "viewer", "admin"].map((r) => `<option value="${r}">${ROLE[r]}</option>`).join("")}</select>`)}<button class="btn pri">Mời</button></form></div>`;
}

function render() {
  const root = $("#root"), y = scrollY, key = location.hash;
  if (!S.session) root.innerHTML = vAuth();
  else root.innerHTML = shell(S.route.view === "project" ? vProject() : S.route.view === "admin" ? vAdmin() : vHome());
  if (render.key === key) scrollTo(0, y);
  else scrollTo(0, 0);
  render.key = key;
}

/* ============ Events ============ */
const formData = (f) => Object.fromEntries(new FormData(f));
async function guarded(fn) {
  try {
    await fn();
  } catch (e) {
    toast(errText(e));
  }
  render();
}
document.addEventListener("input", (e) => {
  if (e.target.name === "rawText") S.ui.logText = e.target.value;
});
document.addEventListener("submit", (e) => {
  const f = e.target, k = f.dataset.form;
  if (!k) return;
  e.preventDefault();
  const v = formData(f);
  if (k === "login" || k === "register" || k === "accept")
    return guarded(async () => {
      signedIn(await api("POST", k === "login" ? "/auth/login" : k === "register" ? "/auth/register" : "/auth/accept-invite", v));
      location.hash = "#/";
      await route();
    });
  if (k === "project")
    return guarded(async () => {
      if (v.endDate < v.startDate) return toast("Ngày hoàn thành phải sau ngày khởi công.");
      const p = await api("POST", `/t/${S.slug}/projects`, v);
      location.hash = "#/p/" + p.id;
    });
  if (k === "member")
    return guarded(async () => {
      const r = await api("POST", `/t/${S.slug}/members`, v);
      S.ui.invite = r.inviteToken ? { email: v.email, link: `${location.origin}/#/invite/${r.inviteToken}` } : null;
      if (!r.inviteToken) toast("Đã thêm. Người này dùng tài khoản sẵn có để đăng nhập.");
      await loadAdmin("thanh-vien");
    });
  if (k === "settings")
    return guarded(async () => {
      const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
      S.settings = await api("PUT", `/t/${S.slug}/settings`, {
        alerts: { scheduleGapPct: +v.scheduleGapPct, overrunPct: +v.overrunPct, inspectionWaitDays: +v.inspectionWaitDays, highRiskScore: +v.highRiskScore },
        inspections: { approverRoles: ["engineer", "supervisor", "admin", "owner"].filter((r) => v["role-" + r]) },
        templates: { handoverDocs: lines(v.handoverDocs), inspectionChecklist: lines(v.inspectionChecklist) },
      });
      toast("Đã lưu cấu hình.");
    });
  // Project records: local first.
  if (k === "boq") {
    const code = v.code.trim().toUpperCase();
    if (S.project.data.boq.some((b) => b.code === code)) return toast("Mã này đã có.");
    saveRec("boq", { code, name: v.name, unit: v.unit, designQty: +v.designQty, unitPrice: +v.unitPrice });
  }
  if (k === "task") {
    if (v.endDate < v.startDate) return toast("Ngày kết thúc phải sau ngày bắt đầu.");
    saveRec("tasks", { name: v.name, phase: v.phase, startDate: v.startDate, endDate: v.endDate, boqItemId: v.boqItemId || null, manualPct: +v.manualPct || 0 });
  }
  if (k === "log") {
    saveRec("logs", { logDate: v.logDate, rawText: v.rawText.trim(), summary: "", weather: v.weather, workers: +v.workers || 0, equipment: "", aiStatus: "skipped", works: S.ui.works || [] });
    S.ui.works = [];
    S.ui.logText = "";
  }
  if (k === "issue") saveRec("issues", { kind: v.kind, title: v.title, location: v.location, severity: v.severity, status: "open", source: "manual", openedOn: today(), note: "" });
  if (k === "insp") saveRec("inspections", { title: v.title, boqItemId: v.boqItemId || null, qty: +v.qty, location: v.location, inspDate: v.inspDate, status: "pending", checklist: (S.settings?.templates.inspectionChecklist || []).map((text) => ({ text, ok: false })), minutes: "" });
  if (k === "risk") saveRec("risks", { category: v.category, title: v.title, probability: +v.probability, impact: +v.impact, mitigation: v.mitigation, ownerName: v.ownerName, status: "open", dueDate: v.dueDate || null });
  if (k === "hand") saveRec("handover", { name: v.name, done: false });
});
document.addEventListener("change", (e) => {
  const t = e.target, c = t.dataset.chg, id = t.dataset.id;
  if (!c) return;
  if (c === "tenant") {
    setTenant(t.value);
    location.hash = "#/";
    return route();
  }
  if (c === "member-role") return guarded(async () => { await api("PATCH", `/t/${S.slug}/members/${id}`, { role: t.value }); await loadAdmin("thanh-vien"); });
  if (c === "check") { const i = structuredClone(rec("inspections", id)); i.checklist[+t.dataset.k].ok = t.checked; return saveRec("inspections", i); }
  if (c === "hand") return saveRec("handover", { ...rec("handover", id), done: t.checked });
  if (c === "risk-status") return saveRec("risks", { ...rec("risks", id), status: t.value });
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const act = b.dataset.act, id = b.dataset.id;
  if (act === "toggle-register") { S.ui.register = !S.ui.register; return render(); }
  if (act === "signout") {
    if (pendingCount() && !S.ui.confirmOut) { S.ui.confirmOut = true; return toast("Còn thay đổi chưa gửi sẽ bị xoá khi đăng xuất. Bấm Đăng xuất lần nữa để tiếp tục."); }
    S.ui.confirmOut = false;
    return signOut();
  }
  if (act === "del") return removeRec(b.dataset.kind, id);
  if (act === "work-add") {
    const qty = +$("#w-qty").value;
    if (!(qty > 0)) return toast("Nhập khối lượng lớn hơn 0.");
    (S.ui.works ||= []).push({ boqItemId: $("#w-boq").value, qty, location: $("#w-loc").value.trim(), source: "manual" });
    return render();
  }
  if (act === "work-del") { S.ui.works.splice(+id, 1); return render(); }
  if (act === "issue-toggle") { const i = rec("issues", id); return saveRec("issues", { ...i, status: i.status === "open" ? "closed" : "open" }); }
  if (act === "insp-open") { S.ui.insp = S.ui.insp === id ? null : id; return render(); }
  if (act === "insp-set") return saveRec("inspections", { ...rec("inspections", id), status: b.dataset.v });
  if (act === "member-del") return guarded(async () => { await api("DELETE", `/t/${S.slug}/members/${id}`); await loadAdmin("thanh-vien"); });
  if (act === "copy-invite") return navigator.clipboard.writeText(S.ui.invite.link).then(() => toast("Đã sao chép."), () => toast("Không sao chép được. Hãy bôi đen và sao chép thủ công."));
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
boot();
