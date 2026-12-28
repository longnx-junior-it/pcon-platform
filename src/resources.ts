import { z } from "zod";

const text = (max = 500) => z.string().trim().max(max);
const date = z.iso.date();
const qty = z.number().finite().min(0);

/**
 * A project-scoped table exposed as a REST resource. `fields` maps the API
 * name to its column and validator; every field is required on write because
 * clients send whole records (PUT is an upsert, which is what offline sync needs).
 */
export type Resource = {
  table: string;
  fields: Record<string, { col: string; schema: z.ZodType; json?: boolean }>;
};

const f = (col: string, schema: z.ZodType, json = false) => ({ col, schema, json });

export const RESOURCES: Record<string, Resource> = {
  boq: {
    table: "boq_items",
    fields: {
      code: f("code", z.string().trim().min(1).max(20)),
      name: f("name", text().min(1)),
      unit: f("unit", text(20).min(1)),
      designQty: f("design_qty", qty),
      unitPrice: f("unit_price", qty),
    },
  },
  tasks: {
    table: "tasks",
    fields: {
      name: f("name", text().min(1)),
      phase: f("phase", z.enum(["design", "construction", "finishing", "handover"])),
      startDate: f("start_date", date),
      endDate: f("end_date", date),
      boqItemId: f("boq_item_id", z.uuid().nullable()),
      manualPct: f("manual_pct", z.number().min(0).max(100)),
    },
  },
  logs: {
    table: "site_logs",
    fields: {
      logDate: f("log_date", date),
      rawText: f("raw_text", text(8000).min(1)),
      summary: f("summary", text(2000)),
      weather: f("weather", text(100)),
      workers: f("workers", z.number().int().min(0)),
      equipment: f("equipment", text(500)),
      aiStatus: f("ai_status", z.enum(["pending", "done", "skipped"])),
    },
  },
  inspections: {
    table: "inspections",
    fields: {
      title: f("title", text().min(1)),
      boqItemId: f("boq_item_id", z.uuid().nullable()),
      qty: f("qty", qty),
      location: f("location", text()),
      inspDate: f("insp_date", date),
      status: f("status", z.enum(["pending", "passed", "failed"])),
      checklist: f("checklist", z.array(z.object({ text: text(300), ok: z.boolean() })).max(50), true),
      minutes: f("minutes", text(20000)),
    },
  },
  issues: {
    table: "issues",
    fields: {
      kind: f("kind", z.enum(["quality", "safety"])),
      title: f("title", text().min(1)),
      location: f("location", text()),
      severity: f("severity", z.enum(["high", "medium", "low"])),
      status: f("status", z.enum(["open", "closed"])),
      source: f("source", z.enum(["manual", "ai_log", "ai_photo"])),
      openedOn: f("opened_on", date),
      note: f("note", text(2000)),
    },
  },
  rfis: {
    table: "rfis",
    fields: {
      title: f("title", text().min(1)),
      question: f("question", text(4000).min(1)),
      answer: f("answer", text(4000)),
      status: f("status", z.enum(["open", "answered"])),
      openedOn: f("opened_on", date),
    },
  },
  risks: {
    table: "risks",
    fields: {
      category: f("category", z.enum(["schedule", "cost", "quality", "safety", "legal", "other"])),
      title: f("title", text().min(1)),
      probability: f("probability", z.number().int().min(1).max(5)),
      impact: f("impact", z.number().int().min(1).max(5)),
      mitigation: f("mitigation", text(2000)),
      ownerName: f("owner_name", text(200)),
      status: f("status", z.enum(["open", "mitigating", "closed"])),
      dueDate: f("due_date", date.nullable()),
    },
  },
  crews: {
    table: "crews",
    fields: {
      name: f("name", text(200).min(1)),
      kind: f("kind", z.enum(["own", "subcontractor"])),
      company: f("company", text(200)),
      trade: f("trade", text(100)),
      dayRate: f("day_rate", qty),
    },
  },
  // One row per crew per day per work item. `dayRate` is copied onto the row so
  // that changing a crew's rate later does not rewrite past labour cost.
  labor: {
    table: "labor_entries",
    fields: {
      workDate: f("work_date", date),
      crewId: f("crew_id", z.uuid()),
      boqItemId: f("boq_item_id", z.uuid().nullable()),
      headcount: f("headcount", z.number().int().min(0).max(100000)),
      manDays: f("man_days", qty.max(100000)),
      dayRate: f("day_rate", qty),
      note: f("note", text(1000)),
    },
  },
  handover: {
    table: "handover_docs",
    fields: {
      name: f("name", text().min(1)),
      done: f("done", z.boolean()),
    },
  },
};

/** Quantities recorded in one site log. Sent and returned inside the log as `works`. */
export const workSchema = z.object({
  boqItemId: z.uuid().nullable(),
  qty: z.number().finite().positive(),
  location: text(),
  source: z.enum(["manual", "ai"]),
});
export type Work = z.infer<typeof workSchema>;

export function bodySchema(r: Resource) {
  return z.object(Object.fromEntries(Object.entries(r.fields).map(([k, v]) => [k, v.schema])));
}

export function selectList(r: Resource): string {
  return ["id", ...Object.entries(r.fields).map(([k, v]) => `${v.col} as "${k}"`), 'updated_at as "updatedAt"', 'deleted_at as "deletedAt"'].join(", ");
}

export const DEFAULT_HANDOVER = [
  "Bản vẽ hoàn công đã ký xác nhận",
  "Nhật ký thi công đầy đủ các ngày",
  "Biên bản nghiệm thu công việc, giai đoạn",
  "Kết quả thí nghiệm vật liệu, cấu kiện",
  "Chứng chỉ xuất xưởng, chất lượng vật tư (CO, CQ)",
  "Nghiệm thu phòng cháy chữa cháy",
  "Quy trình vận hành và bảo trì công trình",
  "Danh mục thiết bị và phiếu bảo hành",
  "Biên bản nghiệm thu hoàn thành công trình",
];
