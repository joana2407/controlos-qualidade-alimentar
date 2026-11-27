import { z } from "zod";
import { qualityModuleValues, resultValues } from "../drizzle/schema";
import { weeklyChecklistEntryFields, weeklyChecklistItemsForFactory } from "../shared/weekly-checklist";

// Weekly descriptions from Excel can exceed the SQL title length. Accept those
// legacy requests only for a known catalogue point, then normalize before any
// mutation or database write. All other controls retain their 180-character limit.
export const createControlEntryInput = z.object({
  module: z.enum(qualityModuleValues),
  title: z.string().min(2).max(3000),
  area: z.string().min(2).max(120),
  factoryId: z.number().int().optional(),
  result: z.enum(resultValues).optional(),
  notes: z.string().max(3000).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  performedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  retroactiveReason: z.enum(["verified_not_registered", "technical_unavailability", "other"]).optional(),
  retroactiveJustification: z.string().trim().max(1500).optional(),
  plannedTaskId: z.number().int().optional(),
  createNonconformity: z.boolean().default(false),
  severity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
}).superRefine((input, context) => {
  const knownWeeklyPoint = input.module === "weekly_checklist" &&
    weeklyChecklistItemsForFactory(input.factoryId ?? 0).some(item => item.id === input.payload.weeklyChecklistItemId);
  if (input.title.length > 180 && !knownWeeklyPoint) {
    context.addIssue({ code: "custom", path: ["title"], message: "O título do registo não pode ultrapassar 180 caracteres." });
  }
}).transform(input => {
  if (input.module !== "weekly_checklist") return input;
  const item = weeklyChecklistItemsForFactory(input.factoryId ?? 0).find(item => item.id === input.payload.weeklyChecklistItemId);
  if (!item) return input; // The mutation validates factory/area/coverage as before.
  const fields = weeklyChecklistEntryFields(item);
  return {
    ...input,
    title: fields.title,
    payload: { ...input.payload, weeklyChecklistLabel: fields.weeklyChecklistLabel },
  };
});
