import type { Tx } from "./db.js";
import type { Settings } from "./settings.js";

const DAY = 86_400_000;
const dayNum = (iso: string) => Math.round(Date.parse(iso + "T00:00:00Z") / DAY);
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const clamp = (x: number) => Math.max(0, Math.min(1, x));

export type Alert = { severity: "high" | "medium" | "low"; kind: string; title: string; detail: string };

/**
 * Progress, forecast, money and alerts for one project, derived from site
 * logs and inspections. Runs inside a tenant transaction.
 */
export async function projectSummary(tx: Tx, projectId: string, today: string, cfg: Settings["alerts"]) {
  const boq = (
    await tx.query<{ id: string; code: string; name: string; unit: string; design: number; price: number; done: number; accepted: number }>(
      `select b.id, b.code, b.name, b.unit, b.design_qty as design, b.unit_price as price,
              coalesce((select sum(w.qty) from log_works w join site_logs l on l.id = w.log_id
                        where w.boq_item_id = b.id and l.deleted_at is null), 0) as done,
              coalesce((select sum(i.qty) from inspections i
                        where i.boq_item_id = b.id and i.status = 'passed' and i.deleted_at is null), 0) as accepted
       from boq_items b where b.project_id = $1 and b.deleted_at is null order by b.code`,
      [projectId],
    )
  ).rows;
  const byId = new Map(boq.map((b) => [b.id, b]));
  const tasks = (
    await tx.query<{ id: string; name: string; start: string; end: string; boq: string | null; pct: number }>(
      `select id, name, start_date as start, end_date as "end", boq_item_id as boq, manual_pct as pct
       from tasks where project_id = $1 and deleted_at is null order by start_date`,
      [projectId],
    )
  ).rows;

  const alerts: Alert[] = [];
  let weight = 0;
  let actual = 0;
  let planned = 0;
  const taskRows = tasks.map((t) => {
    const b = t.boq ? byId.get(t.boq) : undefined;
    const span = Math.max(1, dayNum(t.end) - dayNum(t.start));
    const elapsed = dayNum(today) - dayNum(t.start);
    const plan = clamp(elapsed / span);
    const act = b && b.design > 0 ? clamp(b.done / b.design) : clamp(t.pct / 100);
    const w = b ? b.design * b.price : 0;
    weight += w;
    actual += w * act;
    planned += w * plan;
    let forecastEnd: string | null = null;
    let lateDays = 0;
    if (b && b.done > 0 && b.done < b.design) {
      const rate = b.done / Math.max(1, elapsed);
      forecastEnd = addDays(today, Math.ceil((b.design - b.done) / rate));
      lateDays = Math.max(0, dayNum(forecastEnd) - dayNum(t.end));
    }
    if (plan - act > cfg.scheduleGapPct / 100 && elapsed > 0) {
      alerts.push({
        severity: plan - act > (cfg.scheduleGapPct * 3) / 100 ? "high" : "medium",
        kind: "schedule",
        title: `${t.name} chậm ${Math.round((plan - act) * 100)} điểm phần trăm so với kế hoạch`,
        detail: lateDays > 0 ? `Theo năng suất thực tế, dự kiến xong ${forecastEnd}, trễ ${lateDays} ngày.` : "Cần cập nhật khối lượng hoặc bổ sung nguồn lực.",
      });
    }
    return { id: t.id, name: t.name, planned: plan, actual: act, forecastEnd, lateDays };
  });

  let contractValue = 0;
  let doneValue = 0;
  let acceptedValue = 0;
  for (const b of boq) {
    contractValue += b.design * b.price;
    doneValue += Math.min(b.done, b.design) * b.price;
    acceptedValue += b.accepted * b.price;
    if (b.design > 0 && b.done > b.design * (1 + cfg.overrunPct / 100)) {
      alerts.push({
        severity: "medium",
        kind: "overrun",
        title: `${b.name} vượt khối lượng thiết kế ${((b.done / b.design - 1) * 100).toFixed(1)}%`,
        detail: `Đã ghi ${b.done} ${b.unit}, thiết kế ${b.design} ${b.unit}.`,
      });
    }
  }

  const openIssues = (
    await tx.query<{ title: string; severity: string; kind: string; location: string }>(
      "select title, severity, kind, location from issues where project_id = $1 and status = 'open' and deleted_at is null",
      [projectId],
    )
  ).rows;
  for (const i of openIssues) {
    if (i.severity === "high") alerts.push({ severity: "high", kind: i.kind, title: i.title, detail: i.location });
  }
  const waiting = (
    await tx.query<{ title: string; insp_date: string }>(
      "select title, insp_date from inspections where project_id = $1 and status = 'pending' and deleted_at is null",
      [projectId],
    )
  ).rows;
  for (const i of waiting) {
    const days = dayNum(today) - dayNum(i.insp_date);
    if (days >= cfg.inspectionWaitDays) alerts.push({ severity: "medium", kind: "inspection", title: `${i.title} đã chờ ${days} ngày`, detail: "Công việc sau bị giữ lại cho đến khi nghiệm thu." });
  }
  const risks = (
    await tx.query<{ id: string; title: string; category: string; probability: number; impact: number; status: string; dueDate: string | null; ownerName: string }>(
      `select id, title, category, probability, impact, status, due_date as "dueDate", owner_name as "ownerName"
       from risks where project_id = $1 and status <> 'closed' and deleted_at is null order by probability * impact desc, title`,
      [projectId],
    )
  ).rows.map((r) => ({ ...r, score: r.probability * r.impact }));
  for (const r of risks) {
    if (r.score >= cfg.highRiskScore) {
      const overdue = r.dueDate !== null && r.dueDate < today;
      alerts.push({ severity: "high", kind: "risk", title: `Rủi ro mức cao: ${r.title}`, detail: overdue ? `Điểm ${r.score}, biện pháp đã quá hạn ${r.dueDate}.` : `Điểm ${r.score} trên 25.` });
    }
  }
  const crews = (
    await tx.query<{ crewId: string; name: string; kind: string; manDays: number; cost: number }>(
      `select c.id as "crewId", c.name, c.kind, coalesce(sum(e.man_days), 0) as "manDays", coalesce(sum(e.man_days * e.day_rate), 0) as cost
       from crews c join labor_entries e on e.crew_id = c.id and e.deleted_at is null
       where c.project_id = $1 group by c.id, c.name, c.kind order by cost desc, c.name`,
      [projectId],
    )
  ).rows;
  const laborByBoq = new Map(
    (
      await tx.query<{ boq: string; manDays: number; cost: number }>(
        `select boq_item_id as boq, sum(man_days) as "manDays", sum(man_days * day_rate) as cost
         from labor_entries where project_id = $1 and boq_item_id is not null and deleted_at is null group by boq_item_id`,
        [projectId],
      )
    ).rows.map((r) => [r.boq, r]),
  );
  const laborManDays = crews.reduce((n, c) => n + c.manDays, 0);
  const laborCost = crews.reduce((n, c) => n + c.cost, 0);

  const rank = { high: 0, medium: 1, low: 2 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);

  return {
    today,
    progress: { actual: weight ? actual / weight : 0, planned: weight ? planned / weight : 0 },
    money: { contractValue, doneValue, acceptedValue, unbilledValue: Math.max(0, doneValue - acceptedValue) },
    counts: { openIssues: openIssues.length, pendingInspections: waiting.length, openRisks: risks.length, highRisks: risks.filter((r) => r.score >= cfg.highRiskScore).length },
    risks: risks.slice(0, 10),
    labor: { manDays: laborManDays, cost: laborCost, crews },
    boq: boq.map((b) => {
      const l = laborByBoq.get(b.id);
      return {
        id: b.id, code: b.code, name: b.name, unit: b.unit, designQty: b.design, doneQty: b.done, acceptedQty: b.accepted,
        laborManDays: l?.manDays ?? 0,
        laborCost: l?.cost ?? 0,
        // Output per man-day and labour cost per unit, only when both sides were recorded.
        qtyPerManDay: l && l.manDays > 0 && b.done > 0 ? b.done / l.manDays : null,
        laborCostPerUnit: l && b.done > 0 ? l.cost / b.done : null,
      };
    }),
    tasks: taskRows,
    alerts,
  };
}
