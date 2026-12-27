import { z } from "zod";
import type { Tx } from "./db.js";
import { DEFAULT_HANDOVER } from "./resources.js";

export const DEFAULT_CHECKLIST = [
  "Thi công đúng bản vẽ thiết kế được duyệt",
  "Vật liệu có chứng chỉ, kết quả thí nghiệm đạt",
  "Kích thước hình học trong dung sai cho phép",
  "Vệ sinh, an toàn khu vực thi công đạt",
  "Đã khắc phục các tồn tại của lần kiểm tra trước",
];

const line = z.string().trim().min(1).max(300);

/**
 * What a company may tune for itself. The bounds are the platform's floor:
 * a company can make its alerts stricter or looser, but cannot switch them
 * off, and cannot let a read-only role approve an inspection.
 */
export const settingsSchema = z.object({
  alerts: z
    .object({
      /** Points of schedule slip (planned minus actual, in %) that raise an alert. */
      scheduleGapPct: z.number().min(1).max(20).default(5),
      /** Quantity recorded beyond design (in %) that raises an alert. */
      overrunPct: z.number().min(0).max(15).default(3),
      /** Days an inspection may wait before it raises an alert. */
      inspectionWaitDays: z.number().int().min(1).max(14).default(2),
      /** Risk score (probability × impact) from which a risk counts as high. */
      highRiskScore: z.number().int().min(8).max(20).default(15),
    })
    .prefault({}),
  inspections: z
    .object({
      /** Roles allowed to conclude an inspection as passed or failed. */
      approverRoles: z.array(z.enum(["engineer", "supervisor", "admin", "owner"])).min(1).default(["supervisor", "admin", "owner"]),
    })
    .prefault({}),
  templates: z
    .object({
      handoverDocs: z.array(line).min(1).max(40).default(DEFAULT_HANDOVER),
      inspectionChecklist: z.array(line).min(1).max(30).default(DEFAULT_CHECKLIST),
    })
    .prefault({}),
});
export type Settings = z.infer<typeof settingsSchema>;

export const defaultSettings = (): Settings => settingsSchema.parse({});

/** The company's settings, with defaults filling anything it has not set. Runs in a tenant transaction. */
export async function loadSettings(tx: Tx): Promise<Settings> {
  const r = await tx.query<{ settings: unknown }>("select settings from tenant_settings");
  const parsed = settingsSchema.safeParse(r.rows[0]?.settings ?? {});
  return parsed.success ? parsed.data : defaultSettings();
}
