import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  areas,
  bphfInspectionEmployees,
  bphfEmployeeMerges,
  factories,
  checklistAreas,
  checklistItems,
  checklistItemAreas,
  checklistItemFactories,
  controlPlans,
  controlEntries,
  controlTasks,
  dailyIncidenceSummaries,
  dailyReportArchives,
  dailyReportArchiveViews,
  correctiveActions,
  dispatchOrders,
  evidences,
  fragileAreas,
  fragileItems,
  incidenceAiGuidance,
  incidenceThemes,
  incidenceThemeMerges,
  nonconformities,
  qualityPanelAccess,
  qualityPinProfiles,
  qualityPinSessions,
  qualityModuleValues,
  resultValues,
} from "../../drizzle/schema";
import { getDb } from "../db";
import {
  createManualDailyReportArchive,
  createRetroactiveDailyReportRevision,
} from "../daily-report-archive";
import { ensureDailyReportArchiveBackup } from "../daily-report-backup";
import {
  businessDayAfter,
  calculateConformityRate,
  calculateDispatchConformity,
  calculateSensoryScore,
  fragileInspectionDelayDays,
  fragileInspectionDueDate,
  type FragilePeriodicity,
  isBusinessDay,
  isFragileInspectionPending,
  nextBusinessDay,
  shouldCreateCriticalMetalAlert,
} from "../quality.logic";
import {
  calculatePlanCompliance,
  countOpenNonconformities,
  scopeToFactory,
} from "../factory.scope.logic";
import { storageGetSignedUrl, storagePut } from "../storage";
import { invokeLLM } from "../_core/llm";
import {
  createSessionToken,
  hashPin,
  hashSessionToken,
  QUALITY_OPERATOR_COOKIE,
  QUALITY_SESSION_HOURS,
  QUALITY_TEAM_DEFAULTS,
  validatePin,
  verifyPin,
} from "../team-access";
import { getSessionCookieOptions } from "../_core/cookies";
import {
  protectedProcedure,
  publicProcedure,
  qualityManagerProcedure,
  qualityOperatorProcedure,
  qualitySessionProcedure,
  router,
} from "../_core/trpc";
import { getDispatchProfile } from "../../shared/dispatch-control";
import { QUALITY_EXTERNAL_PANEL_KEYS, QUALITY_PANEL_KEYS, isQualityExternalPanelKey, isQualityPanelKey, type QualityExternalPanelKey, type QualityPanelKey } from "../../shared/quality-panel-access";
import { lisbonCalendarDateToUtc, lisbonDateInputValue, lisbonDayBoundsUtc } from "../../shared/lisbon-time";
import { weeklyChecklistAreaCounts, weeklyChecklistItemsForFactory } from "../../shared/weekly-checklist";
import { createControlEntryInput } from "../control-entry.input";
import { fragileInspectionCycleAt } from "../../shared/fragile-cycle";
import { normalizeCatalogEntry } from "../control-catalog.entry-validation";
import { getControlCatalog, loadControlCatalogs } from "../control-catalog.service";
import { catalogueForTask, catalogAreasForFactory, catalogPointsForFactory, CONFIGURABLE_CONTROL_MODULES, type CatalogPoint, type ControlCatalog, type ConfigurableControlModule } from "../../shared/control-catalog";
import { weeklyChecklistEntryFields } from "../../shared/weekly-checklist";
import { fragileRoutineEntryDueDate, isFragileRoutineEntry } from "../../shared/fragile-routine";
import {
  authorizeFragileRoutineEntry,
  inferredFragileRoutineAnchor,
  fragileRoutineCoverage,
  fragileRoutineSettings,
  publishFragileRoutineBatch,
  updateFragileRoutine,
} from "../fragile-routine.service";

async function freezeTaskCatalogs(db: any, module: ControlCatalog["module"]) {
  const tasks = await db.select().from(controlTasks).where(eq(controlTasks.module, module));
  const ids = tasks.filter((task: any) => task.module === module && task.area === "Plano do Dia" && task.status !== "cancelled" && !task.catalogSnapshot).map((task: any) => task.id);
  if (!ids.length) return;
  const catalog = await getControlCatalog(db, module);
  await db.update(controlTasks).set({ catalogSnapshot: catalog }).where(inArray(controlTasks.id, ids));
}

const qualityModuleSchema = z.enum(qualityModuleValues);
const resultSchema = z.enum(resultValues);
type FragileState = "Íntegro" | "Danificado" | "Em falta";
const fragileStateFromResult = (
  result: string | null | undefined,
  fallback: FragileState | null = null
): FragileState | null => {
  if (result === "C") return "Íntegro";
  if (result === "NC") return "Danificado";
  return fallback;
};
const qualityProfileRoleSchema = z.enum(["technician", "manager", "viewer"]);
const qualityPanelKeySchema = z.enum(QUALITY_PANEL_KEYS as [QualityPanelKey, ...QualityPanelKey[]]);
const qualityExternalPanelKeySchema = z.enum(QUALITY_EXTERNAL_PANEL_KEYS as [QualityExternalPanelKey, ...QualityExternalPanelKey[]]);
const qualityProfileRoleDetails = {
  technician: { title: "Tec. Qualidade", label: "Técnica/Técnico de Qualidade" },
  manager: { title: "Resp. Qualidade", label: "Responsável de Qualidade" },
  viewer: { title: "Consulta", label: "Consulta" },
} as const;
const retroactiveReasonSchema = z.enum([
  "verified_not_registered",
  "technical_unavailability",
  "other",
]);
const retroactiveReasonLabels: Record<
  z.infer<typeof retroactiveReasonSchema>,
  string
> = {
  verified_not_registered:
    "Controlo verificado no dia agendado, mas não registado",
  technical_unavailability:
    "Adiado por falta de disponibilidade técnica para verificação no dia em que estava agendado",
  other: "Outra opção",
};
const dateInput = z.coerce.date();
const incidenceTreatmentStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
]);
const fragileRiskLevelSchema = z.enum(["1", "2", "3"]);
const fragileTreatmentReviewSchema = z.object({
  periodicity: z.enum(["D", "S", "Q", "M"]),
  riskLevel: fragileRiskLevelSchema,
  rationale: z.string().trim().max(1200).optional(),
});
const incidenceAiContextSchema = z.object({
  incidenceId: z.number().int().positive().optional(),
  title: z.string().max(180),
  module: z.string().max(80),
  occurredOn: z.string().max(40),
  factory: z.string().max(160).optional(),
  area: z.string().max(160).optional(),
  description: z.string().max(4000).optional(),
  result: z.string().max(40).optional(),
  treatmentStatus: z.string().max(40).optional(),
  generatedNonconformity: z.boolean().optional(),
  occurrenceNumber: z.string().max(80).optional(),
  collaboratorName: z.string().max(160).optional(),
  pointKey: z.string().max(300).optional(),
  relationship: z
    .object({
      kind: z.enum(["related", "isolated"]),
      label: z.string().max(120).optional(),
      classifiedByName: z.string().max(160).optional(),
    })
    .optional(),
  totalNonconformingReportsAtPoint: z.number().int().min(1).max(200).optional(),
  fragileRecurrenceHistory: z.array(z.object({
    operationalDate: z.string().max(40),
    state: z.string().max(40),
    containmentAction: z.string().max(3000).optional(),
    notes: z.string().max(3000).optional(),
    registeredByName: z.string().max(160).optional(),
  })).max(50).optional(),
  details: z.array(z.object({ label: z.string().max(160), value: z.string().max(1200) })).max(30).optional(),
  treatmentHistory: z.array(z.object({
    revision: z.number().int(),
    status: z.string().max(40),
    correction: z.string().max(1200).optional(),
    responsible: z.string().max(160).optional(),
    recordedAt: z.string().max(80),
  })).max(20).optional(),
});
const incidenceAiResponseSchema = {
  type: "object",
  properties: {
    answer: { type: "string", description: "Resposta técnica em português europeu." },
    suggestions: { type: "array", items: { type: "string" }, maxItems: 5 },
    risks: { type: "array", items: { type: "string" }, maxItems: 5 },
    questions: { type: "array", items: { type: "string" }, maxItems: 4 },
  },
  required: ["answer", "suggestions", "risks", "questions"],
  additionalProperties: false,
} as const;
const qualityManagerAiResponseSchema = {
  type: "object",
  properties: {
    answer: {
      type: "string",
      description: "Orientação curta, prática e priorizada em português europeu.",
    },
    nextSteps: { type: "array", items: { type: "string" }, maxItems: 5 },
    cautions: { type: "array", items: { type: "string" }, maxItems: 4 },
    questions: { type: "array", items: { type: "string" }, maxItems: 4 },
  },
  required: ["answer", "nextSteps", "cautions", "questions"],
  additionalProperties: false,
} as const;
const llmContentToText = (content: unknown) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(part => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
};
const parseLlmJsonObject = (content: unknown): Record<string, unknown> => {
  const text = llmContentToText(content).trim();
  if (!text) throw new Error("empty response");
  const candidates = [text];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1]?.trim();
  if (fenced) candidates.push(fenced);
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {
      // Try the next harmless extraction form before reporting an invalid reply.
    }
  }
  throw new Error("invalid JSON response");
};
const textField = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : "";
const stringList = (value: unknown, max: number) =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map(item => item.trim())
        .slice(0, max)
    : [];
const qualityModuleLabels: Record<string, string> = {
  bphf: "BPHF",
  metal_detectors: "Detetores de metais",
  sensory: "Controlo sensorial",
  shelf_life: "Shelf-life",
  monthly_checklist: "Controlo Mensal",
  weekly_checklist: "Controlo Semanal",
  suggestion_boxes: "Caixas de sugestões",
  fragile_items: "Quebráveis",
  dispatch_control: "Controlo à expedição",
  internal_analysis: "Análises internas",
  temperature_controls: "Controlos de temperatura",
  food_defense: "Food Defense",
  not_applicable: "Não aplicável",
};
const ensureJoanaQualityManager = (ctx: { operatorProfile?: { role: string; name: string } | null }) => {
  if (
    ctx.operatorProfile?.role !== "manager" ||
    ctx.operatorProfile.name.trim().toLocaleLowerCase("pt-PT") !== "joana pina"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "As orientações do agente só podem ser ensinadas pela Responsável de Qualidade Joana Pina.",
    });
  }
};
const TEMPERATURE_EQUIPMENT_IDS_BY_FACTORY: Record<number, string[]> = {
  1: ["f1-freezer-1", "f1-freezer-2"],
  2: ["f2-cold-room", "f2-dispatch-freezer"],
};
const LEGACY_TEMPERATURE_EQUIPMENT_IDS_BY_FACTORY: Record<number, string[]> = {
  1: ["f1-freezer-1", "f1-freezer-2"],
  2: ["f2-cold-room"],
};
const normaliseIncidenceIsoDate = (value: unknown) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const iso = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const portuguese = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return portuguese
    ? `${portuguese[3]}-${portuguese[2].padStart(2, "0")}-${portuguese[1].padStart(2, "0")}`
    : trimmed;
};
const incidenceIsoDateSchema = z.preprocess(
  normaliseIncidenceIsoDate,
  z.string().date().optional()
);
const incidenceTreatmentSchema = z.object({
  status: incidenceTreatmentStatusSchema,
  correction: z.string().max(3000).optional(),
  responsible: z.string().max(160).optional(),
  dueDate: incidenceIsoDateSchema,
  completedAt: incidenceIsoDateSchema,
  notes: z.string().max(3000).optional(),
  evidencePhotos: z
    .array(
      z.object({
        key: z.string().min(1),
        url: z.string().startsWith("/manus-storage/"),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      })
    )
    .max(8)
    .optional(),
});
const incidenceTreatmentHistoryEntrySchema = incidenceTreatmentSchema.extend({
  revision: z.number().int().positive(),
  recordedAt: z.string().datetime(),
  recordedByProfileId: z.number().int(),
  recordedByName: z.string().min(1).max(160),
  recordedByTitle: z.string().min(1).max(120),
});
const incidenceRelationshipSchema = z.object({
  kind: z.enum(["related", "isolated"]),
  groupId: z.string().min(4).max(120).optional(),
  label: z.string().min(2).max(120).optional(),
  classifiedAt: z.string().datetime(),
  classifiedByProfileId: z.number().int().positive(),
  classifiedByName: z.string().min(1).max(160),
});
const incidenceGroupDecisionSchema = z.enum(["none", "no_nc", "nc_generated"]);
const incidenceGroupAssignmentSchema = z.object({
  incidenceId: z.number().int().positive(),
  relationshipLabel: z.string().trim().min(2).max(120).nullable(),
});
const fragileRecurrenceHistoryEntrySchema = z.object({
  verificationEntryId: z.number().int().positive().optional(),
  operationalDate: z.string().date(),
  completedAt: z.string().datetime(),
  state: z.enum(["Íntegro", "Danificado", "Em falta"]),
  containmentAction: z.string().max(3000).optional(),
  notes: z.string().max(3000).optional(),
  evidencePhotos: z
    .array(
      z.object({
        key: z.string().min(1),
        url: z.string().startsWith("/manus-storage/"),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      })
    )
    .max(8),
  registeredByProfileId: z.number().int(),
  registeredByName: z.string().min(1).max(160),
  registeredByTitle: z.string().min(1).max(120),
});
const followUpReviewAlertSchema = z.object({
  followUpTaskId: z.number().int(),
  title: z.string().min(1).max(180),
  result: resultSchema,
  notes: z.string().max(3000),
  completedAt: z.string().datetime(),
  registeredByProfileId: z.number().int(),
  registeredByName: z.string().min(1).max(160),
  registeredByTitle: z.string().min(1).max(120),
});
function incidenceTreatmentFromPayload(payload: Record<string, unknown>) {
  const parsed = incidenceTreatmentSchema.safeParse(payload.incidenceTreatment);
  return parsed.success ? parsed.data : { status: "pending" as const };
}
function hasCompletedIncidenceTreatment(payload: Record<string, unknown>) {
  return incidenceTreatmentFromPayload(payload).status === "completed";
}
function recurrenceOccurrencesFromEntry<
  T extends {
    id: number;
    completedAt: Date;
    payload: unknown;
    registeredByProfileId: number | null;
    registeredByName: string | null;
    registeredByTitle: string | null;
  }
>(
  entry: T
): T[] {
  const payload =
    entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
      ? (entry.payload as Record<string, unknown>)
      : {};
  const followUps = Array.isArray(payload.followUpReviewAlerts)
    ? payload.followUpReviewAlerts
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item)
        )
        .filter(item => item.result === "NC")
        .map((item, index) => {
          const completedAt = new Date(String(item.completedAt ?? ""));
          return Number.isNaN(completedAt.getTime())
            ? null
            : ({
                ...entry,
                id: -(entry.id * 1000 + index + 1),
                completedAt,
                registeredByProfileId:
                  typeof item.registeredByProfileId === "number"
                    ? item.registeredByProfileId
                    : entry.registeredByProfileId,
                registeredByName:
                  typeof item.registeredByName === "string"
                    ? item.registeredByName
                    : entry.registeredByName,
                registeredByTitle:
                  typeof item.registeredByTitle === "string"
                    ? item.registeredByTitle
                    : entry.registeredByTitle,
                payload: {
                  ...payload,
                  recurrenceOccurrence: true,
                  followUpTaskId: item.followUpTaskId ?? null,
                },
              } as T);
        })
        .filter((item): item is T => item !== null)
    : [];
  return [entry, ...followUps];
}
function isFollowUpVerificationEntry(
  entry: { payload?: unknown },
  followUpTaskIds: ReadonlySet<number>
) {
  const payload = entryPayload(entry);
  const sourceEntryId = Number(payload.sourceEntryId);
  const taskId = Number(payload.taskId);
  const followUpTaskId = Number(payload.followUpTaskId);
  return (
    (Number.isInteger(sourceEntryId) && sourceEntryId > 0) ||
    (Number.isInteger(taskId) && followUpTaskIds.has(taskId)) ||
    (Number.isInteger(followUpTaskId) && followUpTaskIds.has(followUpTaskId))
  );
}
function incidenceTreatmentHistoryFromPayload(payload: Record<string, unknown>) {
  const parsed = z
    .array(incidenceTreatmentHistoryEntrySchema)
    .safeParse(payload.incidenceTreatmentHistory);
  return parsed.success ? parsed.data : [];
}
function incidenceRelationshipFromPayload(payload: Record<string, unknown>) {
  const parsed = incidenceRelationshipSchema.safeParse(
    payload.incidenceRelationship
  );
  return parsed.success ? parsed.data : null;
}
function fragileRecurrenceHistoryFromPayload(payload: Record<string, unknown>) {
  const parsed = z
    .array(fragileRecurrenceHistoryEntrySchema)
    .safeParse(payload.fragileRecurrenceHistory);
  return parsed.success ? parsed.data : [];
}
function isMergedFragileRecurrenceEntry(entry: {
  module: string;
  payload?: unknown;
}) {
  const mergedInto = Number(
    entryPayload(entry).mergedIntoFragileIncidenceId
  );
  return (
    entry.module === "fragile_items" &&
    Number.isInteger(mergedInto) &&
    mergedInto > 0
  );
}
function hasFragileRecurrenceInRange(
  payload: Record<string, unknown>,
  start: Date,
  end: Date
) {
  return fragileRecurrenceHistoryFromPayload(payload).some(recurrence => {
    const occurredAt = lisbonCalendarDateToUtc(recurrence.operationalDate);
    return occurredAt >= start && occurredAt < end;
  });
}
function followUpReviewAlertsFromPayload(payload: Record<string, unknown>) {
  const parsed = z.array(followUpReviewAlertSchema).safeParse(
    payload.followUpReviewAlerts
  );
  return parsed.success ? parsed.data : [];
}
function pendingFollowUpReviewAlertsFromPayload(payload: Record<string, unknown>) {
  const acknowledgedAt =
    typeof payload.followUpReviewAcknowledgedAt === "string" &&
    !Number.isNaN(new Date(payload.followUpReviewAcknowledgedAt).getTime())
      ? new Date(payload.followUpReviewAcknowledgedAt)
      : null;
  return followUpReviewAlertsFromPayload(payload).filter(
    alert => !acknowledgedAt || new Date(alert.completedAt) > acknowledgedAt
  );
}
function incidenceDecisionFromPayload(
  payload: Record<string, unknown>,
  generatedNonconformity: boolean
) {
  return generatedNonconformity
    ? ("nc_generated" as const)
    : payload.treatmentDecision === "no_nc"
      ? ("no_nc" as const)
      : ("pending" as const);
}
function controlledPointKey(
  entry: {
    module: string;
    factoryId: number | null;
    title?: string | null;
    area?: string | null;
  },
  payload: Record<string, unknown>
) {
  const pointId = [
    "fragileItemId",
    "checklistItemId",
    "suggestionBoxId",
    "metalDetectorLineId",
    "temperaturePointId",
    "foodDefenseItemId",
  ]
    .map(key => payload[key])
    .find(value => typeof value === "number" || typeof value === "string");
  const normalize = (value: unknown) =>
    typeof value === "string"
      ? value.trim().toLocaleLowerCase("pt-PT").replace(/\s+/g, " ")
      : "";
  if (entry.module === "shelf_life") {
    const product = normalize(payload.product ?? payload.productName);
    const lot = normalize(
      payload.lot ?? payload.lotNumber ?? payload.productionLot
    );
    if (product && lot) {
      return `${entry.module}|${entry.factoryId ?? "none"}|product:${product}|lot:${lot}`;
    }
  }
  // Um título, produto ou área em texto livre não identifica de forma segura o
  // mesmo ponto controlado. Sem um identificador persistido não há base para
  // somar incidências distintas e recomendar automaticamente a abertura de NC.
  if (pointId === undefined) return null;
  return `${entry.module}|${entry.factoryId ?? "none"}|id:${String(pointId)}`;
}
const BPHF_AREA_NAMES = ["Produção", "Embalagem", "Limpeza"] as const;
const BPHF_CRITERIA = [
  "Estado de limpeza e conservação do fardamento",
  "Higienização das mãos dos manipuladores",
  "Cumprimento geral das regras de BPHF",
  "Estado de limpeza e organização dos cacifos do pessoal e de trabalho",
] as const;
const SUGGESTION_LOCATIONS_BY_FACTORY: Record<string, readonly string[]> = {
  F1_FATIADO: ["Caixa escritório", "Caixa WC feminino", "Caixa WC masculino"],
  F2_GRANEL: ["Caixa WC feminino", "Caixa WC masculino"],
  F3_SEM_GLUTEN: ["Caixa WC feminino", "Caixa WC masculino"],
};
const REQUIRED_MODULE_FREQUENCIES = [
  { module: "bphf", frequency: "daily", title: "BPHF obrigatório" },
  { module: "shelf_life", frequency: "daily", title: "Shelf-life obrigatório" },
  {
    module: "suggestion_boxes",
    frequency: "weekly",
    title: "Caixas de sugestões obrigatórias",
  },
  {
    module: "sensory",
    frequency: "weekly",
    title: "Controlo sensorial obrigatório",
  },
  {
    module: "monthly_checklist",
    frequency: "monthly",
    title: "Controlo Mensal obrigatório",
  },
  {
    module: "weekly_checklist",
    frequency: "weekly",
    title: "Controlo Semanal obrigatório",
  },
] as const;
const MONTHLY_CHECKLIST_TEMPLATE = [
  "Cumprimento do plano de higienização",
  "Monitorização do grau de cumprimento do plano de manutenção preventiva",
  "Estado de limpeza de paredes e tectos",
  "Estado de limpeza de todas as superfícies no interior das áreas de laboração (inspecionar zonas ocultas)",
  "Cumprimento dos layouts e circuitos definidos por todos os colaboradores",
  "FT e FS dos produtos de higienização actualizados",
  "Todos os detergentes encontram-se protegidos e com bacias de retenção",
  "As dispensas encontram-se fechadas quando nenhum responsável está na área e apenas os responsáveis têm acesso",
  "MP/ME não conformes separadas de MP/ME conformes, identificadas e em local adequado",
  "Correcta identificação de MP (lote e validade) e materiais utilizados para testes",
  "Protecção de MP e embalagens primárias contra contaminações físicas",
  "Estado de conservação de paredes, tectos, portas, janelas, pavimentos, rodapés, calhas, ralos, redes de escoamento e redes mosquiteiras",
  "Estado de conservação e limpeza de lamelas e fitas",
  "Protecção dos ralos de escoamento",
  "Os cais mantêm-se fechados, sendo abertos apenas quando necessário",
  "Estado de conservação de utensílios e equipamentos de trabalho",
  "Arrumação de utensílios de trabalho",
  "Ausência de objectos não autorizados nas áreas de laboração",
  "Equipamentos e utensílios de limpeza em bom estado de conservação e guardados no devido local",
  "Estado de limpeza do pavimento nos horários de laboração",
  "Caixas plásticas em bom estado de limpeza e conservação",
  "Cumprimento das boas práticas de manipulação e higiene por todos os colaboradores",
  "Higiene pessoal: mãos, luvas e protecção de ferimentos",
  "Higiene pessoal: utilização correta do fardamento e EPI",
  "Arrumação e limpeza de cacifos do pessoal",
  "Zonas de passagem desobstruídas",
  "IT suficientes, adequadas e atualizadas na língua adequada aos colaboradores",
  "Portões e entradas fechados, exceto durante descargas e cargas",
  "Vedação em bom estado de conservação",
  "Estado de conservação e funcionamento de câmaras de vigilância",
  "Cumprimento do Plano de Controlo de Pragas: equipamentos identificados, ligados e sem evidências de pragas",
] as const;
const dispatchOrderExtractionSchema = z.object({
  orderNumber: z.string().max(80),
  customer: z.string().max(160),
  products: z
    .array(
      z.object({
        name: z.string().max(180),
        orderedQuantity: z.number().int().min(0),
      })
    )
    .max(30),
  warnings: z.array(z.string().max(240)).max(12),
});
const verifiedDispatchProductCheckSchema = z.object({
  verificationStatus: z.literal("verified").optional(),
  name: z.string().min(2).max(180),
  orderedQuantity: z.number().int().min(0),
  lots: z
    .array(
      z.object({
        lot: z.string().min(1).max(120),
        dispatchedQuantity: z.number().int().min(0),
      })
    )
    .min(1)
    .max(20),
  productLabelResult: z.enum(["C", "NC"]),
  boxLabelResult: z.enum(["C", "NC"]),
  productTemperature: z.number().min(-100).max(100),
  observations: z.string().max(3000).optional(),
});
const unverifiedDispatchProductCheckSchema = z.object({
  verificationStatus: z.literal("not_verified"),
  name: z.string().min(2).max(180),
  orderedQuantity: z.number().int().min(0),
  notVerifiedReason: z.string().min(3).max(3000),
});
const dispatchProductCheckSchema = z.union([
  verifiedDispatchProductCheckSchema,
  unverifiedDispatchProductCheckSchema,
]);

function asDateRange(date: Date) {
  return lisbonDayBoundsUtc(date);
}

function localDateKey(date: Date) {
  return lisbonDateInputValue(date);
}

function addCalendarDays(dateKey: string, amount: number) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + amount, 12, 0, 0));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function calendarDayOfWeek(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay();
}

function analyticsPeriodBounds(period: "day" | "week" | "month" | "custom", referenceDate: Date, startDate?: Date, endDate?: Date) {
  const startReferenceKey = lisbonDateInputValue(startDate ?? referenceDate);
  if (startDate && endDate) {
    const startKey = startReferenceKey;
    const endKey = addCalendarDays(lisbonDateInputValue(endDate), 1);
    return { startKey, endKey, ...lisbonDayBoundsUtc(lisbonCalendarDateToUtc(startKey)), end: lisbonDayBoundsUtc(lisbonCalendarDateToUtc(endKey)).start };
  }
  let startKey = startReferenceKey;
  if (period === "week") {
    const mondayOffset = (calendarDayOfWeek(startKey) + 6) % 7;
    startKey = addCalendarDays(startKey, -mondayOffset);
  } else if (period === "month") {
    startKey = `${startKey.slice(0, 8)}01`;
  }
  const endKey = period === "week" ? addCalendarDays(startKey, 7) : period === "month" ? addCalendarDays(startKey, 32).slice(0, 8) + "01" : addCalendarDays(startKey, 1);
  return { startKey, endKey, start: lisbonDayBoundsUtc(lisbonCalendarDateToUtc(startKey)).start, end: lisbonDayBoundsUtc(lisbonCalendarDateToUtc(endKey)).start };
}

function incidenceOccurredOnFromPayload(
  payload: Record<string, unknown>,
  fallback: Date
) {
  const parsed = incidenceIsoDateSchema.safeParse(payload.occurredOn);
  return parsed.success && parsed.data ? parsed.data : localDateKey(fallback);
}

function incidenceOccurredAtFromPayload(
  payload: Record<string, unknown>,
  fallback: Date
) {
  return new Date(`${incidenceOccurredOnFromPayload(payload, fallback)}T12:00:00`);
}

function startOfWorkingWeek(date: Date) {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  result.setDate(result.getDate() - ((result.getDay() + 6) % 7));
  return result;
}

function isLastBusinessDayOfMonth(date: Date) {
  const candidate = new Date(date);
  candidate.setHours(0, 0, 0, 0);
  candidate.setDate(candidate.getDate() + 1);
  while (!isBusinessDay(candidate)) candidate.setDate(candidate.getDate() + 1);
  return candidate.getMonth() !== date.getMonth();
}

function isPlanDue(frequency: string, date: Date) {
  if (!isBusinessDay(date)) return false;
  if (frequency === "daily" || frequency === "per_shift")
    return isBusinessDay(date);
  if (frequency === "weekly") return date.getDay() === 5;
  if (frequency === "monthly") return false;
  return false;
}

const sharedPlanModules = new Set(["dispatch_control", "internal_analysis"]);
const oneSubmissionPlanModules = new Set<(typeof qualityModuleValues)[number]>([
  "sensory",
  "shelf_life",
  "suggestion_boxes",
  "dispatch_control",
  "internal_analysis",
  "temperature_controls",
]);
const FOOD_DEFENSE_EXPECTED_CRITERIA = 131;

type OperationalProfile = { id: number; role: string; name: string };

function entryPayload(entry: { payload?: unknown }) {
  return entry.payload &&
    typeof entry.payload === "object" &&
    !Array.isArray(entry.payload)
    ? (entry.payload as Record<string, unknown>)
    : {};
}
function normalizeIncidenceThemeName(name: string) {
  return name.replace(/\s+/g, " ").trim();
}
function incidenceThemeNameFromPayload(payload: Record<string, unknown>) {
  const explicit =
    typeof payload.incidenceTheme === "string" ? payload.incidenceTheme : "";
  if (explicit.trim()) return normalizeIncidenceThemeName(explicit);
  const relationship = incidenceRelationshipFromPayload(payload);
  return relationship?.label
    ? normalizeIncidenceThemeName(relationship.label)
    : "";
}
function incidenceThemeHistoryFromPayload(payload: Record<string, unknown>) {
  return Array.isArray(payload.incidenceThemeHistory)
    ? payload.incidenceThemeHistory.filter(
        item => item && typeof item === "object" && !Array.isArray(item)
      )
    : [];
}
async function syncIncidenceThemeCatalog(
  db: any,
  createdBy: string,
  createdByName: string
) {
  const entries = await db.select().from(controlEntries);
  const catalog = await db
    .select()
    .from(incidenceThemes)
    .orderBy(incidenceThemes.name);
  const known = new Set(
    catalog.map((theme: { name: string }) =>
      theme.name.toLocaleLowerCase("pt-PT")
    )
  );
  for (const entry of entries) {
    const name = incidenceThemeNameFromPayload(entryPayload(entry));
    const key = name.toLocaleLowerCase("pt-PT");
    if (!name || known.has(key)) continue;
    await db.insert(incidenceThemes).values({
      name,
      description: "Tema migrado automaticamente dos registos históricos.",
      active: "true",
      createdBy,
      createdByName,
    });
    known.add(key);
  }
  return db.select().from(incidenceThemes).orderBy(incidenceThemes.name);
}
function payloadWithIncidenceTheme(
  payload: Record<string, unknown>,
  oldName: string,
  newName: string,
  audit: Record<string, unknown>
): Record<string, unknown> {
  const history = incidenceThemeHistoryFromPayload(payload);
  return {
    ...payload,
    incidenceTheme: newName,
    incidenceThemeHistory: [
      ...history,
      { from: oldName, to: newName, ...audit },
    ],
  };
}


function entryOperationalDate(entry: { completedAt: Date; payload?: unknown }) {
  const payload = entryPayload(entry);
  const plannedDate = payload.plannedDate;
  if (
    typeof plannedDate === "string" &&
    !Number.isNaN(new Date(plannedDate).getTime())
  )
    return localDateKey(new Date(plannedDate));
  const actualDate = payload.actualVerificationDate;
  if (typeof actualDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(actualDate))
    return actualDate;
  return localDateKey(new Date(entry.completedAt));
}

/**
 * Data do calendário em que o ponto de Quebráveis foi efetivamente verificado.
 *
 * `plannedDate` identifica a tarefa a que o registo pertence; já
 * `actualVerificationDate` preserva a data real no histórico. O próximo ciclo
 * usa separadamente fragileInspectionCycleAt, ancorado à data planeada.
 */
function fragileInspectionOperationalDate(entry: {
  completedAt: Date;
  payload?: unknown;
}) {
  const actualDate = entryPayload(entry).actualVerificationDate;
  if (typeof actualDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(actualDate))
    return actualDate;
  return entryOperationalDate(entry);
}

function fragileInspectionAt(entry: { completedAt: Date; payload?: unknown }) {
  return lisbonCalendarDateToUtc(fragileInspectionOperationalDate(entry));
}

function isDeletedControlEntry(entry: { payload?: unknown }) {
  const lifecycle = entryPayload(entry).recordLifecycle;
  return Boolean(
    lifecycle &&
      typeof lifecycle === "object" &&
      !Array.isArray(lifecycle) &&
      (lifecycle as Record<string, unknown>).status === "deleted"
  );
}

export function verificationHistoryKey(
  entry: {
    module: string;
    factoryId: number | null;
    title?: string | null;
    area?: string | null;
  },
  payload: Record<string, unknown>
) {
  const normalize = (value: unknown) =>
    typeof value === "string"
      ? value.trim().toLocaleLowerCase("pt-PT").replace(/\s+/g, " ")
      : "";
  const factory = entry.factoryId ?? "none";
  const collaboratorId = Number(payload.collaboratorId);
  const criterion = normalize(payload.criterion);
  const collaboratorName = normalize(
    payload.collaboratorName ?? payload.inspectedCollaborator
  );
  // No BPHF, o colaborador e o critério identificam o contexto. Esta regra
  // antecede qualquer identificador genérico de ponto, pois um mesmo ponto
  // pode ser observado para colaboradores diferentes.
  if (entry.module === "bphf" && criterion) {
    if (collaboratorId > 0)
      return `bphf|${factory}|collaborator:${collaboratorId}|criterion:${criterion}`;
    if (collaboratorName)
      return `bphf|${factory}|collaborator-name:${collaboratorName}|criterion:${criterion}`;
  }
  const persistentPoint = controlledPointKey(entry, payload);
  if (persistentPoint) return persistentPoint;
  const product = normalize(payload.product ?? payload.productName);
  if (product) {
    const lot = normalize(
      payload.lot ?? payload.lotNumber ?? payload.productionLot
    );
    return lot
      ? `${entry.module}|${factory}|product:${product}|lot:${lot}`
      : `${entry.module}|${factory}|product:${product}`;
  }
  const area = normalize(entry.area);
  const title = normalize(entry.title);
  return `${entry.module}|${factory}|area:${area}|title:${title}`;
}

function verificationEvidencePhotos(payload: Record<string, unknown>) {
  const values = Array.isArray(payload.evidencePhotos)
    ? payload.evidencePhotos
    : Array.isArray(payload.photos)
      ? payload.photos
      : [];
  return values
    .filter(
      (photo): photo is Record<string, unknown> =>
        Boolean(photo) && typeof photo === "object" && !Array.isArray(photo)
    )
    .map(photo => ({
      key: typeof photo.key === "string" ? photo.key : "",
      url: typeof photo.url === "string" ? photo.url : "",
      fileName:
        typeof photo.fileName === "string" ? photo.fileName : "Fotografia",
      mimeType:
        photo.mimeType === "image/jpeg" ||
        photo.mimeType === "image/png" ||
        photo.mimeType === "image/webp"
          ? photo.mimeType
          : "image/jpeg",
    }))
    .filter(photo => Boolean(photo.url));
}

function verificationHistoryItemFrom(entry: {
  id: number;
  module: string;
  title: string;
  area: string;
  result: string | null;
  notes: string | null;
  completedAt: Date;
  registeredByName: string | null;
  registeredByTitle: string | null;
  payload?: unknown;
}) {
  const payload = entryPayload(entry);
  return {
    id: entry.id,
    operationalDate:
      entry.module === "fragile_items"
        ? fragileInspectionOperationalDate(entry)
        : entryOperationalDate(entry),
    completedAt: entry.completedAt,
    result: entry.result,
    title: entry.title,
    area: entry.area,
    state:
      entry.module === "fragile_items"
        ? fragileStateFromResult(
            entry.result,
            payload.state === "Íntegro" ||
              payload.state === "Danificado" ||
              payload.state === "Em falta"
              ? payload.state
              : null
          )
        : null,
    containmentAction:
      typeof payload.containmentAction === "string"
        ? payload.containmentAction
        : "",
    notes: entry.notes ?? "",
    registeredByName: entry.registeredByName,
    registeredByTitle: entry.registeredByTitle,
    inspectionKind: payload.inspectionKind ?? (Number(payload.sourceEntryId) > 0 ? "followup" : "routine"),
    routineDueDate: typeof payload.routineDueDate === "string" ? payload.routineDueDate : null,
    plannedTaskId: typeof payload.plannedTaskId === "number" ? payload.plannedTaskId : null,
    plannedDate: typeof payload.plannedDate === "string" ? payload.plannedDate : null,
    actualVerificationDate: typeof payload.actualVerificationDate === "string" ? payload.actualVerificationDate : null,
    periodKey: typeof payload.periodKey === "string" ? payload.periodKey : null,
    periodStart: typeof payload.periodStart === "string" ? payload.periodStart : null,
    periodEnd: typeof payload.periodEnd === "string" ? payload.periodEnd : null,
    collaboratorName:
      typeof payload.collaboratorName === "string"
        ? payload.collaboratorName
        : "",
    product: typeof payload.product === "string" ? payload.product : "",
    lot: typeof payload.lot === "string" ? payload.lot : "",
    validity:
      typeof payload.validity === "string"
        ? payload.validity
        : typeof payload.expiry === "string"
          ? payload.expiry
          : "",
    evidencePhotos: verificationEvidencePhotos(payload),
  };
}

function incidenceOriginFrom(
  entry: {
    id: number;
    module: string;
    title: string;
    area: string;
    factoryId: number | null;
    result: string | null;
    notes: string | null;
    completedAt: Date;
    payload?: unknown;
  } | undefined,
  factoryNames: Map<number, string>,
  collaboratorNames: Map<number, string> = new Map()
) {
  if (!entry) return null;
  const payload = entryPayload(entry);
  const textValue = (...keys: string[]) => {
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  };
  const collaboratorId = Number(
    payload.collaboratorId ?? payload.inspectedCollaboratorId
  );
  const collaboratorName =
    textValue("collaboratorName", "inspectedCollaborator") ??
    (Number.isInteger(collaboratorId) && collaboratorId > 0
      ? collaboratorNames.get(collaboratorId) ?? null
      : null);
  return {
    sourceEntryId: entry.id,
    module: entry.module,
    moduleLabel: qualityModuleLabels[entry.module] ?? entry.module,
    title: entry.title,
    area: entry.area,
    factoryName: entry.factoryId
      ? factoryNames.get(entry.factoryId) ?? "Fábrica não identificada"
      : "Sem fábrica/linha",
    result: entry.result,
    occurredOn: incidenceOccurredOnFromPayload(payload, entry.completedAt),
    collaboratorName,
    productName: textValue("product", "productName"),
    lotNumber: textValue("lot", "lotNumber", "productionLot"),
    expiryDate: textValue("validity", "expiry", "expiryDate"),
    notes: entry.notes?.trim() || null,
    observation: textValue("observations", "observation", "reason"),
    evidencePhotos: verificationEvidencePhotos(payload),
  };
}

function coverageSlot(type: string, ...parts: Array<string | number>) {
  return JSON.stringify([type, ...parts]);
}
type FragileRoutineItem = {
  id: number;
  factoryId: number | null;
  periodicity: FragilePeriodicity;
  status: string;
  routineAnchorDate?: string | null;
  anticipationBusinessDays?: number | null;
  inferredRoutineAnchorDate?: string;
};
/** Only calendar rules here: adoption/creation must not erase published legacy cycles. */
function fragileCalendarSettings(item: Pick<FragileRoutineItem, "periodicity" | "routineAnchorDate" | "anticipationBusinessDays">) {
  return { periodicity: item.periodicity, routineAnchorDate: item.routineAnchorDate,
    anticipationBusinessDays: item.anticipationBusinessDays ?? 0 };
}
function nativeFragilePoint(item: FragileRoutineItem, factoryIds: number[]): CatalogPoint {
  return { id: String(item.id), label: "", section: "", areaIds: [],
    factoryIds: item.factoryId ? [item.factoryId] : factoryIds,
    active: item.status === "active", ...fragileCalendarSettings(item) };
}
/** Reuse loaded evidence; never persist an inferred reference or let new extras reanchor Q. */
function resolvedFragileRoutineItems<T extends FragileRoutineItem>(items: T[], tasks: any[], entries: any[]): Array<T & { inferredRoutineAnchorDate: string }> {
  const factoryIds = Array.from(new Set<number>([...tasks, ...entries, ...items].map(row => row.factoryId).filter((id): id is number => typeof id === "number")));
  return items.map(item => {
    const point = nativeFragilePoint(item, factoryIds);
    const inferredRoutineAnchorDate = item.inferredRoutineAnchorDate ?? inferredFragileRoutineAnchor({ ...point, routineAnchorDate: null }, tasks, entries);
    const settings = fragileRoutineSettings({ ...point,
      routineAnchorDate: point.routineAnchorDate ?? inferredRoutineAnchorDate }, item);
    return { ...item, ...fragileCalendarSettings(settings), inferredRoutineAnchorDate };
  });
}
/** Snapshot rules, including absent anchors, win over later native configuration. */
function fragileItemsForTask<T extends FragileRoutineItem>(task: { factoryId: number | null; catalogSnapshot?: ControlCatalog | null; [key: string]: any }, items: T[], entries: any[]): Array<T & { name: string; location: string }> {
  const resolved = resolvedFragileRoutineItems(items, [task], entries);
  if (task.catalogSnapshot?.module !== "fragile_items") return resolved.map(item => ({ ...item, name: (item as any).name ?? "", location: (item as any).location ?? "" }));
  return catalogPointsForFactory(task.catalogSnapshot, task.factoryId ?? 0).map(point => {
    const native = resolved.find(item => item.id === Number(point.id));
    const settings = fragileRoutineSettings({ ...point,
      anticipationBusinessDays: point.anticipationBusinessDays ?? 0,
      routineAnchorDate: point.routineAnchorDate ?? native?.inferredRoutineAnchorDate ?? inferredFragileRoutineAnchor(point, [task], entries) }, native);
    return { ...(native ?? {} as T), ...fragileCalendarSettings(settings), id: Number(point.id),
      factoryId: task.factoryId, status: "active", name: point.label,
      location: point.areas[0] ?? (native as any)?.location ?? "" };
  });
}
function contributesToFragileRoutine(entry: { payload?: unknown }) {
  const payload = entryPayload(entry);
  if (payload.inspectionKind != null) return isFragileRoutineEntry(entry);
  // Historical linked plans stay valid even when they did not store date fields.
  return Number(payload.plannedTaskId) > 0 || !(Number(payload.sourceEntryId) > 0 || Number(payload.followUpTaskId) > 0);
}
function qualifiedFragileCycleAt(entry: { completedAt: Date; payload?: unknown }, items: Array<{ id: number; periodicity: FragilePeriodicity; [key: string]: unknown }>) {
  if (!contributesToFragileRoutine(entry)) return null;
  const payload = entryPayload(entry);
  if (Number(payload.plannedTaskId) > 0 && payload.inspectionKind == null)
    return fragileInspectionCycleAt(entry);
  const item = items.find(item => item.id === payload.fragileItemId);
  if (!item) return null;
  const due = fragileRoutineEntryDueDate(entry, fragileCalendarSettings(item as FragileRoutineItem));
  return due ? lisbonCalendarDateToUtc(due) : null;
}
/** Planos diários mensais legados representam o mesmo ciclo por fábrica.
 * Mantém-se a associação original dos registos. Nunca se partilha cobertura
 * entre meses, fábricas ou tarefas de seguimento.
 */
export function coverageEntriesForPlannedTask<T extends {
  module: string;
  factoryId: number | null;
  completedAt: Date;
  payload?: unknown;
}>(entries: T[], task: {
  id: number;
  module: (typeof qualityModuleValues)[number];
  factoryId: number | null;
  dueAt: Date;
  area?: string;
  sourceEntryId?: number | null;
}) {
  if (task.module !== "monthly_checklist" || task.area !== "Plano do Dia" || task.sourceEntryId)
    return entries.filter(entry => entryMatchesPlannedTask(entry, task));
  const month = localDateKey(new Date(task.dueAt)).slice(0, 7);
  return entries.filter(entry => {
    const payload = entryPayload(entry);
    return !isDeletedControlEntry(entry) &&
      entry.module === "monthly_checklist" &&
      entry.factoryId === task.factoryId &&
      entryOperationalDate(entry).slice(0, 7) === month &&
      !(Number(payload.followUpTaskId) > 0 || Number(payload.sourceEntryId) > 0);
  });
}

function weeklyChecklistSlots(factoryId: number | null, catalog?: ControlCatalog | null) {
  if (!factoryId) return [];
  return (catalog ? catalogPointsForFactory(catalog, factoryId) : weeklyChecklistItemsForFactory(factoryId)).flatMap(item =>
    item.areas.map(area => coverageSlot("weekly", item.id, area))
  );
}

export function completedCoverageSlots(
  module: (typeof qualityModuleValues)[number],
  entries: Array<{ area: string; title?: string; payload?: unknown }>
) {
  const completed = new Set<string>();
  entries.forEach(entry => {
    if (isDeletedControlEntry(entry)) return;
    const payload = entryPayload(entry);
    if (module === "bphf") {
      const criterion =
        typeof payload.criterion === "string"
          ? payload.criterion
          : entry.title ?? "";
      if (criterion) completed.add(coverageSlot("bphf", entry.area, criterion));
      return;
    }
    if (module === "metal_detectors") {
      completed.add(coverageSlot("metal", entry.area));
      return;
    }
    if (module === "temperature_controls") {
      if (Array.isArray(payload.equipment))
        payload.equipment.forEach(item => {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).id === "string"
          )
            completed.add(
              coverageSlot(
                "temperature",
                String((item as Record<string, unknown>).id)
              )
            );
        });
      return;
    }
    if (module === "monthly_checklist") {
      if (typeof payload.checklistItemId === "number")
        completed.add(
          coverageSlot("monthly", payload.checklistItemId, entry.area)
        );
      return;
    }
    if (module === "weekly_checklist") {
      if (typeof payload.weeklyChecklistItemId === "string" && entry.area)
        completed.add(
          coverageSlot("weekly", payload.weeklyChecklistItemId, entry.area)
        );
      return;
    }
    if (module === "food_defense") {
      if (typeof payload.foodDefenseCriterionId === "string")
        completed.add(
          coverageSlot("food_defense", payload.foodDefenseCriterionId)
        );
      if (Array.isArray(payload.criteria))
        payload.criteria.forEach(criterion => {
          if (
            criterion &&
            typeof criterion === "object" &&
            typeof (criterion as Record<string, unknown>).id === "string"
          )
            completed.add(
              coverageSlot(
                "food_defense",
                String((criterion as Record<string, unknown>).id)
              )
            );
        });
      return;
    }
    if (module === "fragile_items") {
      if (!contributesToFragileRoutine(entry)) return;
      if (typeof payload.fragileItemId === "number")
        completed.add(coverageSlot("fragile", payload.fragileItemId));
      return;
    }
    if (module === "suggestion_boxes") {
      completed.add(coverageSlot("suggestion", entry.area));
      return;
    }
    completed.add(coverageSlot("submission"));
  });
  return completed;
}

export function entryMatchesPlannedTask(
  entry: {
    module: string;
    factoryId: number | null;
    completedAt: Date;
    payload?: unknown;
  },
  task: {
    id: number;
    module: (typeof qualityModuleValues)[number];
    factoryId: number | null;
    dueAt: Date;
  }
) {
  if (
    isDeletedControlEntry(entry) ||
    entry.module !== task.module ||
    entry.factoryId !== task.factoryId ||
    (entry.module === "fragile_items" && !contributesToFragileRoutine(entry))
  )
    return false;
  const payload = entryPayload(entry);
  const plannedTaskId = Number(payload.plannedTaskId);
  // Quando o registo traz uma associação explícita, esta prevalece sobre a
  // data. Caso contrário, mantém-se a compatibilidade com registos antigos
  // que apenas guardavam a data operacional.
  return Number.isInteger(plannedTaskId) && plannedTaskId > 0
    ? plannedTaskId === task.id
    : entryOperationalDate(entry) === localDateKey(new Date(task.dueAt));
}

function expectedMetalDetectorLines(
  task: { factoryId: number | null; metalDetectorLines?: string[] | null },
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>
) {
  const configuredLines = areaCatalog
    .filter(
      area =>
        area.group === "metal" &&
        area.factoryId === task.factoryId &&
        area.active === "true"
    )
    .map(area => area.name);
  // Uma seleção já publicada não é reduzida quando uma linha é desativada.
  return Array.isArray(task.metalDetectorLines)
    ? Array.from(new Set(task.metalDetectorLines))
    : configuredLines;
}

function metalDetectorsTaskComplete(
  task: { factoryId: number | null; metalDetectorLines?: string[] | null },
  entries: Array<{
    area: string;
    module: string;
    factoryId: number | null;
    completedAt: Date;
    payload?: unknown;
  }>,
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>
) {
  const expectedAreas = expectedMetalDetectorLines(task, areaCatalog);
  if (!expectedAreas.length) return false;
  const completedAreas = new Set(entries.map(entry => entry.area));
  return expectedAreas.every(area => completedAreas.has(area));
}

function expectedTemperatureEquipmentIds(task: {
  factoryId: number | null;
  temperatureEquipmentIds?: string[] | null;
}) {
  if (Array.isArray(task.temperatureEquipmentIds))
    return Array.from(
      new Set(
        task.temperatureEquipmentIds.filter(
          (equipmentId): equipmentId is string =>
            typeof equipmentId === "string" && Boolean(equipmentId)
        )
      )
    );
  if (!task.factoryId) return [];
  return LEGACY_TEMPERATURE_EQUIPMENT_IDS_BY_FACTORY[task.factoryId] ?? [];
}

function temperatureControlsTaskComplete(
  task: {
    factoryId: number | null;
    temperatureEquipmentIds?: string[] | null;
    catalogSnapshot?: ControlCatalog | null;
  },
  entries: Array<{ payload?: unknown }>
) {
  const expectedEquipmentIds = expectedTemperatureEquipmentIds(task);
  if (!expectedEquipmentIds.length) return false;
  const registeredEquipmentIds = new Set<string>();
  entries.forEach(entry => {
    const equipment = entryPayload(entry).equipment;
    if (!Array.isArray(equipment)) return;
    equipment.forEach(item => {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "string"
      )
        registeredEquipmentIds.add(
          (item as Record<string, string>).id
        );
    });
  });
  return expectedEquipmentIds.every(equipmentId =>
    registeredEquipmentIds.has(equipmentId)
  );
}

function expectedBphfAreas(
  task: { factoryId: number | null },
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>
) {
  const configuredAreas = areaCatalog
    .filter(
      area =>
        area.group === "bphf" &&
        area.factoryId === task.factoryId &&
        area.active === "true" &&
        BPHF_AREA_NAMES.includes(area.name as (typeof BPHF_AREA_NAMES)[number])
    )
    .map(area => area.name);
  return configuredAreas.length ? configuredAreas : [...BPHF_AREA_NAMES];
}

function bphfTaskComplete(
  task: { factoryId: number | null; bphfCriteria?: string[] | null },
  entries: Array<{ area: string; title?: string; payload?: unknown }>,
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>
) {
  const expectedAreas = expectedBphfAreas(task, areaCatalog);
  const expectedCriteria = Array.isArray(task.bphfCriteria)
    ? Array.from(new Set(task.bphfCriteria))
    : BPHF_CRITERIA;
  if (!expectedCriteria.length) return false;
  const completedSlots = completedCoverageSlots("bphf", entries);
  return expectedAreas.every(area =>
    expectedCriteria.every(criterion =>
      completedSlots.has(coverageSlot("bphf", area, criterion))
    )
  );
}

function suggestionLocationsForFactory(factoryCode: string | undefined) {
  return factoryCode
    ? (SUGGESTION_LOCATIONS_BY_FACTORY[factoryCode] ?? [])
    : [];
}

function suggestionBoxesTaskComplete(
  task: { factoryId: number | null },
  entries: Array<{ area: string; factoryId: number | null }>,
  factoryCatalog: Array<{ id: number; code: string }>
) {
  const factory = factoryCatalog.find(item => item.id === task.factoryId);
  const expectedLocations = suggestionLocationsForFactory(factory?.code);
  if (!expectedLocations.length) return false;
  const completedLocations = new Set(entries.map(entry => entry.area));
  return expectedLocations.every(location => completedLocations.has(location));
}

function monthlyChecklistTaskComplete(
  task: { factoryId: number | null },
  entries: Array<{ payload?: unknown; area?: string }>,
  items: Array<{ id: number; active: string; area?: string }>,
  assignments: Array<{ checklistItemId: number; factoryId: number }>,
  areaAssignments: Array<{ checklistItemId: number; checklistAreaId: number }> = [],
  areaRows: Array<{ id: number; name: string; active?: string }> = []
) {
  const areaNameById = new Map(
    areaRows
      .filter(area => area.active !== "false")
      .map(area => [area.id, area.name])
  );
  const expectedChecks = items
    .filter(
      item =>
        item.active === "true" &&
        (assignments.some(assignment => assignment.checklistItemId === item.id)
          ? assignments.some(
              assignment =>
                assignment.checklistItemId === item.id &&
                assignment.factoryId === task.factoryId
            )
          : true)
    )
    .flatMap(item => {
      const areaNames = areaAssignments
        .filter(assignment => assignment.checklistItemId === item.id)
        .map(assignment => areaNameById.get(assignment.checklistAreaId))
        .filter((area): area is string => Boolean(area));
      return (areaNames.length ? areaNames : [item.area ?? "Geral"]).map(
        area => `${item.id}:${area}`
      );
    });
  if (!expectedChecks.length) return false;
  const completedChecks = new Set(
    entries
      .map(entry => {
        const itemId = entryPayload(entry).checklistItemId;
        return typeof itemId === "number" && entry.area
          ? `${itemId}:${entry.area}`
          : null;
      })
      .filter((check): check is string => Boolean(check))
  );
  return expectedChecks.every(check => completedChecks.has(check));
}

function foodDefenseTaskComplete(entries: Array<{ payload?: unknown }>) {
  const completedCriterionIds = new Set<string>();
  entries.forEach(entry => {
    const payload = entryPayload(entry);
    if (typeof payload.foodDefenseCriterionId === "string")
      completedCriterionIds.add(payload.foodDefenseCriterionId);
    if (Array.isArray(payload.criteria))
      payload.criteria.forEach(criterion => {
        if (
          criterion &&
          typeof criterion === "object" &&
          !Array.isArray(criterion) &&
          typeof (criterion as Record<string, unknown>).id === "string"
        )
          completedCriterionIds.add(
            (criterion as Record<string, string>).id
          );
      });
  });
  return completedCriterionIds.size >= FOOD_DEFENSE_EXPECTED_CRITERIA;
}

function fragileItemsTaskComplete(
  task: { id: number; factoryId: number | null; dueAt: Date; catalogSnapshot?: ControlCatalog | null },
  taskEntries: Array<{ payload?: unknown }>,
  entries: Array<{ module: string; factoryId: number | null; completedAt: Date; payload?: unknown }>,
  items: FragileRoutineItem[]
) {
  if (!task.factoryId) return false;
  items = fragileItemsForTask(task, items, entries);
  const dueDate = new Date(task.dueAt);
  const dueDateKey = localDateKey(dueDate);
  const lastInspectionsBeforePlan = new Map<number, Date>();
  entries
    .filter(
      entry =>
        entry.module === "fragile_items" &&
        entry.factoryId === task.factoryId &&
        !isDeletedControlEntry(entry) &&
        contributesToFragileRoutine(entry) &&
        Boolean(qualifiedFragileCycleAt(entry, items)) &&
        localDateKey(qualifiedFragileCycleAt(entry, items)!) < dueDateKey
    )
    .forEach(entry => {
      const itemId = entryPayload(entry).fragileItemId;
      const cycleAt = qualifiedFragileCycleAt(entry, items)!;
      if (typeof itemId === "number" && (!lastInspectionsBeforePlan.has(itemId) || cycleAt > lastInspectionsBeforePlan.get(itemId)!))
        lastInspectionsBeforePlan.set(itemId, cycleAt);
    });
  const expectedItemIds = items
    .filter(
      item =>
        item.factoryId === task.factoryId &&
        item.status === "active" &&
        isFragileInspectionPending(
          item.periodicity,
          lastInspectionsBeforePlan.get(item.id),
          dueDate,
          fragileCalendarSettings(item)
        )
    )
    .map(item => item.id);
  // Uma tarefa pode existir no Plano do Dia sem pontos aplicáveis, por exemplo
  // quando um ponto semanal/mensal não vence nesse dia. Essa tarefa não deve
  // transformar um ciclo não aplicável numa pendência histórica.
  if (!expectedItemIds.length) return true;
  const completedItemIds = new Set(
    taskEntries
      .filter(contributesToFragileRoutine)
      .map(entry => entryPayload(entry).fragileItemId)
      .filter((itemId): itemId is number => typeof itemId === "number")
  );
  return expectedItemIds.every(itemId => completedItemIds.has(itemId));
}

export function buildPlannedCoverage(
  task: {
    module: (typeof qualityModuleValues)[number];
    factoryId: number | null;
    dueAt: Date;
    bphfCriteria?: string[] | null;
    metalDetectorLines?: string[] | null;
    temperatureEquipmentIds?: string[] | null;
    catalogSnapshot?: ControlCatalog | null;
  },
  entries: Array<{
    area: string;
    module: string;
    factoryId: number | null;
    completedAt: Date;
    payload?: unknown;
  }>,
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>,
  monthlyItems: Array<{ id: number; active: string; area?: string }>,
  monthlyAssignments: Array<{ checklistItemId: number; factoryId: number }>,
  factoryCatalog: Array<{ id: number; code: string }>,
  monthlyAreaAssignments: Array<{
    checklistItemId: number;
    checklistAreaId: number;
  }>,
  monthlyAreaRows: Array<{ id: number; name: string; active?: string }>,
  fragileCatalog: FragileRoutineItem[]
) {
  const catalog = task.catalogSnapshot;
  if (catalog && catalog.module === task.module && task.module !== "fragile_items") {
    const points = catalogPointsForFactory(catalog, task.factoryId ?? 0);
    if (task.module === "bphf") {
      const criteria = points.filter(point => !Array.isArray(task.bphfCriteria) || task.bphfCriteria.includes(point.label));
      return criteria.flatMap(point => point.areas.map(area => coverageSlot("bphf", area, point.label)));
    }
    if (task.module === "metal_detectors") return points.filter(point => !Array.isArray(task.metalDetectorLines) || task.metalDetectorLines.includes(point.label)).map(point => coverageSlot("metal", point.label));
    if (task.module === "temperature_controls") return points.filter(point => !Array.isArray(task.temperatureEquipmentIds) || task.temperatureEquipmentIds.includes(point.id)).map(point => coverageSlot("temperature", point.id));
    if (task.module === "suggestion_boxes") return points.map(point => coverageSlot("suggestion", point.label));
    if (task.module === "weekly_checklist") return weeklyChecklistSlots(task.factoryId, catalog);
    if (task.module === "monthly_checklist") return points.flatMap(point => point.areas.map(area => coverageSlot("monthly", Number(point.id), area)));
    if (task.module === "food_defense") return points.map(point => coverageSlot("food_defense", point.id));
    return [coverageSlot("submission")];
  }
  if (task.module === "bphf") {
    const criteria = Array.isArray(task.bphfCriteria)
      ? Array.from(new Set(task.bphfCriteria))
      : BPHF_CRITERIA;
    return expectedBphfAreas(task, areaCatalog).flatMap(area =>
      criteria.map(criterion => coverageSlot("bphf", area, criterion))
    );
  }
  if (task.module === "metal_detectors")
    return expectedMetalDetectorLines(task, areaCatalog).map(line =>
      coverageSlot("metal", line)
    );
  if (task.module === "temperature_controls")
    return expectedTemperatureEquipmentIds(task).map(equipmentId =>
      coverageSlot("temperature", equipmentId)
    );
  if (task.module === "suggestion_boxes") {
    const factory = factoryCatalog.find(item => item.id === task.factoryId);
    return suggestionLocationsForFactory(factory?.code).map(location =>
      coverageSlot("suggestion", location)
    );
  }
  if (task.module === "monthly_checklist") {
    const areaNameById = new Map(
      monthlyAreaRows
        .filter(area => area.active !== "false")
        .map(area => [area.id, area.name])
    );
    return monthlyItems
      .filter(
        item =>
          item.active === "true" &&
          (monthlyAssignments.some(
            assignment => assignment.checklistItemId === item.id
          )
            ? monthlyAssignments.some(
                assignment =>
                  assignment.checklistItemId === item.id &&
                  assignment.factoryId === task.factoryId
              )
            : true)
      )
      .flatMap(item => {
        const areaNames = monthlyAreaAssignments
          .filter(assignment => assignment.checklistItemId === item.id)
          .map(assignment => areaNameById.get(assignment.checklistAreaId))
          .filter((area): area is string => Boolean(area));
        return (areaNames.length ? areaNames : [item.area ?? "Geral"]).map(area =>
          coverageSlot("monthly", item.id, area)
        );
      });
  }
  if (task.module === "weekly_checklist")
    return weeklyChecklistSlots(task.factoryId);
  if (task.module === "food_defense")
    return Array.from({ length: FOOD_DEFENSE_EXPECTED_CRITERIA }, (_, index) =>
      coverageSlot("food_defense", `fd-${index + 1}`)
    );
  if (task.module === "fragile_items") {
    if (!task.factoryId) return [];
    fragileCatalog = fragileItemsForTask(task, fragileCatalog, entries);
    const dueDateKey = localDateKey(task.dueAt);
    const lastInspectionsBeforePlan = new Map<number, Date>();
    entries
      .filter(
        entry =>
          !isDeletedControlEntry(entry) &&
          entry.module === "fragile_items" &&
          entry.factoryId === task.factoryId &&
          contributesToFragileRoutine(entry) &&
          Boolean(qualifiedFragileCycleAt(entry, fragileCatalog)) &&
          localDateKey(qualifiedFragileCycleAt(entry, fragileCatalog)!) < dueDateKey
      )
      .forEach(entry => {
        const itemId = entryPayload(entry).fragileItemId;
        const cycleAt = qualifiedFragileCycleAt(entry, fragileCatalog)!;
        if (typeof itemId === "number" && (!lastInspectionsBeforePlan.has(itemId) || cycleAt > lastInspectionsBeforePlan.get(itemId)!))
          lastInspectionsBeforePlan.set(itemId, cycleAt);
      });
    return fragileCatalog
      .filter(
        item =>
          item.factoryId === task.factoryId &&
          item.status === "active" &&
          isFragileInspectionPending(
            item.periodicity,
            lastInspectionsBeforePlan.get(item.id),
            task.dueAt,
            fragileCalendarSettings(item)
          )
      )
      .map(item => coverageSlot("fragile", item.id));
  }
  return [coverageSlot("submission")];
}

export function isHistoricalPlanTaskSatisfied(
  task: {
    id: number;
    module: (typeof qualityModuleValues)[number];
    factoryId: number | null;
    dueAt: Date;
    bphfCriteria?: string[] | null;
    metalDetectorLines?: string[] | null;
    temperatureEquipmentIds?: string[] | null;
    plannedCoverage?: string[] | null;
    catalogSnapshot?: ControlCatalog | null;
    area?: string;
    sourceEntryId?: number | null;
  },
  entries: Array<{
    area: string;
    module: string;
    factoryId: number | null;
    completedAt: Date;
    payload?: unknown;
  }>,
  areaCatalog: Array<{
    group: string;
    factoryId: number | null;
    active: string;
    name: string;
  }>,
  monthlyItems: Array<{ id: number; active: string }> = [],
  monthlyAssignments: Array<{
    checklistItemId: number;
    factoryId: number;
  }> = [],
  factoryCatalog: Array<{ id: number; code: string }> = [],
  monthlyAreaAssignments: Array<{
    checklistItemId: number;
    checklistAreaId: number;
  }> = [],
  monthlyAreaRows: Array<{ id: number; name: string; active?: string }> = [],
  fragileCatalog: FragileRoutineItem[] = []
) {
  const taskEntries = coverageEntriesForPlannedTask(entries, task);
  if (Array.isArray(task.plannedCoverage) && (task.plannedCoverage.length || task.catalogSnapshot)) {
    const completedSlots = completedCoverageSlots(task.module, taskEntries);
    const applicableCoverage = task.module === "fragile_items" && !task.catalogSnapshot
      ? task.plannedCoverage.filter(slot => {
          try {
            const parsed = JSON.parse(slot);
            return !Array.isArray(parsed) || parsed[0] !== "fragile" || fragileCatalog.some(item => item.id === parsed[1] && item.status === "active");
          } catch {
            return true;
          }
        })
      : task.plannedCoverage;
    return applicableCoverage.every(slot => completedSlots.has(slot));
  }
  if (task.module === "bphf")
    return bphfTaskComplete(task, taskEntries, areaCatalog);
  if (task.module === "metal_detectors")
    return metalDetectorsTaskComplete(task, taskEntries, areaCatalog);
  if (task.module === "temperature_controls")
    return temperatureControlsTaskComplete(task, taskEntries);
  if (task.module === "monthly_checklist")
    return monthlyChecklistTaskComplete(
      task,
      taskEntries,
      monthlyItems,
      monthlyAssignments,
      monthlyAreaAssignments,
      monthlyAreaRows
    );
  if (task.module === "weekly_checklist") {
    const expected = new Set(weeklyChecklistSlots(task.factoryId, task.catalogSnapshot));
    const completed = completedCoverageSlots("weekly_checklist", taskEntries);
    return expected.size > 0 && Array.from(expected).every(slot => completed.has(slot));
  }
  if (task.module === "food_defense")
    return foodDefenseTaskComplete(taskEntries);
  if (task.module === "fragile_items")
    return fragileItemsTaskComplete(task, taskEntries, entries, fragileCatalog);
  if (task.module === "suggestion_boxes")
    return suggestionBoxesTaskComplete(task, taskEntries, factoryCatalog);
  return oneSubmissionPlanModules.has(task.module) && taskEntries.length > 0;
}

/**
 * Mantém o indicador agregado coerente com a resolução por tarefa.
 *
 * Alguns registos históricos podem cobrir o mesmo ponto/fábrica por data,
 * mas pertencerem a outra tarefa do Plano do Dia. Nessa situação a cobertura
 * agregada não pode mascarar uma tarefa ainda pendente como 100% concluída.
 */
export function reconcileFactoryCompletion(
  expected: number,
  completed: number,
  hasPendingControl: boolean
) {
  const safeExpected = Math.max(0, expected);
  const safeCompleted = Math.min(Math.max(0, completed), safeExpected);
  const reconciledCompleted = hasPendingControl
    ? Math.min(safeCompleted, Math.max(0, safeExpected - 1))
    : safeCompleted;
  return {
    completed: reconciledCompleted,
    percentage: safeExpected
      ? Number(((reconciledCompleted / safeExpected) * 100).toFixed(1))
      : 0,
  };
}

function isPlanTaskResolved(
  task: {
    status?: string | null;
    id: number;
    module: (typeof qualityModuleValues)[number];
    factoryId: number | null;
    dueAt: Date;
    bphfCriteria?: string[] | null;
    metalDetectorLines?: string[] | null;
    temperatureEquipmentIds?: string[] | null;
    plannedCoverage?: string[] | null;
    catalogSnapshot?: ControlCatalog | null;
  },
  entries: Parameters<typeof isHistoricalPlanTaskSatisfied>[1],
  areaCatalog: Parameters<typeof isHistoricalPlanTaskSatisfied>[2],
  monthlyItems: Parameters<typeof isHistoricalPlanTaskSatisfied>[3],
  monthlyAssignments: Parameters<typeof isHistoricalPlanTaskSatisfied>[4],
  factoryCatalog: Parameters<typeof isHistoricalPlanTaskSatisfied>[5],
  monthlyAreaAssignments: Parameters<typeof isHistoricalPlanTaskSatisfied>[6],
  monthlyAreaRows: Parameters<typeof isHistoricalPlanTaskSatisfied>[7],
  fragileCatalog: Parameters<typeof isHistoricalPlanTaskSatisfied>[8]
) {
  const isHistoricalTask = localDateKey(new Date(task.dueAt)) < localDateKey(new Date());
  return (
    (task.status === "completed" && isHistoricalTask) ||
    isHistoricalPlanTaskSatisfied(
    task,
    entries,
    areaCatalog,
    monthlyItems,
    monthlyAssignments,
    factoryCatalog,
    monthlyAreaAssignments,
    monthlyAreaRows,
    fragileCatalog
    )
  );
}

type QualityManagerAiFocus = {
  module?: (typeof qualityModuleValues)[number];
  operationalDate?: Date;
};

/**
 * Consolida a mesma fonte de verdade usada pelo Painel Hoje e pelos módulos.
 * O copiloto apenas recebe contagens e atalhos úteis: nunca altera estes dados.
 */
async function buildQualityManagerAiBriefing(
  db: any,
  focus: QualityManagerAiFocus = {}
) {
  const automaticRepairs = await reconcilePendingQualityTasks(db);
  const [
    tasks,
    entries,
    ncs,
    actions,
    factoryCatalog,
    areaCatalog,
    monthlyItems,
    monthlyAssignments,
    monthlyAreaAssignments,
    monthlyAreaRows,
    nativeFragileCatalog,
  ] = (await Promise.all([
    db.select().from(controlTasks).orderBy(controlTasks.dueAt),
    db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
    db.select().from(nonconformities).orderBy(desc(nonconformities.detectedAt)),
    db.select().from(correctiveActions).orderBy(correctiveActions.dueAt),
    db.select().from(factories).orderBy(factories.name),
    db.select().from(areas).orderBy(areas.name),
    db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
    db.select().from(checklistItemFactories).orderBy(checklistItemFactories.factoryId),
    db.select().from(checklistItemAreas),
    db.select().from(checklistAreas),
    db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
  ])) as [
    any[], any[], any[], any[], any[], any[], any[], any[], any[], any[], any[]
  ];
  const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
  const now = new Date();
  const todayKey = localDateKey(now);
  const { start: todayStart, end: todayEnd } = asDateRange(now);
  const selectedDate = focus.operationalDate ?? now;
  const selectedKey = localDateKey(selectedDate);
  const factoryNames = new Map(factoryCatalog.map(factory => [factory.id, factory.name]));
  const activeTasks = coalesceMonthlyCycleTasks(tasks.filter(
    task => isBusinessDay(task.dueAt) && task.status !== "cancelled"
  ), task => buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog));
  const operationalTasks = activeTasks.filter(task => !task.sourceEntryId);
  const pendingFollowUpTasks = activeTasks.filter(
    task => Boolean(task.sourceEntryId) && task.status !== "completed"
  );
  const taskIsCompleted = (task: (typeof tasks)[number]) =>
    task.area === "Plano do Dia"
      ? isPlanTaskResolved(
          task,
          entries,
          areaCatalog,
          monthlyItems,
          monthlyAssignments,
          factoryCatalog,
          monthlyAreaAssignments,
          monthlyAreaRows,
          fragileCatalog
        )
      : task.status === "completed";
  const pendingTasks = operationalTasks.filter(task => !taskIsCompleted(task));
  const taskSummary = (task: (typeof tasks)[number]) => {
    const dateKey = localDateKey(task.dueAt);
    const query = new URLSearchParams({
      plannedTaskId: String(task.id),
      plannedDate: dateKey,
    });
    if (task.factoryId) query.set("factoryId", String(task.factoryId));
    return {
      id: task.id,
      title: task.title,
      module: task.module,
      moduleLabel: qualityModuleLabels[task.module],
      factoryName: task.factoryId
        ? factoryNames.get(task.factoryId) ?? "Fábrica não identificada"
        : "Controlo comum",
      dueDate: dateKey,
      responsible: task.responsible,
      url: `/controlos/${task.module}?${query.toString()}`,
    };
  };
  const overdueTasks = pendingTasks
    .filter(task => task.module === "monthly_checklist"
      ? localDateKey(task.dueAt).slice(0, 7) < todayKey.slice(0, 7)
      : task.dueAt < todayStart)
    .sort((left, right) => left.dueAt.getTime() - right.dueAt.getTime())
    .slice(0, 8)
    .map(taskSummary);
  const todayTasks = pendingTasks
    .filter(task => task.module === "monthly_checklist"
      ? localDateKey(task.dueAt).slice(0, 7) === todayKey.slice(0, 7)
      : task.dueAt >= todayStart && task.dueAt < todayEnd)
    .sort((left, right) => left.dueAt.getTime() - right.dueAt.getTime())
    .slice(0, 8)
    .map(taskSummary);
  const overdueFollowUpTasks = pendingFollowUpTasks
    .filter(task => task.dueAt < todayStart)
    .sort((left, right) => left.dueAt.getTime() - right.dueAt.getTime())
    .slice(0, 8)
    .map(task => ({
      ...taskSummary(task),
      url: "/incidencias",
    }));
  const consistencyAlerts = activeTasks
    .filter(task => !task.sourceEntryId)
    .filter(task => task.area === "Plano do Dia")
    .map(task => {
      const dynamicallyCompleted = taskIsCompleted(task);
      const dueDate = localDateKey(task.dueAt);
      if (task.status === "completed" && !dynamicallyCompleted)
        return {
          ...taskSummary(task),
          kind: "completed_without_coverage" as const,
          message:
            "A tarefa está marcada como concluída, mas a cobertura dinâmica ainda indica verificações em falta.",
        };
      if (
        task.status === "pending" &&
        dynamicallyCompleted &&
        dueDate <= todayKey
      )
        return {
          ...taskSummary(task),
          kind: "pending_with_coverage" as const,
          message:
            "Existem registos suficientes para a cobertura prevista, mas o estado gravado continua pendente.",
        };
      return null;
    })
    .filter(
      (item): item is NonNullable<typeof item> => Boolean(item)
    )
    .slice(0, 8);
  const activeIncidences = entries
    .filter(entry => entry.result === "NC" && !isDeletedControlEntry(entry))
    .filter(entry => !isMergedFragileRecurrenceEntry(entry))
    .map(entry => {
      const payload = entryPayload(entry);
      const linkedNc = ncs.some(nc => nc.sourceEntryId === entry.id);
      const generatedNonconformity =
        linkedNc || payload.generatedNonconformity === true;
      const treatmentDecision = incidenceDecisionFromPayload(
        payload,
        generatedNonconformity
      );
      return {
        entry,
        payload,
        generatedNonconformity,
        treatmentDecision,
        followUpReviews: pendingFollowUpReviewAlertsFromPayload(payload),
      };
    });
  const pendingTreatment = activeIncidences
    .filter(item => !item.generatedNonconformity)
    .filter(item => item.treatmentDecision === "pending")
    .slice(0, 8)
    .map(({ entry }) => ({
      id: entry.id,
      title: entry.title,
      moduleLabel: qualityModuleLabels[entry.module],
      factoryName: entry.factoryId
        ? factoryNames.get(entry.factoryId) ?? "Fábrica não identificada"
        : "Sem fábrica/linha",
      occurredOn: incidenceOccurredOnFromPayload(entryPayload(entry), entry.completedAt),
      url: "/incidencias",
    }));
  const reviewFollowUps = activeIncidences
    .filter(item => !item.generatedNonconformity && item.followUpReviews.length > 0)
    .slice(0, 8)
    .map(({ entry, followUpReviews }) => ({
      id: entry.id,
      title: entry.title,
      reviewCount: followUpReviews.length,
      moduleLabel: qualityModuleLabels[entry.module],
      url: "/incidencias",
    }));
  const formalNcsOpen = ncs.filter(nc => nc.status !== "closed").length;
  const overdueActions = actions
    .filter(action => action.status !== "verified" && action.status !== "completed")
    .filter(action => Boolean(action.dueAt) && action.dueAt! < todayStart)
    .sort((left, right) => left.dueAt!.getTime() - right.dueAt!.getTime())
    .slice(0, 6)
    .map(action => ({
      id: action.id,
      description: action.description,
      responsible: action.responsible,
      dueDate: localDateKey(action.dueAt!),
      url: "/incidencias",
    }));
  const focusedModule = focus.module
    ? (() => {
        const plannedForDate = activeTasks.filter(
          task =>
            task.module === focus.module &&
            localDateKey(task.dueAt) === selectedKey
        );
        const registrationsForDate = entries.filter(
          entry =>
            !isDeletedControlEntry(entry) &&
            entry.module === focus.module &&
            entryOperationalDate(entry) === selectedKey
        );
        return {
          module: focus.module,
          label: qualityModuleLabels[focus.module],
          operationalDate: selectedKey,
          plannedTasks: plannedForDate.length,
          completedPlannedTasks: plannedForDate.filter(taskIsCompleted).length,
          registrations: registrationsForDate.length,
          status:
            registrationsForDate.length > 0 && plannedForDate.length === 0
              ? "history_without_plan"
              : plannedForDate.length === 0
                ? "not_planned"
                : plannedForDate.every(taskIsCompleted)
                  ? "completed"
                  : "pending",
        };
      })()
    : null;
  return {
    generatedAt: now.toISOString(),
    operationalDate: todayKey,
    counts: {
      overdueControls: overdueTasks.length,
      overdueFollowUps: overdueFollowUpTasks.length,
      controlsDueToday: todayTasks.length,
      incidencesAwaitingDecision: pendingTreatment.length,
      followUpsAwaitingReview: reviewFollowUps.reduce(
        (total, item) => total + item.reviewCount,
        0
      ),
      openFormalNonconformities: formalNcsOpen,
      overdueCorrectiveActions: overdueActions.length,
      consistencyAlerts: consistencyAlerts.length,
    },
    priorities: {
      overdueTasks,
      overdueFollowUpTasks,
      todayTasks,
      pendingTreatment,
      reviewFollowUps,
      overdueActions,
      consistencyAlerts,
    },
    automaticRepairs,
    focusedModule,
  };
}

async function assessControlAuthorization(
  db: any,
  input: {
    module: (typeof qualityModuleValues)[number];
    factoryId?: number | null;
    plannedTaskId?: number;
    plannedDate?: Date;
    profile: OperationalProfile;
  }
) {
  const isShared = sharedPlanModules.has(input.module);
  if (!isShared && !input.factoryId)
    return {
      allowed: false,
      reason:
        "Selecione a fábrica ou linha antes de consultar ou preencher este controlo.",
      task: null,
      isPreviousPending: false,
      isFuturePlanned: false,
    };
  const today = localDateKey(new Date());
  const [
    tasks,
    entries,
    areaCatalog,
    monthlyItems,
    monthlyAssignments,
    monthlyAreaAssignments,
    monthlyAreaRows,
    factoryCatalog,
    nativeFragileCatalog,
  ] = await Promise.all([
    db.select().from(controlTasks).orderBy(controlTasks.dueAt),
    db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
    db.select().from(areas).orderBy(areas.name),
    db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
    db
      .select()
      .from(checklistItemFactories)
      .orderBy(checklistItemFactories.factoryId),
    db.select().from(checklistItemAreas),
    db.select().from(checklistAreas),
    db.select().from(factories).orderBy(factories.name),
    db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
  ]);
  const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
  const allowsSupplementaryDailyEntries =
    input.module === "bphf" ||
    input.module === "internal_analysis" ||
    input.module === "shelf_life" ||
    input.module === "temperature_controls" ||
    input.module === "sensory" ||
    input.module === "suggestion_boxes" ||
    input.module === "metal_detectors" ||
    input.module === "dispatch_control";
  const canonicalTasks = coalesceMonthlyCycleTasks(tasks, (task: any) => buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog));
  const explicitOriginalTask = input.plannedTaskId ? tasks.find((task: any) => task.id === input.plannedTaskId) : null;
  const explicitCycleId = explicitOriginalTask?.module === "monthly_checklist" && !explicitOriginalTask.sourceEntryId
    ? canonicalTasks.find((task: any) => task.module === "monthly_checklist" && task.area === "Plano do Dia" && task.factoryId === explicitOriginalTask.factoryId && localDateKey(new Date(task.dueAt)).slice(0, 7) === localDateKey(new Date(explicitOriginalTask.dueAt)).slice(0, 7))?.id
    : input.plannedTaskId;
  const eligibleTasks = canonicalTasks.filter((item: any) => {
    const isCurrentDay = localDateKey(new Date(item.dueAt)) === today;
    const plannedCoverageSatisfied =
      item.status !== "cancelled" &&
      isPlanTaskResolved(
        item,
        entries,
        areaCatalog,
        monthlyItems,
        monthlyAssignments,
        factoryCatalog,
        monthlyAreaAssignments,
        monthlyAreaRows,
        fragileCatalog
      );
    const hasIncompletePlannedCoverage = !plannedCoverageSatisfied;
    const isExplicitDispatchSupplement =
      input.module === "dispatch_control" && Boolean(input.plannedTaskId);
    const isExplicitInternalAnalysisSupplement =
      input.module === "internal_analysis" && Boolean(input.plannedTaskId);
    const isExplicitInternalAnalysisDate =
      input.module === "internal_analysis" &&
      Boolean(input.plannedDate) &&
      !isCurrentDay;
    const isExplicitShelfLifeDate =
      input.module === "shelf_life" &&
      Boolean(input.plannedDate) &&
      localDateKey(input.plannedDate!) <= today;
    const isCompletedPlanOpenForSupplement =
      allowsSupplementaryDailyEntries &&
      plannedCoverageSatisfied &&
      (isCurrentDay ||
        isExplicitDispatchSupplement ||
        isExplicitInternalAnalysisSupplement ||
        isExplicitInternalAnalysisDate ||
        isExplicitShelfLifeDate);
    // Quando a Responsável de Qualidade abre uma pendência concreta, essa
    // tarefa deve continuar editável até ficar concluída. Isto é importante
    // para planos históricos com registos parciais associados a uma versão
    // anterior: a cobertura herdada não pode bloquear o preenchimento dos
    // pontos que ainda faltam na tarefa explicitamente selecionada.
    const isExplicitPendingPlan =
      Boolean(input.plannedTaskId) &&
      item.id === input.plannedTaskId &&
      item.status === "pending" &&
      hasIncompletePlannedCoverage;
    return (
      (hasIncompletePlannedCoverage ||
        isCompletedPlanOpenForSupplement ||
        isExplicitPendingPlan) &&
      item.area === "Plano do Dia" &&
      item.module === input.module &&
      item.status !== "cancelled" &&
      isBusinessDay(new Date(item.dueAt)) &&
      (isShared
        ? item.factoryId === null
        : item.factoryId === input.factoryId)
    );
  });
  const matchingTasks = input.plannedTaskId
    ? eligibleTasks.filter(
        (item: any) =>
          item.id === explicitCycleId &&
          (!input.plannedDate ||
            (input.module === "monthly_checklist" && !item.sourceEntryId
              ? localDateKey(new Date(item.dueAt)).slice(0, 7) === localDateKey(input.plannedDate).slice(0, 7)
              : localDateKey(new Date(item.dueAt)) === localDateKey(input.plannedDate)))
      )
    : input.plannedDate
      ? eligibleTasks.filter(
          (item: any) =>
            (input.module === "monthly_checklist" && !item.sourceEntryId
              ? localDateKey(new Date(item.dueAt)).slice(0, 7) === localDateKey(input.plannedDate!).slice(0, 7)
              : localDateKey(new Date(item.dueAt)) === localDateKey(input.plannedDate!))
        )
      : eligibleTasks.filter(
          (item: any) => localDateKey(new Date(item.dueAt)) <= today
        );
  const task = input.plannedTaskId
    ? matchingTasks.find((item: any) => item.id === explicitCycleId)
    : [...matchingTasks].sort(
        (left: any, right: any) =>
          Number(localDateKey(new Date(right.dueAt)) === today) -
            Number(localDateKey(new Date(left.dueAt)) === today) ||
          new Date(right.dueAt).getTime() - new Date(left.dueAt).getTime()
      )[0];
  if (!task)
    return {
      allowed: false,
      reason:
        "Este controlo não está incluído num Plano do Dia publicado para hoje nem existem pendências anteriores atribuídas.",
      task: null,
      isPreviousPending: false,
      isFuturePlanned: false,
    };
  const assignees = Array.isArray(task.assigneeProfileIds)
    ? task.assigneeProfileIds
    : [];
  if (input.profile.role !== "manager" && !assignees.includes(input.profile.id))
    return {
      allowed: false,
      reason:
        "Este controlo foi agendado para outro colaborador. Apenas os responsáveis designados ou a Responsável de Qualidade podem preenchê-lo.",
      task,
      isPreviousPending: false,
      isFuturePlanned: false,
    };
  const isPreviousPending = task.module === "monthly_checklist" && !task.sourceEntryId
    ? localDateKey(new Date(task.dueAt)).slice(0, 7) < today.slice(0, 7)
    : localDateKey(new Date(task.dueAt)) < today;
  const isFuturePlanned = localDateKey(new Date(task.dueAt)) > today;
  const plannedDate = new Date(task.dueAt).toLocaleDateString("pt-PT");
  const reason = isPreviousPending
    ? `Preenchimento autorizado para a pendência do Plano do Dia de ${plannedDate}. A data prevista será mantida no registo.`
    : isFuturePlanned
      ? `Antecipação autorizada para o controlo previsto no Plano do Dia de ${plannedDate}. A data prevista e a data efetiva ficarão ambas registadas.`
      : input.profile.role === "manager"
        ? "Preenchimento autorizado como Responsável de Qualidade."
        : "Preenchimento autorizado pelo Plano do Dia.";
  const relatedBphfTasks =
    task.module === "bphf"
      ? (() => {
          const sameScope = tasks.filter((item: any) =>
            item.module === "bphf" && item.area === "Plano do Dia" &&
            item.factoryId === task.factoryId && item.status !== "cancelled" &&
            localDateKey(new Date(item.dueAt)) === localDateKey(new Date(task.dueAt))
          );
          const byId = new Map(sameScope.map((item: any) => [item.id, item]));
          const rootId = (item: any): number | null => {
            const seen = new Set<number>();
            while (item) {
              if (seen.has(item.id)) return null;
              seen.add(item.id);
              if (!item.parentTaskId) return item.id;
              item = byId.get(item.parentTaskId);
            }
            return null;
          };
          const rootTaskId = rootId(task);
          return rootTaskId === null ? [] : sameScope.filter((item: any) => rootId(item) === rootTaskId);
        })()
      : [];
  const bphfCriteria = relatedBphfTasks.length
    ? Array.from(new Set<string>(relatedBphfTasks.flatMap((item: any) => Array.isArray(item.bphfCriteria) ? item.bphfCriteria : BPHF_CRITERIA)))
    : task.bphfCriteria ?? null;
  const bphfCriterionTaskIds = Object.fromEntries(
    relatedBphfTasks.flatMap((item: any) =>
      (Array.isArray(item.bphfCriteria) ? item.bphfCriteria : BPHF_CRITERIA).map(
        (criterion: string) => [criterion, item.id]
      )
    )
  );
  return {
    allowed: true,
    reason,
    task,
    bphfCriteria,
    bphfCriterionTaskIds,
    isPreviousPending,
    isFuturePlanned,
  };
}

async function requireControlAuthorization(
  db: any,
  input: {
    module: (typeof qualityModuleValues)[number];
    factoryId?: number | null;
    plannedTaskId?: number;
    profile: OperationalProfile;
  }
) {
  const access = await assessControlAuthorization(db, input);
  if (!access.allowed)
    throw new TRPCError({ code: "FORBIDDEN", message: access.reason });
  return access;
}

async function reconcilePlannedControlTaskStatus(
  db: any,
  plannedTaskId: number | null | undefined
) {
  if (!plannedTaskId) return;
  const task = (
    await db
      .select()
      .from(controlTasks)
      .where(eq(controlTasks.id, plannedTaskId))
      .limit(1)
  )[0];
  if (!task || task.area !== "Plano do Dia" || task.status === "cancelled")
    return;
  const [entries, tasks, areaCatalog, monthlyItems, monthlyAssignments, monthlyAreaAssignments, monthlyAreaRows, factoryCatalog, nativeFragileCatalog] =
    await Promise.all([
      db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
      db.select().from(controlTasks).orderBy(controlTasks.dueAt),
      db.select().from(areas).orderBy(areas.name),
      db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
      db
        .select()
        .from(checklistItemFactories)
        .orderBy(checklistItemFactories.factoryId),
      db.select().from(checklistItemAreas),
      db.select().from(checklistAreas),
      db.select().from(factories).orderBy(factories.name),
      db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
    ]);
  const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
  const completed = isHistoricalPlanTaskSatisfied(
    task,
    entries,
    areaCatalog,
    monthlyItems,
    monthlyAssignments,
    factoryCatalog,
    monthlyAreaAssignments,
    monthlyAreaRows,
    fragileCatalog
  );
  const reconciledComplete =
    completed ||
    isCoveredByCompletedEquivalentPlan(task, tasks) ||
    isCoveredByCombinedSameScopePlans(task, tasks, entries);
  const latestMatchingEntry = entries.find((entry: any) =>
    entryMatchesPlannedTask(entry, task)
  );
  await db
    .update(controlTasks)
    .set(
      reconciledComplete
        ? {
            status: "completed",
            completedAt: latestMatchingEntry?.completedAt ?? task.dueAt,
            completedByProfileId:
              latestMatchingEntry?.registeredByProfileId ?? null,
            completedByName: latestMatchingEntry?.registeredByName ?? null,
            completedByTitle: latestMatchingEntry?.registeredByTitle ?? null,
          }
        : {
            status: "pending",
            completedAt: null,
            completedByProfileId: null,
            completedByName: null,
            completedByTitle: null,
          }
    )
    .where(eq(controlTasks.id, task.id));
}

function plannedTaskCoverageSet(task: any) {
  return new Set<string>(
    Array.isArray(task.plannedCoverage)
      ? task.plannedCoverage.filter(
          (slot: unknown): slot is string => typeof slot === "string"
        )
      : []
  );
}

export function coalesceMonthlyCycleTasks<T extends {
  id: number; module: string; factoryId: number | null; dueAt: Date;
  area: string; status: string; sourceEntryId?: number | null;
  plannedCoverage?: string[] | null; assigneeProfileIds?: number[] | null;
}>(tasks: T[], legacyCoverage?: (task: T) => string[]): T[] {
  const cycles = new Map<string, T>();
  const result: T[] = [];
  for (const task of [...tasks].sort((a, b) => +new Date(a.dueAt) - +new Date(b.dueAt) || a.id - b.id)) {
    if (task.module !== "monthly_checklist" || task.area !== "Plano do Dia" || task.sourceEntryId || task.status === "cancelled") {
      result.push(task);
      continue;
    }
    const key = `${task.factoryId}:${localDateKey(new Date(task.dueAt)).slice(0, 7)}`;
    const existing = cycles.get(key);
    const coverage = task.plannedCoverage?.length ? task.plannedCoverage : legacyCoverage?.(task);
    if (!existing) {
      const copy = { ...task, ...(coverage ? { plannedCoverage: [...coverage] } : {}) };
      cycles.set(key, copy);
      result.push(copy);
    } else {
      existing.plannedCoverage = Array.from(new Set([...(existing.plannedCoverage ?? []), ...(coverage ?? [])]));
      existing.assigneeProfileIds = Array.from(new Set([...(existing.assigneeProfileIds ?? []), ...(task.assigneeProfileIds ?? [])]));
      if (task.status === "pending") existing.status = "pending";
    }
  }
  return result;
}

function isCoveredByCompletedEquivalentPlan(task: any, tasks: any[]) {
  const requestedCoverage = plannedTaskCoverageSet(task);
  if (!requestedCoverage.size) return false;
  const dueDate = localDateKey(new Date(task.dueAt));
  return tasks.some(candidate => {
    if (
      candidate.id === task.id ||
      candidate.area !== "Plano do Dia" ||
      candidate.status === "cancelled" ||
      candidate.module !== task.module ||
      candidate.factoryId !== task.factoryId ||
      localDateKey(new Date(candidate.dueAt)) !== dueDate
    )
      return false;
    const candidateCoverage = plannedTaskCoverageSet(candidate);
    return (
      candidate.status === "completed" &&
      candidateCoverage.size >= requestedCoverage.size &&
      Array.from(requestedCoverage).every(slot => candidateCoverage.has(slot))
    );
  });
}

/**
 * Planos legados publicados no mesmo módulo, fábrica e data podem ter
 * cobertura complementar. A cobertura só é agregada no mesmo âmbito e nunca
 * atravessa módulos, fábricas ou datas operacionais.
 */
export function isCoveredByCombinedSameScopePlans(
  task: any,
  tasks: any[],
  entries: any[]
) {
  const requestedCoverage = plannedTaskCoverageSet(task);
  if (!requestedCoverage.size) return false;
  const dueDate = localDateKey(new Date(task.dueAt));
  const relatedPlans = tasks.filter(candidate =>
    candidate.area === "Plano do Dia" &&
    candidate.status !== "cancelled" &&
    candidate.module === task.module &&
    candidate.factoryId === task.factoryId &&
    localDateKey(new Date(candidate.dueAt)) === dueDate
  );
  if (relatedPlans.length < 2) return false;
  const completedCoverage = completedCoverageSlots(
    task.module,
    entries.filter(entry =>
      relatedPlans.some(plan => entryMatchesPlannedTask(entry, plan))
    )
  );
  return Array.from(requestedCoverage).every(slot =>
    completedCoverage.has(slot)
  );
}

/**
 * Corrige incoerências já verificáveis no estado gravado das tarefas do
 * Plano do Dia. Nunca cria, elimina ou altera verificações: compara somente
 * a cobertura ativa (excluindo registos eliminados) com o plano e sincroniza
 * a tarefa tanto para concluída como para pendente quando necessário.
 */
export async function reconcilePendingQualityTasks(db: any) {
  const [tasks, entries, areaCatalog, monthlyItems, monthlyAssignments,
    monthlyAreaAssignments, monthlyAreaRows, factoryCatalog, nativeFragileCatalog] =
    (await Promise.all([
      db.select().from(controlTasks).orderBy(controlTasks.dueAt),
      db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
      db.select().from(areas).orderBy(areas.name),
      db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
      db.select().from(checklistItemFactories).orderBy(checklistItemFactories.factoryId),
      db.select().from(checklistItemAreas),
      db.select().from(checklistAreas),
      db.select().from(factories).orderBy(factories.name),
      db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
    ])) as [any[], any[], any[], any[], any[], any[], any[], any[], any[]];
  const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
  const hasApprovedHistoricalCompletionRecovery = (entry: any, task: any) => {
    if (!isDeletedControlEntry(entry)) return false;
    const payload = entryPayload(entry);
    const recovery = payload.historicalCompletionRecovery;
    return (
      Number(payload.plannedTaskId) === task.id &&
      recovery &&
      typeof recovery === "object" &&
      !Array.isArray(recovery) &&
      (recovery as Record<string, unknown>).status === "approved" &&
      Number((recovery as Record<string, unknown>).plannedTaskId) === task.id
    );
  };
  const candidates = tasks.filter(task => {
    if (
      task.area !== "Plano do Dia" ||
      localDateKey(task.dueAt) > localDateKey(new Date())
    )
      return false;
    if (task.status !== "cancelled") return true;
    // Uma tarefa pode ter sido eliminada/cancelada no painel depois de o
    // preenchimento já ter sido guardado. Esses registos continuam a ser
    // evidência válida e não devem desaparecer da completitude. Só
    // reconsideramos a tarefa cancelada quando existe pelo menos um registo
    // ativo explicitamente associado à própria tarefa; tarefas canceladas
    // sem cobertura permanecem canceladas e não são reabertas.
    return entries.some(
      (entry: any) =>
        !isDeletedControlEntry(entry) && entryMatchesPlannedTask(entry, task)
    );
  });
  const repaired: Array<{ id: number; module: string; factoryId: number | null; dueDate: string }> = [];
  for (const task of candidates) {
    // Recuperação controlada: um registo histórico eliminado só pode
    // reconstruir a completitude quando a Responsável o marcou
    // explicitamente como recuperação aprovada para a própria tarefa. O
    // registo não é reativado e a regra global continua a excluir eliminados
    // das novas coberturas.
    const entriesForTask =
      task.status === "cancelled" ||
      entries.some((entry: any) =>
        hasApprovedHistoricalCompletionRecovery(entry, task)
      )
        ? entries.map((entry: any) => {
            if (!isDeletedControlEntry(entry)) return entry;
            const payload = entryPayload(entry);
            const mayRecoverDeletedEntry =
              Number(payload.plannedTaskId) === task.id &&
              (task.status === "cancelled" ||
                hasApprovedHistoricalCompletionRecovery(entry, task));
            return mayRecoverDeletedEntry
              ? { ...entry, payload: { ...payload, recordLifecycle: undefined } }
              : entry;
          })
        : entries;
    const complete = isHistoricalPlanTaskSatisfied(
      task,
      entriesForTask,
      areaCatalog,
      monthlyItems,
      monthlyAssignments,
      factoryCatalog,
      monthlyAreaAssignments,
      monthlyAreaRows,
      fragileCatalog
    );
    const reconciledComplete =
      complete ||
      isCoveredByCompletedEquivalentPlan(task, tasks) ||
      isCoveredByCombinedSameScopePlans(task, tasks, entries);
    // Nunca transformamos uma tarefa cancelada e incompleta numa pendência:
    // apenas restauramos a conclusão quando a cobertura ativa a comprova.
    const targetStatus =
      task.status === "cancelled"
        ? reconciledComplete
          ? "completed"
          : "cancelled"
        : reconciledComplete
          ? "completed"
          : "pending";
    if (task.status === targetStatus) continue;
    const latestMatchingEntry = entries.find((entry: any) =>
      entryMatchesPlannedTask(entry, task)
    );
    await db
      .update(controlTasks)
      .set({
        ...(reconciledComplete
          ? {
              status: "completed",
              completedAt: latestMatchingEntry?.completedAt ?? task.dueAt,
              completedByProfileId: null,
              completedByName: "Copiloto de Qualidade",
              completedByTitle: "Reconciliação automática supervisionada",
            }
          : {
              status: "pending",
              completedAt: null,
              completedByProfileId: null,
              completedByName: null,
              completedByTitle: null,
            }),
      })
      .where(eq(controlTasks.id, task.id));
    repaired.push({
      id: task.id,
      module: task.module,
      factoryId: task.factoryId ?? null,
      dueDate: localDateKey(task.dueAt),
    });
  }
  return repaired;
}

async function requireDb() {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "A base de dados não está disponível.",
    });
  return db;
}

function normalizeChecklistAreaName(name: string) {
  return name.replace(/\s+/g, " ").trim();
}

async function ensureChecklistArea(db: any, name: string, createdBy: string) {
  const normalizedName = normalizeChecklistAreaName(name);
  const existing = await db
    .select()
    .from(checklistAreas)
    .where(eq(checklistAreas.name, normalizedName))
    .limit(1);
  if (existing[0]) {
    if (existing[0].active !== "true")
      await db
        .update(checklistAreas)
        .set({ active: "true" })
        .where(eq(checklistAreas.id, existing[0].id));
    return existing[0].id;
  }
  const inserted = await db
    .insert(checklistAreas)
    .values({ name: normalizedName, active: "true", createdBy })
    .$returningId();
  return Number(inserted[0]!.id);
}

export const qualityRouter = router({
  accessStatus: publicProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const existing = await db
      .select()
      .from(qualityPinProfiles)
      .orderBy(qualityPinProfiles.id);
    const existingCodes = new Set(existing.map(profile => profile.code));
    const missing = QUALITY_TEAM_DEFAULTS.filter(
      profile => !existingCodes.has(profile.code)
    );
    if (missing.length) {
      await db
        .insert(qualityPinProfiles)
        .values(
          missing.map(profile => ({
            ...profile,
            active: "true" as const,
            pinHash: null,
            createdBy: ctx.user?.openId ?? "system-quality",
          }))
        );
    }
    const profiles = missing.length
      ? await db
          .select()
          .from(qualityPinProfiles)
          .orderBy(qualityPinProfiles.id)
      : existing;
    const managerProfile = profiles.find(profile => profile.role === "manager");
    const panelAccessRows = await db.select().from(qualityPanelAccess);
    const panelAccessByProfileId = new Map(panelAccessRows.map(row => [row.profileId, { internal: row.allowedPanels.filter(isQualityPanelKey), external: row.allowedExternalPanels?.filter(isQualityExternalPanelKey) ?? QUALITY_EXTERNAL_PANEL_KEYS }]));
    return {
      profiles: profiles.map(profile => ({
        id: profile.id,
        code: profile.code,
        name: profile.name,
        title: profile.title,
        role: profile.role,
        isConfigured: Boolean(profile.pinHash),
        active: profile.active === "true",
        panelAccess: profile.role === "manager" ? QUALITY_PANEL_KEYS : (panelAccessByProfileId.get(profile.id)?.internal ?? QUALITY_PANEL_KEYS),
        externalPanelAccess: profile.role === "manager" ? QUALITY_EXTERNAL_PANEL_KEYS : (panelAccessByProfileId.get(profile.id)?.external ?? QUALITY_EXTERNAL_PANEL_KEYS),
      })),
      activeProfile: ctx.operatorProfile ? {
        ...ctx.operatorProfile,
        panelAccess: ctx.operatorProfile.role === "manager" ? QUALITY_PANEL_KEYS : (panelAccessByProfileId.get(ctx.operatorProfile.id)?.internal ?? QUALITY_PANEL_KEYS),
        externalPanelAccess: ctx.operatorProfile.role === "manager" ? QUALITY_EXTERNAL_PANEL_KEYS : (panelAccessByProfileId.get(ctx.operatorProfile.id)?.external ?? QUALITY_EXTERNAL_PANEL_KEYS),
      } : null,
      canManage: ctx.operatorProfile?.role === "manager",
      canBootstrap: ctx.user?.role === "admin" && !managerProfile?.pinHash,
      needsInitialSetup: !profiles.every(profile => Boolean(profile.pinHash)),
    };
  }),

  configureTeamPins: protectedProcedure
    .input(
      z.object({
        pins: z
          .array(
            z.object({
              code: z.string().min(3).max(48),
              pin: z.string().regex(/^\d{4,8}$/),
            })
          )
          .min(1)
          .max(50),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const profiles = await db.select().from(qualityPinProfiles);
      const managerConfigured = profiles.some(
        profile => profile.role === "manager" && Boolean(profile.pinHash)
      );
      if (
        ctx.operatorProfile?.role !== "manager" &&
        !(ctx.user.role === "admin" && !managerConfigured)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Apenas a Responsável de Qualidade pode definir PINs.",
        });
      }
      for (const { code, pin } of input.pins) {
        if (!validatePin(pin))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Cada PIN deve ter entre 4 e 8 algarismos.",
          });
        const profile = profiles.find(item => item.code === code);
        if (!profile)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Perfil de equipa não encontrado.",
          });
        await db
          .update(qualityPinProfiles)
          .set({ pinHash: hashPin(pin) })
          .where(eq(qualityPinProfiles.id, profile.id));
      }
      return { success: true };
    }),

  createPinProfile: qualityManagerProcedure
    .input(z.object({
      name: z.string().trim().min(2).max(160),
      role: qualityProfileRoleSchema,
      pin: z.string().regex(/^\d{4,8}$/),
      allowedPanels: z.array(qualityPanelKeySchema).max(QUALITY_PANEL_KEYS.length),
      allowedExternalPanels: z.array(qualityExternalPanelKeySchema).max(QUALITY_EXTERNAL_PANEL_KEYS.length),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const existing = await db.select().from(qualityPinProfiles).where(eq(qualityPinProfiles.name, input.name)).limit(1);
      if (existing[0]) throw new TRPCError({ code: "CONFLICT", message: "Já existe um utilizador com este nome." });
      const profileDetails = qualityProfileRoleDetails[input.role];
      const inserted = await db.insert(qualityPinProfiles).values({
        code: `USR_${createSessionToken().slice(0, 24).toUpperCase()}`,
        name: input.name,
        title: profileDetails.title,
        role: input.role,
        pinHash: hashPin(input.pin),
        active: "true",
        createdBy: ctx.user!.openId,
      }).$returningId();
      const profile = (await db.select().from(qualityPinProfiles).where(eq(qualityPinProfiles.id, Number(inserted[0]!.id))).limit(1))[0]!;
      const allowedPanels = input.role === "manager" ? QUALITY_PANEL_KEYS : input.allowedPanels;
      const allowedExternalPanels = input.role === "manager" ? QUALITY_EXTERNAL_PANEL_KEYS : input.allowedExternalPanels;
      await db.insert(qualityPanelAccess).values({ profileId: profile.id, allowedPanels, allowedExternalPanels, updatedBy: ctx.user!.openId });
      return { id: profile.id, name: profile.name, title: profile.title, role: profile.role, active: profile.active === "true", isConfigured: Boolean(profile.pinHash), panelAccess: allowedPanels, externalPanelAccess: allowedExternalPanels };
    }),

  updatePinProfileAccess: qualityManagerProcedure
    .input(z.object({
      profileId: z.number().int(),
      role: qualityProfileRoleSchema,
      active: z.boolean(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const profiles = await db.select().from(qualityPinProfiles);
      const target = profiles.find(profile => profile.id === input.profileId);
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Utilizador não encontrado." });
      if (target.id === ctx.operatorProfile!.id) throw new TRPCError({ code: "BAD_REQUEST", message: "Não pode alterar as suas próprias autorizações a partir desta sessão." });
      const activeManagerRemains = profiles.some(profile => {
        const role = profile.id === target.id ? input.role : profile.role;
        const active = profile.id === target.id ? input.active : profile.active === "true";
        return role === "manager" && active;
      });
      if (!activeManagerRemains) throw new TRPCError({ code: "BAD_REQUEST", message: "Tem de permanecer pelo menos uma Responsável de Qualidade ativa." });
      const profileDetails = qualityProfileRoleDetails[input.role];
      await db.update(qualityPinProfiles).set({ role: input.role, title: profileDetails.title, active: input.active ? "true" : "false" }).where(eq(qualityPinProfiles.id, target.id));
      return { success: true };
    }),

  updatePinProfilePanels: qualityManagerProcedure
    .input(z.object({
      profileId: z.number().int(),
      allowedPanels: z.array(qualityPanelKeySchema).max(QUALITY_PANEL_KEYS.length),
      allowedExternalPanels: z.array(qualityExternalPanelKeySchema).max(QUALITY_EXTERNAL_PANEL_KEYS.length),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const profile = (await db.select().from(qualityPinProfiles).where(eq(qualityPinProfiles.id, input.profileId)).limit(1))[0];
      if (!profile) throw new TRPCError({ code: "NOT_FOUND", message: "Utilizador não encontrado." });
      if (profile.role === "manager") throw new TRPCError({ code: "BAD_REQUEST", message: "A Responsável de Qualidade mantém acesso integral aos painéis." });
      await db.insert(qualityPanelAccess).values({ profileId: profile.id, allowedPanels: input.allowedPanels, allowedExternalPanels: input.allowedExternalPanels, updatedBy: ctx.user!.openId }).onDuplicateKeyUpdate({ set: { allowedPanels: input.allowedPanels, allowedExternalPanels: input.allowedExternalPanels, updatedBy: ctx.user!.openId } });
      return { success: true };
    }),

  activatePinProfile: publicProcedure
    .input(
      z.object({
        profileId: z.number().int(),
        pin: z.string().regex(/^\d{4,8}$/),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const profile = (
        await db
          .select()
          .from(qualityPinProfiles)
          .where(eq(qualityPinProfiles.id, input.profileId))
          .limit(1)
      )[0];
      if (
        !profile ||
        profile.active !== "true" ||
        !verifyPin(input.pin, profile.pinHash)
      ) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "PIN inválido ou perfil indisponível.",
        });
      }
      const token = createSessionToken();
      const expiresAt = new Date(
        Date.now() + QUALITY_SESSION_HOURS * 60 * 60 * 1000
      );
      await db
        .insert(qualityPinSessions)
        .values({
          profileId: profile.id,
          tokenHash: hashSessionToken(token),
          oauthOpenId: ctx.user?.openId ?? "pin-only",
          expiresAt,
        });
      ctx.res.cookie(QUALITY_OPERATOR_COOKIE, token, {
        ...getSessionCookieOptions(ctx.req),
        maxAge: QUALITY_SESSION_HOURS * 60 * 60 * 1000,
      });
      return {
        success: true,
        profile: {
          id: profile.id,
          name: profile.name,
          title: profile.title,
          role: profile.role,
        },
      };
    }),

  deactivatePinProfile: publicProcedure.mutation(({ ctx }) => {
    ctx.res.clearCookie(QUALITY_OPERATOR_COOKIE, {
      ...getSessionCookieOptions(ctx.req),
      maxAge: -1,
    });
    return { success: true };
  }),

  metadata: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    const [persistedAreas, persistedFactories, persistedProfiles] =
      await Promise.all([
        db.select().from(areas).orderBy(areas.group, areas.name),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(qualityPinProfiles).orderBy(qualityPinProfiles.name),
      ]);
    return {
      areas: persistedAreas.map(area => ({
        id: area.id,
        name: area.name,
        group: area.group,
        factoryId: area.factoryId,
      })),
      factories: persistedFactories.map(factory => ({
        id: factory.id,
        code: factory.code,
        name: factory.name,
      })),
      collaborators: persistedProfiles
        .filter(profile => profile.active === "true")
        .map(profile => ({
          id: profile.id,
          name: profile.name,
          title: profile.title,
        })),
      modules: [
        { id: "bphf", label: "Verificação de BPHF" },
        { id: "metal_detectors", label: "Verificação de detetores de metais" },
        { id: "sensory", label: "Controlo sensorial de produto acabado" },
        { id: "shelf_life", label: "Controlo de amostras em shelf-life" },
        { id: "monthly_checklist", label: "Controlo Mensal" },
        { id: "weekly_checklist", label: "Controlo Semanal" },
        { id: "suggestion_boxes", label: "Verificação de caixas de sugestões" },
        { id: "fragile_items", label: "Verificação de quebráveis" },
        { id: "dispatch_control", label: "Controlo à expedição" },
        { id: "internal_analysis", label: "Análises internas" },
      ],
    };
  }),

  listAreas: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    return db.select().from(areas).orderBy(areas.group, areas.name);
  }),

  listBphfInspectionEmployees: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    const employees = await db
      .select()
      .from(bphfInspectionEmployees)
      .where(eq(bphfInspectionEmployees.active, "true"))
      .orderBy(bphfInspectionEmployees.name);
    return employees.map(employee => ({
      id: employee.id,
      name: employee.name,
    }));
  }),

  listBphfInspectionEmployeesAdmin: qualityManagerProcedure.query(async () => {
    const db = await requireDb();
    const employees = await db
      .select()
      .from(bphfInspectionEmployees)
      .orderBy(bphfInspectionEmployees.active, bphfInspectionEmployees.name);
    return employees.map(employee => ({
      id: employee.id,
      name: employee.name,
      active: employee.active === "true",
      createdAt: employee.createdAt,
      updatedAt: employee.updatedAt,
    }));
  }),

  createBphfInspectionEmployee: qualityManagerProcedure
    .input(z.object({ name: z.string().trim().min(2).max(160) }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const name = input.name.replace(/\s+/g, " ").trim();
      const existing = await db
        .select()
        .from(bphfInspectionEmployees)
        .where(eq(bphfInspectionEmployees.name, name))
        .limit(1);
      if (existing[0]) {
        if (existing[0].active !== "true") {
          await db
            .update(bphfInspectionEmployees)
            .set({ active: "true", updatedAt: new Date() })
            .where(eq(bphfInspectionEmployees.id, existing[0].id));
          return { id: existing[0].id, name: existing[0].name, reactivated: true };
        }
        throw new TRPCError({ code: "CONFLICT", message: "Já existe um colaborador com este nome." });
      }
      const result = await db.insert(bphfInspectionEmployees).values({
        name,
        active: "true",
        createdBy: ctx.user?.openId ?? `quality-profile-${ctx.operatorProfile!.id}`,
      });
      return { id: Number(result[0].insertId), name, reactivated: false };
    }),

  updateBphfInspectionEmployee: qualityManagerProcedure
    .input(z.object({ id: z.number().int().positive(), name: z.string().trim().min(2).max(160) }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const name = input.name.replace(/\s+/g, " ").trim();
      const target = (await db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.id)).limit(1))[0];
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Colaborador não encontrado." });
      const duplicate = (await db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.name, name)).limit(1))[0];
      if (duplicate && duplicate.id !== target.id) throw new TRPCError({ code: "CONFLICT", message: "Já existe um colaborador com este nome." });
      await db.update(bphfInspectionEmployees).set({ name, active: "true", updatedAt: new Date() }).where(eq(bphfInspectionEmployees.id, target.id));
      return { success: true, id: target.id, name };
    }),

  deleteBphfInspectionEmployee: qualityManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const target = (await db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.id)).limit(1))[0];
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Colaborador não encontrado." });
      await db.update(bphfInspectionEmployees).set({ active: "false", updatedAt: new Date() }).where(eq(bphfInspectionEmployees.id, target.id));
      return { success: true, id: target.id };
    }),

  previewBphfEmployeeMerge: qualityManagerProcedure
    .input(z.object({ sourceEmployeeId: z.number().int().positive(), targetEmployeeId: z.number().int().positive() }))
    .query(async ({ input }) => {
      if (input.sourceEmployeeId === input.targetEmployeeId)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Escolha dois colaboradores diferentes." });
      const db = await requireDb();
      const [source, target] = await Promise.all([
        db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.sourceEmployeeId)).limit(1),
        db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.targetEmployeeId)).limit(1),
      ]);
      if (!source[0] || !target[0]) throw new TRPCError({ code: "NOT_FOUND", message: "Colaborador não encontrado." });
      if (source[0].active !== "true" || target[0].active !== "true")
        throw new TRPCError({ code: "BAD_REQUEST", message: "A fusão requer dois colaboradores ativos." });
      const entries = await db.select().from(controlEntries);
      const affected = entries.filter(entry => {
        const payload = entry.payload as Record<string, unknown>;
        return payload.collaboratorId === input.sourceEmployeeId;
      });
      return {
        source: { id: source[0].id, name: source[0].name },
        target: { id: target[0].id, name: target[0].name },
        affectedEntries: affected.length,
        byModule: Object.entries(affected.reduce<Record<string, number>>((acc, entry) => { acc[entry.module] = (acc[entry.module] ?? 0) + 1; return acc; }, {})).map(([module, total]) => ({ module, total })),
        sample: affected.slice(0, 5).map(entry => ({ id: entry.id, module: entry.module, title: entry.title, completedAt: entry.completedAt })),
      };
    }),

  listBphfEmployeeMerges: qualityManagerProcedure.query(async () => {
    const db = await requireDb();
    return db.select().from(bphfEmployeeMerges).orderBy(desc(bphfEmployeeMerges.mergedAt));
  }),

  mergeBphfInspectionEmployees: qualityManagerProcedure
    .input(z.object({ sourceEmployeeId: z.number().int().positive(), targetEmployeeId: z.number().int().positive(), reason: z.string().trim().min(3).max(500) }))
    .mutation(async ({ ctx, input }) => {
      if (input.sourceEmployeeId === input.targetEmployeeId)
        throw new TRPCError({ code: "BAD_REQUEST", message: "Escolha dois colaboradores diferentes." });
      const db = await requireDb();
      const [sourceRows, targetRows] = await Promise.all([
        db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.sourceEmployeeId)).limit(1),
        db.select().from(bphfInspectionEmployees).where(eq(bphfInspectionEmployees.id, input.targetEmployeeId)).limit(1),
      ]);
      const source = sourceRows[0];
      const target = targetRows[0];
      if (!source || !target) throw new TRPCError({ code: "NOT_FOUND", message: "Colaborador não encontrado." });
      if (source.active !== "true" || target.active !== "true")
        throw new TRPCError({ code: "BAD_REQUEST", message: "A fusão requer dois colaboradores ativos." });
      const entries = await db.select().from(controlEntries);
      const affected = entries.filter(entry => (entry.payload as Record<string, unknown>).collaboratorId === source.id);
      const mergedAt = new Date();
      for (const entry of affected) {
        const payload = entry.payload as Record<string, unknown>;
        await db.update(controlEntries).set({ payload: {
          ...payload,
          collaboratorId: target.id,
          collaboratorName: target.name,
          collaboratorMerge: { fromId: source.id, fromName: source.name, toId: target.id, toName: target.name, mergedAt: mergedAt.toISOString() },
        } }).where(eq(controlEntries.id, entry.id));
      }
      await db.update(bphfInspectionEmployees).set({ active: "false", updatedAt: mergedAt }).where(eq(bphfInspectionEmployees.id, source.id));
      const audit = await db.insert(bphfEmployeeMerges).values({ sourceEmployeeId: source.id, targetEmployeeId: target.id, sourceName: source.name, targetName: target.name, reason: input.reason.trim(), affectedEntries: affected.length, mergedBy: ctx.user?.openId ?? `quality-profile-${ctx.operatorProfile!.id}`, mergedAt });
      return { success: true, auditId: Number(audit[0].insertId), sourceEmployeeId: source.id, targetEmployeeId: target.id, affectedEntries: affected.length };
    }),

  addBphfInspectionEmployee: qualityOperatorProcedure
    .input(
      z.object({
        name: z.string().trim().min(2).max(160),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const name = input.name.replace(/\s+/g, " ").trim();
      const existing = await db
        .select()
        .from(bphfInspectionEmployees)
        .where(eq(bphfInspectionEmployees.name, name))
        .limit(1);
      if (existing[0]) {
        if (existing[0].active !== "true")
          await db
            .update(bphfInspectionEmployees)
            .set({ active: "true" })
            .where(eq(bphfInspectionEmployees.id, existing[0].id));
        return {
          id: existing[0].id,
          name: existing[0].name,
          alreadyExists: true,
        };
      }
      const result = await db
        .insert(bphfInspectionEmployees)
        .values({
          name,
          active: "true",
          createdBy:
            ctx.user?.openId ?? `quality-profile-${ctx.operatorProfile!.id}`,
        });
      return { id: Number(result[0].insertId), name, alreadyExists: false };
    }),

  listBphfCollaboratorInspections: qualitySessionProcedure
    .input(
      z
        .object({
          collaboratorId: z.number().int().optional(),
          factoryId: z.number().int().optional(),
          result: resultSchema.optional(),
          operationalDate: dateInput.optional(),
          plannedTaskId: z.number().int().optional(),
          plannedTaskIds: z.array(z.number().int()).min(1).max(20).optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const conditions = [eq(controlEntries.module, "bphf")];
      if (input?.factoryId)
        conditions.push(eq(controlEntries.factoryId, input.factoryId));
      const entries = await db
        .select()
        .from(controlEntries)
        .where(and(...conditions))
        .orderBy(desc(controlEntries.completedAt))
        .limit(150);
      return entries.flatMap(entry => {
        if (isDeletedControlEntry(entry)) return [];
        const payload =
          entry.payload &&
          typeof entry.payload === "object" &&
          !Array.isArray(entry.payload)
            ? (entry.payload as Record<string, unknown>)
            : {};
        const collaboratorId = Number(payload.collaboratorId);
        const collaboratorName =
          typeof payload.collaboratorName === "string"
            ? payload.collaboratorName
            : "";
        const hasCollaborator = collaboratorId > 0 && Boolean(collaboratorName);
        const isNotApplicable = entry.result === "N/A";
        if (!hasCollaborator && !isNotApplicable) return [];
        if (input?.collaboratorId && collaboratorId !== input.collaboratorId)
          return [];
        if (input?.result && entry.result !== input.result) return [];
        const plannedTaskId = Number(payload.plannedTaskId);
        if (input?.plannedTaskId && plannedTaskId !== input.plannedTaskId)
          return [];
        if (input?.plannedTaskIds && !input.plannedTaskIds.includes(plannedTaskId))
          return [];
        if (
          input?.operationalDate &&
          entryOperationalDate(entry) !== localDateKey(input.operationalDate)
        )
          return [];
        return [
          {
            id: entry.id,
            collaboratorId: hasCollaborator ? collaboratorId : null,
            collaboratorName: hasCollaborator
              ? collaboratorName
              : "Não aplicável",
            criterion:
              typeof payload.criterion === "string"
                ? payload.criterion
                : entry.title,
            area: entry.area,
            result: entry.result,
            notes: entry.notes,
            completedAt: entry.completedAt,
            factoryId: entry.factoryId,
          },
        ];
      });
    }),

  controlAuthorization: qualitySessionProcedure
    .input(
      z.object({
        module: qualityModuleSchema,
        factoryId: z.number().int().optional(),
        plannedTaskId: z.number().int().optional(),
        plannedDate: z.date().optional(),
        viewerProfileId: z.number().int().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      if (input.plannedTaskId)
        await reconcilePlannedControlTaskStatus(db, input.plannedTaskId);
      const access = await assessControlAuthorization(db, {
        module: input.module,
        factoryId: input.factoryId ?? null,
        plannedTaskId: input.plannedTaskId,
        plannedDate: input.plannedDate,
        profile: ctx.operatorProfile!,
      });
      return {
        allowed: access.allowed,
        reason: access.reason,
        taskId: access.task?.id ?? null,
        assignedTo: access.task?.responsible ?? null,
        dueAt: access.task?.dueAt ?? null,
        bphfCriteria: (access as any).bphfCriteria ?? access.task?.bphfCriteria ?? null,
        bphfCriterionTaskIds: (access as any).bphfCriterionTaskIds ?? {},
        metalDetectorLines: access.task?.metalDetectorLines ?? null,
        isPreviousPending: access.isPreviousPending ?? false,
        isFuturePlanned: access.isFuturePlanned ?? false,
      };
    }),

  pendingControlTasks: qualitySessionProcedure
    .input(
      z.object({
        module: qualityModuleSchema,
        factoryId: z.number().int().nullable().optional(),
        viewerProfileId: z.number().int().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      await reconcilePendingQualityTasks(db);
      const isShared = sharedPlanModules.has(input.module);
      const today = localDateKey(new Date());
      const [
        tasks,
        entries,
        areaCatalog,
        monthlyItems,
        monthlyAssignments,
        factoryCatalog,
        monthlyAreaAssignments,
        monthlyAreaRows,
        nativeFragileCatalog,
      ] = await Promise.all([
        db.select().from(controlTasks).orderBy(controlTasks.dueAt),
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(areas).orderBy(areas.name),
        db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
        db
          .select()
          .from(checklistItemFactories)
          .orderBy(checklistItemFactories.factoryId),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(checklistItemAreas),
        db.select().from(checklistAreas),
        db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
      ]);
      const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
      return coalesceMonthlyCycleTasks(tasks, task => buildPlannedCoverage(task, entries,
        areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog,
        monthlyAreaAssignments, monthlyAreaRows, fragileCatalog))
        .filter(task => {
          const assignedProfiles = Array.isArray(task.assigneeProfileIds)
            ? task.assigneeProfileIds
            : [];
          const taskDate = localDateKey(new Date(task.dueAt));
            const inScope = isShared
              ? task.factoryId === null
              : input.factoryId === undefined
                ? task.factoryId !== null
                : task.factoryId === input.factoryId;
          const isFollowUpTask = Boolean(task.sourceEntryId);
          const isPendingOperationalTask =
            task.area === "Plano do Dia" &&
            task.module === input.module &&
            task.status !== "cancelled" &&
            taskDate < today &&
            isBusinessDay(new Date(task.dueAt)) &&
            !isPlanTaskResolved(
              task,
              entries,
              areaCatalog,
              monthlyItems,
              monthlyAssignments,
              factoryCatalog,
              monthlyAreaAssignments,
              monthlyAreaRows,
              fragileCatalog
            );
          const isPendingFollowUpTask =
            isFollowUpTask &&
            task.module === input.module &&
            task.status === "pending" &&
            taskDate <= today &&
            isBusinessDay(new Date(task.dueAt));
          return (
            inScope &&
            (isPendingOperationalTask || isPendingFollowUpTask) &&
            (ctx.operatorProfile!.role === "manager" ||
              assignedProfiles.includes(ctx.operatorProfile!.id))
          );
        })
        .map(task => ({
          id: task.id,
          dueAt: task.dueAt,
          responsible: task.responsible,
          factoryId: task.factoryId,
          title: task.title,
          description: task.description,
          isFollowUp: Boolean(task.sourceEntryId),
          sourceEntryId: task.sourceEntryId ?? null,
        }))
        .sort(
          (left, right) =>
            new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime()
        );
    }),

  listFactories: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    return db.select().from(factories).orderBy(factories.name);
  }),

  addArea: qualityManagerProcedure
    .input(
      z.object({
        name: z.string().min(2).max(120),
        group: z.enum(["bphf", "metal", "general"]),
        factoryId: z.number().int().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await db
        .insert(areas)
        .values({
          ...input,
          factoryId: input.factoryId ?? null,
          active: "true",
          createdBy: ctx.user!.openId,
        });
      return { success: true };
    }),

  listPlans: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select()
      .from(controlPlans)
      .orderBy(controlPlans.module, controlPlans.title);
  }),

  addPlan: qualityManagerProcedure
    .input(
      z.object({
        title: z.string().min(2).max(180),
        module: qualityModuleSchema,
        areaId: z.number().int(),
        factoryId: z.number().int().optional(),
        frequency: z.enum([
          "daily",
          "weekly",
          "monthly",
          "per_shift",
          "per_lot",
        ]),
        critical: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await db
        .insert(controlPlans)
        .values({
          ...input,
          factoryId: input.factoryId ?? null,
          critical: input.critical ? "true" : "false",
          active: "true",
          createdBy: ctx.user!.openId,
        });
      return { success: true };
    }),

  initializeMasterData: qualityManagerProcedure.mutation(async ({ ctx }) => {
    const db = await requireDb();
    const [existingAreas, existingFactories] = await Promise.all([
      db.select().from(areas).limit(1),
      db.select().from(factories).limit(1),
    ]);
    const defaultAreas = [
      { name: "Embalagem T", group: "bphf" as const },
      { name: "Produção T", group: "bphf" as const },
      { name: "Embalagem SG", group: "bphf" as const },
      { name: "Produção SG", group: "bphf" as const },
      { name: "SG", group: "metal" as const },
      { name: "Tradicional 1", group: "metal" as const },
      { name: "Tradicional 2", group: "metal" as const },
      { name: "Granel", group: "metal" as const },
      { name: "Fábrica II", group: "metal" as const },
    ];
    const defaultFactories = [
      { code: "F1_FATIADO", name: "Fábrica 1 (Fatiado)" },
      { code: "F2_GRANEL", name: "Fábrica 2 (granel)" },
      { code: "F3_SEM_GLUTEN", name: "Fabrica 3 (Sem Gluten)" },
      { code: "LINHA_CROUTONS", name: "Linha Croutons" },
    ];
    let created = 0;
    if (!existingAreas.length) {
      await db
        .insert(areas)
        .values(
          defaultAreas.map(area => ({
            ...area,
            factoryId: null,
            active: "true" as const,
            createdBy: ctx.user!.openId,
          }))
        );
      created += defaultAreas.length;
    }
    if (!existingFactories.length) {
      await db
        .insert(factories)
        .values(
          defaultFactories.map(factory => ({
            ...factory,
            active: "true" as const,
            createdBy: ctx.user!.openId,
          }))
        );
      created += defaultFactories.length;
    }
    const currentFactories = await db.select().from(factories);
    const existingBphfAreas = await db
      .select()
      .from(areas)
      .where(eq(areas.group, "bphf"));
    const existingMetalAreas = await db
      .select()
      .from(areas)
      .where(eq(areas.group, "metal"));
    const bphfAreasToCreate = currentFactories.flatMap(factory =>
      BPHF_AREA_NAMES.filter(
        name =>
          !existingBphfAreas.some(
            area => area.factoryId === factory.id && area.name === name
          )
      ).map(name => ({
        name,
        group: "bphf" as const,
        factoryId: factory.id,
        active: "true" as const,
        createdBy: ctx.user!.openId,
      }))
    );
    if (bphfAreasToCreate.length) {
      await db.insert(areas).values(bphfAreasToCreate);
      created += bphfAreasToCreate.length;
    }
    const metalLinesByFactory: Record<string, string[]> = {
      F1_FATIADO: ["Linha 1", "Linha 2", "Linha Croutons"],
      F2_GRANEL: ["Linha principal"],
      F3_SEM_GLUTEN: ["Linha principal SG"],
    };
    const metalAreasToCreate = currentFactories.flatMap(factory =>
      (metalLinesByFactory[factory.code] ?? [])
        .filter(
          name =>
            !existingMetalAreas.some(
              area => area.factoryId === factory.id && area.name === name
            )
        )
        .map(name => ({
          name,
          group: "metal" as const,
          factoryId: factory.id,
          active: "true" as const,
          createdBy: ctx.user!.openId,
        }))
    );
    if (metalAreasToCreate.length) {
      await db.insert(areas).values(metalAreasToCreate);
      created += metalAreasToCreate.length;
    }
    return { success: true, created };
  }),

  dashboard: qualitySessionProcedure
    .input(
      z
          .object({
            factoryId: z.number().int().optional(),
            date: dateInput.optional(),
            viewerProfileId: z.number().int().optional(),
          })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      await reconcilePendingQualityTasks(db);
      const [
        tasks,
        ncs,
        entries,
        actions,
        nativeFragileCatalog,
        factoryCatalog,
        areaCatalog,
        monthlyItems,
        monthlyAssignments,
        monthlyAreaAssignments,
        monthlyAreaRows,
      ] = await Promise.all([
        db.select().from(controlTasks).orderBy(controlTasks.dueAt),
        db
          .select()
          .from(nonconformities)
          .orderBy(desc(nonconformities.detectedAt)),
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(correctiveActions).orderBy(correctiveActions.dueAt),
        db
          .select()
          .from(fragileItems)
          .orderBy(
            fragileItems.location,
            fragileItems.sortOrder,
            fragileItems.name
          ),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(areas).orderBy(areas.name),
        db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
        db
          .select()
          .from(checklistItemFactories)
          .orderBy(checklistItemFactories.factoryId),
        db.select().from(checklistItemAreas),
        db.select().from(checklistAreas),
      ]);
      const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
      const scopedTasks = scopeToFactory(tasks, input?.factoryId);
      const scopedNcs = scopeToFactory(ncs, input?.factoryId);
      const scopedEntries = scopeToFactory(entries, input?.factoryId).filter(
        entry => !isDeletedControlEntry(entry)
      );
      const scopedActions = scopeToFactory(actions, input?.factoryId);
      const scopedFragileCatalog = scopeToFactory(
        fragileCatalog,
        input?.factoryId
      );
      const now = new Date();
      const operationalDate = input?.date
        ? new Date(
            input.date.getFullYear(),
            input.date.getMonth(),
            input.date.getDate()
          )
        : nextBusinessDay(now);
      const { start, end } = asDateRange(operationalDate);
      const tomorrowDate = businessDayAfter(operationalDate);
      const { start: tomorrowStart, end: tomorrowEnd } =
        asDateRange(tomorrowDate);
      const workingWeekStart = startOfWorkingWeek(operationalDate);
      const workingWeekEnd = new Date(workingWeekStart);
      workingWeekEnd.setDate(workingWeekEnd.getDate() + 5);
      const businessTasks = scopedTasks.filter(
        task => isBusinessDay(task.dueAt) && task.status !== "cancelled"
      );
      const completedToday = scopedEntries.filter(
        entry => entryOperationalDate(entry) === localDateKey(operationalDate)
      );
      const todayTasks = coalesceMonthlyCycleTasks(businessTasks, task => buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog)).filter(
        task => task.module === "monthly_checklist" && task.area === "Plano do Dia" && !task.sourceEntryId
          ? localDateKey(new Date(task.dueAt)).slice(0, 7) === localDateKey(operationalDate).slice(0, 7)
          : task.dueAt >= start && task.dueAt < end
      );
      const plannedControls = todayTasks.filter(
        task => task.area === "Plano do Dia"
      );
      const adHocTasks = businessTasks.filter(
        task => task.area !== "Plano do Dia"
      );
      const hasScheduleForSelectedDate = todayTasks.length > 0;
      const visibleAdHocTasks = hasScheduleForSelectedDate
        ? adHocTasks.filter(task => task.dueAt >= start && task.dueAt < end)
        : [];
      const completedTasksToday = todayTasks.filter(
        task => task.area !== "Plano do Dia" && task.status === "completed"
      );
      const monthlyChecklistPlannedThisMonth = businessTasks.some(
        task =>
          task.module === "monthly_checklist" &&
          task.dueAt.getFullYear() === operationalDate.getFullYear() &&
          task.dueAt.getMonth() === operationalDate.getMonth()
      );
      const monthlyChecklistReminder =
        !input?.factoryId &&
        operationalDate.getDate() >= 20 &&
        !monthlyChecklistPlannedThisMonth;
      const foodDefensePlannedThisYear = businessTasks.some(
        task =>
          task.module === "food_defense" &&
          task.dueAt.getFullYear() === operationalDate.getFullYear()
      );
      const foodDefenseReminder =
        !input?.factoryId && !foodDefensePlannedThisYear;
      const payloadFor = (entry: (typeof entries)[number]) =>
        entryPayload(entry);
      const isPlannedControlCompleted = (
        task: (typeof plannedControls)[number]
      ) =>
        isPlanTaskResolved(
          task,
          entries,
          areaCatalog,
          monthlyItems,
          monthlyAssignments,
          factoryCatalog,
          monthlyAreaAssignments,
          monthlyAreaRows,
          scopedFragileCatalog
        );
      const completedPlannedControls = plannedControls.filter(
        isPlannedControlCompleted
      );
      const missingVerificationsForPlannedControl = (
        task: (typeof plannedControls)[number]
      ) => {
        const taskEntries = coverageEntriesForPlannedTask(entries, task);
        if (Array.isArray(task.plannedCoverage) && task.plannedCoverage.length) {
          const completedSlots = completedCoverageSlots(task.module, taskEntries);
          const missingSlots = task.plannedCoverage.filter(
            slot => !completedSlots.has(slot)
          );
          if (task.module === "food_defense")
            return {
              count: missingSlots.length,
              labels: missingSlots.length
                ? [`${missingSlots.length} ponto(s) da checklist Food Defense`]
                : [],
            };
          const snapshotPoints = task.catalogSnapshot ? catalogPointsForFactory(task.catalogSnapshot, task.factoryId ?? 0) : [];
          const snapshotPointById = new Map(snapshotPoints.map(point => [point.id, point]));
          const itemById = new Map(monthlyItems.map(item => [item.id, item]));
          const weeklyItemById = new Map(
            (task.catalogSnapshot?.module === "weekly_checklist" ? snapshotPoints : weeklyChecklistItemsForFactory(task.factoryId ?? 0)).map(item => [
              item.id,
              item,
            ])
          );
          const fragileById = new Map(
            scopedFragileCatalog.map(item => [item.id, item])
          );
          const equipmentNameById: Record<string, string> = {
            "f1-freezer-1": "Equipamento de congelação 1",
            "f1-freezer-2": "Equipamento de congelação 2",
            "f2-cold-room": "Câmara de Frio",
            "f2-dispatch-freezer": "Arca de Congelação expedição",
          };
          const labels = missingSlots.map(slot => {
            const [type, first, second] = JSON.parse(slot) as [
              string,
              string | number | undefined,
              string | undefined,
            ];
            if (type === "bphf") return `${first} · ${second}`;
            if (type === "metal" || type === "suggestion") return String(first);
            if (type === "temperature")
              return snapshotPointById.get(String(first))?.label ?? equipmentNameById[String(first)] ?? String(first);
            if (type === "monthly")
              return `${snapshotPointById.get(String(first))?.label ?? itemById.get(Number(first))?.label ?? "Ponto da checklist"} · ${second}`;
            if (type === "weekly") {
              const item = weeklyItemById.get(String(first));
              return `${item?.label ?? `Ponto semanal ${String(first)}`} · ${second}`;
            }
            if (type === "fragile")
              return snapshotPointById.get(String(first))?.label ?? fragileById.get(Number(first))?.name ?? `Ponto de Quebráveis ${first}`;
            return "Registo mínimo do controlo";
          });
          return { count: missingSlots.length, labels };
        }
        if (task.module === "temperature_controls") {
          const equipmentNameById: Record<string, string> = {
            "f1-freezer-1": "Equipamento de congelação 1",
            "f1-freezer-2": "Equipamento de congelação 2",
            "f2-cold-room": "Câmara de Frio",
            "f2-dispatch-freezer": "Arca de Congelação expedição",
          };
          const registeredEquipmentIds = new Set(
            taskEntries.flatMap(entry => {
              const equipment = entryPayload(entry).equipment;
              return Array.isArray(equipment)
                ? equipment
                    .map(item =>
                      item && typeof item === "object"
                        ? (item as Record<string, unknown>).id
                        : null
                    )
                    .filter((id): id is string => typeof id === "string")
                : [];
            })
          );
          const missing = expectedTemperatureEquipmentIds(task).filter(
            equipmentId => !registeredEquipmentIds.has(equipmentId)
          );
          return {
            count: missing.length,
            labels: missing.map(
              equipmentId => equipmentNameById[equipmentId] ?? equipmentId
            ),
          };
        }
        if (task.module === "metal_detectors") {
          const expected = expectedMetalDetectorLines(task, areaCatalog);
          const completed = new Set(taskEntries.map(entry => entry.area));
          const missing = expected.filter(line => !completed.has(line));
          return { count: missing.length, labels: missing };
        }
        if (task.module === "bphf") {
          const expectedAreas = expectedBphfAreas(task, areaCatalog);
          const expectedCriteria = Array.isArray(task.bphfCriteria)
            ? BPHF_CRITERIA.filter(criterion =>
                task.bphfCriteria!.includes(criterion)
              )
            : BPHF_CRITERIA;
          const completed = completedCoverageSlots("bphf", taskEntries);
          const missing = expectedAreas.flatMap(area =>
            expectedCriteria
              .filter(
                criterion =>
                  !completed.has(coverageSlot("bphf", area, criterion))
              )
              .map(criterion => `${area} · ${criterion}`)
          );
          return { count: missing.length, labels: missing };
        }
        if (task.module === "suggestion_boxes") {
          const factory = factoryCatalog.find(
            item => item.id === task.factoryId
          );
          const completed = new Set(taskEntries.map(entry => entry.area));
          const missing = suggestionLocationsForFactory(factory?.code).filter(
            location => !completed.has(location)
          );
          return { count: missing.length, labels: missing };
        }
        if (task.module === "monthly_checklist") {
          const areaNameById = new Map(
            monthlyAreaRows
              .filter(area => area.active !== "false")
              .map(area => [area.id, area.name])
          );
          const itemById = new Map(monthlyItems.map(item => [item.id, item]));
          const expected = monthlyItems
            .filter(
              item =>
                item.active === "true" &&
                (monthlyAssignments.some(
                  assignment => assignment.checklistItemId === item.id
                )
                  ? monthlyAssignments.some(
                      assignment =>
                        assignment.checklistItemId === item.id &&
                        assignment.factoryId === task.factoryId
                    )
                  : true)
            )
            .flatMap(item => {
              const areas = monthlyAreaAssignments
                .filter(assignment => assignment.checklistItemId === item.id)
                .map(assignment =>
                  areaNameById.get(assignment.checklistAreaId)
                )
                .filter((area): area is string => Boolean(area));
              return (areas.length ? areas : [item.area ?? "Geral"]).map(
                area => `${item.id}:${area}`
              );
            });
          const completed = new Set(
            taskEntries
              .map(entry => {
                const itemId = entryPayload(entry).checklistItemId;
                return typeof itemId === "number" && entry.area
                  ? `${itemId}:${entry.area}`
                  : null;
              })
              .filter((key): key is string => Boolean(key))
          );
          const missing = expected.filter(key => !completed.has(key));
          return {
            count: missing.length,
            labels: missing.map(key => {
              const [itemId, area] = key.split(":");
              const item = itemById.get(Number(itemId));
              return `${item?.label ?? "Ponto da checklist"} · ${area}`;
            }),
          };
        }
        if (task.module === "fragile_items") {
          const completed = new Set(
            taskEntries
              .filter(contributesToFragileRoutine)
              .map(entry => entryPayload(entry).fragileItemId)
              .filter((itemId): itemId is number => typeof itemId === "number")
          );
          const applicableItems = fragileItemsForTask(task, fragileCatalog, entries);
          const slots = Array.isArray(task.plannedCoverage) ? task.plannedCoverage
            : buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments,
              factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog);
          const expected = new Set(slots.flatMap(slot => {
            try { const parsed = JSON.parse(slot); return parsed[0] === "fragile" ? [Number(parsed[1])] : []; }
            catch { return []; }
          }));
          const missing = applicableItems.filter(item => expected.has(item.id) && !completed.has(item.id)).map(item => item.name);
          return { count: missing.length, labels: missing };
        }
        if (task.module === "food_defense") {
          const completedIds = new Set<string>();
          taskEntries.forEach(entry => {
            const payload = entryPayload(entry);
            if (typeof payload.foodDefenseCriterionId === "string")
              completedIds.add(payload.foodDefenseCriterionId);
            if (Array.isArray(payload.criteria))
              payload.criteria.forEach(criterion => {
                if (
                  criterion &&
                  typeof criterion === "object" &&
                  !Array.isArray(criterion) &&
                  typeof (criterion as Record<string, unknown>).id === "string"
                )
                  completedIds.add(
                    (criterion as Record<string, string>).id
                  );
              });
          });
          const count = Math.max(
            0,
            FOOD_DEFENSE_EXPECTED_CRITERIA - completedIds.size
          );
          return {
            count,
            labels: count ? [`${count} ponto(s) da checklist Food Defense`] : [],
          };
        }
        return taskEntries.length
          ? { count: 0, labels: [] }
          : { count: 1, labels: ["Registo mínimo do controlo"] };
      };
      const resolvedPending = coalesceMonthlyCycleTasks(businessTasks, task =>
        buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments,
          factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog)).filter(task =>
        task.area === "Plano do Dia"
          ? !isPlannedControlCompleted(task)
          : task.status === "pending"
      );
      const resolvedOverdue = resolvedPending.filter(task => task.dueAt < start);
      const visiblePending = hasScheduleForSelectedDate ? resolvedPending : [];
      const visibleOverdue = hasScheduleForSelectedDate ? resolvedOverdue : [];
      const dailyExpectedCount = todayTasks.length;
      const dailyCompletedCount =
        completedTasksToday.length + completedPlannedControls.length;
      const effectiveDailyExpectedCount = dailyExpectedCount;
      const visibleFactories = input?.factoryId
        ? factoryCatalog.filter(factory => factory.id === input.factoryId)
        : factoryCatalog;
      const moduleProgressByFactory = Object.fromEntries(
        qualityModuleValues.map(module => [
          module,
          visibleFactories.map(factory => {
            const factoryControls = plannedControls.filter(
              task => task.module === module && task.factoryId === factory.id
            );
            const isAnnualFoodDefense = module === "food_defense";
            if (!factoryControls.length)
              return {
                factoryId: factory.id,
                expected: 0,
                completed: 0,
                registeredToday: 0,
                percentage: 0,
                ...(module === "weekly_checklist"
                  ? { weeklyAreaCounts: { total: 0, completed: 0, pending: 0 } }
                  : {}),
              };
            const pendingControl = factoryControls.find(
              task => !isPlannedControlCompleted(task)
            );
            const factoryEntriesToday =
              module === "food_defense"
                ? scopedEntries.filter(
                    entry =>
                      entry.module === module &&
                      entry.factoryId === factory.id &&
                      entry.completedAt.getFullYear() ===
                        operationalDate.getFullYear()
                  )
                : completedToday.filter(
                    entry =>
                      entry.module === module && entry.factoryId === factory.id
                  );
            let expected = isAnnualFoodDefense ? 1 : factoryControls.length;
            let completed = isAnnualFoodDefense
              ? 0
              : factoryControls.filter(isPlannedControlCompleted).length;
            let weeklyAreaCounts: ReturnType<typeof weeklyChecklistAreaCounts> | undefined;
            if (module === "fragile_items") {
              // The original published slots win over current cadence/activation.
              const expectedSlots = new Set(factoryControls.flatMap(task => Array.isArray(task.plannedCoverage) ? task.plannedCoverage
                : buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments,
                  factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog)));
              const completedSlots = completedCoverageSlots(module, scopedEntries.filter(entry =>
                factoryControls.some(task => entryMatchesPlannedTask(entry, task))));
              expected = expectedSlots.size;
              completed = Array.from(expectedSlots).filter(slot => completedSlots.has(slot)).length;
            } else if (module === "bphf") {
              const expectedAreas = expectedBphfAreas(
                { factoryId: factory.id },
                areaCatalog
              );
              const plannedCriteria = new Set(
                factoryControls.flatMap(task =>
                  Array.isArray(task.bphfCriteria)
                    ? task.bphfCriteria
                    : [...BPHF_CRITERIA]
                )
              );
              const expectedCriteria = BPHF_CRITERIA.filter(criterion =>
                plannedCriteria.has(criterion)
              );
              expected = expectedAreas.length * expectedCriteria.length;
              const completedSlots = completedCoverageSlots(
                "bphf",
                factoryEntriesToday
              );
              completed = expectedAreas.reduce(
                (total, area) =>
                  total +
                  expectedCriteria.filter(criterion =>
                    completedSlots.has(coverageSlot("bphf", area, criterion))
                  ).length,
                0
              );
            } else if (module === "suggestion_boxes") {
              const expectedLocations = suggestionLocationsForFactory(
                factory.code
              );
              expected = expectedLocations.length;
              const completedLocations = new Set(
                factoryEntriesToday.map(entry => entry.area)
              );
              completed = expectedLocations.filter(location =>
                completedLocations.has(location)
              ).length;
            } else if (module === "metal_detectors") {
              const expectedLines = expectedMetalDetectorLines(
                {
                  factoryId: factory.id,
                  metalDetectorLines: factoryControls[0]?.metalDetectorLines,
                },
                areaCatalog
              );
              expected = expectedLines.length;
              const completedLines = new Set(
                factoryEntriesToday.map(entry => entry.area)
              );
              completed = expectedLines.filter(line =>
                completedLines.has(line)
              ).length;
            } else if (module === "monthly_checklist") {
              const expectedSlots = new Set(factoryControls.flatMap(task =>
                task.plannedCoverage?.length ? task.plannedCoverage :
                  buildPlannedCoverage(task, entries, areaCatalog, monthlyItems,
                    monthlyAssignments, factoryCatalog, monthlyAreaAssignments,
                    monthlyAreaRows, fragileCatalog)
              ));
              const completedSlots = completedCoverageSlots("monthly_checklist",
                coverageEntriesForPlannedTask(entries, factoryControls[0]));
              expected = expectedSlots.size;
              completed = Array.from(expectedSlots).filter(slot => completedSlots.has(slot)).length;
            } else if (module === "weekly_checklist") {
              // O resumo semanal tem a mesma granularidade da tarefa: cada
              // combinação ponto/área aplicável é um slot independente. Se a
              // tarefa tiver uma fotografia de cobertura, essa fotografia
              // prevalece sobre alterações posteriores do catálogo.
              const explicitWeeklySlots = factoryControls.flatMap(task =>
                Array.isArray(task.plannedCoverage)
                  ? task.plannedCoverage.filter(slot => {
                      try {
                        const parsed = JSON.parse(slot);
                        return Array.isArray(parsed) && parsed[0] === "weekly";
                      } catch {
                        return false;
                      }
                    })
                  : []
              );
              const expectedWeeklySlots = Array.from(
                new Set(
                  explicitWeeklySlots.length
                    ? explicitWeeklySlots
                    : weeklyChecklistSlots(factory.id)
                )
              );
              const completedWeeklySlots = completedCoverageSlots(
                "weekly_checklist",
                entries.filter(entry => factoryControls.some(task => entryMatchesPlannedTask(entry, task)))
              );
              expected = expectedWeeklySlots.length;
              completed = expectedWeeklySlots.filter(slot =>
                completedWeeklySlots.has(slot)
              ).length;
              weeklyAreaCounts = weeklyChecklistAreaCounts(
                factory.id, expectedWeeklySlots, completedWeeklySlots
              );
            } else if (module === "temperature_controls") {
              const expectedEquipmentIds = Array.from(
                new Set(
                  factoryControls.flatMap(task =>
                    expectedTemperatureEquipmentIds(task)
                  )
                )
              );
              expected = expectedEquipmentIds.length;
              const completedEquipmentIds = new Set(
                factoryEntriesToday
                  .flatMap(entry =>
                    Array.isArray(payloadFor(entry).equipment)
                      ? payloadFor(entry).equipment
                      : []
                  )
                  .map(item =>
                    item && typeof item === "object"
                      ? (item as Record<string, unknown>).id
                      : null
                  )
                  .filter((id): id is string => typeof id === "string")
              );
              completed = expectedEquipmentIds.filter(equipmentId =>
                completedEquipmentIds.has(equipmentId)
              ).length;
            } else if (module === "food_defense") {
              expected = FOOD_DEFENSE_EXPECTED_CRITERIA;
              const completedCriterionIds = new Set<string>();
              factoryEntriesToday.forEach(entry => {
                const payload = payloadFor(entry);
                if (typeof payload.foodDefenseCriterionId === "string")
                  completedCriterionIds.add(payload.foodDefenseCriterionId);
                if (Array.isArray(payload.criteria))
                  payload.criteria.forEach(criterion => {
                    if (
                      criterion &&
                      typeof criterion === "object" &&
                      !Array.isArray(criterion) &&
                      typeof (criterion as Record<string, unknown>).id ===
                        "string"
                    )
                      completedCriterionIds.add(
                        (criterion as Record<string, string>).id
                      );
                  });
              });
              completed = completedCriterionIds.size;
            }
            // A partir da configuração versionada, todos os painéis contam os
            // mesmos slots publicados, incluindo pontos entretanto desativados.
            if (factoryControls.some(task => task.catalogSnapshot) && !oneSubmissionPlanModules.has(module)) {
              const expectedSlots = new Set(factoryControls.flatMap(task => Array.isArray(task.plannedCoverage) ? task.plannedCoverage : buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog)));
              const completedSlots = completedCoverageSlots(module, entries.filter(entry => factoryControls.some(task => coverageEntriesForPlannedTask([entry], task).length > 0)));
              expected = expectedSlots.size;
              completed = Array.from(expectedSlots).filter(slot => completedSlots.has(slot)).length;
              if (module === "weekly_checklist") {
                const points = new Map<string, {id: string; areas: string[]}>();
                factoryControls.forEach(task => {
                  const definitions = task.catalogSnapshot ? catalogPointsForFactory(task.catalogSnapshot, factory.id) : weeklyChecklistItemsForFactory(factory.id);
                  definitions.forEach(point => {
                    const previous = points.get(point.id);
                    points.set(point.id, {id: point.id, areas: Array.from(new Set([...(previous?.areas ?? []), ...point.areas]))});
                  });
                });
                weeklyAreaCounts = weeklyChecklistAreaCounts(factory.id, expectedSlots, completedSlots, Array.from(points.values()));
              }
            }
            const reconciled = reconcileFactoryCompletion(
              expected,
              completed,
              Boolean(pendingControl)
            );
            return {
              factoryId: factory.id,
              expected,
              completed: reconciled.completed,
              registeredToday: expected ? reconciled.completed : 0,
              percentage: reconciled.percentage,
              ...(pendingControl && reconciled.completed < expected
                ? { pendingTaskId: pendingControl.id }
                : {}),
              ...(weeklyAreaCounts ? { weeklyAreaCounts } : {}),
            };
          }),
        ])
      );
      const moduleProgress = Object.fromEntries(
        qualityModuleValues.map(module => {
          const factoryProgress = moduleProgressByFactory[module] ?? [];
          const moduleControls = plannedControls.filter(
            task => task.module === module
          );
          const isSharedModule = sharedPlanModules.has(module);
          const expected = isSharedModule
            ? moduleControls.length
            : factoryProgress.reduce((sum, item) => sum + item.expected, 0);
          const completed = isSharedModule
            ? moduleControls.filter(isPlannedControlCompleted).length
            : factoryProgress.reduce((sum, item) => sum + item.completed, 0);
          const pendingTaskTitles = moduleControls
            .filter(task => !isPlannedControlCompleted(task))
            .map(task => task.title);
          const completionTimes = completedToday
            .filter(
              entry =>
                entry.module === module &&
                moduleControls.some(
                  task =>
                    task.factoryId === null ||
                    task.factoryId === entry.factoryId
                )
            )
            .map(entry => entry.completedAt);
          const lastCompletedAt = completionTimes.reduce<Date | undefined>(
            (latest, date) => (!latest || date > latest ? date : latest),
            undefined
          );
          return [
            module,
            {
              expected,
              completed,
              registeredToday: expected ? completed : 0,
              pending: Array.from(new Set(pendingTaskTitles)),
              percentage: expected
                ? Number(((completed / expected) * 100).toFixed(1))
                : 0,
              lastCompletedAt,
            },
          ];
        })
      );
      const critical = scopedNcs.filter(
        nc => nc.status !== "closed" && nc.severity === "critical"
      );
      const openActions = scopedActions.filter(
        action => action.status !== "verified"
      );
      const fragilePending = new Set(plannedControls.filter(task => task.module === "fragile_items").flatMap(task => {
        if (isPlannedControlCompleted(task)) return [];
        const expected = Array.isArray(task.plannedCoverage) ? task.plannedCoverage
          : buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments,
            factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog);
        const completed = completedCoverageSlots("fragile_items", coverageEntriesForPlannedTask(scopedEntries, task));
        return expected.filter(slot => !completed.has(slot)).map(slot => `${task.factoryId}:${slot}`);
      }));
      return {
        tasks: visibleAdHocTasks.slice(0, 20),
        plannedControls: plannedControls.map(task => {
          const completed = isPlannedControlCompleted(task);
          const missing = completed
            ? { count: 0, labels: [] }
            : missingVerificationsForPlannedControl(task);
          return {
            ...task,
            completed,
            missingVerificationCount: missing.count,
            missingVerifications: missing.labels,
          };
        }),
        operationalDate,
        taskGroups: {
          today: visibleAdHocTasks,
          tomorrow: hasScheduleForSelectedDate
            ? adHocTasks.filter(
                task => task.dueAt >= tomorrowStart && task.dueAt < tomorrowEnd
              )
            : [],
          thisWeek: hasScheduleForSelectedDate
            ? adHocTasks.filter(
                task =>
                  task.dueAt >= workingWeekStart &&
                  task.dueAt < workingWeekEnd &&
                  !(task.dueAt >= start && task.dueAt < tomorrowEnd)
              )
            : [],
        },
        criticalNcs: critical.slice(0, 6),
        dueActions: openActions
          .filter(action => action.dueAt && action.dueAt < now)
          .slice(0, 6),
        metrics: {
          pending: visiblePending.length,
          overdue: visibleOverdue.length,
          criticalOpen: critical.length,
          completedToday: completedToday.length,
          fragilePending: fragilePending.size,
          dailyExecutionRate: effectiveDailyExpectedCount
            ? Number(
                (
                  (dailyCompletedCount / effectiveDailyExpectedCount) *
                  100
                ).toFixed(1)
              )
            : 0,
        },
        moduleProgress,
        moduleProgressByFactory,
        monthlyChecklistReminder,
        foodDefenseReminder,
      };
    }),

  controlObservations: qualitySessionProcedure
    .input(
      z.object({ module: qualityModuleSchema, factoryId: z.number().int() })
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const operationalDate = nextBusinessDay(new Date());
      const entries = await db
        .select()
        .from(controlEntries)
        .orderBy(desc(controlEntries.completedAt));
      return {
        operationalDate,
        entries: entries
          .filter(
            entry =>
              !isDeletedControlEntry(entry) &&
              entry.module === input.module &&
              entry.factoryId === input.factoryId &&
              entryOperationalDate(entry) === localDateKey(operationalDate)
          )
          .map(entry => ({
            id: entry.id,
            title: entry.title,
            area: entry.area,
            result: entry.result,
            notes: entry.notes,
            payload: entry.payload,
            completedAt: entry.completedAt,
            registeredByName: entry.registeredByName,
            registeredByTitle: entry.registeredByTitle,
          })),
      };
    }),

  dailyControlResults: qualitySessionProcedure
    .input(
      z.object({
        module: qualityModuleSchema,
        operationalDate: z.coerce.date(),
        factoryId: z.number().int().nullable().optional(),
      })
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const { start, end } = asDateRange(input.operationalDate);
      const entries = await db
        .select()
        .from(controlEntries)
        .orderBy(desc(controlEntries.completedAt));
      const asPayload = (entry: (typeof entries)[number]) =>
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? (entry.payload as Record<string, unknown>)
          : {};
      return {
        operationalDate: input.operationalDate,
        entries: entries
          .filter(entry => {
            const payload = asPayload(entry);
            const lifecycle =
              payload.recordLifecycle &&
              typeof payload.recordLifecycle === "object" &&
              !Array.isArray(payload.recordLifecycle)
                ? (payload.recordLifecycle as Record<string, unknown>)
                : {};
            const plannedDate =
              typeof payload.plannedDate === "string"
                ? new Date(payload.plannedDate)
                : entry.completedAt;
            return (
              entry.module === input.module &&
              (input.factoryId === undefined ||
                entry.factoryId === input.factoryId) &&
              lifecycle.status !== "deleted" &&
              plannedDate >= start &&
              plannedDate < end
            );
          })
          .map(entry => ({
            id: entry.id,
            title: entry.title,
            area: entry.area,
            factoryId: entry.factoryId,
            result: entry.result,
            notes: entry.notes,
            payload: asPayload(entry),
            completedAt: entry.completedAt,
            registeredByProfileId: entry.registeredByProfileId,
            registeredByName: entry.registeredByName,
            registeredByTitle: entry.registeredByTitle,
          })),
      };
    }),

  temperatureHistory: qualitySessionProcedure
    .input(
      z
        .object({
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
          equipmentId: z.string().trim().min(1).max(100).optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const entries = await db
        .select()
        .from(controlEntries)
        .orderBy(desc(controlEntries.completedAt));
      const start = input?.startDate
        ? asDateRange(input.startDate).start
        : null;
      const end = input?.endDate ? asDateRange(input.endDate).end : null;
      return entries
        .filter(entry => {
          const payload =
            typeof entry.payload === "string"
              ? (() => {
                  try {
                    return JSON.parse(entry.payload) as Record<string, unknown>;
                  } catch {
                    return {};
                  }
                })()
              : entry.payload && typeof entry.payload === "object"
                ? (entry.payload as Record<string, unknown>)
                : {};
          if (entry.module !== "temperature_controls" || payload.deletedAt)
            return false;
          if (start && entry.completedAt < start) return false;
          if (end && entry.completedAt > end) return false;
          return true;
        })
        .flatMap(entry => {
          const payload =
            typeof entry.payload === "string"
              ? (() => {
                  try {
                    return JSON.parse(entry.payload) as Record<string, unknown>;
                  } catch {
                    return {};
                  }
                })()
              : entry.payload && typeof entry.payload === "object"
                ? (entry.payload as Record<string, unknown>)
                : {};
          const equipment = Array.isArray(payload.equipment)
            ? payload.equipment
            : [];
          return equipment.flatMap((item: unknown) => {
            const value =
              item && typeof item === "object"
                ? (item as Record<string, unknown>)
                : {};
            const equipmentId = typeof value.id === "string" ? value.id : "";
            if (
              !equipmentId ||
              (input?.equipmentId && equipmentId !== input.equipmentId)
            )
              return [];
            return [
              {
                entryId: entry.id,
                equipmentId,
                name:
                  typeof value.name === "string" ? value.name : "Equipamento",
                area: typeof value.area === "string" ? value.area : entry.area,
                limit: typeof value.limit === "number" ? value.limit : null,
                temperature:
                  typeof value.temperature === "number"
                    ? value.temperature
                    : null,
                result:
                  typeof value.result === "string"
                    ? value.result
                    : entry.result,
                notes: typeof value.notes === "string" ? value.notes : null,
                completedAt: entry.completedAt,
                factoryId: entry.factoryId,
                registeredByName: entry.registeredByName,
                registeredByTitle: entry.registeredByTitle,
              },
            ];
          });
        });
    }),

  listTasks: qualitySessionProcedure
    .input(
      z
        .object({
          factoryId: z.number().int().optional(),
          viewerProfileId: z.number().int().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      await reconcilePendingQualityTasks(db);
      const [
        tasks,
        entries,
        areaCatalog,
        monthlyItems,
        monthlyAssignments,
        monthlyAreaAssignments,
        monthlyAreaRows,
        factoryCatalog,
        nativeFragileCatalog,
        collaboratorCatalog,
      ] = await Promise.all([
        db.select().from(controlTasks).orderBy(controlTasks.dueAt),
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(areas).orderBy(areas.name),
        db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
        db
          .select()
          .from(checklistItemFactories)
          .orderBy(checklistItemFactories.factoryId),
        db.select().from(checklistItemAreas),
        db.select().from(checklistAreas),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
        db.select().from(bphfInspectionEmployees).orderBy(bphfInspectionEmployees.name),
      ]);
      const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
      const profile = ctx.operatorProfile!;
      return coalesceMonthlyCycleTasks(scopeToFactory(tasks, input?.factoryId), task =>
        buildPlannedCoverage(task, entries, areaCatalog, monthlyItems, monthlyAssignments,
          factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog))
        .filter(task => {
          const assignees = Array.isArray(task.assigneeProfileIds)
            ? task.assigneeProfileIds
            : [];
          const completedFromPreviousRegistration =
            task.area === "Plano do Dia" &&
            isPlanTaskResolved(
              task,
              entries,
              areaCatalog,
              monthlyItems,
              monthlyAssignments,
              factoryCatalog,
              monthlyAreaAssignments,
              monthlyAreaRows,
              fragileCatalog
            );
          return (
            isBusinessDay(task.dueAt) &&
            task.status !== "cancelled" &&
            !(task.status === "pending" && completedFromPreviousRegistration) &&
            (profile.role === "manager" || assignees.includes(profile.id))
          );
        })
        .map(task => {
          const completedFromRegisteredControls =
            task.area === "Plano do Dia" &&
            isPlanTaskResolved(
              task,
              entries,
              areaCatalog,
              monthlyItems,
              monthlyAssignments,
              factoryCatalog,
              monthlyAreaAssignments,
              monthlyAreaRows,
              fragileCatalog
            );
          const reconciledTask =
            task.area === "Plano do Dia"
              ? {
                  ...task,
                  status: completedFromRegisteredControls
                    ? ("completed" as const)
                    : ("pending" as const),
                }
              : task;
          const report = entries.find(
            entry =>
              entry.payload?.taskId === task.id ||
              entry.payload?.followUpTaskId === task.id ||
              (typeof task.parentTaskId === "number" && entry.payload?.taskId === task.parentTaskId)
          );
          const storedPhotos =
            report?.payload &&
            typeof report.payload.executionReport === "object" &&
            report.payload.executionReport &&
            !Array.isArray(report.payload.executionReport)
              ? (report.payload.executionReport as { evidencePhotos?: unknown })
                  .evidencePhotos
              : [];
          const evidencePhotos = Array.isArray(storedPhotos)
            ? storedPhotos.filter(
                (
                  photo
                ): photo is {
                  url: string;
                  fileName: string;
                  mimeType: string;
                } =>
                  Boolean(
                    photo &&
                      typeof photo === "object" &&
                      typeof (photo as { url?: unknown }).url === "string" &&
                      typeof (photo as { fileName?: unknown }).fileName ===
                        "string" &&
                      typeof (photo as { mimeType?: unknown }).mimeType ===
                        "string"
                  )
              )
            : [];
          const qualityModule =
            task.area === "Plano do Dia" ? task.module : null;
          const incidenceOrigin = task.sourceEntryId
            ? incidenceOriginFrom(
                entries.find(entry => entry.id === task.sourceEntryId),
                new Map(factoryCatalog.map(factory => [factory.id, factory.name])),
                new Map(collaboratorCatalog.map(collaborator => [collaborator.id, collaborator.name]))
              )
            : null;
          return report
            ? {
                ...reconciledTask,
                qualityModule,
                incidenceOrigin,
                executionReport: {
                  result: report.result,
                  notes: report.notes,
                  completedAt: report.completedAt,
                  registeredByName: report.registeredByName,
                  registeredByTitle: report.registeredByTitle,
                  evidencePhotos,
                },
              }
            : {
                ...reconciledTask,
                qualityModule,
                incidenceOrigin,
                executionReport: null,
              };
        });
    }),

  createTask: qualityManagerProcedure
    .input(
      z.object({
        title: z.string().min(2).max(180),
        description: z.string().max(3000).optional(),
        factoryId: z.number().int().optional(),
        dueAt: dateInput,
        assigneeProfileIds: z.array(z.number().int()).min(1).max(10),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!isBusinessDay(input.dueAt))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "As tarefas de controlo só podem ser agendadas em dias úteis, de segunda a sexta-feira.",
        });
      const db = await requireDb();
      const selectedProfiles = await db
        .select()
        .from(qualityPinProfiles)
        .where(inArray(qualityPinProfiles.id, input.assigneeProfileIds))
        .orderBy(qualityPinProfiles.id);
      const profiles = selectedProfiles.filter(profile =>
        input.assigneeProfileIds.includes(profile.id)
      );
      if (
        profiles.length !== input.assigneeProfileIds.length ||
        profiles.some(profile => profile.active !== "true")
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selecione utilizadores ativos para a tarefa.",
        });
      await db
        .insert(controlTasks)
        .values({
          title: input.title,
          description: input.description?.trim() || null,
          module: "bphf",
          area: "Sem área",
          factoryId: input.factoryId ?? null,
          dueAt: input.dueAt,
          responsible: profiles.map(profile => profile.name).join(", "),
          assigneeProfileIds: input.assigneeProfileIds,
          createdBy: ctx.user!.openId,
        });
      return { success: true };
    }),

  findCoincidentFollowUpTask: qualityManagerProcedure
    .input(z.object({ sourceEntryId: z.number().int(), dueAt: dateInput }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const sourceEntry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.sourceEntryId))
          .limit(1)
      )[0];
      if (!sourceEntry) return { coincident: false, task: null };
      const payload =
        sourceEntry.payload && typeof sourceEntry.payload === "object" && !Array.isArray(sourceEntry.payload)
          ? (sourceEntry.payload as Record<string, unknown>)
          : {};
      const fragileItemId = typeof payload.fragileItemId === "number" ? payload.fragileItemId : null;
      const tasks = await db
        .select()
        .from(controlTasks)
        .where(eq(controlTasks.module, sourceEntry.module));
      const task = tasks.find(candidate => {
        if (candidate.sourceEntryId || candidate.status === "cancelled") return false;
        if (candidate.factoryId !== sourceEntry.factoryId) return false;
        if (localDateKey(new Date(candidate.dueAt)) !== localDateKey(input.dueAt)) return false;
        if (sourceEntry.module === "fragile_items" && fragileItemId !== null) {
          return Array.isArray(candidate.plannedCoverage) && candidate.plannedCoverage.some(slot => {
            try {
              const parsed = JSON.parse(slot);
              return Array.isArray(parsed) && parsed[0] === "fragile" && parsed[1] === fragileItemId;
            } catch {
              return false;
            }
          });
        }
        return candidate.area === sourceEntry.area;
      });
      return task
        ? { coincident: true, task: { id: task.id, title: task.title, dueAt: task.dueAt, factoryId: task.factoryId } }
        : { coincident: false, task: null };
    }),

  createIncidenceFollowUpTask: qualityManagerProcedure
    .input(
      z.object({
        sourceEntryId: z.number().int(),
        title: z.string().trim().min(3).max(180),
        description: z.string().trim().min(3).max(3000),
        dueAt: dateInput,
        assigneeProfileIds: z.array(z.number().int()).min(1).max(10),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!isBusinessDay(input.dueAt))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A tarefa de seguimento deve ser agendada num dia útil, de segunda a sexta-feira.",
        });
      const db = await requireDb();
      const sourceEntry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.sourceEntryId))
          .limit(1)
      )[0];
      const sourcePayload =
        sourceEntry?.payload &&
        typeof sourceEntry.payload === "object" &&
        !Array.isArray(sourceEntry.payload)
          ? (sourceEntry.payload as Record<string, unknown>)
          : {};
      const lifecycle =
        sourcePayload.recordLifecycle &&
        typeof sourcePayload.recordLifecycle === "object" &&
        !Array.isArray(sourcePayload.recordLifecycle)
          ? (sourcePayload.recordLifecycle as Record<string, unknown>)
          : {};
      if (!sourceEntry || sourceEntry.result !== "NC" || lifecycle.status === "deleted")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A tarefa de seguimento só pode ser criada a partir de uma incidência ativa de uma verificação não conforme.",
        });
      if (sourcePayload.generatedNonconformity === true)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Esta incidência já gerou uma Não Conformidade; o respetivo tratamento é gerido no sistema externo.",
        });
      const selectedProfiles = await db
        .select()
        .from(qualityPinProfiles)
        .where(inArray(qualityPinProfiles.id, input.assigneeProfileIds))
        .orderBy(qualityPinProfiles.id);
      const profiles = selectedProfiles.filter(profile =>
        input.assigneeProfileIds.includes(profile.id)
      );
      if (
        profiles.length !== input.assigneeProfileIds.length ||
        profiles.some(profile => profile.active !== "true")
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selecione utilizadores ativos para a tarefa de seguimento.",
        });
      const sourceFragileItemId =
        typeof sourcePayload.fragileItemId === "number"
          ? sourcePayload.fragileItemId
          : null;
      const sourceCollaboratorId = Number(
        sourcePayload.collaboratorId ?? sourcePayload.inspectedCollaboratorId
      );
      const sourceCollaboratorName =
        typeof sourcePayload.collaboratorName === "string" && sourcePayload.collaboratorName.trim()
          ? sourcePayload.collaboratorName.trim()
          : typeof sourcePayload.inspectedCollaborator === "string" && sourcePayload.inspectedCollaborator.trim()
            ? sourcePayload.inspectedCollaborator.trim()
            : null;
      const operationalTasks = await db
        .select()
        .from(controlTasks)
        .where(eq(controlTasks.module, sourceEntry.module));
      const coincidentOperationalTask = operationalTasks.find(task => {
        if (task.sourceEntryId || task.status === "cancelled") return false;
        if (task.factoryId !== sourceEntry.factoryId) return false;
        if (localDateKey(new Date(task.dueAt)) !== localDateKey(input.dueAt)) return false;
        if (sourceEntry.module === "fragile_items" && sourceFragileItemId !== null) {
          return Array.isArray(task.plannedCoverage) && task.plannedCoverage.some(slot => {
            try {
              const parsed = JSON.parse(slot);
              return Array.isArray(parsed) && parsed[0] === "fragile" && parsed[1] === sourceFragileItemId;
            } catch {
              return false;
            }
          });
        }
        return task.area === sourceEntry.area;
      });
      const descriptionWithOriginCollaborator = sourceCollaboratorName &&
        !input.description.toLocaleLowerCase("pt-PT").includes(sourceCollaboratorName.toLocaleLowerCase("pt-PT"))
        ? `${input.description}\nColaborador da incidência de origem: ${sourceCollaboratorName}.`
        : input.description;
      await db.insert(controlTasks).values({
        title: input.title,
        description: descriptionWithOriginCollaborator,
        module: sourceEntry.module,
        area: sourceEntry.area,
        factoryId: sourceEntry.factoryId,
        dueAt: input.dueAt,
        responsible: profiles.map(profile => profile.name).join(", "),
        assigneeProfileIds: input.assigneeProfileIds,
        sourceEntryId: sourceEntry.id,
        parentTaskId: coincidentOperationalTask?.id ?? null,
        createdBy: ctx.user!.openId,
      });
      return { success: true };
    }),

  listIncidenceFollowUpTasks: qualitySessionProcedure
    .input(z.object({ sourceEntryId: z.number().int() }))
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const profile = ctx.operatorProfile!;
      const [tasks, entries, factoryRows, collaboratorRows] = await Promise.all([
        db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.sourceEntryId, input.sourceEntryId))
          .orderBy(controlTasks.dueAt),
        db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(bphfInspectionEmployees).orderBy(bphfInspectionEmployees.name),
      ]);
      const factoryNames = new Map(
        factoryRows.map(factory => [factory.id, factory.name])
      );
      const sourceEntry = entries.find(entry => entry.id === input.sourceEntryId);
      const incidenceOrigin = incidenceOriginFrom(
        sourceEntry,
        factoryNames,
        new Map(collaboratorRows.map(collaborator => [collaborator.id, collaborator.name]))
      );
      return tasks.filter(task => {
        const assignees = Array.isArray(task.assigneeProfileIds)
          ? task.assigneeProfileIds
          : [];
        return profile.role === "manager" || assignees.includes(profile.id);
      }).map(task => {
        const report = entries.find(
          entry =>
            entry.payload?.taskId === task.id ||
            entry.payload?.followUpTaskId === task.id ||
            (typeof task.parentTaskId === "number" && entry.payload?.taskId === task.parentTaskId)
        );
        return report
          ? {
              ...task,
              incidenceOrigin,
              executionReport: {
                result: report.result,
                notes: report.notes,
                completedAt: report.completedAt,
                registeredByName: report.registeredByName,
                registeredByTitle: report.registeredByTitle,
              },
            }
          : { ...task, incidenceOrigin, executionReport: null };
      });
    }),

  publishDailyPlan: qualityManagerProcedure
    .input(
      z
        .object({
          date: dateInput.optional(),
          dates: z.array(dateInput).min(1).max(31).optional(),
          factoryIds: z.array(z.number().int()).min(1).max(10),
          assigneeProfileIds: z.array(z.number().int()).min(1).max(10),
          modules: z.array(qualityModuleSchema).min(1).max(8),
          bphfCriteria: z.array(z.string().trim().min(1).max(180)).min(1).max(100).optional(),
          metalDetectorLinesByFactory: z.record(z.string(), z.array(z.string()).min(1).max(25)).optional(),
          priority: z.enum(["normal", "critical"]).default("normal"),
        })
        .refine(input => Boolean(input.date || input.dates?.length), {
          message: "Selecione pelo menos uma data para o Plano do Dia.",
        })
    )
    .mutation(async ({ ctx, input }) => {
      const selectedDates = Array.from(
        new Map(
          (input.dates?.length
            ? input.dates
            : input.date
              ? [input.date]
              : []
          ).map(date => [localDateKey(date), date])
        ).values()
      );
      if (selectedDates.some(date => !isBusinessDay(date)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Todos os Planos do Dia têm de ser publicados para dias úteis.",
        });
      const db = await requireDb();
      const profiles = await db
        .select()
        .from(qualityPinProfiles)
        .where(inArray(qualityPinProfiles.id, input.assigneeProfileIds))
        .orderBy(qualityPinProfiles.id);
      if (
        profiles.length !== input.assigneeProfileIds.length ||
        profiles.some(profile => profile.active !== "true")
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selecione responsáveis ativos para o Plano do Dia.",
        });
      const existingEntriesQuery = input.modules.includes("fragile_items")
        ? db
            .select()
            .from(controlEntries)
            .orderBy(desc(controlEntries.completedAt))
        : Promise.resolve([] as any[]);
      const [existing, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, nativeFragileCatalog, existingEntries] =
        await Promise.all([
          db.select().from(controlTasks),
          db.select().from(areas).orderBy(areas.name),
          db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
          db
            .select()
            .from(checklistItemFactories)
            .orderBy(checklistItemFactories.factoryId),
          db.select().from(factories).orderBy(factories.name),
          db.select().from(checklistItemAreas),
          db.select().from(checklistAreas),
          db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
          existingEntriesQuery,
        ]);
      const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, existing, existingEntries);
      const catalogModules = input.modules.filter(
        (module): module is ConfigurableControlModule =>
          (CONFIGURABLE_CONTROL_MODULES as readonly string[]).includes(module)
      );
      const catalogs = await loadControlCatalogs(db, catalogModules);
      const selectedFactories = Array.from(new Set(input.factoryIds));
      const activeBphfCriteria = input.modules.includes("bphf")
        ? Array.from(new Set(catalogs.bphf.points.filter(point => point.active).map(point => point.label)))
        : [];
      const plannedBphfCriteria = input.modules.includes("bphf")
        ? Array.from(new Set(input.bphfCriteria ?? activeBphfCriteria))
        : null;
      if (plannedBphfCriteria?.some(criterion => !activeBphfCriteria.includes(criterion)))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione verificações BPHF ativas no catálogo de configuração." });
      const temperatureFactories = input.modules.includes("temperature_controls")
        ? selectedFactories.filter(factoryId =>
            catalogPointsForFactory(catalogs.temperature_controls, factoryId).length > 0
          )
        : [];
      const plannedMetalDetectorLinesByFactory = input.modules.includes("metal_detectors")
        ? Object.fromEntries(selectedFactories.map(factoryId => {
            const configuredLines = catalogPointsForFactory(catalogs.metal_detectors, factoryId).map(point => point.label);
            const requestedLines = Array.from(new Set(input.metalDetectorLinesByFactory?.[String(factoryId)] ?? configuredLines));
            if (requestedLines.some(line => !configuredLines.includes(line)))
              throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione apenas linhas de Detetores configuradas para cada fábrica." });
            if (configuredLines.length && !requestedLines.length)
              throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione pelo menos uma linha de Detetores para cada fábrica incluída." });
            return [factoryId, requestedLines];
          }))
        : null;
      if (
        input.modules.includes("temperature_controls") &&
        !temperatureFactories.length
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione uma fábrica com equipamentos ativos configurados para publicar os Controlos de Temperatura.",
        });
      const plannedControls: {
        module: (typeof qualityModuleValues)[number];
        factoryId: number | null;
      }[] = [];
      for (const module of Array.from(new Set(input.modules))) {
        if (sharedPlanModules.has(module))
          plannedControls.push({ module, factoryId: null });
        else
          (module === "monthly_checklist"
            ? [1, 2, 3]
            : module === "temperature_controls"
            ? temperatureFactories
            : selectedFactories
          ).forEach(factoryId => plannedControls.push({ module, factoryId }));
      }
      if (input.modules.includes("monthly_checklist")) {
        const requestedMonths = selectedDates.map(date => localDateKey(date).slice(0, 7));
        if (new Set(requestedMonths).size !== requestedMonths.length)
          throw new TRPCError({
            code: "CONFLICT",
            message: "O Controlo Mensal só pode ser publicado uma vez por mês e fábrica. Selecione apenas uma data por mês para este controlo.",
          });
        const duplicateMonthly = existing.filter(task =>
          task.module === "monthly_checklist" && task.area === "Plano do Dia" &&
          !task.sourceEntryId && task.status !== "cancelled" &&
          requestedMonths.includes(localDateKey(new Date(task.dueAt)).slice(0, 7)) &&
          plannedControls.some(control => control.module === "monthly_checklist" && control.factoryId === task.factoryId)
        );
        if (duplicateMonthly.length)
          throw new TRPCError({
            code: "CONFLICT",
            message: `Já existe um Controlo Mensal publicado neste ciclo: ${duplicateMonthly.map(task => `Fábrica ${task.factoryId} · ${localDateKey(new Date(task.dueAt)).slice(0, 7)}`).join("; ")}. Continue o preenchimento do plano existente; os pontos registados ao longo do mês são contabilizados nesse ciclo.`,
          });
      }
      const plannedDateKeys = new Set(selectedDates.map(localDateKey));
      const existingPlans = existing.filter(
        task =>
          task.area === "Plano do Dia" &&
          task.status !== "cancelled" &&
          plannedDateKeys.has(localDateKey(new Date(task.dueAt)))
      );
      const controlsByDate = selectedDates.map(date => {
        const controls = plannedControls.filter(
          ({ module, factoryId }) =>
            !existingPlans.some(
              task =>
                localDateKey(new Date(task.dueAt)) === localDateKey(date) &&
                task.module === module &&
                task.factoryId === factoryId
            )
        );
        return { date, controls };
      });
      for (const control of plannedControls) {
        if (control.module === "not_applicable") continue;
        if (!catalogPointsForFactory(catalogs[control.module], control.factoryId ?? 0).length)
          throw new TRPCError({ code: "BAD_REQUEST", message: `${qualityModuleLabels[control.module]}: não existem pontos ativos para ${control.factoryId ? `a Fábrica ${control.factoryId}` : "este controlo"}. Configure os pontos antes de publicar.` });
      }
      const controlsToCreate = controlsByDate.flatMap(({ date, controls }) =>
        controls.map(({ module, factoryId }) => ({
          title: `Plano do Dia — ${module.replace(/_/g, " ")}`,
          description:
            input.priority === "critical"
              ? "Controlo prioritário publicado pela Responsável de Qualidade."
              : "Controlo publicado no Plano do Dia.",
          module,
          area: "Plano do Dia",
          factoryId,
          dueAt: date,
          responsible: profiles.map(profile => profile.name).join(", "),
          assigneeProfileIds: input.assigneeProfileIds,
            bphfCriteria: module === "bphf" ? plannedBphfCriteria : null,
            metalDetectorLines:
              module === "metal_detectors"
                ? plannedMetalDetectorLinesByFactory?.[factoryId ?? -1] ?? null
                : null,
            temperatureEquipmentIds:
              module === "temperature_controls" && factoryId
                ? catalogPointsForFactory(catalogs.temperature_controls, factoryId).map(point => point.id)
                : null,
            catalogSnapshot: module !== "not_applicable" ? catalogs[module] : null,
            plannedCoverage: buildPlannedCoverage(
              {
                module,
                factoryId,
                dueAt: date,
                bphfCriteria: module === "bphf" ? plannedBphfCriteria : null,
                metalDetectorLines:
                  module === "metal_detectors"
                    ? plannedMetalDetectorLinesByFactory?.[factoryId ?? -1] ?? null
                    : null,
                temperatureEquipmentIds:
                  module === "temperature_controls" && factoryId
                    ? catalogPointsForFactory(catalogs.temperature_controls, factoryId).map(point => point.id)
                    : null,
                catalogSnapshot: module !== "not_applicable" ? catalogs[module] : null,
              },
              existingEntries,
              areaCatalog,
              monthlyItems,
              monthlyAssignments,
              factoryCatalog,
              monthlyAreaAssignments,
              monthlyAreaRows,
              fragileCatalog
            ),
            createdBy: ctx.user!.openId,
        }))
      );
      const bphfAddendaToCreate = input.modules.includes("bphf") && plannedBphfCriteria
        ? selectedDates.flatMap(date => selectedFactories.flatMap(factoryId => {
            const sameScopePlans = existingPlans.filter(task =>
              task.module === "bphf" &&
              task.factoryId === factoryId &&
              localDateKey(new Date(task.dueAt)) === localDateKey(date)
            );
            const originalPlan = sameScopePlans.find(task => !task.parentTaskId);
            if (!originalPlan) return [];
            const relatedPlans = sameScopePlans.filter(task => task.id === originalPlan.id || task.parentTaskId === originalPlan.id);
            const alreadyPlanned = new Set(relatedPlans.flatMap(task => Array.isArray(task.bphfCriteria) ? task.bphfCriteria : []));
            const additionalCriteria = plannedBphfCriteria.filter(criterion => !alreadyPlanned.has(criterion));
            if (!additionalCriteria.length) return [];
            const planRevision = Math.max(...relatedPlans.map(task => task.planRevision ?? 1)) + 1;
            return [{
              title: "Adenda ao Plano do Dia — bphf",
              description: `Adenda automática ao plano BPHF original #${originalPlan.id}, acrescentando ${additionalCriteria.join(", ")}.`,
              module: "bphf" as const,
              area: "Plano do Dia",
              factoryId,
              dueAt: date,
              responsible: profiles.map(profile => profile.name).join(", "),
              assigneeProfileIds: input.assigneeProfileIds,
              bphfCriteria: additionalCriteria,
              bphfCriteriaPeriodicities: null,
              metalDetectorLines: null,
              temperatureEquipmentIds: null,
              catalogSnapshot: catalogs.bphf,
              plannedCoverage: buildPlannedCoverage({ module: "bphf", factoryId, dueAt: date, bphfCriteria: additionalCriteria, catalogSnapshot: catalogs.bphf }, existingEntries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog),
              status: "pending" as const,
              completedAt: null,
              completedByProfileId: null,
              completedByName: null,
              completedByTitle: null,
              sourceEntryId: null,
              parentTaskId: originalPlan.id,
              planRevision,
              createdBy: ctx.user!.openId,
            }];
          }))
        : [];
      const duplicatePlanScopes = selectedDates.flatMap(date =>
        plannedControls.flatMap(({ module, factoryId }) => {
          const sameScopePlans = existingPlans.filter(
            task =>
              task.module === module &&
              task.factoryId === factoryId &&
              localDateKey(new Date(task.dueAt)) === localDateKey(date)
          );
          if (!sameScopePlans.length) return [];
          if (module === "bphf") {
            const alreadyPlanned = new Set(
              sameScopePlans.flatMap(task =>
                Array.isArray(task.bphfCriteria) ? task.bphfCriteria : BPHF_CRITERIA
              )
            );
            const hasNewCriterion = (plannedBphfCriteria ?? []).some(
              criterion => !alreadyPlanned.has(criterion)
            );
            if (hasNewCriterion) return [];
          }
          return [
            `${qualityModuleLabels[module] ?? module} · ${localDateKey(date)} · ${
              factoryId ? `Fábrica ${factoryId}` : "Controlo comum"
            }`,
          ];
        })
      );
      if (duplicatePlanScopes.length)
        throw new TRPCError({
          code: "CONFLICT",
          message: `Já existe um Plano do Dia para: ${duplicatePlanScopes.join("; ")}. Para BPHF, use uma adenda apenas com verificações novas.`,
        });
      const allControlsToCreate = [...controlsToCreate, ...bphfAddendaToCreate];
      if (allControlsToCreate.length)
        await db.insert(controlTasks).values(allControlsToCreate);
      const dateSummary = controlsByDate.map(({ date, controls }) => ({
        date: localDateKey(date),
        created: controls.length,
        alreadyPresent: plannedControls.length - controls.length,
      }));
      return {
        success: true,
        created: allControlsToCreate.length,
        addendaCreated: bphfAddendaToCreate.length,
        alreadyPresent: dateSummary.reduce(
          (total, item) => total + item.alreadyPresent,
          0
        ),
        dates: dateSummary,
      };
    }),

  addBphfPlanAddendum: qualityManagerProcedure
    .input(z.object({
      parentTaskId: z.number().int(),
      bphfCriteria: z.array(z.string().trim().min(1).max(180)).min(1).max(100),
      assigneeProfileIds: z.array(z.number().int()).min(1).max(10).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const parent = (await db.select().from(controlTasks).where(eq(controlTasks.id, input.parentTaskId)).limit(1))[0];
      if (!parent || parent.area !== "Plano do Dia" || parent.module !== "bphf")
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione um plano BPHF válido para criar a adenda." });
      if (parent.status === "cancelled")
        throw new TRPCError({ code: "BAD_REQUEST", message: "Não é possível criar uma adenda a um plano cancelado." });
      const catalog = await getControlCatalog(db, "bphf");
      const selectedCriteria = Array.from(new Set(input.bphfCriteria));
      const validCriteria = catalogPointsForFactory(catalog, parent.factoryId ?? 0).map(point => point.label);
      if (selectedCriteria.some(criterion => !validCriteria.includes(criterion)))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione verificações BPHF ativas para esta fábrica." });
      const relatedTasks = await db.select().from(controlTasks).where(eq(controlTasks.parentTaskId, parent.id));
      const alreadyPlanned = new Set<string>([
        ...(Array.isArray(parent.bphfCriteria) ? parent.bphfCriteria : []),
        ...relatedTasks.flatMap(task => Array.isArray(task.bphfCriteria) ? task.bphfCriteria : []),
      ]);
      const additionalCriteria = selectedCriteria.filter(criterion => !alreadyPlanned.has(criterion));
      if (!additionalCriteria.length)
        throw new TRPCError({ code: "CONFLICT", message: "As verificações selecionadas já fazem parte deste plano ou de uma adenda anterior." });
      const assigneeProfileIds = input.assigneeProfileIds ?? parent.assigneeProfileIds ?? [];
      if (!assigneeProfileIds.length)
        throw new TRPCError({ code: "BAD_REQUEST", message: "O plano original não tem responsáveis ativos atribuídos." });
      const profiles = await db.select().from(qualityPinProfiles).where(inArray(qualityPinProfiles.id, assigneeProfileIds)).orderBy(qualityPinProfiles.id);
      if (profiles.length !== assigneeProfileIds.length || profiles.some(profile => profile.active !== "true"))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione responsáveis ativos para a adenda." });
      const [areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog, existingEntries] = await Promise.all([
        db.select().from(areas).orderBy(areas.name),
        db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
        db.select().from(checklistItemFactories).orderBy(checklistItemFactories.factoryId),
        db.select().from(factories).orderBy(factories.name),
        db.select().from(checklistItemAreas),
        db.select().from(checklistAreas),
        db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
        db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
      ]);
      const planRevision = Math.max(parent.planRevision ?? 1, ...relatedTasks.map(task => task.planRevision ?? 1)) + 1;
      const addendum = {
        title: "Adenda ao Plano do Dia — bphf",
        description: `Adenda ao plano BPHF original #${parent.id}, acrescentando ${additionalCriteria.join(", ")}.`,
        module: "bphf" as const,
        area: "Plano do Dia",
        factoryId: parent.factoryId,
        dueAt: parent.dueAt,
        responsible: profiles.map(profile => profile.name).join(", "),
        assigneeProfileIds,
        bphfCriteria: additionalCriteria,
        bphfCriteriaPeriodicities: null,
        metalDetectorLines: null,
        temperatureEquipmentIds: null,
        catalogSnapshot: catalog,
        plannedCoverage: buildPlannedCoverage({ module: "bphf", factoryId: parent.factoryId, dueAt: parent.dueAt, bphfCriteria: additionalCriteria, catalogSnapshot: catalog }, existingEntries, areaCatalog, monthlyItems, monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog),
        status: "pending" as const,
        completedAt: null,
        completedByProfileId: null,
        completedByName: null,
        completedByTitle: null,
        sourceEntryId: null,
        parentTaskId: parent.id,
        planRevision,
        createdBy: ctx.user!.openId,
      };
      const inserted = await db.insert(controlTasks).values(addendum);
      return { success: true, id: Number(inserted[0].insertId), parentTaskId: parent.id, planRevision, bphfCriteria: additionalCriteria };
    }),

  updateTask: qualityManagerProcedure
    .input(
      z.object({
        id: z.number().int(),
        title: z.string().min(2).max(180),
        description: z.string().max(3000).optional(),
        factoryId: z.number().int().optional(),
        dueAt: dateInput,
        assigneeProfileIds: z.array(z.number().int()).min(1).max(10),
      })
    )
    .mutation(async ({ input }) => {
      if (!isBusinessDay(input.dueAt))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "As tarefas de controlo só podem ser agendadas em dias úteis, de segunda a sexta-feira.",
        });
      const db = await requireDb();
      const task = (
        await db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.id, input.id))
          .limit(1)
      )[0];
      if (!task)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tarefa não encontrada.",
        });
      if (task.status !== "pending")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Só é possível editar tarefas ainda pendentes.",
        });
      const selectedProfiles = await db
        .select()
        .from(qualityPinProfiles)
        .where(inArray(qualityPinProfiles.id, input.assigneeProfileIds))
        .orderBy(qualityPinProfiles.id);
      const profiles = selectedProfiles.filter(profile =>
        input.assigneeProfileIds.includes(profile.id)
      );
      if (
        profiles.length !== input.assigneeProfileIds.length ||
        profiles.some(profile => profile.active !== "true")
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selecione utilizadores ativos para a tarefa.",
        });
      await db
        .update(controlTasks)
        .set({
          title: input.title.trim(),
          description: input.description?.trim() || null,
          factoryId: input.factoryId ?? null,
          dueAt: input.dueAt,
          responsible: profiles.map(profile => profile.name).join(", "),
          assigneeProfileIds: input.assigneeProfileIds,
        })
        .where(eq(controlTasks.id, input.id));
      return { success: true };
    }),

  deleteTask: qualityManagerProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const task = (
        await db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.id, input.id))
          .limit(1)
      )[0];
      if (!task)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tarefa não encontrada.",
        });
      if (task.status !== "pending")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Só é possível eliminar tarefas ainda pendentes.",
        });
      await db
        .update(controlTasks)
        .set({ status: "cancelled" })
        .where(eq(controlTasks.id, input.id));
      return { success: true };
    }),

  uploadTaskReportPhoto: qualityOperatorProcedure
    .input(
      z.object({
        taskId: z.number().int(),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const task = (
        await db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.id, input.taskId))
          .limit(1)
      )[0];
      if (!task || task.status !== "pending")
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tarefa pendente não encontrada.",
        });
      const assignees = Array.isArray(task.assigneeProfileIds)
        ? task.assigneeProfileIds
        : [];
      if (
        ctx.operatorProfile!.role !== "manager" &&
        (!assignees.length || !assignees.includes(ctx.operatorProfile!.id))
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Esta tarefa está atribuída a outro utilizador.",
        });
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Imagem inválida.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const { key, url } = await storagePut(
        `task-reports/${input.taskId}/${ctx.operatorProfile!.id}/${Date.now()}-${safeName}`,
        Buffer.from(base64, "base64"),
        input.mimeType
      );
      return { key, url, fileName: input.fileName, mimeType: input.mimeType };
    }),

  uploadInternalAnalysisPhoto: qualityOperatorProcedure
    .input(
      z.object({
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await requireControlAuthorization(db, {
        module: "internal_analysis",
        factoryId: null,
        profile: ctx.operatorProfile!,
      });
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Imagem inválida.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const { key, url } = await storagePut(
        `internal-analysis/${ctx.operatorProfile!.id}/${Date.now()}-${safeName}`,
        Buffer.from(base64, "base64"),
        input.mimeType
      );
      return { key, url, fileName: input.fileName, mimeType: input.mimeType };
    }),

  completeTask: qualityOperatorProcedure
    .input(
      z.object({
        id: z.number().int(),
        result: resultSchema,
        notes: z.string().trim().min(3).max(3000),
        evidencePhotos: z
          .array(
            z.object({
              url: z.string().startsWith("/manus-storage/task-reports/"),
              fileName: z.string().min(1).max(255),
              mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
            })
          )
          .max(5)
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const task = (
        await db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.id, input.id))
          .limit(1)
      )[0];
      const assignees = Array.isArray(task?.assigneeProfileIds)
        ? task.assigneeProfileIds
        : [];
      if (
        task &&
        ctx.operatorProfile!.role !== "manager" &&
        (!assignees.length || !assignees.includes(ctx.operatorProfile!.id))
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Esta tarefa está atribuída a outro utilizador.",
        });
      if (!task)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tarefa não encontrada.",
        });
      if (task.status !== "pending")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Esta tarefa já não está pendente.",
        });
      const linkedOperationalTask = task.parentTaskId
        ? (
            await db
              .select()
              .from(controlTasks)
              .where(eq(controlTasks.id, task.parentTaskId))
              .limit(1)
          )[0]
        : undefined;
      const coincidentFollowUpTask = !task.sourceEntryId
        ? (
            await db
              .select()
              .from(controlTasks)
              .where(eq(controlTasks.parentTaskId, task.id))
          ).find(candidate => candidate.sourceEntryId && candidate.status === "pending")
        : undefined;
      const canonicalTask = linkedOperationalTask ?? task;
      const mergedFollowUpTask =
        linkedOperationalTask ?? (task.sourceEntryId ? task : coincidentFollowUpTask);
      const mergedSourceEntryId =
        mergedFollowUpTask?.sourceEntryId ?? task.sourceEntryId ?? null;
      let fragileFollowUpAuthorization: Awaited<ReturnType<typeof authorizeFragileRoutineEntry>> | null = null;
      if (canonicalTask.module === "fragile_items" && canonicalTask.area === "Plano do Dia") {
        if (!mergedSourceEntryId)
          throw new TRPCError({ code: "FORBIDDEN", message: "Registe cada ponto de Quebráveis no formulário de inspeção; não é permitido concluir a rotina sem as verificações." });
        const origin = (await db.select().from(controlEntries).where(eq(controlEntries.id, mergedSourceEntryId)).limit(1))[0];
        fragileFollowUpAuthorization = await authorizeFragileRoutineEntry(db, {
          factoryId: canonicalTask.factoryId ?? undefined,
          ...(canonicalTask.area === "Plano do Dia" && !canonicalTask.sourceEntryId ? { plannedTaskId: canonicalTask.id } : {}),
          payload: { inspectionKind: "followup", fragileItemId: origin ? entryPayload(origin).fragileItemId : undefined, sourceEntryId: mergedSourceEntryId, followUpTaskId: mergedFollowUpTask?.id ?? task.id },
        }, ctx.operatorProfile!);
      }
      const completedAt = new Date();
      await db
        .update(controlTasks)
        .set({
          status: "completed",
          completedAt,
          completedByProfileId: ctx.operatorProfile!.id,
          completedByName: ctx.operatorProfile!.name,
          completedByTitle: ctx.operatorProfile!.title,
        })
        .where(eq(controlTasks.id, input.id));
      if (mergedFollowUpTask && mergedFollowUpTask.id !== task.id) {
        await db
          .update(controlTasks)
          .set({
            status: "completed",
            completedAt,
            completedByProfileId: ctx.operatorProfile!.id,
            completedByName: ctx.operatorProfile!.name,
            completedByTitle: ctx.operatorProfile!.title,
          })
          .where(eq(controlTasks.id, mergedFollowUpTask.id));
      }
      if (canonicalTask.id !== task.id && !fragileFollowUpAuthorization?.task) {
        await db
          .update(controlTasks)
          .set({
            status: "completed",
            completedAt,
            completedByProfileId: ctx.operatorProfile!.id,
            completedByName: ctx.operatorProfile!.name,
            completedByTitle: ctx.operatorProfile!.title,
          })
          .where(eq(controlTasks.id, canonicalTask.id));
      }
      const sourceIncidenceEntry = mergedSourceEntryId
        ? (
            await db
              .select()
              .from(controlEntries)
              .where(eq(controlEntries.id, mergedSourceEntryId))
              .limit(1)
          )[0]
        : undefined;
      const sourceIncidencePayload = sourceIncidenceEntry
        ? entryPayload(sourceIncidenceEntry)
        : {};
      const sourceCollaboratorId = Number(
        sourceIncidencePayload.collaboratorId ??
          sourceIncidencePayload.inspectedCollaboratorId
      );
      const sourceCollaboratorName =
        typeof sourceIncidencePayload.collaboratorName === "string"
          ? sourceIncidencePayload.collaboratorName.trim()
          : typeof sourceIncidencePayload.inspectedCollaborator === "string"
            ? sourceIncidencePayload.inspectedCollaborator.trim()
            : "";
      const existingCanonicalEntry = (
        await db.select().from(controlEntries)
      ).find(entry => entry.payload?.taskId === canonicalTask.id);
      const canonicalPayload = {
        ... (existingCanonicalEntry ? entryPayload(existingCanonicalEntry) : {}),
        ...(fragileFollowUpAuthorization?.payload ?? {}),
        ...(canonicalTask.module === "fragile_items" && mergedSourceEntryId && !fragileFollowUpAuthorization ? {
          inspectionKind: "followup", routineDueDate: null, plannedTaskId: null,
          actualVerificationDate: localDateKey(completedAt), fragileItemId: sourceIncidencePayload.fragileItemId,
        } : {}),
        taskId: canonicalTask.id,
        sourceEntryId: mergedSourceEntryId,
        followUpTaskId: mergedFollowUpTask?.id ?? null,
        ...(Number.isInteger(sourceCollaboratorId) && sourceCollaboratorId > 0
          ? { collaboratorId: sourceCollaboratorId }
          : {}),
        ...(sourceCollaboratorName
          ? { collaboratorName: sourceCollaboratorName }
          : {}),
        executionReport: { evidencePhotos: input.evidencePhotos ?? [] },
      };
      if (existingCanonicalEntry) {
        await db
          .update(controlEntries)
          .set({
            result: input.result,
            notes: input.notes,
            payload: canonicalPayload,
            completedAt,
            registeredByProfileId: ctx.operatorProfile!.id,
            registeredByName: ctx.operatorProfile!.name,
            registeredByTitle: ctx.operatorProfile!.title,
          })
          .where(eq(controlEntries.id, existingCanonicalEntry.id));
      } else {
        await db.insert(controlEntries).values({
          module: canonicalTask.module,
          title: canonicalTask.title,
          area: canonicalTask.area,
          factoryId: canonicalTask.factoryId,
          result: input.result,
          notes: input.notes,
          payload: canonicalPayload,
          completedAt,
          registeredByProfileId: ctx.operatorProfile!.id,
          registeredByName: ctx.operatorProfile!.name,
          registeredByTitle: ctx.operatorProfile!.title,
          createdBy: ctx.user!.openId,
        });
      }
      const isFollowUpTask = Boolean(mergedFollowUpTask);
      if (fragileFollowUpAuthorization?.task)
        await reconcilePlannedControlTaskStatus(db, fragileFollowUpAuthorization.task.id);
      let incidenceReviewRequired = false;
      if (mergedSourceEntryId) {
        const sourceEntry = sourceIncidenceEntry;
        if (sourceEntry && sourceEntry.result === "NC" && !isDeletedControlEntry(sourceEntry)) {
          const sourcePayload = entryPayload(sourceEntry);
          const completedFollowUps = followUpReviewAlertsFromPayload(sourcePayload)
            .filter(alert => alert.followUpTaskId !== task.id);
          sourcePayload.followUpReviewAlerts = [
            ...completedFollowUps,
            {
              followUpTaskId: mergedFollowUpTask?.id ?? task.id,
              title: canonicalTask.title,
              result: input.result,
              notes: input.notes,
              completedAt: completedAt.toISOString(),
              registeredByProfileId: ctx.operatorProfile!.id,
              registeredByName: ctx.operatorProfile!.name,
              registeredByTitle: ctx.operatorProfile!.title,
            },
          ];
          await db
            .update(controlEntries)
            .set({ payload: sourcePayload })
            .where(eq(controlEntries.id, sourceEntry.id));
          const sourcePlannedTaskId = Number(sourcePayload.plannedTaskId);
          await reconcilePlannedControlTaskStatus(
            db,
            Number.isInteger(sourcePlannedTaskId) && sourcePlannedTaskId > 0
              ? sourcePlannedTaskId
              : null
          );
          incidenceReviewRequired = true;
        }
      }
      // A conclusão do seguimento gera apenas o alerta interno na incidência.
      // Não enviar e-mails/notificações externas: a revisão é feita no painel.
      const managerAlerted = false;
      return {
        success: true,
        critical: shouldCreateCriticalMetalAlert(task.module, input.result),
        incidence: input.result === "NC",
        followUpCompleted: isFollowUpTask,
        incidenceReviewRequired,
        managerAlerted,
      };
    }),

  updateControlEntry: qualityOperatorProcedure
    .input(
      z.object({
        id: z.number().int(),
        title: z.string().trim().min(2).max(180),
        area: z.string().trim().min(1).max(120),
        factoryId: z.number().int().nullable().optional(),
        result: resultSchema,
        notes: z.string().trim().max(3000).optional(),
        productName: z.string().trim().max(180).optional(),
        lot: z.string().trim().max(120).optional(),
        validity: z.string().trim().max(40).optional(),
        collaboratorId: z.number().int().positive().nullable().optional(),
        fragileState: z.enum(["Íntegro", "Danificado", "Em falta"]).optional(),
        fragileContainmentAction: z.string().trim().max(3000).optional(),
        fragilePeriodicity: z.enum(["D", "S", "Q", "M"]).optional(),
        fragileReferenceImageUrl: z.string().max(1024).nullable().optional(),
        fragileEvidencePhotos: z
          .array(
            z.object({
              key: z.string().min(1),
              url: z.string().startsWith("/manus-storage/"),
              fileName: z.string().min(1).max(255),
              mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
            })
          )
          .max(8)
          .optional(),
        dispatchProductChecks: z.array(dispatchProductCheckSchema).min(1).max(30).optional(),
        dispatchVehicleTemperature: z.number().min(-100).max(100).optional(),
        dispatchVehicleObservations: z.string().trim().max(3000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const entry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.id))
          .limit(1)
      )[0];
      if (!entry)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Registo de controlo não encontrado.",
        });
      if (input.factoryId !== undefined && input.factoryId !== null) {
        const selectedFactory = await db
          .select({ id: factories.id })
          .from(factories)
          .where(eq(factories.id, input.factoryId))
          .limit(1);
        if (!selectedFactory[0])
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A fábrica selecionada não existe.",
          });
      }
      const isManager = ctx.operatorProfile!.role === "manager";
      const isAuthor =
        entry.registeredByProfileId === ctx.operatorProfile!.id ||
        (!entry.registeredByProfileId &&
          entry.registeredByName === ctx.operatorProfile!.name);
      if (!isManager && !isAuthor)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Apenas o técnico que registou este controlo ou a Responsável de Qualidade o pode editar.",
        });
      const payload =
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? ({ ...entry.payload } as Record<string, unknown>)
          : {};
      const history = Array.isArray(payload.editHistory)
        ? payload.editHistory
        : [];
      const editedAt = new Date().toISOString();
      const nextPayload = { ...payload };
      const previousCollaboratorId = Number(payload.collaboratorId);
      const previousCollaboratorName =
        typeof payload.collaboratorName === "string"
          ? payload.collaboratorName
          : null;
      let nextCollaboratorId =
        Number.isInteger(previousCollaboratorId) && previousCollaboratorId > 0
          ? previousCollaboratorId
          : null;
      let nextCollaboratorName = previousCollaboratorName;
      const previousFragileState =
        typeof payload.state === "string" ? payload.state : null;
      const previousFragileContainmentAction =
        typeof payload.containmentAction === "string"
          ? payload.containmentAction
          : null;
      const previousFragilePeriodicity =
        typeof payload.periodicity === "string" ? payload.periodicity : null;
      const previousFragileReferenceImageUrl =
        typeof payload.referenceImageUrl === "string"
          ? payload.referenceImageUrl
          : null;
      const previousFragileEvidencePhotos = Array.isArray(
        payload.evidencePhotos
      )
        ? payload.evidencePhotos
        : [];
      let nextFragileState = previousFragileState;
      let nextFragileContainmentAction = previousFragileContainmentAction;
      let nextFragilePeriodicity = previousFragilePeriodicity;
      let nextFragileReferenceImageUrl = previousFragileReferenceImageUrl;
      let nextFragileEvidencePhotos = previousFragileEvidencePhotos;
      let recalculatedFragileResult: "C" | "NC" | undefined;
      const fragileFieldsWereSent = [
        input.fragileState,
        input.fragileContainmentAction,
        input.fragilePeriodicity,
        input.fragileReferenceImageUrl,
        input.fragileEvidencePhotos,
      ].some(value => value !== undefined);
      if (
        fragileFieldsWereSent &&
        entry.module !== "fragile_items"
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Os dados específicos de Quebráveis só podem ser editados nesse controlo.",
        });
      if (entry.module === "fragile_items") {
        const stateFromInput = input.fragileState;
        const resultState = fragileStateFromResult(input.result);
        const effectiveFragileState =
          resultState ??
          stateFromInput ??
          (previousFragileState === "Íntegro" ||
          previousFragileState === "Danificado" ||
          previousFragileState === "Em falta"
            ? previousFragileState
            : null) ??
          fragileStateFromResult(entry.result, "Íntegro")!;
        const resultDeterminesState = input.result === "C" || input.result === "NC";
        nextFragileState = effectiveFragileState;
        nextPayload.state = effectiveFragileState;
        if (input.fragileContainmentAction !== undefined) {
          nextFragileContainmentAction =
            input.fragileContainmentAction.trim() || null;
        }
        if (effectiveFragileState === "Íntegro") {
          nextFragileContainmentAction = null;
          nextFragileEvidencePhotos = [];
          delete nextPayload.containmentAction;
          nextPayload.evidencePhotos = [];
        } else if (nextFragileContainmentAction) {
          nextPayload.containmentAction = nextFragileContainmentAction;
        } else if (fragileFieldsWereSent || resultDeterminesState) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A ação de contenção é obrigatória quando o quebrável está danificado ou em falta.",
          });
        }
        if (input.fragilePeriodicity !== undefined) {
          nextFragilePeriodicity = input.fragilePeriodicity;
          nextPayload.periodicity = input.fragilePeriodicity;
        }
        if (input.fragileReferenceImageUrl !== undefined) {
          nextFragileReferenceImageUrl = input.fragileReferenceImageUrl;
          if (input.fragileReferenceImageUrl)
            nextPayload.referenceImageUrl = input.fragileReferenceImageUrl;
          else delete nextPayload.referenceImageUrl;
        }
        if (input.fragileEvidencePhotos !== undefined) {
          nextFragileEvidencePhotos =
            effectiveFragileState === "Íntegro"
              ? []
              : input.fragileEvidencePhotos;
          nextPayload.evidencePhotos = nextFragileEvidencePhotos;
        }
        if (resultDeterminesState || stateFromInput !== undefined)
          recalculatedFragileResult =
            effectiveFragileState === "Íntegro" ? "C" : "NC";
      }
      if (input.collaboratorId !== undefined) {
        if (entry.module !== "bphf" && entry.module !== "sensory")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "O colaborador associado só pode ser editado em registos BPHF ou Sensoriais.",
          });
        if (input.collaboratorId === null) {
          delete nextPayload.collaboratorId;
          delete nextPayload.collaboratorName;
          nextCollaboratorId = null;
          nextCollaboratorName = null;
        } else {
          const collaborator = (
            await db
              .select()
              .from(bphfInspectionEmployees)
              .where(eq(bphfInspectionEmployees.id, input.collaboratorId))
              .limit(1)
          )[0];
          if (!collaborator)
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "O colaborador selecionado já não existe no catálogo BPHF.",
            });
          nextPayload.collaboratorId = collaborator.id;
          nextPayload.collaboratorName = collaborator.name;
          nextCollaboratorId = collaborator.id;
          nextCollaboratorName = collaborator.name;
        }
      }
      if (input.productName !== undefined) {
        if (input.productName.trim())
          nextPayload.product = input.productName.trim();
        else delete nextPayload.product;
      }
      if (input.lot !== undefined) {
        if (input.lot.trim()) nextPayload.lot = input.lot.trim();
        else delete nextPayload.lot;
      }
      if (input.validity !== undefined) {
        if (input.validity.trim()) nextPayload.validity = input.validity.trim();
        else delete nextPayload.validity;
      }
      let recalculatedDispatchResult: "C" | "NC" | "N/A" | undefined;
      if (input.dispatchProductChecks !== undefined) {
        if (entry.module !== "dispatch_control")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "As referências só podem ser editadas em registos de Expedição.",
          });
        if (input.dispatchVehicleTemperature === undefined)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Indique a temperatura do veículo ao editar a Expedição.",
          });
        const profileId =
          nextPayload.profile === "congelado" ? "congelado" : "ambiente";
        const profile = getDispatchProfile(profileId);
        const historicalLimits = nextPayload.temperatureLimits as {product?: number; vehicle?: number} | undefined;
        const limits = {
          product: typeof historicalLimits?.product === "number" ? historicalLimits.product : profile.productTemperatureLimit,
          vehicle: typeof historicalLimits?.vehicle === "number" ? historicalLimits.vehicle : profile.vehicleTemperatureLimit,
        };
        const productValidations = input.dispatchProductChecks.map(check => {
          if (check.verificationStatus === "not_verified")
            return {
              ...check,
              dispatchedQuantity: 0,
              conformity: {
                result: "N/A" as const,
                quantityResult: "N/A" as const,
                productTemperatureResult: "N/A" as const,
                vehicleTemperatureResult: "N/A" as const,
              },
            };
          const dispatchedQuantity = check.lots.reduce(
            (total, lot) => total + lot.dispatchedQuantity,
            0
          );
          const conformity = calculateDispatchConformity({
            orderedBoxes: check.orderedQuantity,
            dispatchedBoxes: dispatchedQuantity,
            productLabelResult: check.productLabelResult,
            boxLabelResult: check.boxLabelResult,
            productTemperature: check.productTemperature,
            vehicleTemperature: input.dispatchVehicleTemperature!,
            productTemperatureLimit: limits.product,
            vehicleTemperatureLimit: limits.vehicle,
          });
          if (conformity.result === "NC" && !check.observations?.trim())
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `As observações são obrigatórias no produto ${check.name} quando a validação não está conforme.`,
            });
          return {
            ...check,
            verificationStatus: "verified" as const,
            dispatchedQuantity,
            conformity,
          };
        });
        const vehicleTemperatureResult =
          input.dispatchVehicleTemperature <= limits.vehicle ? "C" : "NC";
        if (
          vehicleTemperatureResult === "NC" &&
          !input.dispatchVehicleObservations?.trim()
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A observação geral é obrigatória quando a temperatura do veículo não está conforme.",
          });
        const hasNonconformity =
          productValidations.some(check => check.conformity.result === "NC") ||
          vehicleTemperatureResult === "NC";
        const hasNotVerified = productValidations.some(
          check => check.verificationStatus === "not_verified"
        );
        recalculatedDispatchResult = hasNonconformity
          ? "NC"
          : hasNotVerified
            ? "N/A"
            : "C";
        const reasons = [
          ...productValidations
            .filter(check => check.verificationStatus !== "not_verified")
            .flatMap(check => [
              ...(check.conformity.quantityResult === "NC"
                ? [`${check.name}: quantidade expedida diferente da quantidade pedida.`]
                : []),
              ...(check.conformity.productTemperatureResult === "NC"
                ? [`${check.name}: temperatura do produto fora do limite.`]
                : []),
              ...(check.productLabelResult === "NC"
                ? [`${check.name}: rotulagem do produto não conforme.`]
                : []),
              ...(check.boxLabelResult === "NC"
                ? [`${check.name}: rotulagem da caixa não conforme.`]
                : []),
            ]),
          ...productValidations
            .filter(check => check.verificationStatus === "not_verified")
            .map(
              check =>
                `${check.name}: referência não verificada — ${check.notVerifiedReason}.`
            ),
          ...(vehicleTemperatureResult === "NC"
            ? [
                `Temperatura do veículo fora do limite (${input.dispatchVehicleTemperature} °C; máximo ${limits.vehicle} °C).`,
              ]
            : []),
        ];
        const first =
          productValidations.find(
            check => check.verificationStatus !== "not_verified"
          ) ?? productValidations[0]!;
        nextPayload.productChecks = productValidations;
        nextPayload.productValidations = productValidations;
        nextPayload.orderItems = productValidations.map(check => ({
          name: check.name,
          orderedQuantity: check.orderedQuantity,
        }));
        nextPayload.verificationSummary = {
          verified: productValidations.filter(
            check => check.verificationStatus !== "not_verified"
          ).length,
          notVerified: productValidations.filter(
            check => check.verificationStatus === "not_verified"
          ).length,
        };
        nextPayload.reasons = reasons;
        nextPayload.vehicleTemperature = input.dispatchVehicleTemperature;
        nextPayload.vehicleTemperatureResult = vehicleTemperatureResult;
        nextPayload.temperatureLimits = limits;
        nextPayload.observations = input.dispatchVehicleObservations?.trim() || "";
        nextPayload.product = first.name;
        nextPayload.lot =
          first.verificationStatus === "not_verified"
            ? "NÃO VERIFICADO"
            : first.lots[0]?.lot ?? "";
      }
      const effectiveResult =
        recalculatedFragileResult ?? recalculatedDispatchResult ?? input.result;
      await db
        .update(controlEntries)
        .set({
          title: input.title,
          area: input.area,
          ...(input.factoryId !== undefined
            ? { factoryId: input.factoryId }
            : {}),
          result: effectiveResult,
          notes:
            entry.module === "fragile_items" && effectiveResult === "C"
              ? null
              : input.notes?.trim() || null,
          payload: {
            ...nextPayload,
            editHistory: [
              ...history,
              {
                action: "updated",
                at: editedAt,
                byProfileId: ctx.operatorProfile!.id,
                byName: ctx.operatorProfile!.name,
                byTitle: ctx.operatorProfile!.title,
                previousResult: entry.result,
                result: effectiveResult,
                ...(input.factoryId !== undefined &&
                input.factoryId !== entry.factoryId
                  ? {
                      previousFactoryId: entry.factoryId,
                      factoryId: input.factoryId,
                    }
                  : {}),
                incidenceResolved:
                  entry.result === "NC" && effectiveResult === "C",
                ...(entry.module === "fragile_items" &&
                (fragileFieldsWereSent ||
                  (input.result === "C" && previousFragileState !== "Íntegro"))
                  ? {
                      previousFragileState,
                      fragileState: nextFragileState,
                      previousFragileContainmentAction,
                      fragileContainmentAction: nextFragileContainmentAction,
                      previousFragilePeriodicity,
                      fragilePeriodicity: nextFragilePeriodicity,
                      previousFragileReferenceImageUrl,
                      fragileReferenceImageUrl: nextFragileReferenceImageUrl,
                      previousFragileEvidencePhotos,
                      fragileEvidencePhotos: nextFragileEvidencePhotos,
                    }
                  : {}),
                ...(input.collaboratorId !== undefined
                  ? {
                      previousCollaboratorId:
                        Number.isInteger(previousCollaboratorId) &&
                        previousCollaboratorId > 0
                          ? previousCollaboratorId
                          : null,
                      previousCollaboratorName,
                      collaboratorId: nextCollaboratorId,
                      collaboratorName: nextCollaboratorName,
                    }
                  : {}),
              },
            ],
          },
        })
        .where(eq(controlEntries.id, input.id));
      if (entry.result === "NC" && effectiveResult === "C") {
        await db
          .update(controlTasks)
          .set({ status: "cancelled" })
          .where(
            and(
              eq(controlTasks.sourceEntryId, entry.id),
              eq(controlTasks.status, "pending")
            )
          );
      }
      if (entry.module === "fragile_items" && entry.result !== effectiveResult) {
        const linkedNonconformities = await db
          .select()
          .from(nonconformities)
          .where(eq(nonconformities.sourceEntryId, entry.id));
        if (effectiveResult === "C") {
          await Promise.all(
            linkedNonconformities.map(nc =>
              db
                .update(nonconformities)
                .set({
                  status: "closed",
                  closedAt: new Date(),
                  validatedBy: ctx.operatorProfile!.name,
                  validatedByOpenId: ctx.user!.openId,
                })
                .where(eq(nonconformities.id, nc.id))
            )
          );
        } else if (effectiveResult === "NC") {
          await Promise.all(
            linkedNonconformities.map(nc =>
              db
                .update(nonconformities)
                .set({
                  status: "open",
                  closedAt: null,
                  validatedBy: null,
                  validatedByOpenId: null,
                })
                .where(eq(nonconformities.id, nc.id))
            )
          );
        }
      }
      const updatedPlannedTaskId = Number(nextPayload.plannedTaskId);
      await reconcilePlannedControlTaskStatus(
        db,
        Number.isInteger(updatedPlannedTaskId) && updatedPlannedTaskId > 0
          ? updatedPlannedTaskId
          : null
      );
      return {
        success: true,
        incidenciaResolvida: entry.result === "NC" && effectiveResult === "C",
      };
    }),

  deleteControlEntry: qualityOperatorProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const entry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.id))
          .limit(1)
      )[0];
      if (!entry)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Registo de controlo não encontrado.",
        });
      const isManager = ctx.operatorProfile!.role === "manager";
      const isAuthor =
        entry.registeredByProfileId === ctx.operatorProfile!.id ||
        (!entry.registeredByProfileId &&
          entry.registeredByName === ctx.operatorProfile!.name);
      if (!isManager && !isAuthor)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Apenas o técnico que registou este controlo ou a Responsável de Qualidade o pode eliminar.",
        });
      const payload =
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? ({ ...entry.payload } as Record<string, unknown>)
          : {};
      const history = Array.isArray(payload.editHistory)
        ? payload.editHistory
        : [];
      const deletedAt = new Date().toISOString();
      await db
        .update(controlEntries)
        .set({
          payload: {
            ...payload,
            recordLifecycle: {
              status: "deleted",
              deletedAt,
              deletedByProfileId: ctx.operatorProfile!.id,
              deletedByName: ctx.operatorProfile!.name,
              deletedByTitle: ctx.operatorProfile!.title,
            },
            editHistory: [
              ...history,
              {
                action: "deleted",
                at: deletedAt,
                byProfileId: ctx.operatorProfile!.id,
                byName: ctx.operatorProfile!.name,
                byTitle: ctx.operatorProfile!.title,
              },
            ],
          },
        })
        .where(eq(controlEntries.id, input.id));
      const deletedPlannedTaskId = Number(payload.plannedTaskId);
      await reconcilePlannedControlTaskStatus(
        db,
        Number.isInteger(deletedPlannedTaskId) && deletedPlannedTaskId > 0
          ? deletedPlannedTaskId
          : null
      );
      return { success: true };
    }),

  createEntry: qualityOperatorProcedure
    .input(createControlEntryInput)
    .input(z.object({
      inspectionKind: z.enum(["routine", "additional", "followup"]).optional(),
      actualVerificationDate: z.string().date().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      if (input.module === "fragile_items") {
        input.payload = { ...input.payload,
          ...(input.inspectionKind ? { inspectionKind: input.inspectionKind } : {}),
          ...(input.actualVerificationDate ? { actualVerificationDate: input.actualVerificationDate } : {}),
        };
      }
      const authorization = input.module === "fragile_items"
        ? await authorizeFragileRoutineEntry(db, input, ctx.operatorProfile!)
        : await requireControlAuthorization(db, {
            module: input.module,
            factoryId: input.factoryId ?? null,
            plannedTaskId: input.plannedTaskId,
            profile: ctx.operatorProfile!,
          });
      if ("payload" in authorization) {
        input.payload = authorization.payload;
        input.performedAt = authorization.actualDate;
        input.title = authorization.point.label.slice(0, 180);
        input.area = authorization.catalog.areas.find((area: ControlCatalog["areas"][number]) =>
          authorization.point.areaIds.includes(area.id) && area.factoryIds.includes(input.factoryId!))?.name ?? input.area;
      }
      const plannedDateKey = authorization.task?.dueAt
        ? localDateKey(new Date(authorization.task.dueAt))
        : null;
      const todayKey = localDateKey(new Date());
      if (
        input.module !== "fragile_items" &&
        input.performedAt &&
        (!plannedDateKey ||
          input.performedAt > todayKey ||
          (authorization.isPreviousPending &&
            input.performedAt < plannedDateKey))
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A data de realização deve situar-se entre a data prevista do controlo e hoje.",
        });
      if (authorization.isPreviousPending && !input.retroactiveReason)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione a justificação do preenchimento fora da data prevista.",
        });
      if (
        authorization.isPreviousPending &&
        input.retroactiveReason === "technical_unavailability" &&
        !input.performedAt
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Indique a data real da verificação efetuada após a indisponibilidade técnica.",
        });
      if (
        authorization.isPreviousPending &&
        input.retroactiveReason === "other" &&
        !input.retroactiveJustification?.trim()
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Indique a justificação para a opção selecionada.",
        });
      const entryCatalog = input.module !== "not_applicable"
        ? ("catalog" in authorization ? authorization.catalog : authorization.task?.catalogSnapshot ?? await getControlCatalog(db, input.module)) : null;
      if (input.module === "weekly_checklist") {
        const itemId = input.payload.weeklyChecklistItemId;
        const item = catalogPointsForFactory(entryCatalog!, input.factoryId ?? 0).find(item => item.id === itemId);
        if (!input.result || !item || !item.areas.includes(input.area))
          throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione um ponto/área aplicável à fábrica e valide-o como C, NC ou N/A." });
        const slot = coverageSlot("weekly", item.id, input.area);
        if (authorization.task?.plannedCoverage?.length && !authorization.task.plannedCoverage.includes(slot))
          throw new TRPCError({ code: "BAD_REQUEST", message: "Este ponto/área não pertence à cobertura da tarefa semanal selecionada." });
        const existingEntries = await db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt));
        const completed = completedCoverageSlots("weekly_checklist", existingEntries.filter(entry =>
          authorization.task && entryMatchesPlannedTask(entry, authorization.task)
        ));
        if (completed.has(slot))
          throw new TRPCError({ code: "CONFLICT", message: "Este ponto/área já foi registado nesta tarefa semanal. Utilize a edição do registo existente." });
        const fields = weeklyChecklistEntryFields(item);
        input.title = fields.title;
        input.payload = { ...input.payload, weeklyChecklistLabel: fields.weeklyChecklistLabel, weeklyChecklistSection: item.section, weeklyFactoryId: item.factoryId };
      }
      if (
        input.module === "weekly_checklist" &&
        input.result === "NC" &&
        !input.notes?.trim()
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Indique as observações da não conformidade antes de guardar o ponto semanal.",
        });
      const completedAt = input.performedAt
        ? lisbonCalendarDateToUtc(input.performedAt)
        : new Date();
      let normalizedPayload = { ...input.payload };
      let normalizedResult = input.result ?? null;
      if (input.module === "fragile_items") {
        const payloadState =
          typeof normalizedPayload.state === "string"
            ? (normalizedPayload.state as FragileState)
            : null;
        const normalizedState = fragileStateFromResult(
          input.result,
          payloadState
        ) ?? "Íntegro";
        normalizedResult = normalizedState === "Íntegro" ? "C" : "NC";
        normalizedPayload.state = normalizedState;
        if (normalizedState === "Íntegro") {
          delete normalizedPayload.containmentAction;
          normalizedPayload.evidencePhotos = [];
        } else {
          const containmentAction =
            typeof normalizedPayload.containmentAction === "string"
              ? normalizedPayload.containmentAction.trim()
              : typeof input.notes === "string"
                ? input.notes.trim()
                : "";
          if (!containmentAction)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "A ação de contenção é obrigatória quando o quebrável está danificado ou em falta.",
            });
          normalizedPayload.containmentAction = containmentAction;
        }
      }
      if (input.module === "sensory") {
        const collaboratorId = Number(normalizedPayload.collaboratorId);
        if (Number.isInteger(collaboratorId) && collaboratorId > 0) {
          const collaborator = (
            await db
              .select()
              .from(bphfInspectionEmployees)
              .where(eq(bphfInspectionEmployees.id, collaboratorId))
              .limit(1)
          )[0];
          if (!collaborator)
            throw new TRPCError({
              code: "NOT_FOUND",
              message:
                "O colaborador selecionado já não existe no catálogo BPHF.",
            });
          normalizedPayload.collaboratorId = collaborator.id;
          normalizedPayload.collaboratorName = collaborator.name;
        } else {
          delete normalizedPayload.collaboratorId;
          delete normalizedPayload.collaboratorName;
        }
      }
      if (entryCatalog) {
        const normalized = normalizeCatalogEntry({
          catalog: entryCatalog, factoryId: input.factoryId ?? null,
          area: input.area, payload: normalizedPayload, result: normalizedResult,
          notes: input.notes, title: input.title,
        });
        normalizedPayload = normalized.payload;
        normalizedResult = normalized.result;
        input.title = normalized.title;
        input.area = normalized.area;
        input.payload = normalizedPayload;
      }
      let recurrentFragileSource: { id: number; payload?: unknown } | null = null;
      if (
        input.module === "fragile_items" &&
        normalizedResult === "NC" &&
        input.factoryId &&
        typeof normalizedPayload.fragileItemId === "number"
      ) {
        const [fragileIncidenceEntries, ncRows] = await Promise.all([
          db
            .select()
            .from(controlEntries)
            .where(
              and(
                eq(controlEntries.module, "fragile_items"),
                eq(controlEntries.factoryId, input.factoryId)
              )
            )
            .orderBy(desc(controlEntries.completedAt)),
          db.select().from(nonconformities),
        ]);
        const externalNcSourceIds = new Set(
          ncRows
            .map(nc => nc.sourceEntryId)
            .filter((entryId): entryId is number => Number.isInteger(entryId))
        );
        recurrentFragileSource =
          fragileIncidenceEntries.find(entry => {
            const payload = entryPayload(entry);
            return (
              entry.result === "NC" &&
              !isDeletedControlEntry(entry) &&
              entry.id !== undefined &&
              payload.fragileItemId === normalizedPayload.fragileItemId &&
              payload.mergedIntoFragileIncidenceId == null &&
              payload.generatedNonconformity !== true &&
              !externalNcSourceIds.has(entry.id) &&
              incidenceTreatmentFromPayload(payload).status !== "completed"
            );
          }) ?? null;
      }
      const insertedEntry = await db.insert(controlEntries).values({
        module: input.module,
        title: input.title,
        area: input.area,
        factoryId: input.factoryId ?? null,
        result: normalizedResult,
        notes:
          input.module === "fragile_items" && normalizedResult === "C"
            ? null
            : input.notes ?? null,
        payload: {
          ...normalizedPayload,
          plannedTaskId: authorization.task?.id ?? null,
          plannedDate: authorization.task?.dueAt
            ? new Date(authorization.task.dueAt).toISOString()
            : null,
          registeredAgainstPreviousPlan:
            authorization.isPreviousPending ?? false,
          registeredAheadOfPlannedDate: authorization.isFuturePlanned ?? false,
          actualVerificationDate:
            input.performedAt ?? localDateKey(completedAt),
          mergedIntoFragileIncidenceId:
            recurrentFragileSource?.id ?? null,
          retroactiveJustification:
            authorization.isPreviousPending && input.retroactiveReason
              ? {
                  code: input.retroactiveReason,
                  label: retroactiveReasonLabels[input.retroactiveReason],
                  details:
                    input.retroactiveReason === "other"
                      ? (input.retroactiveJustification?.trim() ?? null)
                      : null,
                }
              : null,
        },
        completedAt,
        registeredByProfileId: ctx.operatorProfile!.id,
        registeredByName: ctx.operatorProfile!.name,
        registeredByTitle: ctx.operatorProfile!.title,
        createdBy: ctx.user!.openId,
      });
      if (recurrentFragileSource) {
        const sourcePayload = entryPayload(recurrentFragileSource);
        const verificationEntryId = Number(
          (insertedEntry as any)?.[0]?.insertId ??
            (insertedEntry as any)?.insertId
        );
        const recurrence = {
          ...(Number.isInteger(verificationEntryId) && verificationEntryId > 0
            ? { verificationEntryId }
            : {}),
          operationalDate: input.performedAt ?? localDateKey(completedAt),
          completedAt: completedAt.toISOString(),
          state: normalizedPayload.state as FragileState,
          containmentAction:
            typeof normalizedPayload.containmentAction === "string"
              ? normalizedPayload.containmentAction
              : "",
          notes: input.notes?.trim() ?? "",
          evidencePhotos: Array.isArray(normalizedPayload.evidencePhotos)
            ? normalizedPayload.evidencePhotos
            : [],
          registeredByProfileId: ctx.operatorProfile!.id,
          registeredByName: ctx.operatorProfile!.name,
          registeredByTitle: ctx.operatorProfile!.title,
        };
        await db
          .update(controlEntries)
          .set({
            payload: {
              ...sourcePayload,
              fragileRecurrenceHistory: [
                ...fragileRecurrenceHistoryFromPayload(sourcePayload),
                recurrence,
              ],
            },
          })
          .where(eq(controlEntries.id, recurrentFragileSource.id));
      }
      const oneSubmissionModules: Array<(typeof qualityModuleValues)[number]> =
        [
          "sensory",
          "shelf_life",
          "dispatch_control",
          "internal_analysis",
        ];
      let plannedControlComplete = Boolean(
        authorization.task && oneSubmissionModules.includes(input.module)
      );
      if (
        authorization.task &&
        [
          "bphf",
          "metal_detectors",
          "temperature_controls",
          "suggestion_boxes",
          "fragile_items",
          "monthly_checklist",
          "weekly_checklist",
          "food_defense",
        ].includes(input.module)
      ) {
        const [
          taskEntries,
          progressAreas,
          progressChecklistItems,
          progressChecklistAssignments,
          progressChecklistAreaAssignments,
          progressChecklistAreas,
          progressFactories,
        ] = await Promise.all([
          db
            .select()
            .from(controlEntries)
            .orderBy(desc(controlEntries.completedAt)),
          db.select().from(areas).orderBy(areas.name),
          db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
          db
            .select()
            .from(checklistItemFactories)
            .orderBy(checklistItemFactories.factoryId),
          db.select().from(checklistItemAreas),
          db.select().from(checklistAreas),
          db.select().from(factories).orderBy(factories.name),
        ]);
        const taskPayload = (entry: (typeof taskEntries)[number]) =>
          entry.payload &&
          typeof entry.payload === "object" &&
          !Array.isArray(entry.payload)
            ? (entry.payload as Record<string, unknown>)
            : {};
        const taskEntriesForPlan = taskEntries.filter(
          entry =>
            !isDeletedControlEntry(entry) &&
            (entry.module !== "fragile_items" || contributesToFragileRoutine(entry)) &&
            entry.module === input.module &&
            entry.factoryId === authorization.task!.factoryId &&
            taskPayload(entry).plannedTaskId === authorization.task!.id
        );
        if (Array.isArray(authorization.task!.plannedCoverage)) {
          const expected = authorization.task!.plannedCoverage;
          const completed = completedCoverageSlots(input.module, coverageEntriesForPlannedTask(taskEntries, authorization.task!));
          plannedControlComplete = expected.length > 0 && expected.every((slot: string) => completed.has(slot));
        } else if (input.module === "bphf") {
          plannedControlComplete = bphfTaskComplete(
            authorization.task!,
            taskEntriesForPlan,
            progressAreas
          );
        } else if (input.module === "suggestion_boxes") {
          plannedControlComplete = suggestionBoxesTaskComplete(
            authorization.task!,
            taskEntriesForPlan,
            progressFactories
          );
        } else if (input.module === "metal_detectors") {
          plannedControlComplete = metalDetectorsTaskComplete(
            authorization.task!,
            taskEntriesForPlan,
            progressAreas
          );
        } else if (input.module === "temperature_controls") {
          plannedControlComplete = temperatureControlsTaskComplete(
            authorization.task!,
            taskEntriesForPlan
          );
        } else if (input.module === "monthly_checklist") {
          plannedControlComplete = monthlyChecklistTaskComplete(
            authorization.task!,
            taskEntriesForPlan,
            progressChecklistItems,
            progressChecklistAssignments,
            progressChecklistAreaAssignments,
            progressChecklistAreas
          );
        } else if (input.module === "weekly_checklist") {
          const expected = new Set(weeklyChecklistSlots(authorization.task!.factoryId, authorization.task!.catalogSnapshot));
          const completed = completedCoverageSlots("weekly_checklist", taskEntriesForPlan);
          plannedControlComplete = expected.size > 0 && Array.from(expected).every(slot => completed.has(slot));
        } else if (input.module === "food_defense") {
          plannedControlComplete = foodDefenseTaskComplete([
            ...taskEntriesForPlan,
            { payload: input.payload },
          ]);
        }
      }
      if (authorization.task) {
        const [
          canonicalEntries,
          canonicalAreas,
          canonicalMonthlyItems,
          canonicalMonthlyAssignments,
          canonicalMonthlyAreaAssignments,
          canonicalMonthlyAreas,
          canonicalFactories,
          nativeCanonicalFragileItems,
        ] = await Promise.all([
          db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
          db.select().from(areas).orderBy(areas.name),
          db.select().from(checklistItems).orderBy(checklistItems.sortOrder),
          db
            .select()
            .from(checklistItemFactories)
            .orderBy(checklistItemFactories.factoryId),
          db.select().from(checklistItemAreas),
          db.select().from(checklistAreas),
          db.select().from(factories).orderBy(factories.name),
          db.select().from(fragileItems).orderBy(fragileItems.sortOrder),
        ]);
        const canonicalFragileTasks = input.module === "fragile_items" && nativeCanonicalFragileItems.some(item => item.periodicity === "Q" && !item.routineAnchorDate)
          ? await db.select().from(controlTasks).where(eq(controlTasks.module, "fragile_items")) : [authorization.task];
        const canonicalFragileItems = resolvedFragileRoutineItems(nativeCanonicalFragileItems, canonicalFragileTasks, canonicalEntries);
        const currentEntryForCompletion = {
          module: input.module,
          factoryId: input.factoryId ?? authorization.task.factoryId,
          area: input.area,
          title: input.title,
          completedAt,
          payload: {
            ...(input.payload &&
            typeof input.payload === "object" &&
            !Array.isArray(input.payload)
              ? input.payload
              : {}),
            plannedTaskId: authorization.task.id,
          },
        };
        plannedControlComplete = isHistoricalPlanTaskSatisfied(
          authorization.task,
          [...canonicalEntries, currentEntryForCompletion],
          canonicalAreas,
          canonicalMonthlyItems,
          canonicalMonthlyAssignments,
          canonicalFactories,
          canonicalMonthlyAreaAssignments,
          canonicalMonthlyAreas,
          canonicalFragileItems
        );
      }
      if (authorization.task && plannedControlComplete) {
        await db
          .update(controlTasks)
          .set({
            status: "completed",
            completedAt,
            completedByProfileId: ctx.operatorProfile!.id,
            completedByName: ctx.operatorProfile!.name,
            completedByTitle: ctx.operatorProfile!.title,
          })
          .where(eq(controlTasks.id, authorization.task.id));
        if (authorization.isPreviousPending) {
          try {
            await createRetroactiveDailyReportRevision({
              taskId: authorization.task.id,
              entryId: Number((insertedEntry as any)?.[0]?.insertId) || null,
              dueAt: new Date(authorization.task.dueAt),
              module: input.module,
              reason: retroactiveReasonLabels[input.retroactiveReason!],
              createdBy: ctx.operatorProfile!.name,
            });
          } catch (error) {
            console.error(
              "[DailyReportArchive] Não foi possível criar a revisão retroativa",
              error
            );
          }
        }
      }
      const isCriticalMetal = shouldCreateCriticalMetalAlert(
        input.module,
        normalizedResult
      );
      return {
        success: true,
        critical: isCriticalMetal,
        incidence: normalizedResult === "NC",
      };
    }),

  calculateSensory: qualitySessionProcedure
    .input(
      z.object({
        aspeto: z.number().int().min(1).max(5),
        fimDeBoca: z.number().int().min(1).max(5),
        cor: z.number().int().min(1).max(5),
        cheiro: z.number().int().min(1).max(5),
        textura: z.number().int().min(1).max(5),
        sabor: z.number().int().min(1).max(5),
      })
    )
    .query(({ input }) => calculateSensoryScore(input)),

  calculateDispatchConformity: qualitySessionProcedure
    .input(
      z.object({
        orderedBoxes: z.number().int().min(0),
        dispatchedBoxes: z.number().int().min(0),
        productLabelResult: z.enum(["C", "NC"]),
        boxLabelResult: z.enum(["C", "NC"]),
        productTemperature: z.number().min(-100).max(100),
        vehicleTemperature: z.number().min(-100).max(100),
        productTemperatureLimit: z.number().min(-100).max(100),
        vehicleTemperatureLimit: z.number().min(-100).max(100),
      })
    )
    .query(({ input }) => calculateDispatchConformity(input)),

  listDispatchOrders: qualitySessionProcedure
    .input(
      z.object({
        operationalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      return db
        .select()
        .from(dispatchOrders)
        .where(
          sql`DATE(${dispatchOrders.operationalDate}) = ${input.operationalDate}`
        )
        .orderBy(desc(dispatchOrders.createdAt));
    }),

  createDispatchOrder: qualityManagerProcedure
    .input(
      z.object({
        operationalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        profile: z.string().trim().min(1).max(100),
        orderNumber: z.string().trim().min(1).max(80),
        customer: z.string().trim().min(2).max(160),
        deliveryNote: z.string().trim().max(120).optional(),
        orderItems: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(180),
              orderedQuantity: z.number().int().min(0),
            })
          )
          .min(1)
          .max(30),
        sourceDocument: z
          .object({
            name: z.string().min(1).max(180),
            url: z.string().startsWith("/manus-storage/"),
          })
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const catalog = await getControlCatalog(db, "dispatch_control");
      if (!catalog.points.some(point => point.active && point.id === input.profile))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione um perfil de expedição ativo no catálogo." });
      const existing = await db
        .select({ id: dispatchOrders.id, status: dispatchOrders.status })
        .from(dispatchOrders)
        .where(
          and(
            sql`DATE(${dispatchOrders.operationalDate}) = ${input.operationalDate}`,
            eq(dispatchOrders.orderNumber, input.orderNumber)
          )
        )
        .limit(1);
      if (existing[0])
        throw new TRPCError({
          code: "CONFLICT",
          message: "Já existe uma encomenda com este número na data selecionada.",
        });
      const inserted = await db.insert(dispatchOrders).values({
        operationalDate: new Date(`${input.operationalDate}T12:00:00`),
        profile: input.profile,
        orderNumber: input.orderNumber,
        customer: input.customer,
        deliveryNote: input.deliveryNote || null,
        orderItems: input.orderItems,
        sourceDocument: input.sourceDocument ?? null,
        createdByProfileId: ctx.operatorProfile!.id,
        createdByName: ctx.operatorProfile!.name,
      });
      return { success: true, id: Number(inserted[0].insertId) };
    }),

  parseDispatchOrderPdf: qualityOperatorProcedure
    .input(
      z.object({
        fileName: z.string().min(5).max(180),
        mimeType: z.literal("application/pdf"),
        dataUrl: z.string().min(32).max(16_500_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await requireControlAuthorization(db, {
        module: "dispatch_control",
        factoryId: null,
        profile: ctx.operatorProfile!,
      });
      const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(
        input.dataUrl
      );
      if (!match)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "O ficheiro enviado não é um PDF válido.",
        });
      const pdfBuffer = Buffer.from(match[1].replace(/\s/g, ""), "base64");
      if (!pdfBuffer.subarray(0, 4).equals(Buffer.from("%PDF")))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "O ficheiro enviado não corresponde a um documento PDF.",
        });
      if (pdfBuffer.byteLength > 12_000_000)
        throw new TRPCError({
          code: "PAYLOAD_TOO_LARGE",
          message: "A encomenda PDF deve ter no máximo 12 MB.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const stored = await storagePut(
        `dispatch-orders/${ctx.operatorProfile!.id}/${Date.now()}-${safeName}`,
        pdfBuffer,
        input.mimeType
      );
      const signedUrl = await storageGetSignedUrl(stored.key);
      try {
        const response = await invokeLLM({
          model: "gemini-3-flash-preview",
          messages: [
            {
              role: "system",
              content:
                "Extrai dados de encomendas de panificação em PDF. Nunca inventes valores: quando um campo não estiver legível, devolve uma string vazia, lista vazia ou uma advertência. Quantidades são números inteiros de caixas/unidades pedidas. Devolve apenas JSON conforme o esquema.",
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Extrai o número da encomenda, cliente e todas as linhas de produto com quantidade pedida.",
                },
                {
                  type: "file_url",
                  file_url: { url: signedUrl, mime_type: "application/pdf" },
                },
              ],
            },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "dispatch_order",
              strict: true,
              schema: {
                type: "object",
                properties: {
                  orderNumber: { type: "string" },
                  customer: { type: "string" },
                  products: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        orderedQuantity: { type: "integer" },
                      },
                      required: ["name", "orderedQuantity"],
                      additionalProperties: false,
                    },
                  },
                  warnings: { type: "array", items: { type: "string" } },
                },
                required: ["orderNumber", "customer", "products", "warnings"],
                additionalProperties: false,
              },
            },
          },
        });
        const content = response.choices?.[0]?.message.content;
        const extracted = dispatchOrderExtractionSchema.parse(
          JSON.parse(typeof content === "string" ? content : "{}")
        );
        return {
          ...extracted,
          document: { name: input.fileName, url: stored.url },
        };
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Não foi possível extrair os dados da encomenda. Confirme se o PDF está legível e preencha os campos manualmente.",
        });
      }
    }),

  registerDispatchControl: qualityOperatorProcedure
    .input(
      z.object({
        factoryId: z.number().int().optional(),
        profile: z.string().trim().min(1).max(100),
        orderNumber: z.string().min(1).max(80),
        customer: z.string().min(2).max(160),
        deliveryNote: z.string().max(120).optional(),
        product: z.string().min(2).max(180),
        lot: z.string().min(1).max(120),
        orderedBoxes: z.number().int().min(0),
        dispatchedBoxes: z.number().int().min(0),
        productLabelResult: z.enum(["C", "NC"]),
        boxLabelResult: z.enum(["C", "NC"]),
        productTemperature: z.number().min(-100).max(100),
        vehicleTemperature: z.number().min(-100).max(100),
        observations: z.string().max(3000).optional(),
        orderItems: z
          .array(
            z.object({
              name: z.string().min(1).max(180),
              orderedQuantity: z.number().int().min(0),
            })
          )
          .max(30)
          .optional(),
        productChecks: z
          .array(dispatchProductCheckSchema)
          .min(1)
          .max(30)
          .optional(),
        evidencePhotos: z
          .array(
            z.object({
              key: z.string().min(1),
              url: z.string().startsWith("/manus-storage/"),
              fileName: z.string().min(1).max(255),
              mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
            })
          )
          .max(5)
          .optional(),
        sourceOrderDocument: z
          .object({
            name: z.string().min(1).max(180),
            url: z.string().startsWith("/manus-storage/"),
          })
          .optional(),
        dispatchOrderId: z.number().int().positive().optional(),
        plannedTaskId: z.number().int().optional(),
        performedAt: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        retroactiveReason: retroactiveReasonSchema.optional(),
        retroactiveJustification: z.string().trim().max(1500).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const authorization = await requireControlAuthorization(db, {
        module: "dispatch_control",
        factoryId: null,
        plannedTaskId: input.plannedTaskId,
        profile: ctx.operatorProfile!,
      });
      const plannedDateKey = authorization.task?.dueAt
        ? localDateKey(new Date(authorization.task.dueAt))
        : null;
      const todayKey = localDateKey(new Date());
      const operationalDateKey = input.performedAt ?? plannedDateKey ?? todayKey;
      const dispatchOrder = input.dispatchOrderId
        ? (
            await db
              .select()
              .from(dispatchOrders)
              .where(eq(dispatchOrders.id, input.dispatchOrderId))
              .limit(1)
          )[0]
        : null;
      if (input.dispatchOrderId && !dispatchOrder)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A encomenda pré-carregada já não está disponível.",
        });
      if (dispatchOrder) {
        if (dispatchOrder.status !== "pending")
          throw new TRPCError({
            code: "CONFLICT",
            message: "Esta encomenda já foi verificada ou cancelada.",
          });
        if (localDateKey(new Date(dispatchOrder.operationalDate)) !== operationalDateKey)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A encomenda pré-carregada pertence a outra data operacional.",
          });
        if (dispatchOrder.orderNumber !== input.orderNumber)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "O número da encomenda não coincide com a encomenda pré-carregada.",
          });
      }
      if (
        input.performedAt &&
        (!plannedDateKey ||
          input.performedAt > todayKey ||
          (authorization.isPreviousPending && input.performedAt < plannedDateKey))
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A data de realização deve situar-se entre a data prevista do controlo e hoje.",
        });
      if (authorization.isPreviousPending && !input.retroactiveReason)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione a justificação do preenchimento fora da data prevista.",
        });
      if (
        authorization.isPreviousPending &&
        input.retroactiveReason === "technical_unavailability" &&
        !input.performedAt
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Indique a data real da verificação efetuada após a indisponibilidade técnica.",
        });
      if (
        authorization.isPreviousPending &&
        input.retroactiveReason === "other" &&
        !input.retroactiveJustification?.trim()
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Indique a justificação para a opção selecionada.",
        });
      const catalog = catalogueForTask(authorization.task, await getControlCatalog(db, "dispatch_control"));
      const configuredProfile = catalog.points.find(point => point.active && point.id === input.profile);
      if (!configuredProfile || !Number.isFinite(configuredProfile.limit) || !Number.isFinite(configuredProfile.vehicleLimit))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Selecione um perfil de expedição válido para o plano." });
      const profile = { label: configuredProfile.label, productTemperatureLimit: configuredProfile.limit!, vehicleTemperatureLimit: configuredProfile.vehicleLimit! };
      const limits = {
        product: profile.productTemperatureLimit,
        vehicle: profile.vehicleTemperatureLimit,
      };
      const productChecks = input.productChecks ?? [
        {
          verificationStatus: "verified" as const,
          name: input.product,
          orderedQuantity: input.orderedBoxes,
          lots: [{ lot: input.lot, dispatchedQuantity: input.dispatchedBoxes }],
          productLabelResult: input.productLabelResult,
          boxLabelResult: input.boxLabelResult,
          productTemperature: input.productTemperature,
          observations: input.observations,
        },
      ];
      const productValidations = productChecks.map(check => {
        if (check.verificationStatus === "not_verified") {
          return {
            ...check,
            dispatchedQuantity: 0,
            conformity: {
              result: "N/A" as const,
              quantityResult: "N/A" as const,
              productTemperatureResult: "N/A" as const,
              vehicleTemperatureResult: "N/A" as const,
            },
          };
        }
        const dispatchedQuantity = check.lots.reduce(
          (total, lot) => total + lot.dispatchedQuantity,
          0
        );
        const conformity = calculateDispatchConformity({
          orderedBoxes: check.orderedQuantity,
          dispatchedBoxes: dispatchedQuantity,
          productLabelResult: check.productLabelResult,
          boxLabelResult: check.boxLabelResult,
          productTemperature: check.productTemperature,
          vehicleTemperature: limits.vehicle,
          productTemperatureLimit: limits.product,
          vehicleTemperatureLimit: limits.vehicle,
        });
        if (conformity.result === "NC" && !check.observations?.trim())
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `As observações são obrigatórias no produto ${check.name} quando a validação não está conforme.`,
          });
        return {
          ...check,
          verificationStatus: "verified" as const,
          dispatchedQuantity,
          conformity,
        };
      });
      const vehicleTemperatureResult =
        input.vehicleTemperature <= limits.vehicle ? "C" : "NC";
      const reasons = [
        ...productValidations
          .filter(check => check.verificationStatus !== "not_verified")
          .flatMap(check => [
            ...(check.conformity.quantityResult === "NC"
              ? [
                  `${check.name}: quantidade expedida diferente da quantidade pedida.`,
                ]
              : []),
            ...(check.conformity.productTemperatureResult === "NC"
              ? [`${check.name}: temperatura do produto fora do limite.`]
              : []),
            ...(check.productLabelResult === "NC"
              ? [`${check.name}: rotulagem do produto não conforme.`]
              : []),
            ...(check.boxLabelResult === "NC"
              ? [`${check.name}: rotulagem da caixa não conforme.`]
              : []),
          ]),
        ...productValidations
          .filter(check => check.verificationStatus === "not_verified")
          .map(
            check =>
              `${check.name}: referência não verificada — ${check.notVerifiedReason}.`
          ),
        ...(vehicleTemperatureResult === "NC"
          ? [
              `Temperatura do veículo fora do limite (${input.vehicleTemperature} °C; máximo ${limits.vehicle} °C).`,
            ]
          : []),
      ];
      const hasNonconformity =
        productValidations.some(check => check.conformity.result === "NC") ||
        vehicleTemperatureResult === "NC";
      const hasNotVerified = productValidations.some(
        check => check.verificationStatus === "not_verified"
      );
      const conformity = {
        result: hasNonconformity
          ? ("NC" as const)
          : hasNotVerified
            ? ("N/A" as const)
            : ("C" as const),
        productValidations,
        vehicleTemperatureResult,
        verificationSummary: {
          verified: productValidations.filter(
            check => check.verificationStatus !== "not_verified"
          ).length,
          notVerified: productValidations.filter(
            check => check.verificationStatus === "not_verified"
          ).length,
        },
        reasons,
      };
      if (vehicleTemperatureResult === "NC" && !input.observations?.trim())
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A observação geral é obrigatória quando a temperatura do veículo não está conforme.",
        });
      const completedAt = input.performedAt
        ? new Date(`${input.performedAt}T12:00:00`)
        : new Date();
      const title = `Expedição ${input.orderNumber} — ${input.customer}`;
      const area = `Expedição ${input.profile}`;
      const payload = {
        ...input,
        plannedTaskId: authorization.task?.id ?? null,
        dispatchOrderId: dispatchOrder?.id ?? null,
        plannedDate: authorization.task?.dueAt
          ? new Date(authorization.task.dueAt).toISOString()
          : null,
        registeredAgainstPreviousPlan:
          authorization.isPreviousPending ?? false,
        registeredAheadOfPlannedDate: authorization.isFuturePlanned ?? false,
        actualVerificationDate: input.performedAt ?? localDateKey(completedAt),
        retroactiveJustification:
          authorization.isPreviousPending && input.retroactiveReason
            ? {
                code: input.retroactiveReason,
                label: retroactiveReasonLabels[input.retroactiveReason],
                details:
                  input.retroactiveReason === "other"
                    ? (input.retroactiveJustification?.trim() ?? null)
                    : null,
              }
            : null,
        productChecks: productValidations,
        profileLabel: profile.label,
        temperatureLimits: limits,
        ...conformity,
      };
      await db
        .insert(controlEntries)
        .values({
          module: "dispatch_control",
          title,
          area,
          factoryId: null,
          result: conformity.result,
          notes: input.observations ?? null,
          payload,
          completedAt,
          registeredByProfileId: ctx.operatorProfile!.id,
          registeredByName: ctx.operatorProfile!.name,
          registeredByTitle: ctx.operatorProfile!.title,
          createdBy: ctx.user!.openId,
        });
      if (dispatchOrder)
        await db
          .update(dispatchOrders)
          .set({
            status: "verified",
            verifiedAt: new Date(),
            verifiedByProfileId: ctx.operatorProfile!.id,
            verifiedByName: ctx.operatorProfile!.name,
          })
          .where(eq(dispatchOrders.id, dispatchOrder.id));
      await reconcilePlannedControlTaskStatus(db, authorization.task?.id);
      return {
        success: true,
        conformity,
        limits,
        incidence: conformity.result === "NC",
      };
    }),

  listIncidenceThemes: qualitySessionProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    if (ctx.operatorProfile?.role === "manager") {
      return syncIncidenceThemeCatalog(
        db,
        ctx.user?.openId ?? `quality-profile-${ctx.operatorProfile.id}`,
        ctx.operatorProfile.name
      );
    }
    return db.select().from(incidenceThemes).where(eq(incidenceThemes.active, "true")).orderBy(incidenceThemes.name);
  }),
  listIncidenceThemeMerges: qualityManagerProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select()
      .from(incidenceThemeMerges)
      .orderBy(desc(incidenceThemeMerges.mergedAt));
  }),
  createIncidenceTheme: qualityManagerProcedure
    .input(
      z.object({
        name: z.string().trim().min(2).max(160),
        description: z.string().trim().max(1000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const name = normalizeIncidenceThemeName(input.name);
      const existing = await db.select().from(incidenceThemes);
      const duplicate = existing.find(
        theme =>
          theme.name.toLocaleLowerCase("pt-PT") ===
          name.toLocaleLowerCase("pt-PT")
      );
      if (duplicate) {
        if (duplicate.active !== "true") {
          await db
            .update(incidenceThemes)
            .set({
              active: "true",
              description: input.description?.trim() || duplicate.description,
              updatedBy: ctx.user!.openId,
              updatedByProfileId: ctx.operatorProfile!.id,
              updatedByName: ctx.operatorProfile!.name,
            })
            .where(eq(incidenceThemes.id, duplicate.id));
          return { success: true, id: duplicate.id, reactivated: true };
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: "Já existe um tema com esse nome.",
        });
      }
      const inserted = await db
        .insert(incidenceThemes)
        .values({
          name,
          description: input.description?.trim() || null,
          active: "true",
          createdBy: ctx.user!.openId,
          createdByProfileId: ctx.operatorProfile!.id,
          createdByName: ctx.operatorProfile!.name,
        });
      return {
        success: true,
        id: Number(inserted[0].insertId),
        reactivated: false,
      };
    }),
  updateIncidenceTheme: qualityManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().trim().min(2).max(160),
        description: z.string().trim().max(1000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const current = (
        await db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.id))
          .limit(1)
      )[0];
      if (!current)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tema não encontrado.",
        });
      const name = normalizeIncidenceThemeName(input.name);
      const allThemes = await db.select().from(incidenceThemes);
      if (
        allThemes.some(
          theme =>
            theme.id !== current.id &&
            theme.name.toLocaleLowerCase("pt-PT") ===
              name.toLocaleLowerCase("pt-PT")
        )
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Já existe outro tema com esse nome.",
        });
      const changed = current.name !== name;
      const entries = changed ? await db.select().from(controlEntries) : [];
      let affectedEntries = 0;
      for (const entry of entries) {
        const payload = entryPayload(entry);
        const currentTheme = incidenceThemeNameFromPayload(payload);
        if (
          currentTheme.toLocaleLowerCase("pt-PT") !==
          current.name.toLocaleLowerCase("pt-PT")
        )
          continue;
        const nextPayload = payloadWithIncidenceTheme(
          payload,
          current.name,
          name,
          {
            action: "edit",
            changedAt: new Date().toISOString(),
            changedByName: ctx.operatorProfile!.name,
          }
        );
        const relationship = nextPayload.incidenceRelationship;
        if (
          relationship &&
          typeof relationship === "object" &&
          !Array.isArray(relationship) &&
          (relationship as Record<string, unknown>).label === current.name
        )
          nextPayload.incidenceRelationship = {
            ...(relationship as Record<string, unknown>),
            label: name,
          };
        await db
          .update(controlEntries)
          .set({ payload: nextPayload })
          .where(eq(controlEntries.id, entry.id));
        affectedEntries++;
      }
      await db
        .update(incidenceThemes)
        .set({
          name,
          description: input.description?.trim() || null,
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(incidenceThemes.id, current.id));
      return { success: true, affectedEntries };
    }),
  deactivateIncidenceTheme: qualityManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const current = (
        await db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.id))
          .limit(1)
      )[0];
      if (!current)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tema não encontrado.",
        });
      await db
        .update(incidenceThemes)
        .set({
          active: "false",
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(incidenceThemes.id, current.id));
      return { success: true, id: current.id };
    }),
  previewIncidenceThemeMerge: qualityManagerProcedure
    .input(
      z.object({
        sourceThemeId: z.number().int().positive(),
        targetThemeId: z.number().int().positive(),
      })
    )
    .query(async ({ input }) => {
      if (input.sourceThemeId === input.targetThemeId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Escolha dois temas diferentes.",
        });
      const db = await requireDb();
      const [sourceRows, targetRows] = await Promise.all([
        db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.sourceThemeId))
          .limit(1),
        db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.targetThemeId))
          .limit(1),
      ]);
      const source = sourceRows[0];
      const target = targetRows[0];
      if (!source || !target)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tema não encontrado.",
        });
      if (source.active !== "true" || target.active !== "true")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A fusão requer dois temas ativos.",
        });
      const entries = await db.select().from(controlEntries);
      const affected = entries.filter(
        entry =>
          incidenceThemeNameFromPayload(entryPayload(entry)).toLocaleLowerCase(
            "pt-PT"
          ) === source.name.toLocaleLowerCase("pt-PT")
      );
      return {
        source: { id: source.id, name: source.name },
        target: { id: target.id, name: target.name },
        affectedEntries: affected.length,
        byModule: Array.from(
          affected.reduce(
            (map, entry) =>
              map.set(entry.module, (map.get(entry.module) ?? 0) + 1),
            new Map<string, number>()
          ),
          ([module, total]) => ({ module, total })
        ),
        sample: affected
          .slice(0, 8)
          .map(entry => ({
            id: entry.id,
            module: entry.module,
            title: entry.title,
            completedAt: entry.completedAt,
          })),
      };
    }),
  mergeIncidenceThemes: qualityManagerProcedure
    .input(
      z.object({
        sourceThemeId: z.number().int().positive(),
        targetThemeId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.sourceThemeId === input.targetThemeId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Escolha dois temas diferentes.",
        });
      const db = await requireDb();
      const [sourceRows, targetRows] = await Promise.all([
        db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.sourceThemeId))
          .limit(1),
        db
          .select()
          .from(incidenceThemes)
          .where(eq(incidenceThemes.id, input.targetThemeId))
          .limit(1),
      ]);
      const source = sourceRows[0];
      const target = targetRows[0];
      if (!source || !target)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tema não encontrado.",
        });
      if (source.active !== "true" || target.active !== "true")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A fusão requer dois temas ativos.",
        });
      const entries = await db.select().from(controlEntries);
      const affected = entries.filter(
        entry =>
          incidenceThemeNameFromPayload(entryPayload(entry)).toLocaleLowerCase(
            "pt-PT"
          ) === source.name.toLocaleLowerCase("pt-PT")
      );
      const mergedAt = new Date();
      for (const entry of affected) {
        const payload = entryPayload(entry);
        const nextPayload = payloadWithIncidenceTheme(
          payload,
          source.name,
          target.name,
          {
            action: "merge",
            mergedAt: mergedAt.toISOString(),
            mergedByName: ctx.operatorProfile!.name,
          }
        );
        const relationship = nextPayload.incidenceRelationship;
        if (
          relationship &&
          typeof relationship === "object" &&
          !Array.isArray(relationship) &&
          (relationship as Record<string, unknown>).label === source.name
        )
          nextPayload.incidenceRelationship = {
            ...(relationship as Record<string, unknown>),
            label: target.name,
          };
        await db
          .update(controlEntries)
          .set({ payload: nextPayload })
          .where(eq(controlEntries.id, entry.id));
      }
      await db
        .update(incidenceThemes)
        .set({
          active: "false",
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(incidenceThemes.id, source.id));
      const audit = await db
        .insert(incidenceThemeMerges)
        .values({
          sourceThemeId: source.id,
          targetThemeId: target.id,
          sourceName: source.name,
          targetName: target.name,
          reason: input.reason.trim(),
          affectedEntries: affected.length,
          mergedBy: ctx.user!.openId,
          mergedByName: ctx.operatorProfile!.name,
          mergedAt,
        });
      return {
        success: true,
        auditId: Number(audit[0].insertId),
        affectedEntries: affected.length,
      };
    }),
  listIncidences: qualitySessionProcedure
    .input(
      z
        .object({
          date: dateInput.optional(),
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
          factoryId: z.number().int().optional(),
          collaboratorId: z.number().int().positive().optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      if (
        input?.startDate &&
        input.endDate &&
        asDateRange(input.startDate).start > asDateRange(input.endDate).start
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A data final não pode ser anterior à data inicial.",
        });
      const defaultRange = asDateRange(input?.date ?? new Date());
      const start = input?.startDate
        ? asDateRange(input.startDate).start
        : input?.date
          ? defaultRange.start
          : new Date(0);
      const end = input?.endDate
        ? asDateRange(input.endDate).end
        : input?.date
          ? defaultRange.end
          : new Date("9999-12-31T23:59:59.999Z");
      const [entries, factoryRows, ncRows, followUpTasks] = await Promise.all([
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(factories).orderBy(factories.name),
        db
          .select()
          .from(nonconformities)
          .orderBy(desc(nonconformities.detectedAt)),
        db.select().from(controlTasks).orderBy(desc(controlTasks.completedAt)),
      ]);
      const factoryNames = new Map(
        factoryRows.map(factory => [factory.id, factory.name])
      );
      const followUpTaskIds = new Set(
        followUpTasks
          .filter(
            task =>
              Number.isInteger(task.sourceEntryId) && task.sourceEntryId! > 0
          )
          .map(task => task.id)
      );
      const followUpReportsByTaskId = new Map(
        entries
          .map(entry => {
            const taskId = Number(entryPayload(entry).taskId);
            return Number.isInteger(taskId) && taskId > 0
              ? ([taskId, entry] as const)
              : null;
          })
          .filter(
            (item): item is readonly [number, (typeof entries)[number]] =>
              Boolean(item)
          )
      );
      const followUpReviewAlertsFor = (
        sourceEntry: (typeof entries)[number],
        payload: Record<string, unknown>
      ) => {
        const persisted = pendingFollowUpReviewAlertsFromPayload(payload);
        const persistedIds = new Set(
          persisted.map(alert => alert.followUpTaskId)
        );
        const acknowledgedAt =
          typeof payload.followUpReviewAcknowledgedAt === "string" &&
          !Number.isNaN(
            new Date(payload.followUpReviewAcknowledgedAt).getTime()
          )
            ? new Date(payload.followUpReviewAcknowledgedAt)
            : null;
        const historical = followUpTasks
          .filter(
            task =>
              task.sourceEntryId === sourceEntry.id &&
              task.status === "completed" &&
              !persistedIds.has(task.id) &&
              Boolean(task.completedAt) &&
              (!acknowledgedAt || task.completedAt! > acknowledgedAt)
          )
          .map(task => {
            const report = followUpReportsByTaskId.get(task.id);
            return {
              followUpTaskId: task.id,
              title: task.title,
              result: report?.result ?? "C",
              notes:
                report?.notes ??
                "Seguimento concluído sem observações adicionais.",
              completedAt: (
                report?.completedAt ?? task.completedAt!
              ).toISOString(),
              registeredByProfileId:
                report?.registeredByProfileId ??
                task.completedByProfileId ??
                0,
              registeredByName:
                report?.registeredByName ??
                task.completedByName ??
                "Utilizador não identificado",
              registeredByTitle:
                report?.registeredByTitle ?? task.completedByTitle ?? "",
            };
          });
        return [...persisted, ...historical].sort(
          (left, right) =>
            new Date(right.completedAt).getTime() -
            new Date(left.completedAt).getTime()
        );
      };
      return entries
        .filter(entry => {
          const payload =
            entry.payload &&
            typeof entry.payload === "object" &&
            !Array.isArray(entry.payload)
              ? (entry.payload as Record<string, unknown>)
              : {};
          const occurredAt = incidenceOccurredAtFromPayload(
            payload,
            entry.completedAt
          );
          return (
            entry.result === "NC" &&
            !payload.deletedAt &&
            !isFollowUpVerificationEntry(entry, followUpTaskIds) &&
            !isMergedFragileRecurrenceEntry(entry) &&
            ((occurredAt >= start && occurredAt < end) ||
              (entry.module === "fragile_items" &&
                hasFragileRecurrenceInRange(payload, start, end))) &&
            (!input?.factoryId || entry.factoryId === input.factoryId) &&
            (!input?.collaboratorId ||
              Number(payload.collaboratorId) === input.collaboratorId)
          );
        })
        .map(entry => {
          const linked = ncRows.find(nc => nc.sourceEntryId === entry.id);
          const payload =
            entry.payload &&
            typeof entry.payload === "object" &&
            !Array.isArray(entry.payload)
              ? (entry.payload as Record<string, unknown>)
              : {};
          const occurrenceNumber =
            typeof payload.nonconformityOccurrenceNumber === "string"
              ? payload.nonconformityOccurrenceNumber
              : null;
          const generatedNonconformity =
            Boolean(linked) || payload.generatedNonconformity === true;
          const treatmentDecision = incidenceDecisionFromPayload(
            payload,
            generatedNonconformity
          );
          const treatment = incidenceTreatmentFromPayload(payload);
          const treatmentHistory = incidenceTreatmentHistoryFromPayload(payload);
          const incidenceRelationship = incidenceRelationshipFromPayload(payload);
          const followUpReviewAlerts = followUpReviewAlertsFor(entry, payload);
          const originalOccurredOn = incidenceOccurredOnFromPayload(
            payload,
            entry.completedAt
          );
          const relevantRecurrences = fragileRecurrenceHistoryFromPayload(
            payload
          ).filter(recurrence => {
            const occurredAt = lisbonCalendarDateToUtc(recurrence.operationalDate);
            return occurredAt >= start && occurredAt < end;
          });
          const occurredOn =
            originalOccurredOn >= localDateKey(start) &&
            originalOccurredOn <= localDateKey(new Date(end.getTime() - 1))
              ? originalOccurredOn
              : relevantRecurrences.at(-1)?.operationalDate ?? originalOccurredOn;
          return {
            ...entry,
            occurredOn,
            factoryName: entry.factoryId
              ? (factoryNames.get(entry.factoryId) ??
                "Fábrica não identificada")
              : "Sem fábrica/linha",
            generatedNonconformity,
            treatmentStatus: treatmentDecision,
            treatmentProgress: treatment.status,
            treatment,
            treatmentHistory,
            incidenceRelationship,
            followUpReviewAlerts,
            nonconformityId: linked?.id ?? null,
            occurrenceNumber,
            fragileRecurrenceHistory: fragileRecurrenceHistoryFromPayload(payload),
          };
        });
    }),

  incidenceVerificationHistory: qualitySessionProcedure
    .input(z.object({ sourceEntryId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const [source, entries, followUpTasks] = await Promise.all([
        db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.sourceEntryId))
          .limit(1),
        db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
        db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.sourceEntryId, input.sourceEntryId)),
      ]);
      const sourceEntry = source[0];
      if (!sourceEntry || isDeletedControlEntry(sourceEntry))
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A verificação de origem desta incidência não foi encontrada.",
        });
      const sourcePayload = entryPayload(sourceEntry);
      const contextKey = verificationHistoryKey(sourceEntry, sourcePayload);
      const followUpTaskByReportId = new Map(
        followUpTasks
          .map(task => {
            // Um registo fundido mantém taskId da tarefa operacional e apenas
            // referencia o seguimento para rastreabilidade; não deve criar um
            // segundo cartão no histórico.
            const report = entries.find(entry => entry.payload?.taskId === task.id);
            return report ? [report.id, task.id] as const : null;
          })
          .filter((item): item is readonly [number, number] => item !== null)
      );
      const operationalHistory = entries
        .filter(entry => !isDeletedControlEntry(entry))
        .filter(
          entry =>
            verificationHistoryKey(entry, entryPayload(entry)) === contextKey
        )
        .map(entry => ({
          ...verificationHistoryItemFrom(entry),
          isSourceVerification: entry.id === sourceEntry.id,
          isFollowUpVerification: false,
          followUpTaskId: null,
        }));
      const followUpHistory = entries
        .filter(entry => !isDeletedControlEntry(entry))
        .filter(entry => followUpTaskByReportId.has(entry.id))
        .map(entry => ({
          ...verificationHistoryItemFrom(entry),
          isSourceVerification: false,
          isFollowUpVerification: true,
          followUpTaskId: followUpTaskByReportId.get(entry.id) ?? null,
        }));
      return [...operationalHistory, ...followUpHistory]
        .sort((left, right) => right.completedAt.getTime() - left.completedAt.getTime())
        .slice(0, 50);
    }),

  incidenceRecurrenceAlerts: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    const [entries, ncs, followUpTasks] = await Promise.all([
      db
        .select()
        .from(controlEntries)
        .orderBy(desc(controlEntries.completedAt)),
      db.select().from(nonconformities),
      db.select().from(controlTasks),
    ]);
    const since = new Date();
    since.setMonth(since.getMonth() - 6);
    const linkedEntryIds = new Set(
      ncs.map(nc => nc.sourceEntryId).filter((id): id is number => Boolean(id))
    );
    const followUpTaskIds = new Set(
      followUpTasks
        .filter(
          task =>
            Number.isInteger(task.sourceEntryId) && task.sourceEntryId! > 0
        )
        .map(task => task.id)
    );
    const grouped = new Map<
      number,
      {
        collaboratorId: number;
        collaboratorName: string;
        incidences: typeof entries;
      }
    >();
    entries
      .filter(entry => !isFollowUpVerificationEntry(entry, followUpTaskIds))
      .flatMap(recurrenceOccurrencesFromEntry)
      .filter(entry => {
        const payload =
          entry.payload &&
          typeof entry.payload === "object" &&
          !Array.isArray(entry.payload)
            ? (entry.payload as Record<string, unknown>)
            : {};
        const collaboratorId = Number(payload.collaboratorId);
        const collaboratorName =
          typeof payload.collaboratorName === "string"
            ? payload.collaboratorName.trim()
            : "";
        return (
          entry.result === "NC" &&
          entry.completedAt >= since &&
          collaboratorId > 0 &&
          Boolean(collaboratorName) &&
          !linkedEntryIds.has(entry.id) &&
          payload.generatedNonconformity !== true &&
          !hasCompletedIncidenceTreatment(payload)
        );
      })
      .forEach(entry => {
        const payload = entry.payload as Record<string, unknown>;
        const collaboratorId = Number(payload.collaboratorId);
        const collaboratorName = String(payload.collaboratorName).trim();
        const current = grouped.get(collaboratorId) ?? {
          collaboratorId,
          collaboratorName,
          incidences: [] as typeof entries,
        };
        current.incidences.push(entry);
        grouped.set(collaboratorId, current);
      });
    return Array.from(grouped.values())
      .filter(item => item.incidences.length >= 3)
      .map(item => ({
        collaboratorId: item.collaboratorId,
        collaboratorName: item.collaboratorName,
        total: item.incidences.length,
        incidenceCount: item.incidences.filter(
          entry => entryPayload(entry).recurrenceOccurrence !== true
        ).length,
        requiresNcAssessment: true,
        mostRecentAt: item.incidences.reduce(
          (latest, entry) =>
            entry.completedAt > latest ? entry.completedAt : latest,
          item.incidences[0].completedAt
        ),
      }))
      .sort(
        (left, right) =>
          right.total - left.total ||
          right.mostRecentAt.getTime() - left.mostRecentAt.getTime()
      );
  }),

  similarIncidenceAlerts: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    const [entries, ncs, factoryRows, followUpTasks] = await Promise.all([
      db
        .select()
        .from(controlEntries)
        .orderBy(desc(controlEntries.completedAt)),
      db.select().from(nonconformities),
      db.select().from(factories),
      db.select().from(controlTasks),
    ]);
    const since = new Date();
    since.setMonth(since.getMonth() - 6);
    const linkedEntryIds = new Set(
      ncs.map(nc => nc.sourceEntryId).filter((id): id is number => Boolean(id))
    );
    const followUpTaskIds = new Set(
      followUpTasks
        .filter(
          task =>
            Number.isInteger(task.sourceEntryId) && task.sourceEntryId! > 0
        )
        .map(task => task.id)
    );
    const factoryNames = new Map(
      factoryRows.map(factory => [factory.id, factory.name])
    );
    const grouped = new Map<
      string,
      {
        title: string;
        module: (typeof qualityModuleValues)[number];
        factoryId: number | null;
        lotNumber: string | null;
        collaboratorId: number | null;
        collaboratorName: string | null;
        pointKey: string | null;
        relationshipGroupId: string | null;
        factoryIds: number[];
        entries: typeof entries;
      }
    >();
    entries
      .filter(entry => !isFollowUpVerificationEntry(entry, followUpTaskIds))
      .flatMap(recurrenceOccurrencesFromEntry)
      .forEach(entry => {
      const payload =
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? (entry.payload as Record<string, unknown>)
          : {};
      if (
        entry.result !== "NC" ||
        entry.completedAt < since ||
        linkedEntryIds.has(entry.id) ||
        payload.generatedNonconformity === true ||
        hasCompletedIncidenceTreatment(payload) ||
        payload.deletedAt
      )
        return;
      const relationship = incidenceRelationshipFromPayload(payload);
      // Uma incidência declarada isolada pela Responsável deixa de pertencer ao
      // agrupamento automático do mesmo ponto.
      if (relationship?.kind === "isolated") return;
      const normalizedTitle = (entry.title ?? "")
        .trim()
        .toLocaleLowerCase("pt-PT")
        .replace(/\s+/g, " ");
      const collaboratorId =
        entry.module === "bphf" ? Number(payload.collaboratorId) : 0;
      const collaboratorName =
        entry.module === "bphf" && typeof payload.collaboratorName === "string"
          ? payload.collaboratorName.trim()
          : "";
      const lotNumber =
        entry.module === "shelf_life"
          ? typeof (payload.lot ?? payload.lotNumber ?? payload.productionLot) === "string"
            ? String(payload.lot ?? payload.lotNumber ?? payload.productionLot).trim()
            : null
          : null;
      const hasBphfCollaborator =
        collaboratorId > 0 && Boolean(collaboratorName);
      const key =
        relationship?.kind === "related" && relationship.groupId
          ? `relationship:${relationship.groupId}`
          : hasBphfCollaborator
            ? `${entry.module}|collaborator:${collaboratorId}`
            : controlledPointKey(entry, payload);
      if (!key) return;
      const group = grouped.get(key) ?? {
        title: hasBphfCollaborator
          ? relationship?.label ?? `Colaborador: ${collaboratorName}`
          : relationship?.label ?? entry.title,
        module: entry.module,
        factoryId: hasBphfCollaborator ? null : entry.factoryId,
        lotNumber,
        collaboratorId: hasBphfCollaborator ? collaboratorId : null,
        collaboratorName: hasBphfCollaborator ? collaboratorName : null,
        pointKey:
          relationship?.kind === "related" && relationship.groupId
            ? null
            : hasBphfCollaborator
              ? null
              : key,
        relationshipGroupId:
          relationship?.kind === "related" ? relationship.groupId ?? null : null,
        factoryIds: entry.factoryId ? [entry.factoryId] : [],
        entries: [] as typeof entries,
      };
      if (entry.factoryId && !group.factoryIds.includes(entry.factoryId))
        group.factoryIds.push(entry.factoryId);
      group.entries.push(entry);
      grouped.set(key, group);
    });
    return Array.from(grouped.values())
      .filter(group => group.entries.length >= 3)
      .map(group => ({
        title: group.title,
        module: group.module,
        factoryId: group.factoryId,
        factoryName: group.collaboratorId
          ? group.factoryIds.length === 1
            ? (factoryNames.get(group.factoryIds[0]) ??
              "Fábrica não identificada")
            : "Várias fábricas / linhas"
          : group.factoryId
            ? (factoryNames.get(group.factoryId) ?? "Fábrica não identificada")
            : "Sem fábrica/linha",
        collaboratorId: group.collaboratorId,
        collaboratorName: group.collaboratorName,
        lotNumber: group.lotNumber,
        pointKey: group.pointKey,
        relationshipGroupId: group.relationshipGroupId,
        total: group.entries.length,
        incidenceCount: group.entries.filter(
          entry => entryPayload(entry).recurrenceOccurrence !== true
        ).length,
        mostRecentAt: group.entries.reduce(
          (latest, entry) =>
            entry.completedAt > latest ? entry.completedAt : latest,
          group.entries[0].completedAt
        ),
      }))
      .sort(
        (left, right) =>
          right.total - left.total ||
          right.mostRecentAt.getTime() - left.mostRecentAt.getTime()
      );
  }),

  applyIncidenceGroupTreatment: qualityManagerProcedure
    .input(
      z.object({
        incidenceIds: z.array(z.number().int().positive()).min(1).max(50),
        assignments: z.array(incidenceGroupAssignmentSchema).max(50),
        decision: incidenceGroupDecisionSchema.default("none"),
        occurrenceNumber: z.string().trim().max(80).optional(),
        treatment: incidenceTreatmentSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const incidenceIds = Array.from(new Set(input.incidenceIds));
      const assignmentById = new Map(
        input.assignments
          .filter(assignment => incidenceIds.includes(assignment.incidenceId))
          .map(assignment => [
            assignment.incidenceId,
            assignment.relationshipLabel?.trim() || null,
          ])
      );
      const entries = await db
        .select()
        .from(controlEntries)
        .where(inArray(controlEntries.id, incidenceIds));
      const selectedEntries = entries.filter(
        entry => incidenceIds.includes(entry.id) && entry.result === "NC"
      );
      if (selectedEntries.length !== incidenceIds.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "O grupo contém uma incidência inválida ou que já não está disponível para tratamento.",
        });
      if (input.decision === "nc_generated" && input.treatment !== undefined)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Quando o grupo é encaminhado para NC, o tratamento passa a ser gerido no sistema externo.",
        });
      const correction = input.treatment?.correction?.trim() || "";
      const responsible = input.treatment?.responsible?.trim() || "";
      if (
        input.treatment?.status === "completed" &&
        (!correction || !responsible || !input.treatment.completedAt)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Para concluir o tratamento global, indique a correção, o responsável e a data de conclusão.",
        });
      const classifiedAt = new Date().toISOString();
      const relationshipGroups = new Map<string, string>();
      Array.from(
        new Set(Array.from(assignmentById.values()).filter(Boolean))
      ).forEach(
        label => {
          const normalized = label!
            .toLocaleLowerCase("pt-PT")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/(^-|-$)/g, "")
            .slice(0, 48);
          relationshipGroups.set(
            label!,
            `rel-${Date.now()}-${normalized || relationshipGroups.size + 1}`
          );
        }
      );
      for (const entry of selectedEntries) {
        const payload =
          entry.payload &&
          typeof entry.payload === "object" &&
          !Array.isArray(entry.payload)
            ? ({ ...entry.payload } as Record<string, unknown>)
            : {};
        const relationshipLabel = assignmentById.get(entry.id) ?? null;
        if (relationshipLabel) payload.incidenceTheme = relationshipLabel;
        payload.incidenceRelationship = relationshipLabel
          ? {
              kind: "related",
              groupId: relationshipGroups.get(relationshipLabel),
              label: relationshipLabel,
              classifiedAt,
              classifiedByProfileId: ctx.operatorProfile!.id,
              classifiedByName: ctx.operatorProfile!.name,
            }
          : {
              kind: "isolated",
              classifiedAt,
              classifiedByProfileId: ctx.operatorProfile!.id,
              classifiedByName: ctx.operatorProfile!.name,
            };
        if (input.decision === "nc_generated") {
          payload.generatedNonconformity = true;
          payload.treatmentDecision = "nc_generated";
          if (input.occurrenceNumber !== undefined)
            payload.nonconformityOccurrenceNumber =
              input.occurrenceNumber.trim() || null;
          await db
            .update(controlTasks)
            .set({ status: "cancelled" })
            .where(
              and(
                eq(controlTasks.sourceEntryId, entry.id),
                eq(controlTasks.status, "pending")
              )
            );
        } else if (input.decision === "no_nc") {
          payload.generatedNonconformity = false;
          payload.treatmentDecision = "no_nc";
        }
        if (input.treatment !== undefined) {
          if (payload.generatedNonconformity === true)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Não é possível aplicar tratamento interno a uma incidência já encaminhada para NC.",
            });
          const nextTreatment = {
            status: input.treatment.status,
            correction,
            responsible,
            dueDate: input.treatment.dueDate ?? "",
            completedAt:
              input.treatment.status === "completed"
                ? input.treatment.completedAt
                : "",
            notes: input.treatment.notes?.trim() || "",
            evidencePhotos: input.treatment.evidencePhotos ?? [],
            updatedAt: classifiedAt,
            updatedByProfileId: ctx.operatorProfile!.id,
            updatedByName: ctx.operatorProfile!.name,
          };
          const treatmentHistory = incidenceTreatmentHistoryFromPayload(payload);
          payload.incidenceTreatment = nextTreatment;
          payload.incidenceTreatmentHistory = [
            ...treatmentHistory,
            {
              ...nextTreatment,
              revision:
                treatmentHistory.reduce(
                  (highest, item) => Math.max(highest, item.revision),
                  0
                ) + 1,
              recordedAt: classifiedAt,
              recordedByProfileId: ctx.operatorProfile!.id,
              recordedByName: ctx.operatorProfile!.name,
              recordedByTitle: ctx.operatorProfile!.title,
            },
          ];
        }
        const groupHistory = Array.isArray(payload.incidenceGroupHistory)
          ? payload.incidenceGroupHistory
          : [];
        payload.incidenceGroupHistory = [
          ...groupHistory,
          {
            action: "group_treatment_and_relationship_classification",
            at: classifiedAt,
            decision: input.decision,
            relationshipLabel,
            relationshipGroupId: relationshipLabel
              ? relationshipGroups.get(relationshipLabel)
              : null,
            treatmentApplied: input.treatment !== undefined,
            byProfileId: ctx.operatorProfile!.id,
            byName: ctx.operatorProfile!.name,
            byTitle: ctx.operatorProfile!.title,
          },
        ];
        await db
          .update(controlEntries)
          .set({ payload })
          .where(eq(controlEntries.id, entry.id));
      }
      const relationSummary = Array.from(relationshipGroups.keys())
        .map(label => {
          const total = Array.from(assignmentById.values()).filter(
            assignment => assignment === label
          ).length;
          return `«${label}» (${total} incidência${total === 1 ? "" : "s"})`;
        })
        .join("; ");
      await db.insert(incidenceAiGuidance).values({
        topic: "Classificação de relações entre incidências",
        guidance: `Classificação validada pela Responsável de Qualidade em ${classifiedAt}: ${relationSummary || "incidências analisadas como isoladas"}. Decisão global: ${input.decision === "nc_generated" ? "encaminhar para NC externa" : input.decision === "no_nc" ? "não gerar NC" : "sem alteração de decisão"}. Use esta classificação como contexto em análises futuras; não a extrapole para pontos diferentes sem confirmação.`,
        createdByProfileId: ctx.operatorProfile!.id,
        createdByName: ctx.operatorProfile!.name,
      });
      return {
        success: true,
        updatedCount: selectedEntries.length,
        relationshipGroups: Array.from(relationshipGroups.entries()).map(
          ([label, groupId]) => ({ label, groupId })
        ),
      };
    }),

  updateIncidence: qualityOperatorProcedure
    .input(
      z.object({
        id: z.number().int(),
        title: z.string().min(2).max(180).optional(),
        area: z.string().min(2).max(120).optional(),
        notes: z.string().max(3000).optional(),
        generatedNonconformity: z.boolean().optional(),
        occurrenceNumber: z.string().max(80).optional(),
        treatment: incidenceTreatmentSchema.optional(),
        fragileTreatmentReview: fragileTreatmentReviewSchema.optional(),
        evidencePhotos: z
          .array(
            z.object({
              key: z.string().min(1),
              url: z.string().startsWith("/manus-storage/"),
              fileName: z.string().min(1).max(255),
              mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
            })
          )
          .max(8)
          .optional(),
        occurredOn: incidenceIsoDateSchema.optional(),
        collaboratorId: z.number().int().positive().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const entry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.id))
          .limit(1)
      )[0];
      if (!entry || entry.result !== "NC")
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Incidência diária não encontrada.",
        });
      const isManager = ctx.operatorProfile!.role === "manager";
      const isAuthor =
        entry.registeredByProfileId === ctx.operatorProfile!.id ||
        (!entry.registeredByProfileId &&
          entry.registeredByName === ctx.operatorProfile!.name);
      if (!isManager && !isAuthor)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Apenas o técnico que registou a incidência ou a Responsável de Qualidade a pode editar.",
        });
      if (
        !isManager &&
        (input.generatedNonconformity !== undefined ||
          input.occurrenceNumber !== undefined ||
          input.fragileTreatmentReview !== undefined)
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "A decisão e o número de NC são geridos pela Responsável de Qualidade.",
        });
      const payload =
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? ({ ...entry.payload } as Record<string, unknown>)
          : {};
      const [followUpTasks, nonconformityRows] = await Promise.all([
        db
          .select()
          .from(controlTasks)
          .where(eq(controlTasks.sourceEntryId, entry.id)),
        db
          .select()
          .from(nonconformities)
          .where(eq(nonconformities.sourceEntryId, entry.id)),
      ]);
      const managedExternally =
        input.generatedNonconformity === true ||
        payload.generatedNonconformity === true ||
        nonconformityRows.some(nc => nc.sourceEntryId === entry.id);
      if (managedExternally && input.treatment !== undefined)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "O tratamento desta incidência é gerido no sistema externo de Não Conformidades.",
        });
      if (managedExternally && input.fragileTreatmentReview !== undefined)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "A decisão de acompanhamento desta incidência é gerida no sistema externo de Não Conformidades.",
        });
      const acknowledgedAt =
        typeof payload.followUpReviewAcknowledgedAt === "string" &&
        !Number.isNaN(new Date(payload.followUpReviewAcknowledgedAt).getTime())
          ? new Date(payload.followUpReviewAcknowledgedAt)
          : null;
      const hasCompletedFollowUpRequiringReview = followUpTasks.some(
        task =>
          task.status === "completed" &&
          Boolean(task.completedAt) &&
          (!acknowledgedAt || task.completedAt! > acknowledgedAt)
      );
      if (input.collaboratorId !== undefined) {
        if (input.collaboratorId === null) {
          delete payload.collaboratorId;
          delete payload.collaboratorName;
        } else {
          const collaborator = (
            await db
              .select()
              .from(bphfInspectionEmployees)
              .where(eq(bphfInspectionEmployees.id, input.collaboratorId))
              .limit(1)
          )[0];
          if (!collaborator)
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "O colaborador selecionado já não existe no catálogo BPHF.",
            });
          payload.collaboratorId = collaborator.id;
          payload.collaboratorName = collaborator.name;
        }
      }
      if (input.generatedNonconformity !== undefined) {
        payload.generatedNonconformity = input.generatedNonconformity;
        payload.treatmentDecision = input.generatedNonconformity
          ? "nc_generated"
          : "no_nc";
        if (input.generatedNonconformity)
          await db
            .update(controlTasks)
            .set({ status: "cancelled" })
            .where(
              and(
                eq(controlTasks.sourceEntryId, entry.id),
                eq(controlTasks.status, "pending")
              )
            );
      }
      if (input.occurrenceNumber !== undefined)
        payload.nonconformityOccurrenceNumber =
          input.occurrenceNumber.trim() || null;
      if (input.fragileTreatmentReview !== undefined) {
        if (entry.module !== "fragile_items")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A revisão de periodicidade e risco só está disponível para incidências de Quebráveis.",
          });
        const fragileItemId = Number(payload.fragileItemId);
        if (!Number.isInteger(fragileItemId) || fragileItemId <= 0)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "O ponto de Quebráveis associado à incidência não foi identificado.",
          });
        const fragileItem = (
          await db
            .select()
            .from(fragileItems)
            .where(eq(fragileItems.id, fragileItemId))
            .limit(1)
        )[0];
        if (!fragileItem)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "O ponto de Quebráveis associado já não existe.",
          });
        const review = input.fragileTreatmentReview;
        payload.fragileTreatmentReview = {
          itemId: fragileItem.id,
          previousPeriodicity: fragileItem.periodicity,
          previousRiskLevel: fragileItem.riskLevel,
          periodicity: review.periodicity,
          riskLevel: review.riskLevel,
          rationale: review.rationale?.trim() || "",
          reviewedAt: new Date().toISOString(),
          reviewedByProfileId: ctx.operatorProfile!.id,
          reviewedByName: ctx.operatorProfile!.name,
        };
        await db
          .update(fragileItems)
          .set({
            periodicity: review.periodicity,
            riskLevel: review.riskLevel,
            updatedBy: ctx.user!.openId,
            updatedByProfileId: ctx.operatorProfile!.id,
            updatedByName: ctx.operatorProfile!.name,
          })
          .where(eq(fragileItems.id, fragileItem.id));
      }
      if (input.treatment !== undefined) {
        if (
          !isManager &&
          (pendingFollowUpReviewAlertsFromPayload(payload).length ||
            hasCompletedFollowUpRequiringReview)
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "A revisão do tratamento após um seguimento concluído é da responsabilidade da Responsável de Qualidade.",
          });
        const correction = input.treatment.correction?.trim() || "";
        const responsible = input.treatment.responsible?.trim() || "";
        if (
          input.treatment.status === "completed" &&
          (!correction || !responsible || !input.treatment.completedAt)
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Para concluir o tratamento, indique a correção, o responsável e a data de conclusão.",
          });
        }
        const recordedAt = new Date().toISOString();
        const nextTreatment = {
          status: input.treatment.status,
          correction,
          responsible,
          dueDate: input.treatment.dueDate ?? "",
          completedAt:
            input.treatment.status === "completed"
              ? input.treatment.completedAt
              : "",
          notes: input.treatment.notes?.trim() || "",
          evidencePhotos:
            input.treatment.evidencePhotos ??
            incidenceTreatmentFromPayload(payload).evidencePhotos ??
            [],
          updatedAt: recordedAt,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        };
        payload.incidenceTreatment = nextTreatment;
        const treatmentHistory = incidenceTreatmentHistoryFromPayload(payload);
        const nextRevision =
          treatmentHistory.reduce(
            (highestRevision, item) => Math.max(highestRevision, item.revision),
            0
          ) + 1;
        payload.incidenceTreatmentHistory = [
          ...treatmentHistory,
          {
            ...nextTreatment,
            revision: nextRevision,
            recordedAt,
            recordedByProfileId: ctx.operatorProfile!.id,
            recordedByName: ctx.operatorProfile!.name,
            recordedByTitle: ctx.operatorProfile!.title,
          },
        ];
        if (
          pendingFollowUpReviewAlertsFromPayload(payload).length ||
          hasCompletedFollowUpRequiringReview
        ) {
          payload.followUpReviewAcknowledgedAt = new Date().toISOString();
          payload.followUpReviewAcknowledgedByProfileId =
            ctx.operatorProfile!.id;
          payload.followUpReviewAcknowledgedByName =
            ctx.operatorProfile!.name;
        }
      }
      if (input.evidencePhotos !== undefined)
        payload.evidencePhotos = input.evidencePhotos;
      if (input.occurredOn !== undefined) payload.occurredOn = input.occurredOn;
      const history = Array.isArray(payload.editHistory)
        ? payload.editHistory
        : [];
      payload.editHistory = [
        ...history,
        {
          action: "updated_incidence",
          at: new Date().toISOString(),
          byProfileId: ctx.operatorProfile!.id,
          byName: ctx.operatorProfile!.name,
          byTitle: ctx.operatorProfile!.title,
        },
      ];
      await db
        .update(controlEntries)
        .set({
          title: input.title ?? entry.title,
          area: input.area ?? entry.area,
          notes:
            input.notes === undefined
              ? entry.notes
              : input.notes.trim() || null,
          payload,
        })
        .where(eq(controlEntries.id, input.id));
      return { success: true };
    }),

  deleteIncidence: qualityManagerProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const entry = (
        await db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.id, input.id))
          .limit(1)
      )[0];
      if (!entry || entry.result !== "NC")
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Incidência diária não encontrada.",
        });
      const payload =
        entry.payload &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload)
          ? ({ ...entry.payload } as Record<string, unknown>)
          : {};
      payload.deletedAt = new Date().toISOString();
      payload.deletedByProfileId = ctx.operatorProfile!.id;
      payload.deletedByName = ctx.operatorProfile!.name;
      await db
        .update(controlEntries)
        .set({ payload })
        .where(eq(controlEntries.id, input.id));
      return { success: true };
    }),

  createNonconformity: qualityOperatorProcedure
    .input(
      z.object({
        sourceEntryId: z.number().int().optional(),
        module: qualityModuleSchema,
        title: z.string().min(2).max(180),
        description: z.string().min(2).max(5000),
        area: z.string().min(2).max(120),
        factoryId: z.number().int().optional(),
        severity: z
          .enum(["critical", "high", "medium", "low"])
          .default("medium"),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      if (input.sourceEntryId) {
        const source = (
          await db
            .select()
            .from(controlEntries)
            .where(eq(controlEntries.id, input.sourceEntryId))
            .limit(1)
        )[0];
        if (!source || source.result !== "NC")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Selecione uma incidência diária NC válida para associar à Não Conformidade.",
          });
        const existing = (
          await db
            .select()
            .from(nonconformities)
            .where(eq(nonconformities.sourceEntryId, source.id))
            .limit(1)
        )[0];
        if (existing)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Esta incidência já está associada a uma Não Conformidade.",
          });
      }
      await db
        .insert(nonconformities)
        .values({
          ...input,
          sourceEntryId: input.sourceEntryId ?? null,
          factoryId: input.factoryId ?? null,
          status: "open",
          detectedAt: new Date(),
          reportedByProfileId: ctx.operatorProfile!.id,
          reportedByName: ctx.operatorProfile!.name,
          reportedByTitle: ctx.operatorProfile!.title,
          createdBy: ctx.user!.openId,
        });
      return { success: true };
    }),

  listNcs: qualitySessionProcedure
    .input(
      z
        .object({
          factoryId: z.number().int().optional(),
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      if (
        input?.startDate &&
        input.endDate &&
        asDateRange(input.startDate).start > asDateRange(input.endDate).start
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A data final não pode ser anterior à data inicial.",
        });
      const start = input?.startDate
        ? asDateRange(input.startDate).start
        : null;
      const end = input?.endDate ? asDateRange(input.endDate).end : null;
      const ncs = await db
        .select()
        .from(nonconformities)
        .orderBy(desc(nonconformities.detectedAt));
      return scopeToFactory(ncs, input?.factoryId).filter(
        nc =>
          (!start || nc.detectedAt >= start) && (!end || nc.detectedAt < end)
      );
    }),

  dailyIncidences: qualitySessionProcedure
    .input(
      z
        .object({
          date: dateInput.optional(),
          factoryId: z.number().int().optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const referenceDate = input?.date ?? new Date();
      const { start, end } = asDateRange(referenceDate);
      const [entries, factoryRows, ncRows] = await Promise.all([
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(factories).orderBy(factories.name),
        db
          .select()
          .from(nonconformities)
          .orderBy(desc(nonconformities.detectedAt)),
      ]);
      const factoryNames = new Map(
        factoryRows.map(factory => [factory.id, factory.name])
      );
      const incidences = scopeToFactory(entries, input?.factoryId)
        .filter(entry => {
          const payload = entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload) ? (entry.payload as Record<string, unknown>) : {};
          const occurredAt = incidenceOccurredAtFromPayload(payload, entry.completedAt);
          return (
            entry.result === "NC" &&
            !isMergedFragileRecurrenceEntry(entry) &&
            ((occurredAt >= start && occurredAt < end) ||
              (entry.module === "fragile_items" &&
                hasFragileRecurrenceInRange(payload, start, end)))
          );
        })
        .map(entry => {
          const linked = ncRows.find(nc => nc.sourceEntryId === entry.id);
          const payload =
            entry.payload &&
            typeof entry.payload === "object" &&
            !Array.isArray(entry.payload)
              ? (entry.payload as Record<string, unknown>)
              : {};
          const generatedNonconformity =
            Boolean(linked) || payload.generatedNonconformity === true;
          const treatmentDecision = incidenceDecisionFromPayload(
            payload,
            generatedNonconformity
          );
          const treatment = incidenceTreatmentFromPayload(payload);
          const treatmentHistory = incidenceTreatmentHistoryFromPayload(payload);
          const incidenceRelationship = incidenceRelationshipFromPayload(payload);
          const followUpReviewAlerts =
            pendingFollowUpReviewAlertsFromPayload(payload);
          const originalOccurredOn = incidenceOccurredOnFromPayload(payload, entry.completedAt);
          const relevantRecurrences = fragileRecurrenceHistoryFromPayload(payload)
            .filter(recurrence => {
              const occurredAt = lisbonCalendarDateToUtc(recurrence.operationalDate);
              return occurredAt >= start && occurredAt < end;
            });
          const occurredOn =
            originalOccurredOn >= localDateKey(start) &&
            originalOccurredOn <= localDateKey(new Date(end.getTime() - 1))
              ? originalOccurredOn
              : relevantRecurrences.at(-1)?.operationalDate ?? originalOccurredOn;
          return {
            ...entry,
            detectedAt:
              relevantRecurrences.at(-1)?.completedAt
                ? new Date(relevantRecurrences.at(-1)!.completedAt)
                : incidenceOccurredAtFromPayload(payload, entry.completedAt),
            occurredOn,
            factoryName: entry.factoryId
              ? (factoryNames.get(entry.factoryId) ??
                "Fábrica não identificada")
              : "Sem fábrica/linha",
            generatedNonconformity,
            treatmentStatus: treatmentDecision,
            treatmentProgress: treatment.status,
            treatment,
            treatmentHistory,
            incidenceRelationship,
            fragileRecurrenceHistory: fragileRecurrenceHistoryFromPayload(payload),
            followUpReviewAlerts,
            nonconformityId: linked?.id ?? null,
          };
        });
      const grouped = new Map<string, number>();
      incidences.forEach(incidence =>
        grouped.set(
          incidence.factoryName,
          (grouped.get(incidence.factoryName) ?? 0) + 1
        )
      );
      return {
        date: start,
        total: incidences.length,
        byFactory: Array.from(grouped, ([factoryName, total]) => ({
          factoryName,
          total,
        })).sort((left, right) => right.total - left.total),
        incidences,
      };
    }),

  dailyIncidenceSummary: qualitySessionProcedure
    .input(
      z.object({
        date: dateInput,
        factoryId: z.number().int().optional(),
      })
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const { start, end } = asDateRange(input.date);
      const scopeId = input.factoryId ?? 0;
      const [entryRows, ncRows, factoryRows, savedNotes] = await Promise.all([
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db
          .select()
          .from(nonconformities)
          .orderBy(desc(nonconformities.detectedAt)),
        db.select().from(factories).orderBy(factories.name),
        db
          .select()
          .from(dailyIncidenceSummaries)
          .where(
            and(
              eq(dailyIncidenceSummaries.referenceDate, start),
              eq(dailyIncidenceSummaries.factoryId, scopeId)
            )
          )
          .limit(1),
      ]);
      const factoryNames = new Map(
        factoryRows.map(factory => [factory.id, factory.name])
      );
      const scopedEntries = entryRows
        .filter(
          entry => !input.factoryId || entry.factoryId === input.factoryId
        )
        .filter(entry => {
          const payload = entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload) ? (entry.payload as Record<string, unknown>) : {};
          const occurredAt = incidenceOccurredAtFromPayload(payload, entry.completedAt);
          return (
            entry.result === "NC" &&
            !isMergedFragileRecurrenceEntry(entry) &&
            ((occurredAt >= start && occurredAt < end) ||
              (entry.module === "fragile_items" &&
                hasFragileRecurrenceInRange(payload, start, end)))
          );
        });
      const scopedNcs = ncRows
        .filter(nc => !input.factoryId || nc.factoryId === input.factoryId)
        .filter(nc => nc.detectedAt >= start && nc.detectedAt < end);
      const incidences = scopedEntries.map(entry => {
        const linked =
          scopedNcs.find(nc => nc.sourceEntryId === entry.id) ??
          scopedNcs.find(
            nc =>
              !nc.sourceEntryId &&
              nc.module === entry.module &&
              nc.factoryId === entry.factoryId &&
              nc.area === entry.area
          );
        const payload =
          entry.payload &&
          typeof entry.payload === "object" &&
          !Array.isArray(entry.payload)
            ? (entry.payload as Record<string, unknown>)
            : {};
        const generatedNonconformity =
          Boolean(linked) || payload.generatedNonconformity === true;
        const treatmentDecision = incidenceDecisionFromPayload(
          payload,
          generatedNonconformity
        );
        const treatment = incidenceTreatmentFromPayload(payload);
        const originalOccurredOn = incidenceOccurredOnFromPayload(payload, entry.completedAt);
        const relevantRecurrences = fragileRecurrenceHistoryFromPayload(payload)
          .filter(recurrence => {
            const occurredAt = lisbonCalendarDateToUtc(recurrence.operationalDate);
            return occurredAt >= start && occurredAt < end;
          });
        const occurredOn =
          originalOccurredOn >= localDateKey(start) &&
          originalOccurredOn <= localDateKey(new Date(end.getTime() - 1))
            ? originalOccurredOn
            : relevantRecurrences.at(-1)?.operationalDate ?? originalOccurredOn;
        return {
          id: entry.id,
          title: entry.title,
          module: entry.module,
          area: entry.area,
          factoryId: entry.factoryId,
          factoryName: entry.factoryId
            ? (factoryNames.get(entry.factoryId) ?? "Fábrica não identificada")
            : "Sem fábrica/linha",
          completedAt: entry.completedAt,
          occurredOn,
          notes: entry.notes,
          registeredByName: entry.registeredByName,
          registeredByTitle: entry.registeredByTitle,
          generatedNonconformity,
          treatmentStatus: treatmentDecision,
          treatmentProgress: treatment.status,
          treatmentDecision,
          treatment,
          fragileRecurrenceHistory: fragileRecurrenceHistoryFromPayload(payload),
          nonconformityId: linked?.id ?? null,
          nonconformitySeverity: linked?.severity ?? null,
          nonconformityStatus: linked?.status ?? null,
        };
      });
      const pendingTreatment = incidences.filter(
        item => !item.generatedNonconformity && item.treatmentProgress === "pending"
      ).length;
      return {
        date: start,
        total: incidences.length,
        withNonconformity: incidences.filter(
          item => item.generatedNonconformity
        ).length,
        withoutNonconformity: incidences.filter(
          item => item.treatmentDecision === "no_nc"
        ).length,
        pendingTreatment,
        note: savedNotes[0]?.note ?? "",
        noteUpdatedByName: savedNotes[0]?.updatedByName ?? null,
        noteUpdatedAt: savedNotes[0]?.updatedAt ?? null,
        incidences,
      };
    }),

  saveDailyIncidenceNote: qualityOperatorProcedure
    .input(
      z.object({
        date: dateInput,
        factoryId: z.number().int().optional(),
        note: z.string().max(4000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const factoryId = input.factoryId ?? 0;
      await db
        .insert(dailyIncidenceSummaries)
        .values({
          referenceDate: asDateRange(input.date).start,
          factoryId,
          note: input.note.trim(),
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
          updatedByTitle: ctx.operatorProfile!.title,
          createdBy: ctx.user!.openId,
        })
        .onDuplicateKeyUpdate({
          set: {
            note: input.note.trim(),
            updatedByProfileId: ctx.operatorProfile!.id,
            updatedByName: ctx.operatorProfile!.name,
            updatedByTitle: ctx.operatorProfile!.title,
          },
        });
      return { success: true };
    }),

  updateNc: qualitySessionProcedure
    .input(
      z.object({
        id: z.number().int(),
        status: z.enum([
          "open",
          "in_progress",
          "awaiting_validation",
          "closed",
        ]),
        assignedTo: z.string().max(120).optional(),
        dueAt: dateInput.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (
        input.status === "closed" &&
        ctx.operatorProfile?.role !== "manager"
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Apenas a Responsável de Qualidade pode fechar não conformidades.",
        });
      }
      const db = await requireDb();
      const validatorName =
        ctx.user.name?.trim() || ctx.user.email?.trim() || ctx.user.openId;
      await db
        .update(nonconformities)
        .set({
          status: input.status,
          assignedTo: input.assignedTo,
          dueAt: input.dueAt,
          validatedBy: input.status === "closed" ? validatorName : null,
          validatedByOpenId: input.status === "closed" ? ctx.user.openId : null,
          closedAt: input.status === "closed" ? new Date() : null,
        })
        .where(eq(nonconformities.id, input.id));
      return { success: true };
    }),

  addCorrectiveAction: qualitySessionProcedure
    .input(
      z.object({
        nonconformityId: z.number().int(),
        actionType: z.enum(["correction", "corrective"]),
        description: z.string().min(3).max(3000),
        responsible: z.string().min(2).max(120),
        dueAt: dateInput.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const parentNc = (
        await db
          .select()
          .from(nonconformities)
          .where(eq(nonconformities.id, input.nonconformityId))
          .limit(1)
      )[0];
      if (!parentNc)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Não conformidade não encontrada.",
        });
      await db
        .insert(correctiveActions)
        .values({
          ...input,
          factoryId: parentNc.factoryId,
          createdBy: ctx.user.openId,
          status: "pending",
        });
      await db
        .update(nonconformities)
        .set({ status: "in_progress" })
        .where(eq(nonconformities.id, input.nonconformityId));
      return { success: true };
    }),

  listActions: qualitySessionProcedure
    .input(z.object({ nonconformityId: z.number().int() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      return db
        .select()
        .from(correctiveActions)
        .where(eq(correctiveActions.nonconformityId, input.nonconformityId))
        .orderBy(desc(correctiveActions.createdAt));
    }),

  completeAction: qualitySessionProcedure
    .input(
      z.object({ id: z.number().int(), notes: z.string().max(3000).optional() })
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db
        .update(correctiveActions)
        .set({
          status: "completed",
          completedAt: new Date(),
          completionNotes: input.notes ?? null,
        })
        .where(eq(correctiveActions.id, input.id));
      return { success: true };
    }),

  uploadEvidence: qualitySessionProcedure
    .input(
      z.object({
        nonconformityId: z.number().int().optional(),
        correctiveActionId: z.number().int().optional(),
        fileName: z.string().min(1).max(255),
        mimeType: z.string().min(3).max(120),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Anexo inválido.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const key = `quality-evidence/${ctx.user.id}/${Date.now()}-${safeName}`;
      const { key: fileKey, url } = await storagePut(
        key,
        Buffer.from(base64, "base64"),
        input.mimeType
      );
      await db.insert(evidences).values({
        nonconformityId: input.nonconformityId ?? null,
        correctiveActionId: input.correctiveActionId ?? null,
        fileName: input.fileName,
        mimeType: input.mimeType,
        fileKey,
        url,
        uploadedBy: ctx.user.openId,
      });
      return { success: true, url };
    }),

  listEvidences: qualitySessionProcedure
    .input(z.object({ nonconformityId: z.number().int() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const actions = await db
        .select()
        .from(correctiveActions)
        .where(eq(correctiveActions.nonconformityId, input.nonconformityId));
      const direct = await db
        .select()
        .from(evidences)
        .where(eq(evidences.nonconformityId, input.nonconformityId));
      if (!actions.length) return direct;
      const actionEvidence = await db
        .select()
        .from(evidences)
        .where(
          inArray(
            evidences.correctiveActionId,
            actions.map(action => action.id)
          )
        );
      return [...direct, ...actionEvidence].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
      );
    }),

  listChecklistAreas: qualitySessionProcedure.query(async () => {
    const db = await requireDb();
    const [areaRows, itemRows, itemAreas] = await Promise.all([
      db.select().from(checklistAreas).orderBy(checklistAreas.name),
      db.select().from(checklistItems),
      db.select().from(checklistItemAreas),
    ]);
    const activeItemIds = new Set(
      itemRows.filter(item => item.active === "true").map(item => item.id)
    );
    const itemCountByAreaId = new Map<number, number>();
    itemAreas.forEach(assignment => {
      if (!activeItemIds.has(assignment.checklistItemId)) return;
      itemCountByAreaId.set(
        assignment.checklistAreaId,
        (itemCountByAreaId.get(assignment.checklistAreaId) ?? 0) + 1
      );
    });
    return areaRows
      .filter(area => area.active === "true")
      .map(area => ({
        id: area.id,
        name: area.name,
        itemCount: itemCountByAreaId.get(area.id) ?? 0,
      }));
  }),

  addChecklistArea: qualityManagerProcedure
    .input(z.object({ name: z.string().min(2).max(120) }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const name = normalizeChecklistAreaName(input.name);
      await ensureChecklistArea(db, name, ctx.user!.openId);
      return { success: true, name };
    }),

  updateChecklistArea: qualityManagerProcedure
    .input(z.object({ id: z.number().int(), name: z.string().min(2).max(120) }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "monthly_checklist");
      const current = await db
        .select()
        .from(checklistAreas)
        .where(eq(checklistAreas.id, input.id))
        .limit(1);
      if (!current[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A Área/Zona selecionada não existe.",
        });
      const name = normalizeChecklistAreaName(input.name);
      const duplicate = await db
        .select()
        .from(checklistAreas)
        .where(eq(checklistAreas.name, name))
        .limit(1);
      if (duplicate[0] && duplicate[0].id !== input.id)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Já existe uma Área/Zona com esse nome.",
        });
      await db
        .update(checklistAreas)
        .set({ name })
        .where(eq(checklistAreas.id, input.id));
      await db
        .update(checklistItems)
        .set({ area: name })
        .where(eq(checklistItems.area, current[0].name));
      return { success: true, name };
    }),

  removeChecklistArea: qualityManagerProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "monthly_checklist");
      const current = await db
        .select()
        .from(checklistAreas)
        .where(eq(checklistAreas.id, input.id))
        .limit(1);
      if (!current[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A Área/Zona selecionada não existe.",
        });
      const [linkedAssignments, linkedItems] = await Promise.all([
        db
          .select()
          .from(checklistItemAreas)
          .where(eq(checklistItemAreas.checklistAreaId, input.id)),
        db.select().from(checklistItems),
      ]);
      const linkedItemIds = new Set(
        linkedAssignments.map(assignment => assignment.checklistItemId)
      );
      if (
        linkedItems.some(
          item => linkedItemIds.has(item.id) && item.active === "true"
        )
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Não é possível eliminar uma Área/Zona com pontos associados. Edite ou elimine primeiro os pontos dessa área.",
        });
      await db
        .update(checklistAreas)
        .set({ active: "false" })
        .where(eq(checklistAreas.id, input.id));
      return { success: true };
    }),

  listChecklistItems: qualitySessionProcedure
    .input(z.object({ factoryId: z.number().int().min(1).max(3) }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const [items, factoryAssignments, areaAssignments, areaRows] =
        await Promise.all([
          db
            .select()
            .from(checklistItems)
            .orderBy(checklistItems.area, checklistItems.sortOrder),
          db.select().from(checklistItemFactories),
          db.select().from(checklistItemAreas),
          db.select().from(checklistAreas),
        ]);
      const areaNameById = new Map(areaRows.map(area => [area.id, area.name]));
      return items
        .map(item => {
          const areaNames = areaAssignments
            .filter(assignment => assignment.checklistItemId === item.id)
            .map(assignment => areaNameById.get(assignment.checklistAreaId))
            .filter((name): name is string => Boolean(name));
          const resolvedAreaNames = areaNames.length ? areaNames : [item.area];
          return {
            ...item,
            area: resolvedAreaNames[0],
            areaNames: resolvedAreaNames,
            factoryIds: factoryAssignments
              .filter(assignment => assignment.checklistItemId === item.id)
              .map(assignment => assignment.factoryId),
          };
        })
        .filter(
          item =>
            item.active === "true" &&
            (!input?.factoryId || item.factoryIds.includes(input.factoryId))
        );
    }),

  addChecklistItem: qualityManagerProcedure
    .input(
      z.object({
        factoryIds: z.array(z.number().int().min(1).max(3)).min(1),
        areaNames: z.array(z.string().min(2).max(120)).min(1),
        label: z.string().min(3).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "monthly_checklist");
      const factoryIds = Array.from(new Set(input.factoryIds));
      const areaNames = Array.from(
        new Set(input.areaNames.map(normalizeChecklistAreaName))
      );
      const areaIds = await Promise.all(
        areaNames.map(name => ensureChecklistArea(db, name, ctx.user!.openId))
      );
      const inserted = await db
        .insert(checklistItems)
        .values({
          factoryId: factoryIds[0],
          area: areaNames[0],
          label: input.label.trim(),
          createdBy: ctx.user!.openId,
          sortOrder: 100,
          active: "true",
        })
        .$returningId();
      await db
        .insert(checklistItemFactories)
        .values(
          factoryIds.map(factoryId => ({
            checklistItemId: inserted[0]!.id,
            factoryId,
          }))
        );
      await db
        .insert(checklistItemAreas)
        .values(
          areaIds.map(checklistAreaId => ({
            checklistItemId: inserted[0]!.id,
            checklistAreaId,
          }))
        );
      return { success: true };
    }),

  updateChecklistItem: qualityManagerProcedure
    .input(
      z.object({
        id: z.number().int(),
        factoryIds: z.array(z.number().int().min(1).max(3)).min(1),
        areaNames: z.array(z.string().min(2).max(120)).min(1),
        label: z.string().min(3).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "monthly_checklist");
      const factoryIds = Array.from(new Set(input.factoryIds));
      const areaNames = Array.from(
        new Set(input.areaNames.map(normalizeChecklistAreaName))
      );
      const areaIds = await Promise.all(
        areaNames.map(name => ensureChecklistArea(db, name, ctx.user!.openId))
      );
      await db
        .update(checklistItems)
        .set({
          factoryId: factoryIds[0],
          area: areaNames[0],
          label: input.label.trim(),
        })
        .where(eq(checklistItems.id, input.id));
      await db
        .delete(checklistItemFactories)
        .where(eq(checklistItemFactories.checklistItemId, input.id));
      await db
        .insert(checklistItemFactories)
        .values(
          factoryIds.map(factoryId => ({
            checklistItemId: input.id,
            factoryId,
          }))
        );
      await db
        .delete(checklistItemAreas)
        .where(eq(checklistItemAreas.checklistItemId, input.id));
      await db
        .insert(checklistItemAreas)
        .values(
          areaIds.map(checklistAreaId => ({
            checklistItemId: input.id,
            checklistAreaId,
          }))
        );
      return { success: true };
    }),

  removeChecklistItem: qualityManagerProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "monthly_checklist");
      // Retém o ponto e as associações para os planos e registos históricos.
      await db.update(checklistItems).set({ active: "false" }).where(eq(checklistItems.id, input.id));
      return { success: true };
    }),

  weeklyChecklistProgress: qualitySessionProcedure
    .input(z.object({ factoryId: z.number().int(), plannedTaskId: z.number().int().optional() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const [tasks, entries] = await Promise.all([
        db.select().from(controlTasks).orderBy(controlTasks.dueAt),
        db.select().from(controlEntries).orderBy(desc(controlEntries.completedAt)),
      ]);
      const task = input.plannedTaskId ? tasks.find(task => task.id === input.plannedTaskId &&
        task.module === "weekly_checklist" && task.factoryId === input.factoryId && task.area === "Plano do Dia") : null;
      if (input.plannedTaskId && !task)
        throw new TRPCError({ code: "NOT_FOUND", message: "A tarefa semanal não pertence à fábrica selecionada." });
      const catalog = catalogueForTask(task, await getControlCatalog(db, "weekly_checklist"));
      const expectedSlots = Array.from(new Set(Array.isArray(task?.plannedCoverage) ? task.plannedCoverage : weeklyChecklistSlots(input.factoryId, catalog)));
      const relevant = task ? entries.filter(entry => entryMatchesPlannedTask(entry, task)) : [];
      const completedSlots = completedCoverageSlots("weekly_checklist", relevant);
      const latestBySlot = new Map<string, {itemId: string; area: string; result: (typeof resultValues)[number] | null; notes: string | null}>();
      relevant.forEach(entry => {
        const id = entryPayload(entry).weeklyChecklistItemId;
        if (typeof id !== "string" || isDeletedControlEntry(entry)) return;
        const slot = coverageSlot("weekly", id, entry.area);
        if (!latestBySlot.has(slot) && expectedSlots.includes(slot))
          latestBySlot.set(slot, { itemId: id, area: entry.area, result: entry.result, notes: entry.notes });
      });
      return { taskId: task?.id ?? null, expectedSlots, completed: Array.from(latestBySlot.values()),
        expected: expectedSlots.length, completedCount: expectedSlots.filter(slot => completedSlots.has(slot)).length };
    }),

  monthlyChecklistSavedResults: qualitySessionProcedure
    .input(z.object({
      factoryId: z.number().int().positive(),
      cycleDate: z.union([z.date(), z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)]),
    }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const cycleMonth = typeof input.cycleDate === "string"
        ? input.cycleDate : localDateKey(input.cycleDate).slice(0, 7);
      // Read only this factory/module, never tasks, NCs, analytics or photo bytes.
      // Do not constrain completedAt: late registrations belong to their original
      // operational month. Keep the existing Lisbon/legacy date fallback in JS.
      const entries = await db.select({
        id: controlEntries.id,
        module: controlEntries.module,
        factoryId: controlEntries.factoryId,
        area: controlEntries.area,
        result: controlEntries.result,
        notes: controlEntries.notes,
        completedAt: controlEntries.completedAt,
        payload: sql<Record<string, unknown>>`JSON_OBJECT(
          'checklistItemId', JSON_EXTRACT(${controlEntries.payload}, '$.checklistItemId'),
          'plannedDate', JSON_EXTRACT(${controlEntries.payload}, '$.plannedDate'),
          'actualVerificationDate', JSON_EXTRACT(${controlEntries.payload}, '$.actualVerificationDate'),
          'followUpTaskId', JSON_EXTRACT(${controlEntries.payload}, '$.followUpTaskId'),
          'sourceEntryId', JSON_EXTRACT(${controlEntries.payload}, '$.sourceEntryId'),
          'recordLifecycle', JSON_OBJECT('status', JSON_EXTRACT(${controlEntries.payload}, '$.recordLifecycle.status'))
        )`.mapWith((value: unknown): Record<string, unknown> =>
          entryPayload({ payload: typeof value === "string" ? JSON.parse(value) : value })),
      }).from(controlEntries).where(and(
        eq(controlEntries.module, "monthly_checklist"),
        eq(controlEntries.factoryId, input.factoryId),
      )).orderBy(desc(controlEntries.completedAt), desc(controlEntries.id));
      const latestBySlot = new Map<string, (typeof entries)[number]>();
      entries.forEach(entry => {
        const payload = entryPayload(entry);
        if (entry.module !== "monthly_checklist" || entry.factoryId !== input.factoryId ||
          isDeletedControlEntry(entry) || Number(payload.followUpTaskId) > 0 || Number(payload.sourceEntryId) > 0 ||
          entryOperationalDate(entry).slice(0, 7) !== cycleMonth ||
          !["C", "NC", "N/A"].includes(entry.result ?? "")) return;
        const itemId = Number(payload.checklistItemId);
        if (!Number.isInteger(itemId) || itemId <= 0) return;
        const slot = coverageSlot("monthly", itemId, entry.area);
        if (!latestBySlot.has(slot)) latestBySlot.set(slot, entry);
      });
      return { filteredEntries: Array.from(latestBySlot.values()) };
    }),

  monthlyChecklistProgress: qualitySessionProcedure
    .input(z.object({ date: dateInput.optional() }).optional())
    .query(async ({ input }) => {
    const db = await requireDb();
    const now = input?.date ?? new Date();
    const [
      items,
      factoryAssignments,
      areaAssignments,
      areaRows,
      entries,
      monthlyFactories,
      monthlyTasks,
    ] = await Promise.all([
      db.select().from(checklistItems),
      db.select().from(checklistItemFactories),
      db.select().from(checklistItemAreas),
      db.select().from(checklistAreas),
      db
        .select()
        .from(controlEntries)
        .where(eq(controlEntries.module, "monthly_checklist")),
      db.select().from(factories),
      db.select().from(controlTasks),
    ]);
    const monthEntries = entries.filter(
      entry =>
        !isDeletedControlEntry(entry) &&
        entry.module === "monthly_checklist" &&
        !(Number(entryPayload(entry).followUpTaskId) > 0 || Number(entryPayload(entry).sourceEntryId) > 0) &&
        entryOperationalDate(entry).slice(0, 7) === localDateKey(now).slice(0, 7)
    );
    const areaNameById = new Map(areaRows.filter(area => area.active !== "false").map(area => [area.id, area.name]));
    return monthlyFactories
      .filter(factory => [1, 2, 3].includes(factory.id))
      .map(factory => {
        const factoryItems = items.filter(
          item =>
            factoryAssignments.some(
              assignment =>
                assignment.checklistItemId === item.id &&
                assignment.factoryId === factory.id
            ) && item.active === "true"
        );
        const legacyPlannedChecks = Array.from(
          new Set(
            factoryItems.flatMap(item => {
              const itemAreaNames = areaAssignments
                .filter(assignment => assignment.checklistItemId === item.id)
                .map(assignment => areaNameById.get(assignment.checklistAreaId))
                .filter((name): name is string => Boolean(name));
              return (itemAreaNames.length ? itemAreaNames : [item.area]).map(
                areaName => `${item.id}:${areaName}`
              );
            })
          )
        );
        const monthPlans = monthlyTasks.filter(task => task.module === "monthly_checklist" &&
          task.area === "Plano do Dia" && !task.sourceEntryId && task.status !== "cancelled" &&
          task.factoryId === factory.id && localDateKey(new Date(task.dueAt)).slice(0, 7) === localDateKey(now).slice(0, 7));
        const plannedChecks = monthPlans.length ? Array.from(new Set(monthPlans.flatMap(task =>
          Array.isArray(task.plannedCoverage) ? task.plannedCoverage.flatMap(slot => {
            try { const parsed = JSON.parse(slot); return parsed[0] === "monthly" ? [`${parsed[1]}:${parsed[2]}`] : []; }
            catch { return []; }
          }) : legacyPlannedChecks
        ))) : legacyPlannedChecks;
        const completedChecks = new Set(
          monthEntries
            .filter(entry => entry.factoryId === factory.id)
            .map(entry => {
              const itemId = Number(
                (entry.payload as Record<string, unknown>)?.checklistItemId
              );
              return itemId && entry.area ? `${itemId}:${entry.area}` : null;
            })
            .filter((key): key is string => Boolean(key))
        );
        const checksByArea = new Map<string, string[]>();
        plannedChecks.forEach(check => {
          const areaName = check.slice(check.indexOf(":") + 1);
          checksByArea.set(areaName, [
            ...(checksByArea.get(areaName) ?? []),
            check,
          ]);
        });
        const areaProgress = Array.from(checksByArea.entries())
          .map(([areaName, checks]) => {
            const completed = checks.filter(check =>
              completedChecks.has(check)
            ).length;
            return {
              areaName,
              total: checks.length,
              completed,
              minimumMet: checks.length > 0 && completed === checks.length,
            };
          })
          .sort((left, right) =>
            left.areaName.localeCompare(right.areaName, "pt-PT")
          );
        const completed = areaProgress.reduce((total, area) => total + area.completed, 0);
        return {
          factoryId: factory.id,
          factoryName: factory.name,
          total: plannedChecks.length,
          completed,
          totalAreas: areaProgress.length,
          completedAreas: areaProgress.filter(area => area.minimumMet).length,
          percentage: plannedChecks.length
            ? Number(((completed / plannedChecks.length) * 100).toFixed(1))
            : 0,
          areas: areaProgress,
        };
      });
  }),

  listFragileAreas: qualitySessionProcedure
    .input(z.object({ factoryId: z.number().int().optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const catalog = await db
        .select()
        .from(fragileAreas)
        .orderBy(fragileAreas.name);
      return catalog.filter(
        area =>
          area.active === "true" &&
          (!input?.factoryId || area.factoryId === input.factoryId)
      );
    }),

  fragileRoutineCoverage: qualitySessionProcedure
    .input(z.object({
      factoryId: z.number().int().positive().optional(),
      referenceDate: z.coerce.date().optional(),
      horizon: z.enum(["week", "month"]).optional(),
    }).optional())
    .query(async ({ ctx, input }) => fragileRoutineCoverage(await requireDb(), input ?? {}, ctx.operatorProfile!)),

  publishFragileRoutineBatch: qualityManagerProcedure
    .input(z.object({
      factoryId: z.number().int().positive(),
      referenceDate: z.coerce.date().optional(),
      horizon: z.enum(["week", "month"]),
      rowIds: z.array(z.string().min(1)).min(1).max(5000),
      assigneeProfileIds: z.array(z.number().int().positive()).min(1).max(10),
    }))
    .mutation(async ({ ctx, input }) => publishFragileRoutineBatch(await requireDb(), input, ctx.operatorProfile!, {
      profileId: ctx.operatorProfile!.id, name: ctx.operatorProfile!.name, openId: ctx.user!.openId,
    })),

  updateFragileRoutine: qualityManagerProcedure
    .input(z.object({
      itemId: z.number().int().positive(), expectedRevision: z.number().int().nonnegative(),
      reason: z.string().trim().min(1).max(500),
      routineAnchorDate: z.string().date().nullable().optional(),
      routineEffectiveFrom: z.string().date().nullable().optional(),
      anticipationBusinessDays: z.number().int().min(0).max(10),
      responsibleProfileId: z.number().int().positive().nullable(),
      substituteProfileId: z.number().int().positive().nullable(),
    }))
    .mutation(async ({ ctx, input }) => updateFragileRoutine(await requireDb(), input, {
      profileId: ctx.operatorProfile!.id, name: ctx.operatorProfile!.name, openId: ctx.user!.openId,
    })),

  listFragileItems: qualitySessionProcedure
    .input(
      z
        .object({
          factoryId: z.number().int().optional(),
          periodicity: z.enum(["D", "S", "Q", "M"]).optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const [nativeItems, entries] = await Promise.all([
        db
          .select()
          .from(fragileItems)
          .orderBy(
            fragileItems.location,
            fragileItems.sortOrder,
            fragileItems.name
          ),
        db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.module, "fragile_items"))
          .orderBy(desc(controlEntries.completedAt)),
      ]);
      const tasks = nativeItems.some(item => item.periodicity === "Q" && !item.routineAnchorDate)
        ? await db.select().from(controlTasks).where(eq(controlTasks.module, "fragile_items")) : [];
      const items = resolvedFragileRoutineItems(nativeItems, tasks, entries);
      const lastInspections = new Map<number, Date>();
      const lastActualInspections = new Map<number, Date>();
      entries.forEach(entry => {
        const payload = entry.payload;
        const itemId =
          payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as { fragileItemId?: unknown }).fragileItemId
            : null;
        if (typeof itemId === "number" && !isDeletedControlEntry(entry) && contributesToFragileRoutine(entry)) {
          const inspectionAt = qualifiedFragileCycleAt(entry, items);
          if (!inspectionAt) return;
          const actualAt = fragileInspectionAt(entry);
          const latestActual = lastActualInspections.get(itemId);
          if (!latestActual || actualAt > latestActual) lastActualInspections.set(itemId, actualAt);
          const latestInspection = lastInspections.get(itemId);
          if (!latestInspection || inspectionAt > latestInspection)
            lastInspections.set(itemId, inspectionAt);
        }
      });
      const now = new Date();
      return items
        .filter(
          item =>
            item.status === "active" &&
            (!input?.factoryId || item.factoryId === input.factoryId) &&
            (!input?.periodicity || item.periodicity === input.periodicity)
        )
        .map(item => {
          const lastInspectionAt = lastActualInspections.get(item.id) ?? null;
          const lastCycleAt = lastInspections.get(item.id) ?? null;
          const nextReferenceDate = lastCycleAt
            ? businessDayAfter(lastCycleAt)
            : now;
          return {
            ...item,
            lastInspectionAt,
            lastCycleAt,
            nextInspectionAt: fragileInspectionDueDate(
              item.periodicity,
              lastCycleAt,
              nextReferenceDate,
              fragileCalendarSettings(item)
            ),
          };
        });
    }),

  fragilePending: qualitySessionProcedure
    .input(
      z
        .object({
        factoryId: z.number().int().optional(),
        periodicity: z.enum(["D", "S", "Q", "M"]).optional(),
        referenceDate: z.coerce.date().optional(),
        plannedTaskId: z.number().int().optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const [nativeItems, entries, tasks] = await Promise.all([
        db
          .select()
          .from(fragileItems)
          .orderBy(
            fragileItems.location,
            fragileItems.sortOrder,
            fragileItems.name
          ),
        db
          .select()
          .from(controlEntries)
          .where(eq(controlEntries.module, "fragile_items"))
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(controlTasks).where(eq(controlTasks.module, "fragile_items")).orderBy(desc(controlTasks.dueAt)),
      ]);
      const items = resolvedFragileRoutineItems(nativeItems, tasks, entries);
      const lastInspections = new Map<number, Date>();
      const lastActualInspections = new Map<number, Date>();
      entries.forEach(entry => {
        const payload = entry.payload;
        const fragileItemId =
          payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as { fragileItemId?: unknown }).fragileItemId
            : null;
        if (typeof fragileItemId === "number" && !isDeletedControlEntry(entry) && contributesToFragileRoutine(entry)) {
          const inspectionAt = qualifiedFragileCycleAt(entry, items);
          if (!inspectionAt) return;
          const actualAt = fragileInspectionAt(entry);
          const latestActual = lastActualInspections.get(fragileItemId);
          if (!latestActual || actualAt > latestActual) lastActualInspections.set(fragileItemId, actualAt);
          const latestInspection = lastInspections.get(fragileItemId);
          if (!latestInspection || inspectionAt > latestInspection)
            lastInspections.set(fragileItemId, inspectionAt);
        }
      });
      const referenceDate = input?.referenceDate ?? new Date();
      const referenceDateKey = localDateKey(referenceDate);
      const plannedTask = input?.plannedTaskId
        ? tasks.find(task => task.id === input.plannedTaskId && task.module === "fragile_items")
        : tasks.find(task =>
            task.area === "Plano do Dia" &&
            task.status !== "cancelled" &&
            !task.sourceEntryId &&
            task.factoryId === (input?.factoryId ?? null) &&
            localDateKey(new Date(task.dueAt)) === referenceDateKey
          );
      const entriesForPlannedTask = plannedTask
        ? new Set(
            entries
              .filter(entry => !isDeletedControlEntry(entry) && contributesToFragileRoutine(entry) && entryMatchesPlannedTask(entry, plannedTask))
              .map(entry => Number(entryPayload(entry).fragileItemId))
          )
        : null;
      const plannedSlots = plannedTask ? (Array.isArray(plannedTask.plannedCoverage) ? plannedTask.plannedCoverage
        : buildPlannedCoverage(plannedTask, entries, [], [], [], [], [], [], items)) : null;
      const plannedItemIds = plannedSlots
        ? new Set(
            plannedSlots.flatMap(slot => {
              try {
                const parsed = JSON.parse(slot);
                return Array.isArray(parsed) && parsed[0] === "fragile" && typeof parsed[1] === "number"
                  ? [parsed[1]]
                  : [];
              } catch {
                return [];
              }
            })
          )
        : null;
      const activeFragileItemIds = new Set(items.filter(item => item.status === "active").map(item => item.id));
      if (plannedItemIds && !plannedTask?.catalogSnapshot) for (const id of Array.from(plannedItemIds)) if (!activeFragileItemIds.has(id)) plannedItemIds.delete(id);
      const operationalItems = plannedTask ? fragileItemsForTask(plannedTask, items, entries) : items;
      const lastInspectionsBeforeReference = new Map<number, Date>();
      entries.forEach(entry => {
        const itemId = Number(entryPayload(entry).fragileItemId);
        const inspectionAt = qualifiedFragileCycleAt(entry, operationalItems);
        if (!Number.isInteger(itemId) || isDeletedControlEntry(entry) || !inspectionAt || localDateKey(inspectionAt) >= referenceDateKey) return;
        const current = lastInspectionsBeforeReference.get(itemId);
        if (!current || inspectionAt > current) lastInspectionsBeforeReference.set(itemId, inspectionAt);
      });
      const pendingCandidates = operationalItems
        .filter(
          item => item.status === "active" &&
            (!input?.factoryId || item.factoryId === input.factoryId) &&
            (!plannedItemIds || plannedItemIds.has(item.id)) &&
            (!input?.periodicity || item.periodicity === input.periodicity)
        )
        .map(item => {
          const lastInspectionAt = lastActualInspections.get(item.id) ?? null;
          const lastCycleAt = (plannedTask ? lastInspectionsBeforeReference.get(item.id) : lastInspections.get(item.id)) ?? null;
          const completedForPlannedTask = entriesForPlannedTask?.has(item.id) ?? false;
          return {
            ...item,
            lastInspectionAt,
            lastCycleAt,
            completedForPlannedTask,
            dueAt: plannedTask ? new Date(plannedTask.dueAt) : fragileInspectionDueDate(
              item.periodicity,
              lastCycleAt,
              referenceDate,
              fragileCalendarSettings(item)
            ),
            delayDays: plannedTask ? Math.max(0, Math.round((Date.parse(`${referenceDateKey}T00:00:00Z`) - Date.parse(`${localDateKey(new Date(plannedTask.dueAt))}T00:00:00Z`)) / 86_400_000)) : fragileInspectionDelayDays(
              item.periodicity,
              lastCycleAt,
              referenceDate,
              fragileCalendarSettings(item)
            ),
          };
        })
        .filter(item => {
          const pending = !item.completedForPlannedTask && (plannedItemIds ? plannedItemIds.has(item.id) : isFragileInspectionPending(item.periodicity, item.lastCycleAt, referenceDate, fragileCalendarSettings(item)));
          return pending;
        })
      return pendingCandidates
        .sort(
          (left, right) =>
            (left.lastInspectionAt?.getTime() ?? 0) -
            (right.lastInspectionAt?.getTime() ?? 0)
        );
    }),

  fragileInspectionHistory: qualitySessionProcedure
    .input(z.object({ itemId: z.number().int() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const entries = await db
        .select()
        .from(controlEntries)
        .where(eq(controlEntries.module, "fragile_items"))
        .orderBy(desc(controlEntries.completedAt));
      return entries
        .filter(entry => {
          const payload =
            entry.payload &&
            typeof entry.payload === "object" &&
            !Array.isArray(entry.payload)
              ? (entry.payload as Record<string, unknown>)
              : {};
          return (
            payload.deletedAt === undefined &&
            payload.fragileItemId === input.itemId
          );
        })
        .map(entry => {
          const payload =
            entry.payload &&
            typeof entry.payload === "object" &&
            !Array.isArray(entry.payload)
              ? (entry.payload as Record<string, unknown>)
              : {};
          const storedState =
            payload.state === "Íntegro" ||
            payload.state === "Danificado" ||
            payload.state === "Em falta"
              ? (payload.state as FragileState)
              : null;
          const normalizedState =
            fragileStateFromResult(entry.result, storedState) ?? "Íntegro";
          const evidencePhotos =
            normalizedState === "Íntegro"
              ? []
              : Array.isArray(payload.evidencePhotos)
                ? payload.evidencePhotos
                : [];
          return {
            id: entry.id,
            state: normalizedState,
            result: entry.result,
            notes: entry.notes,
            completedAt: entry.completedAt,
            registeredByName: entry.registeredByName,
            registeredByTitle: entry.registeredByTitle,
            inspectionKind: payload.inspectionKind ?? (Number(payload.sourceEntryId) > 0 ? "followup" : "routine"),
            routineDueDate: typeof payload.routineDueDate === "string" ? payload.routineDueDate : null,
            plannedTaskId: typeof payload.plannedTaskId === "number" ? payload.plannedTaskId : null,
            plannedDate: typeof payload.plannedDate === "string" ? payload.plannedDate : null,
            actualVerificationDate: typeof payload.actualVerificationDate === "string" ? payload.actualVerificationDate : fragileInspectionOperationalDate(entry),
            periodKey: typeof payload.periodKey === "string" ? payload.periodKey : null,
            periodStart: typeof payload.periodStart === "string" ? payload.periodStart : null,
            periodEnd: typeof payload.periodEnd === "string" ? payload.periodEnd : null,
            evidencePhotos,
          };
        });
    }),

  addFragileItem: qualityManagerProcedure
    .input(
      z.object({
        name: z.string().min(2).max(180),
        location: z.string().min(2).max(120),
        factoryId: z.number().int().optional(),
        periodicity: z.enum(["D", "S", "Q", "M"]).default("M"),
        itemType: z.enum(["Vidro", "Plástico rígido", "Outro"]),
        riskLevel: fragileRiskLevelSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      if (!input.factoryId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione uma fábrica e uma área antes de criar o ponto de controlo.",
        });
      const area = (
        await db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.location),
              eq(fragileAreas.active, "true")
            )
          )
          .limit(1)
      )[0];
      if (!area)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione uma área ativa da fábrica para criar o ponto de controlo.",
        });
      await db.insert(fragileItems).values({
        ...input,
        factoryId: input.factoryId ?? null,
        status: "active",
        createdBy: ctx.user!.openId,
        createdByProfileId: ctx.operatorProfile!.id,
        createdByName: ctx.operatorProfile!.name,
        updatedBy: ctx.user!.openId,
        updatedByProfileId: ctx.operatorProfile!.id,
        updatedByName: ctx.operatorProfile!.name,
      });
      return { success: true };
    }),

  updateFragileItem: qualityManagerProcedure
    .input(
      z.object({
        id: z.number().int(),
        name: z.string().min(2).max(180),
        location: z.string().min(2).max(120),
        factoryId: z.number().int().nullable(),
        periodicity: z.enum(["D", "S", "Q", "M"]),
        itemType: z.enum(["Vidro", "Plástico rígido", "Outro"]),
        riskLevel: fragileRiskLevelSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      const item = (
        await db
          .select()
          .from(fragileItems)
          .where(eq(fragileItems.id, input.id))
          .limit(1)
      )[0];
      if (!item)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ponto de controlo não encontrado.",
        });
      if (!input.factoryId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione a fábrica e uma área ativa para o ponto de controlo.",
        });
      const area = (
        await db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.location),
              eq(fragileAreas.active, "true")
            )
          )
          .limit(1)
      )[0];
      if (!area)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selecione uma área ativa da fábrica para o ponto de controlo.",
        });
      await db
        .update(fragileItems)
        .set({
          name: input.name,
          location: input.location,
          factoryId: input.factoryId,
          periodicity: input.periodicity,
          itemType: input.itemType,
          ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}),
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(fragileItems.id, input.id));
      return { success: true };
    }),

  renameFragileArea: qualityManagerProcedure
    .input(
      z.object({
        factoryId: z.number().int(),
        currentName: z.string().trim().min(2).max(120),
        nextName: z.string().trim().min(2).max(120),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      if (input.currentName === input.nextName)
        return { success: true, updated: 0 };
      const [sourceArea, targetArea] = await Promise.all([
        db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.currentName),
              eq(fragileAreas.active, "true")
            )
          )
          .limit(1),
        db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.nextName),
              eq(fragileAreas.active, "true")
            )
          )
          .limit(1),
      ]);
      if (!sourceArea[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Área de Quebráveis não encontrada na fábrica selecionada.",
        });
      if (targetArea[0])
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Já existe uma área com esta designação. Utilize Fundir áreas se pretender juntar os pontos.",
        });
      const matchingItems = await db
        .select()
        .from(fragileItems)
        .where(
          and(
            eq(fragileItems.factoryId, input.factoryId),
            eq(fragileItems.location, input.currentName),
            eq(fragileItems.status, "active")
          )
        );
      await db
        .update(fragileAreas)
        .set({
          name: input.nextName,
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(fragileAreas.id, sourceArea[0].id));
      await db
        .update(fragileItems)
        .set({
          location: input.nextName,
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(
          and(
            eq(fragileItems.factoryId, input.factoryId),
            eq(fragileItems.location, input.currentName),
            eq(fragileItems.status, "active")
          )
        );
      return { success: true, updated: matchingItems.length };
    }),

  createFragileArea: qualityManagerProcedure
    .input(
      z.object({
        factoryId: z.number().int(),
        name: z.string().trim().min(2).max(120),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const existing = (
        await db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.name)
            )
          )
          .limit(1)
      )[0];
      if (existing?.active === "true")
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Já existe uma área com esta designação na fábrica selecionada.",
        });
      const audit = {
        updatedBy: ctx.user!.openId,
        updatedByProfileId: ctx.operatorProfile!.id,
        updatedByName: ctx.operatorProfile!.name,
      };
      if (existing) {
        await db
          .update(fragileAreas)
          .set({ active: "true", ...audit })
          .where(eq(fragileAreas.id, existing.id));
        return { success: true, reactivated: true };
      }
      await db
        .insert(fragileAreas)
        .values({
          factoryId: input.factoryId,
          name: input.name,
          active: "true",
          createdBy: ctx.user!.openId,
          createdByProfileId: ctx.operatorProfile!.id,
          createdByName: ctx.operatorProfile!.name,
          ...audit,
        });
      return { success: true, reactivated: false };
    }),

  deleteFragileArea: qualityManagerProcedure
    .input(
      z.object({
        factoryId: z.number().int(),
        name: z.string().trim().min(2).max(120),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      const area = (
        await db
          .select()
          .from(fragileAreas)
          .where(
            and(
              eq(fragileAreas.factoryId, input.factoryId),
              eq(fragileAreas.name, input.name),
              eq(fragileAreas.active, "true")
            )
          )
          .limit(1)
      )[0];
      if (!area)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Área de Quebráveis não encontrada na fábrica selecionada.",
        });
      const activeItems = await db
        .select()
        .from(fragileItems)
        .where(
          and(
            eq(fragileItems.factoryId, input.factoryId),
            eq(fragileItems.location, input.name),
            eq(fragileItems.status, "active")
          )
        );
      if (activeItems.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Não é possível eliminar esta área porque contém ${activeItems.length} ${activeItems.length === 1 ? "ponto ativo" : "pontos ativos"}. Transfira-os com Fundir áreas ou elimine os pontos primeiro.`,
        });
      await db
        .update(fragileAreas)
        .set({
          active: "false",
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(fragileAreas.id, area.id));
      return { success: true };
    }),

  mergeFragileAreas: qualityManagerProcedure
    .input(
      z.object({
        factoryId: z.number().int(),
        sourceArea: z.string().trim().min(2).max(120),
        targetArea: z.string().trim().min(2).max(120),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.sourceArea === input.targetArea)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selecione duas áreas diferentes para fundir.",
        });
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      const [sourceItems, targetItems, sourceArea, targetArea] =
        await Promise.all([
          db
            .select()
            .from(fragileItems)
            .where(
              and(
                eq(fragileItems.factoryId, input.factoryId),
                eq(fragileItems.location, input.sourceArea),
                eq(fragileItems.status, "active")
              )
            ),
          db
            .select()
            .from(fragileItems)
            .where(
              and(
                eq(fragileItems.factoryId, input.factoryId),
                eq(fragileItems.location, input.targetArea),
                eq(fragileItems.status, "active")
              )
            ),
          db
            .select()
            .from(fragileAreas)
            .where(
              and(
                eq(fragileAreas.factoryId, input.factoryId),
                eq(fragileAreas.name, input.sourceArea),
                eq(fragileAreas.active, "true")
              )
            )
            .limit(1),
          db
            .select()
            .from(fragileAreas)
            .where(
              and(
                eq(fragileAreas.factoryId, input.factoryId),
                eq(fragileAreas.name, input.targetArea),
                eq(fragileAreas.active, "true")
              )
            )
            .limit(1),
        ]);
      if (!sourceArea[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A área de origem não existe na fábrica selecionada.",
        });
      if (!targetArea[0])
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "A área de destino tem de existir na fábrica selecionada.",
        });
      await db
        .update(fragileItems)
        .set({
          location: input.targetArea,
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(
          and(
            eq(fragileItems.factoryId, input.factoryId),
            eq(fragileItems.location, input.sourceArea),
            eq(fragileItems.status, "active")
          )
        );
      await db
        .update(fragileAreas)
        .set({
          active: "false",
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(fragileAreas.id, sourceArea[0].id));
      return { success: true, updated: sourceItems.length };
    }),

  uploadFragileReferenceImage: qualityManagerProcedure
    .input(
      z.object({
        itemId: z.number().int(),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const item = (
        await db
          .select()
          .from(fragileItems)
          .where(eq(fragileItems.id, input.itemId))
          .limit(1)
      )[0];
      if (!item)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ponto de controlo não encontrado.",
        });
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Imagem inválida.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const key = `fragile-reference/${input.itemId}/${Date.now()}-${safeName}`;
      const { key: referenceImageKey, url: referenceImageUrl } =
        await storagePut(key, Buffer.from(base64, "base64"), input.mimeType);
      await db
        .update(fragileItems)
        .set({
          referenceImageKey,
          referenceImageUrl,
          referenceImageName: input.fileName,
          updatedBy: ctx.user!.openId,
          updatedByProfileId: ctx.operatorProfile!.id,
          updatedByName: ctx.operatorProfile!.name,
        })
        .where(eq(fragileItems.id, input.itemId));
      return { success: true, url: referenceImageUrl };
    }),

  uploadFragileInspectionEvidence: qualityOperatorProcedure
    .input(
      z.object({
        itemId: z.number().int(),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const item = (
        await db
          .select()
          .from(fragileItems)
          .where(eq(fragileItems.id, input.itemId))
          .limit(1)
      )[0];
      if (!item || item.status !== "active")
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ponto de controlo não encontrado.",
        });
      await requireControlAuthorization(db, {
        module: "fragile_items",
        factoryId: item.factoryId,
        profile: ctx.operatorProfile!,
      });
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Imagem inválida.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const { key, url } = await storagePut(
        `fragile-evidence/${input.itemId}/${ctx.operatorProfile!.id}/${Date.now()}-${safeName}`,
        Buffer.from(base64, "base64"),
        input.mimeType
      );
      return {
        success: true,
        key,
        url,
        fileName: input.fileName,
        mimeType: input.mimeType,
      };
    }),

  uploadVerificationEvidence: qualityOperatorProcedure
    .input(
      z.object({
        module: qualityModuleSchema,
        factoryId: z.number().int().nullable().optional(),
        fileName: z.string().min(1).max(255),
        mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
        dataUrl: z.string().min(20).max(7_000_000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await requireControlAuthorization(db, {
        module: input.module,
        factoryId: input.factoryId ?? null,
        profile: ctx.operatorProfile!,
      });
      const base64 = input.dataUrl.split(",")[1];
      if (!base64)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Imagem inválida.",
        });
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const scope = input.factoryId ?? "comum";
      const { key, url } = await storagePut(
        `control-evidence/${input.module}/${scope}/${ctx.operatorProfile!.id}/${Date.now()}-${safeName}`,
        Buffer.from(base64, "base64"),
        input.mimeType
      );
      return {
        success: true,
        key,
        url,
        fileName: input.fileName,
        mimeType: input.mimeType,
      };
    }),

  suggestFoodDefenseMeasure: qualitySessionProcedure
    .input(
      z.object({
        itemId: z.string().min(1).max(120),
        factoryId: z.number().int(),
        plannedTaskId: z.number().int().optional(),
        criterion: z.string().min(8).max(2_000),
        section: z.string().min(2).max(180),
        notes: z.string().max(2_000).optional(),
        probability: z.number().int().min(1).max(3),
        severity: z.number().int().min(1).max(3),
        vulnerability: z.number().int().min(1).max(9),
        riskGuidance: z.string().min(2).max(600),
        existingMeasure: z.string().max(2_000).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      await requireControlAuthorization(db, {
        module: "food_defense",
        factoryId: input.factoryId,
        plannedTaskId: input.plannedTaskId,
        profile: ctx.operatorProfile!,
      });
      const response = await invokeLLM({
        model: "gpt-5-mini",
        messages: [
          {
            role: "system",
            content:
              "És especialista em Food Defense numa indústria de panificação. Propõe uma medida de controlo concreta, proporcional ao risco e verificável. Responde em português europeu, sem preâmbulos. A proposta é apenas apoio à decisão: não declares conformidade legal, não inventes factos e recorda implicitamente a necessidade de validação pela equipa.",
          },
          {
            role: "user",
            content: `Secção: ${input.section}\nCritério NC: ${input.criterion}\nObservações do técnico: ${input.notes?.trim() || "Não indicadas"}\nProbabilidade: ${input.probability}\nSeveridade: ${input.severity}\nVulnerabilidade: ${input.vulnerability}\nOrientação da matriz: ${input.riskGuidance}\nMedida já escrita: ${input.existingMeasure?.trim() || "Nenhuma"}\n\nPropõe uma única medida de controlo com ação imediata, responsável sugerido e forma de verificar eficácia. Máximo 120 palavras.`,
          },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "food_defense_control_measure",
            strict: true,
            schema: {
              type: "object",
              properties: { suggestion: { type: "string" } },
              required: ["suggestion"],
              additionalProperties: false,
            },
          },
        },
        maxTokens: 400,
      });
      try {
        const content = response.choices?.[0]?.message.content;
        const parsed = JSON.parse(typeof content === "string" ? content : "{}");
        const suggestion = String(parsed.suggestion ?? "").trim();
        if (!suggestion) throw new Error("Sugestão vazia");
        return { suggestion };
      } catch {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "A sugestão de medida de controlo não ficou disponível. Tente novamente.",
        });
      }
    }),

  deleteFragileItem: qualityManagerProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await freezeTaskCatalogs(db, "fragile_items");
      const item = (
        await db
          .select()
          .from(fragileItems)
          .where(eq(fragileItems.id, input.id))
          .limit(1)
      )[0];
      if (!item || item.status !== "active")
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Ponto de controlo não encontrado.",
        });
      await db
        .update(fragileItems)
        .set({ status: "inactive" })
        .where(eq(fragileItems.id, input.id));
      return { success: true };
    }),

  dailyReportArchiveHistory: qualitySessionProcedure
    .input(z.object({ date: dateInput.optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const allArchives = input?.date
        ? await db
            .select()
            .from(dailyReportArchives)
            .where(eq(dailyReportArchives.operationalDate, input.date))
            .orderBy(desc(dailyReportArchives.revision))
        : await db
            .select()
            .from(dailyReportArchives)
            .orderBy(
              desc(dailyReportArchives.operationalDate),
              desc(dailyReportArchives.revision)
            );
      const seenDates = new Set<string>();
      const archives = allArchives.filter(archive => {
        const key = archive.operationalDate instanceof Date
          ? archive.operationalDate.toISOString().slice(0, 10)
          : String(archive.operationalDate).slice(0, 10);
        if (seenDates.has(key)) return false;
        seenDates.add(key);
        return true;
      });
      return archives.map(archive => {
        const snapshot =
          archive.snapshot &&
          typeof archive.snapshot === "object" &&
          !Array.isArray(archive.snapshot)
            ? (archive.snapshot as Record<string, unknown>)
            : {};
        return {
          id: archive.id,
          operationalDate: archive.operationalDate,
          revision: archive.revision,
          archiveKind: archive.archiveKind,
          revisionReason: archive.revisionReason,
          createdBy: archive.createdBy,
          createdAt: archive.createdAt,
          controls: Array.isArray(snapshot.controlEntries)
            ? snapshot.controlEntries.length
            : 0,
          plannedTasks: Array.isArray(snapshot.plannedTasks)
            ? snapshot.plannedTasks.length
            : 0,
          incidences: Array.isArray(snapshot.incidences)
            ? snapshot.incidences.length
            : 0,
          backupFileKey: archive.backupFileKey,
          backupFileUrl: archive.backupFileUrl,
          backupGeneratedAt: archive.backupGeneratedAt,
          backupSizeBytes: archive.backupSizeBytes,
        };
      });
    }),

  generateDailyReportArchiveBackup: qualityManagerProcedure
    .input(z.object({ archiveId: z.number().int() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const archive = (
        await db
          .select()
          .from(dailyReportArchives)
          .where(eq(dailyReportArchives.id, input.archiveId))
          .limit(1)
      )[0];
      if (!archive)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Versão de arquivo não encontrada.",
        });
      return ensureDailyReportArchiveBackup(archive.id);
    }),

  createManualDailyReportArchive: qualityManagerProcedure
    .input(
      z.object({
        operationalDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Indique uma data operacional válida."),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return createManualDailyReportArchive(
        input.operationalDate,
        `Arquivo manual por ${ctx.operatorProfile!.name}`
      );
    }),

  generateMissingDailyReportArchiveBackups: qualityManagerProcedure.mutation(
    async () => {
      const db = await requireDb();
      const archives = await db
        .select()
        .from(dailyReportArchives)
        .orderBy(
          desc(dailyReportArchives.operationalDate),
          desc(dailyReportArchives.revision)
        );
      const finalByDate = new Map<string, typeof archives[number]>();
      const archivesByDate = new Map<string, typeof archives>();
      for (const archive of archives) {
        const key = archive.operationalDate instanceof Date
          ? archive.operationalDate.toISOString().slice(0, 10)
          : String(archive.operationalDate).slice(0, 10);
        const sameDay = archivesByDate.get(key) ?? [];
        sameDay.push(archive);
        archivesByDate.set(key, sameDay);
        if (!finalByDate.has(key)) finalByDate.set(key, archive);
      }
      const pending = Array.from(finalByDate.entries()).filter(([key, archive]) =>
        !archive.backupFileKey || !archive.backupFileUrl ||
        (archivesByDate.get(key) ?? []).some(previous => previous.id !== archive.id && (previous.backupFileKey || previous.backupFileUrl))
      ).map(([, archive]) => archive);
      const results = [];
      for (const archive of pending)
        results.push(await ensureDailyReportArchiveBackup(archive.id));
      return {
        requested: pending.length,
        generated: results.filter(result => result.created).length,
        alreadyPresent: results.filter(result => !result.created).length,
      };
    }
  ),

  dailyReportArchiveDetail: qualitySessionProcedure
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const archive = (
        await db
          .select()
          .from(dailyReportArchives)
          .where(eq(dailyReportArchives.id, input.id))
          .limit(1)
      )[0];
      if (!archive)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Versão de arquivo não encontrada.",
        });
      return archive;
    }),

  dailyReportArchiveAttention: qualitySessionProcedure.query(
    async ({ ctx }) => {
      const db = await requireDb();
      const [archives, views] = await Promise.all([
        db
          .select()
          .from(dailyReportArchives)
          .orderBy(
            desc(dailyReportArchives.operationalDate),
            desc(dailyReportArchives.revision)
          ),
        db
          .select()
          .from(dailyReportArchiveViews)
          .where(eq(dailyReportArchiveViews.profileId, ctx.operatorProfile!.id))
          .orderBy(desc(dailyReportArchiveViews.viewedAt)),
      ]);
      const viewedArchiveIds = new Set(views.map(view => view.archiveId));
      const pending = archives.filter(
        archive =>
          archive.archiveKind === "retroactive_revision" &&
          !viewedArchiveIds.has(archive.id)
      );
      return {
        count: pending.length,
        revisions: pending
          .slice(0, 3)
          .map(archive => ({
            id: archive.id,
            operationalDate: archive.operationalDate,
            revision: archive.revision,
            revisionReason: archive.revisionReason,
            createdBy: archive.createdBy,
            createdAt: archive.createdAt,
          })),
      };
    }
  ),

  markDailyReportArchiveViewed: qualitySessionProcedure
    .input(z.object({ archiveId: z.number().int() }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      const archive = (
        await db
          .select()
          .from(dailyReportArchives)
          .where(eq(dailyReportArchives.id, input.archiveId))
          .limit(1)
      )[0];
      if (!archive)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Versão de arquivo não encontrada.",
        });
      if (archive.archiveKind !== "retroactive_revision")
        return { success: true, tracked: false };
      await db
        .insert(dailyReportArchiveViews)
        .values({
          archiveId: archive.id,
          profileId: ctx.operatorProfile!.id,
          viewedAt: new Date(),
        })
        .onDuplicateKeyUpdate({ set: { viewedAt: new Date() } });
      return { success: true, tracked: true };
    }),

  reports: qualitySessionProcedure
    .input(
      z
        .object({
          factoryId: z.number().int().optional(),
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
          module: qualityModuleSchema.optional(),
          modules: z.array(qualityModuleSchema).min(1).max(20).optional(),
          result: resultSchema.optional(),
          ncStatus: z
            .enum(["open", "in_progress", "awaiting_validation", "closed"])
            .optional(),
          taskId: z.number().int().positive().optional(),
          orderNumber: z.string().trim().min(1).max(80).optional(),
          analysisProduct: z.string().trim().min(1).max(180).optional(),
          analysisClient: z.string().trim().min(1).max(180).optional(),
          detailSearch: z.string().trim().min(1).max(240).optional(),
          inspectedCollaborator: z.string().trim().min(1).max(180).optional(),
          verificationType: z.string().trim().min(1).max(180).optional(),
          line: z.string().trim().min(1).max(180).optional(),
          productName: z.string().trim().min(1).max(180).optional(),
          lot: z.string().trim().min(1).max(180).optional(),
          validity: z.string().trim().min(1).max(40).optional(),
          customer: z.string().trim().min(1).max(180).optional(),
          samplePoint: z.string().trim().min(1).max(180).optional(),
          category: z.string().trim().min(1).max(180).optional(),
          test: z.string().trim().min(1).max(180).optional(),
          equipment: z.string().trim().min(1).max(180).optional(),
          location: z.string().trim().min(1).max(180).optional(),
          state: z.string().trim().min(1).max(180).optional(),
          periodicity: z.string().trim().min(1).max(80).optional(),
          analyst: z.string().trim().min(1).max(180).optional(),
          deliveryNote: z.string().trim().min(1).max(120).optional(),
          triage: z.string().trim().min(1).max(180).optional(),
          collaboratorProfileId: z.number().int().optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const [entries, tasks, ncs] = await Promise.all([
        db
          .select()
          .from(controlEntries)
          .orderBy(desc(controlEntries.completedAt)),
        db.select().from(controlTasks),
        db.select().from(nonconformities),
      ]);
      const start = input?.startDate
        ? asDateRange(input.startDate).start
        : null;
      const end = input?.endDate ? asDateRange(input.endDate).end : null;
      if (
        input?.startDate &&
        input.endDate &&
        asDateRange(input.startDate).start > asDateRange(input.endDate).start
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A data final não pode ser anterior à data inicial.",
        });
      const withinPeriod = (date: Date) =>
        (!start || date >= start) && (!end || date < end);
      const selectedModules = input?.modules?.length
        ? Array.from(new Set(input.modules))
        : input?.module
          ? [input.module]
          : [];
      const payloadRecord = (payload: unknown) =>
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      const isDeletedEntry = (entry: (typeof entries)[number]) => {
        const lifecycle = payloadRecord(entry.payload).recordLifecycle;
        return Boolean(
          lifecycle &&
            typeof lifecycle === "object" &&
            !Array.isArray(lifecycle) &&
            (lifecycle as Record<string, unknown>).status === "deleted"
        );
      };
      const dispatchEntries = scopeToFactory(entries, input?.factoryId).filter(
        entry =>
          !isDeletedEntry(entry) &&
          withinPeriod(entry.completedAt) &&
          entry.module === "dispatch_control"
      );
      const dispatchOrdersByNumber = new Map<
        string,
        {
          orderNumber: string;
          customer: string | null;
          result: "C" | "NC" | "N/A" | null;
          completedAt: Date;
        }
      >();
      dispatchEntries.forEach(entry => {
        const payload = payloadRecord(entry.payload);
        const orderNumber =
          typeof payload.orderNumber === "string" ? payload.orderNumber : null;
        const customer =
          typeof payload.customer === "string" ? payload.customer : null;
        if (orderNumber)
          dispatchOrdersByNumber.set(orderNumber, {
            orderNumber,
            customer,
            result: entry.result,
            completedAt: entry.completedAt,
          });
      });
      const dispatchOrders = Array.from(dispatchOrdersByNumber.values());
      const normalized = (value: string) =>
        value.toLocaleLowerCase("pt-PT").trim();
      const matchesInternalAnalysis = (entry: (typeof entries)[number]) => {
        if (!input?.analysisProduct && !input?.analysisClient) return true;
        if (entry.module !== "internal_analysis") return false;
        const payload = payloadRecord(entry.payload);
        const samples = Array.isArray(payload.samples) ? payload.samples : [];
        const legacySample = {
          product: payload.product,
          client: payload.client ?? payload.samplePoint ?? payload.sampleId,
        };
        const candidates = samples.length ? samples : [legacySample];
        return candidates.some(sample => {
          const values =
            sample && typeof sample === "object"
              ? (sample as Record<string, unknown>)
              : {};
          const product =
            typeof values.product === "string" ? values.product : "";
          const client = [values.client, values.samplePoint]
            .filter((value): value is string => typeof value === "string")
            .join(" ");
          return (
            (!input.analysisProduct ||
              normalized(product).includes(
                normalized(input.analysisProduct)
              )) &&
            (!input.analysisClient ||
              normalized(client).includes(normalized(input.analysisClient)))
          );
        });
      };
      const detailText = (value: unknown): string => {
        if (value === null || value === undefined) return "";
        if (
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        )
          return String(value);
        if (Array.isArray(value))
          return value.map(detailText).filter(Boolean).join(" ");
        if (typeof value === "object")
          return Object.entries(value as Record<string, unknown>)
            .map(([key, item]) => `${key} ${detailText(item)}`)
            .filter(Boolean)
            .join(" ");
        return "";
      };
      const detailFieldValues = (
        entry: (typeof entries)[number],
        field: string
      ): string[] => {
        const payload = payloadRecord(entry.payload);
        const values = (...items: unknown[]) =>
          items.map(detailText).filter(Boolean);
        switch (field) {
          case "inspectedCollaborator":
            return values(
              payload.collaboratorName,
              payload.inspectedCollaborator,
              payload.employeeName
            );
          case "verificationType":
            return values(
              payload.criterion,
              payload.test,
              payload.profile,
              payload.profileLabel,
              payload.observationResult,
              entry.title
            );
          case "line":
            return values(
              payload.line,
              payload.lineName,
              payload.location,
              entry.area,
              payload.items
            );
          case "productName":
            return values(
              payload.product,
              payload.productName,
              payload.samples,
              payload.products,
              payload.productChecks
            );
          case "lot":
            return values(
              payload.lot,
              payload.lotNumber,
              payload.samples,
              payload.products,
              payload.productChecks
            );
          case "validity":
            return values(
              payload.validity,
              payload.expiryDate,
              payload.samples,
              payload.products,
              payload.productChecks
            );
          case "customer":
            return values(
              payload.customer,
              payload.client,
              payload.samples,
              payload.products,
              payload.productChecks
            );
          case "samplePoint":
            return values(
              payload.samplePoint,
              payload.samplingPoint,
              payload.samples,
              payload.analyses
            );
          case "category":
            return values(
              payload.category,
              payload.categories,
              payload.analyses,
              payload.criteria
            );
          case "test":
            return values(payload.test, payload.tests, payload.analyses);
          case "equipment":
            return values(
              payload.equipment,
              payload.items,
              payload.readings,
              payload.temperatures
            );
          case "location":
            return values(payload.location, entry.area);
          case "state":
            return values(
              payload.state,
              payload.inspectionState,
              payload.status,
              payload.triage
            );
          case "periodicity":
            return values(payload.periodicity, payload.frequency);
          case "analyst":
            return values(payload.analyst, payload.analystName);
          case "deliveryNote":
            return values(payload.deliveryNote, payload.deliveryNoteNumber);
          case "triage":
            return values(payload.triage);
          default:
            return [];
        }
      };
      const matchesDetailFilters = (entry: (typeof entries)[number]) => {
        const payload = payloadRecord(entry.payload);
        const allText = normalized(
          [
            entry.title,
            entry.area,
            entry.notes,
            entry.registeredByName,
            detailText(payload),
          ]
            .filter(Boolean)
            .join(" ")
        );
        if (
          input?.detailSearch &&
          !allText.includes(normalized(input.detailSearch))
        )
          return false;
        const filters: Array<[string, string | undefined]> = [
          ["inspectedCollaborator", input?.inspectedCollaborator],
          ["verificationType", input?.verificationType],
          ["line", input?.line],
          ["productName", input?.productName],
          ["lot", input?.lot],
          ["validity", input?.validity],
          ["customer", input?.customer],
          ["samplePoint", input?.samplePoint],
          ["category", input?.category],
          ["test", input?.test],
          ["equipment", input?.equipment],
          ["location", input?.location],
          ["state", input?.state],
          ["periodicity", input?.periodicity],
          ["analyst", input?.analyst],
          ["deliveryNote", input?.deliveryNote],
          ["triage", input?.triage],
        ];
        return filters.every(
          ([field, query]) =>
            !query ||
            detailFieldValues(entry, field).some(value =>
              normalized(value).includes(normalized(query))
            )
        );
      };
      const scopedEntries = scopeToFactory(entries, input?.factoryId).filter(
        entry => {
          const entryPayload = payloadRecord(entry.payload);
          const entryTaskId =
            typeof entryPayload.plannedTaskId === "number"
              ? entryPayload.plannedTaskId
              : typeof entryPayload.taskId === "number"
                ? entryPayload.taskId
                : null;
          const orderNumber =
            typeof entryPayload.orderNumber === "string"
              ? (entryPayload.orderNumber as string)
              : null;
          return (
            !isDeletedEntry(entry) &&
            withinPeriod(entry.completedAt) &&
            (!selectedModules.length || selectedModules.includes(entry.module)) &&
            (!input?.result || entry.result === input.result) &&
            (!input?.taskId || entryTaskId === input.taskId) &&
            (!input?.orderNumber || orderNumber === input.orderNumber) &&
            (!input?.collaboratorProfileId ||
              entry.registeredByProfileId === input.collaboratorProfileId) &&
            matchesInternalAnalysis(entry) &&
            matchesDetailFilters(entry)
          );
        }
      );
      const scopedTasks = scopeToFactory(tasks, input?.factoryId).filter(
        task =>
          task.status !== "cancelled" &&
          withinPeriod(task.dueAt) &&
          (!input?.collaboratorProfileId ||
            task.completedByProfileId === input.collaboratorProfileId)
      );
      const taskOptions = Array.from(
        new Map(
          scopedTasks
            .filter(task => task.area !== "Plano do Dia")
            .filter(task => !selectedModules.length || selectedModules.includes(task.module))
            .map(task => [
              task.id,
              { id: task.id, title: task.title, module: task.module, dueAt: task.dueAt },
            ])
        ).values()
      ).sort((left, right) => {
        const dueOrder = new Date(right.dueAt).getTime() - new Date(left.dueAt).getTime();
        return dueOrder || left.title.localeCompare(right.title, "pt-PT");
      });
      const scopedNcs = scopeToFactory(ncs, input?.factoryId).filter(
        nc =>
          withinPeriod(nc.detectedAt) &&
          (!selectedModules.length || selectedModules.includes(nc.module)) &&
          (!input?.ncStatus || nc.status === input.ncStatus) &&
          (!input?.collaboratorProfileId ||
            nc.reportedByProfileId === input.collaboratorProfileId)
      );
      const modules = qualityModuleValues.map(module => {
        const moduleEntries = scopedEntries.filter(
          entry => entry.module === module
        );
        return {
          module,
          total: moduleEntries.length,
          conformity: calculateConformityRate(
            moduleEntries.map(entry => entry.result)
          ),
          nc: moduleEntries.filter(entry => entry.result === "NC").length,
        };
      });
      const areaNames = Array.from(
        new Set(scopedEntries.map(entry => entry.area))
      );
      const areas = areaNames.map(area => {
        const areaEntries = scopedEntries.filter(entry => entry.area === area);
        return {
          area,
          total: areaEntries.length,
          conformity: calculateConformityRate(
            areaEntries.map(entry => entry.result)
          ),
        };
      });
      const defaultEnd = asDateRange(new Date()).end;
      const periodStart =
        start ??
        new Date(
          defaultEnd.getFullYear(),
          defaultEnd.getMonth(),
          defaultEnd.getDate() - 30
        );
      const periodEnd = end ?? defaultEnd;
      const periodDays = Math.max(
        1,
        Math.ceil((periodEnd.getTime() - periodStart.getTime()) / 86_400_000)
      );
      const bucketCount = Math.min(10, periodDays);
      const bucketSize = Math.max(1, Math.ceil(periodDays / bucketCount));
      const trends = Array.from({ length: bucketCount }, (_, index) => {
        const bucketStart = new Date(periodStart);
        bucketStart.setDate(bucketStart.getDate() + index * bucketSize);
        const bucketEnd = new Date(bucketStart);
        bucketEnd.setDate(bucketEnd.getDate() + bucketSize);
        if (bucketEnd > periodEnd) bucketEnd.setTime(periodEnd.getTime());
        const bucketEntries = scopedEntries.filter(
          entry =>
            entry.completedAt >= bucketStart && entry.completedAt < bucketEnd
        );
        const labelStart = bucketStart.toLocaleDateString("pt-PT", {
          day: "2-digit",
          month: "2-digit",
        });
        const labelEnd = new Date(
          Math.max(bucketStart.getTime(), bucketEnd.getTime() - 1)
        ).toLocaleDateString("pt-PT", { day: "2-digit", month: "2-digit" });
        return {
          label: bucketSize === 1 ? labelStart : `${labelStart}–${labelEnd}`,
          entries: bucketEntries.length,
          c: bucketEntries.filter(entry => entry.result === "C").length,
          nc: bucketEntries.filter(entry => entry.result === "NC").length,
        };
      });
      const filteredSummary = {
        total: scopedEntries.length,
        conforming: scopedEntries.filter(entry => entry.result === "C").length,
        nonconforming: scopedEntries.filter(entry => entry.result === "NC")
          .length,
        conformity: calculateConformityRate(
          scopedEntries.map(entry => entry.result)
        ),
      };
      return {
        modules,
        areas,
        trends,
        filteredSummary,
        recentEntries: scopedEntries.slice(0, 12),
        filteredEntries: scopedEntries,
        planCompliance: calculatePlanCompliance(scopedTasks),
        openNcs: countOpenNonconformities(scopedNcs).open,
        criticalOpen: countOpenNonconformities(scopedNcs).criticalOpen,
        dispatchOrders,
        filters: {
          startDate: start,
          endDate: end,
          module: input?.module ?? null,
          result: input?.result ?? null,
          ncStatus: input?.ncStatus ?? null,
          taskId: input?.taskId ?? null,
          orderNumber: input?.orderNumber ?? null,
          analysisProduct: input?.analysisProduct ?? null,
          analysisClient: input?.analysisClient ?? null,
          detailSearch: input?.detailSearch ?? null,
          inspectedCollaborator: input?.inspectedCollaborator ?? null,
          verificationType: input?.verificationType ?? null,
          line: input?.line ?? null,
          productName: input?.productName ?? null,
          lot: input?.lot ?? null,
          validity: input?.validity ?? null,
          customer: input?.customer ?? null,
          samplePoint: input?.samplePoint ?? null,
          category: input?.category ?? null,
          test: input?.test ?? null,
          equipment: input?.equipment ?? null,
          location: input?.location ?? null,
          state: input?.state ?? null,
          periodicity: input?.periodicity ?? null,
          analyst: input?.analyst ?? null,
          deliveryNote: input?.deliveryNote ?? null,
          triage: input?.triage ?? null,
        },
        taskOptions,
      };
    }),

  operationalAnalytics: qualitySessionProcedure
    .input(
      z
        .object({
          module: qualityModuleSchema.optional(),
          factoryId: z.number().int().positive().optional(),
          period: z.enum(["day", "week", "month", "custom"]).default("day"),
          referenceDate: dateInput.optional(),
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
        })
        .refine(
          value => Boolean(value.startDate) === Boolean(value.endDate),
          "Indique a data inicial e a data final do intervalo."
        )
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const [
        entries,
        tasks,
        ncs,
        factoryCatalog,
        areaCatalog,
        monthlyItems,
        monthlyAssignments,
        monthlyAreaAssignments,
        monthlyAreaRows,
        nativeFragileCatalog,
      ] = await Promise.all([
        db.select().from(controlEntries),
        db.select().from(controlTasks),
        db.select().from(nonconformities),
        db.select().from(factories),
        db.select().from(areas),
        db.select().from(checklistItems),
        db.select().from(checklistItemFactories),
        db.select().from(checklistItemAreas),
        db.select().from(checklistAreas),
        db.select().from(fragileItems),
      ]);
      const fragileCatalog = resolvedFragileRoutineItems(nativeFragileCatalog, tasks, entries);
      const period = input?.period ?? "day";
      const referenceDate = input?.referenceDate ?? input?.startDate ?? new Date();
      const periodBounds = analyticsPeriodBounds(period, referenceDate, input?.startDate, input?.endDate);
      const periodStart = periodBounds.start;
      const periodEnd = periodBounds.end;
      const isWithinPeriod = (date: Date) =>
        date >= periodStart && date < periodEnd;
      const isDeletedEntry = (entry: (typeof entries)[number]) => {
        const payload = entryPayload(entry);
        const lifecycle = payload.recordLifecycle;
        return Boolean(
          lifecycle &&
            typeof lifecycle === "object" &&
            !Array.isArray(lifecycle) &&
            (lifecycle as Record<string, unknown>).status === "deleted"
        );
      };
      const activeEntries = entries.filter(entry => !isDeletedEntry(entry));
      const matchesModule = (item: { module: string }) => !input?.module || item.module === input.module;
      const matchesFactory = (item: { factoryId: number | null }) =>
        input?.factoryId === undefined || item.factoryId === input.factoryId;
      const selectedFactories = factoryCatalog.filter(factory =>
        input?.factoryId === undefined || factory.id === input.factoryId
      );
      const entriesInPeriod = activeEntries.filter(entry =>
        matchesModule(entry) && matchesFactory(entry) && isWithinPeriod(entry.completedAt)
      );
      const plannedTasks = coalesceMonthlyCycleTasks(tasks.filter(
        task => task.status !== "cancelled" && matchesModule(task) && matchesFactory(task) && isWithinPeriod(task.dueAt)
      ), task => buildPlannedCoverage(task, activeEntries, areaCatalog, monthlyItems,
        monthlyAssignments, factoryCatalog, monthlyAreaAssignments, monthlyAreaRows, fragileCatalog));
      const analysedTasks = plannedTasks.map(task => ({
        ...task,
        // Na análise histórica, o estado concluído da tarefa é a fotografia
        // persistida do fecho operacional. Recalcular contra catálogos atuais
        // pode reabrir artificialmente tarefas antigas já fechadas.
        completed: task.status === "completed" || isHistoricalPlanTaskSatisfied(
          task,
          activeEntries,
          areaCatalog,
          monthlyItems,
          monthlyAssignments,
          factoryCatalog,
          monthlyAreaAssignments,
          monthlyAreaRows,
          fragileCatalog
        ),
      }));
      const completionSummary = (items: typeof analysedTasks) => {
        const total = items.length;
        const completed = items.filter(item => item.completed).length;
        return {
          total,
          completed,
          pending: total - completed,
          rate: total ? Math.round((completed / total) * 1000) / 10 : 0,
        };
      };
      const factoryNames = new Map(
        factoryCatalog.map(factory => [factory.id, factory.name])
      );
      const completionByFactory = [
        ...selectedFactories.map(factory => ({
          factoryId: factory.id,
          label: factory.name,
          ...completionSummary(
            analysedTasks.filter(task => task.factoryId === factory.id)
          ),
        })),
        ...(analysedTasks.some(task => task.factoryId === null)
          ? [
              {
                factoryId: null,
                label: "Controlos transversais",
                ...completionSummary(
                  analysedTasks.filter(task => task.factoryId === null)
                ),
              },
            ]
          : []),
      ];
      const resultsForControl = (module: string) => {
        const moduleEntries = entriesInPeriod.filter(
          entry => entry.module === module
        );
        return {
          registrations: moduleEntries.length,
          conforming: moduleEntries.filter(entry => entry.result === "C").length,
          nonconforming: moduleEntries.filter(entry => entry.result === "NC")
            .length,
          notApplicable: moduleEntries.filter(entry => entry.result === "N/A")
            .length,
        };
      };
      const completionByControl = Array.from(
        new Set([...analysedTasks.map(task => task.module), ...entriesInPeriod.map(entry => entry.module)])
      ).map(module => ({
        module,
        ...completionSummary(
          analysedTasks.filter(task => task.module === module)
        ),
        ...resultsForControl(module),
      }));
      const resultSummary = {
        total: entriesInPeriod.length,
        conforming: entriesInPeriod.filter(entry => entry.result === "C").length,
        nonconforming: entriesInPeriod.filter(entry => entry.result === "NC")
          .length,
        notApplicable: entriesInPeriod.filter(entry => entry.result === "N/A")
          .length,
        conformity: calculateConformityRate(
          entriesInPeriod.map(entry => entry.result)
        ),
      };
      const relevantIncidences = entriesInPeriod.filter(
        entry => entry.result === "NC"
      );
      const scopedNcs = ncs.filter(nc => matchesModule(nc) && matchesFactory(nc));
      const generatedIncidenceEntries = relevantIncidences.filter(entry => {
        const payload = entryPayload(entry);
        return (
          payload.generatedNonconformity === true ||
          scopedNcs.some(nc => nc.sourceEntryId === entry.id)
        );
      });
      const incidenceStatus = ["pending", "in_progress", "completed"] as const;
      const incidenceByTreatment = incidenceStatus.map(status => ({
        status,
        total: relevantIncidences.filter(
          entry => incidenceTreatmentFromPayload(entryPayload(entry)).status === status
        ).length,
      }));
      const incidenceDecisionStatuses = [
        "pending",
        "no_nc",
        "nc_generated",
      ] as const;
      const incidenceByDecision = incidenceDecisionStatuses.map(status => ({
          status,
          total: relevantIncidences.filter(entry => {
            const payload = entryPayload(entry);
            const generatedNonconformity =
              payload.generatedNonconformity === true ||
              scopedNcs.some(nc => nc.sourceEntryId === entry.id);
            return (
              incidenceDecisionFromPayload(payload, generatedNonconformity) ===
              status
            );
          }).length,
        }));
      const ncsInPeriod = scopedNcs.filter(nc => isWithinPeriod(nc.detectedAt));
      const generatedEntryIds = new Set(
        generatedIncidenceEntries.map(entry => entry.id)
      );
      const unlinkedFormalNcsInPeriod = ncsInPeriod.filter(
        nc =>
          !Number.isInteger(nc.sourceEntryId) ||
          !generatedEntryIds.has(nc.sourceEntryId!)
      );
      const generatedNonconformityTotal =
        generatedIncidenceEntries.length + unlinkedFormalNcsInPeriod.length;
      const nonconformityStatuses = [
        "open",
        "in_progress",
        "awaiting_validation",
        "closed",
      ].map(status => ({
        status,
        total: ncsInPeriod.filter(nc => nc.status === status).length,
      }));
      const severityLevels = ["critical", "high", "medium", "low"] as const;
      const nonconformityBySeverity = severityLevels.map(severity => ({
        severity,
        total: ncsInPeriod.filter(nc => nc.severity === severity).length,
      }));
      const technicians = new Map<
        string,
        {
          profileId: number | null;
          name: string;
          title: string | null;
          entries: (typeof entriesInPeriod)[number][];
        }
      >();
      entriesInPeriod.forEach(entry => {
        const profileId = entry.registeredByProfileId ?? null;
        const name = entry.registeredByName?.trim() || "Registo sem técnico identificado";
        const key = profileId ? `profile-${profileId}` : `name-${name}`;
        const technician = technicians.get(key) ?? {
          profileId,
          name,
          title: entry.registeredByTitle ?? null,
          entries: [],
        };
        technician.entries.push(entry);
        technicians.set(key, technician);
      });
      const activityByTechnician = Array.from(technicians.values())
        .map(technician => {
          const generatedNonconformities = generatedIncidenceEntries.filter(entry => {
            const sourceEntry = entry;
            if (technician.profileId !== null) {
              return sourceEntry.registeredByProfileId === technician.profileId;
            }
            return sourceEntry.registeredByName?.trim() === technician.name;
          }).length;
          const incidences = technician.entries.filter(
            entry => entry.result === "NC"
          ).length;
          return {
            profileId: technician.profileId,
            name: technician.name,
            title: technician.title,
            total: technician.entries.length,
            conforming: technician.entries.filter(entry => entry.result === "C")
              .length,
            incidences,
            nonconforming: incidences,
            generatedNonconformities,
            conformity: calculateConformityRate(
              technician.entries.map(entry => entry.result)
            ),
          };
        })
        .sort((left, right) => right.total - left.total || left.name.localeCompare(right.name));
      const numberOfDays = Math.max(1, Math.round((periodEnd.getTime() - periodStart.getTime()) / 86_400_000));
      const activityTrend = Array.from({ length: numberOfDays }, (_, index) => {
        const dayKey = addCalendarDays(periodBounds.startKey, index);
        const dayStart = lisbonDayBoundsUtc(lisbonCalendarDateToUtc(dayKey)).start;
        const dayEnd = lisbonDayBoundsUtc(lisbonCalendarDateToUtc(addCalendarDays(dayKey, 1))).start;
        const dayEntries = entriesInPeriod.filter(
          entry => entry.completedAt >= dayStart && entry.completedAt < dayEnd
        );
        const dayTasks = analysedTasks.filter(
          task => task.dueAt >= dayStart && task.dueAt < dayEnd
        );
        return {
          label: new Intl.DateTimeFormat("pt-PT", { timeZone: "Europe/Lisbon", day: "2-digit", month: "2-digit" }).format(dayStart),
          registrations: dayEntries.length,
          incidences: dayEntries.filter(entry => entry.result === "NC").length,
          generatedNonconformities: generatedIncidenceEntries.filter(
            entry => entry.completedAt >= dayStart && entry.completedAt < dayEnd
          ).length,
          completedTasks: dayTasks.filter(task => task.completed).length,
          plannedTasks: dayTasks.length,
        };
      });
      const resultsByFactory = [
        ...selectedFactories.map(factory => ({ id: factory.id as number | null, name: factory.name })),
        ...(entriesInPeriod.some(entry => entry.factoryId === null) ? [{ id: null, name: "Sem fábrica atribuída" }] : []),
      ].map(factory => {
        const factoryEntries = entriesInPeriod.filter(entry => entry.factoryId === factory.id);
        return {
          factoryId: factory.id,
          label: factory.name,
          total: factoryEntries.length,
          conforming: factoryEntries.filter(entry => entry.result === "C").length,
          nonconforming: factoryEntries.filter(entry => entry.result === "NC").length,
          notApplicable: factoryEntries.filter(entry => entry.result === "N/A").length,
          conformity: calculateConformityRate(factoryEntries.map(entry => entry.result)),
        };
      });
      return {
        module: input?.module ?? null,
        factoryId: input?.factoryId ?? null,
        resultsByFactory,
        period,
        periodStart,
        periodEnd,
        completion: completionSummary(analysedTasks),
        completionByFactory,
        completionByControl,
        results: resultSummary,
        incidences: {
          total: relevantIncidences.length,
          byTreatment: incidenceByTreatment,
          byDecision: incidenceByDecision,
          nonconformities: {
            total: generatedNonconformityTotal,
            byStatus: nonconformityStatuses,
            bySeverity: nonconformityBySeverity,
          },
        },
        activityByTechnician,
        activityTrend,
        factories: factoryCatalog.map(factory => ({
          id: factory.id,
          name: factoryNames.get(factory.id) ?? factory.code,
        })),
      };
    }),

  listIncidenceAiGuidance: qualityManagerProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select()
      .from(incidenceAiGuidance)
      .orderBy(desc(incidenceAiGuidance.createdAt))
      .limit(50);
  }),

  teachIncidenceAi: qualityManagerProcedure
    .input(
      z.object({
        topic: z.string().trim().min(2).max(160),
        guidance: z.string().trim().min(5).max(3000),
      })
    )
    .mutation(async ({ ctx, input }) => {
      ensureJoanaQualityManager(ctx);
      const db = await requireDb();
      const created = await db.insert(incidenceAiGuidance).values({
        topic: input.topic,
        guidance: input.guidance,
        createdByProfileId: ctx.operatorProfile!.id,
        createdByName: ctx.operatorProfile!.name,
      });
      return {
        success: true,
        id: Number(created[0].insertId),
        topic: input.topic,
        guidance: input.guidance,
      };
    }),

  incidenceAiAssist: qualityManagerProcedure
    .input(
      z.object({
        question: z.string().trim().min(2).max(1600),
        incidence: incidenceAiContextSchema.optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const guidance = await db
        .select()
        .from(incidenceAiGuidance)
        .orderBy(desc(incidenceAiGuidance.createdAt))
        .limit(50);
      const guidanceText = guidance.length
        ? guidance.map(item => `- [${item.topic}] ${item.guidance}`).join("\n")
        : "Ainda não existem orientações personalizadas ensinadas pela Joana Pina.";
      const incidenceText = input.incidence
        ? JSON.stringify(input.incidence, null, 2)
        : "Não foi selecionada uma incidência específica.";
      const response = await invokeLLM({
        model: "gpt-5-mini",
        messages: [
          {
            role: "system",
            content: `És o assistente interno de gestão de Incidências do QualiControl. Responde sempre em português europeu, com linguagem técnica, clara e prática para a Responsável de Qualidade. Apoias a análise, priorização, preparação de perguntas, verificação de evidências e próximos passos; não executas alterações, não fechas incidências, não decides uma NC e não substituis a avaliação humana. Se a incidência já gerou uma Não Conformidade, recorda que o tratamento é gerido no sistema externo e não proponhas duplicar esse tratamento neste site. Não inventes requisitos, factos ou evidências. Quando a incidência for de Quebráveis, usa obrigatoriamente totalNonconformingReportsAtPoint e fragileRecurrenceHistory: indica quantas não conformidades foram registadas no mesmo ponto, explica a evolução e propõe o tratamento a confirmar pela Responsável de Qualidade. Distingue o registo inicial das reincidências e, se não houver histórico suficiente, declara essa limitação. Se o contexto tiver relationship, respeita a classificação explícita da Responsável: «related» limita a análise ao respetivo grupo e «isolated» impede inferir uma causa comum sem nova evidência. Usa as orientações da Joana Pina como preferências operacionais, mas assinala quando uma orientação não é suficiente ou entra em conflito com os dados.\n\nOrientações aprendidas da Joana Pina:\n${guidanceText}`,
          },
          {
            role: "user",
            content: `Pedido da Responsável de Qualidade:\n${input.question}\n\nContexto da incidência:\n${incidenceText}`,
          },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "incidence_ai_assistance",
            strict: true,
            schema: incidenceAiResponseSchema,
          },
        },
        maxTokens: 1400,
      });
      const content = llmContentToText(response.choices?.[0]?.message.content);
      try {
        const parsed = parseLlmJsonObject(content);
        const answer = textField(parsed.answer);
        if (!answer) throw new Error("empty answer");
        return {
          answer,
          suggestions: stringList(parsed.suggestions, 5),
          risks: stringList(parsed.risks, 5),
          questions: stringList(parsed.questions, 4),
        };
      } catch {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "O assistente não conseguiu preparar uma resposta. Tente novamente.",
        });
      }
    }),

  qualityManagerAiBriefing: qualityManagerProcedure
    .input(
      z
        .object({
          module: qualityModuleSchema.optional(),
          operationalDate: dateInput.optional(),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      return buildQualityManagerAiBriefing(db, {
        module: input?.module,
        operationalDate: input?.operationalDate,
      });
    }),

  qualityManagerReconcileConsistency: qualityManagerProcedure.mutation(
    async () => {
      const db = await requireDb();
      const repaired = await reconcilePendingQualityTasks(db);
      return {
        success: true,
        repairedCount: repaired.length,
        repaired,
      };
    }
  ),

  qualityManagerAiAssist: qualityManagerProcedure
    .input(
      z.object({
        question: z.string().trim().min(2).max(1600),
        module: qualityModuleSchema.optional(),
        operationalDate: dateInput.optional(),
        conversation: z
          .array(
            z.object({
              role: z.enum(["user", "assistant"]),
              content: z.string().trim().min(1).max(2400),
            })
          )
          .max(12)
          .optional(),
      })
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [briefing, guidance] = await Promise.all([
        buildQualityManagerAiBriefing(db, {
          module: input.module,
          operationalDate: input.operationalDate,
        }),
        db
          .select()
          .from(incidenceAiGuidance)
          .orderBy(desc(incidenceAiGuidance.createdAt))
          .limit(50),
      ]);
      const guidanceText = guidance.length
        ? guidance.map(item => `- [${item.topic}] ${item.guidance}`).join("\n")
        : "Ainda não existem orientações personalizadas ensinadas pela Joana Pina.";
      const conversationMessages = (input.conversation ?? []).map(message => ({
        role: message.role,
        content: message.content,
      }));
      let response: Awaited<ReturnType<typeof invokeLLM>> | undefined;
      try {
        response = await invokeLLM({
          model: "gpt-5-mini",
          messages: [
            {
              role: "system",
              content: `És o Copiloto de Qualidade do QualiControl, um assistente de IA integrado para conversar com a Responsável de Qualidade. Analisa qualquer pergunta ou dúvida que ela coloque — operacional, técnica, de planeamento, de incidências ou de interpretação dos resultados — e responde diretamente ao que foi perguntado, sem te limitares a repetir as prioridades do painel. Responde sempre em português europeu, com linguagem clara, prática e adequada ao contexto. Quando a pergunta for ambígua, pede uma clarificação objetiva; quando não existirem dados suficientes, declara essa limitação e indica o que deve ser confirmado. Apoias a análise e a decisão, mas não executas alterações, não publicas planos, não fechas registos, não atribuis responsáveis e não decides uma NC. Não inventes dados, requisitos ou evidências.

Usa o briefing operacional fornecido como fonte de verdade. Distingue sempre: (1) um resultado histórico já registado; (2) a completitude do Plano do Dia da data; e (3) a autorização para introduzir um novo registo. A regra aprendida para esta correção é obrigatória: uma tarefa só pode ser considerada concluída quando a cobertura canónica da própria tarefa, módulo, fábrica e data está completa; registos de outra tarefa, de outra fábrica ou apenas coincidentes por data não podem fechar a tarefa. Por isso, uma fábrica nunca deve aparecer a 100% se existir uma tarefa da mesma fábrica ainda pendente. Antes de apresentar prioridades, o sistema já reconcilia automaticamente tarefas pendentes cuja cobertura canónica própria esteja completa; considera essa reconciliação uma correção de estado, não uma alteração de verificações, resultados, incidências, NC ou planos. Se encontrares uma divergência que não cumpra esta prova, trata-a como incoerência a confirmar e não a corrijas. Se o módulo selecionado mostrar resultados mas nenhum plano para a data, explica que não é uma pendência automática e recomenda confirmar o planeamento antes de publicar ou corrigir o plano. Incidências que já geraram NC são geridas externamente: não proponhas tratamento duplicado neste site.

Orientações aprendidas da Joana Pina:
${guidanceText}`,
            },
            ...conversationMessages,
            {
              role: "user",
              content: `Nova pergunta da Responsável de Qualidade:\n${input.question}\n\nBriefing operacional atual:\n${JSON.stringify(briefing, null, 2)}`,
            },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "quality_manager_copilot",
              strict: true,
              schema: qualityManagerAiResponseSchema,
            },
          },
          reasoning: { effort: "minimal" },
          maxTokens: 1600,
        });
      } catch {
        response = undefined;
      }
      const content = llmContentToText(response?.choices?.[0]?.message.content);
      try {
        const parsed = parseLlmJsonObject(content);
        const answer = textField(parsed.answer);
        if (!answer) throw new Error("empty answer");
        return {
          answer,
          nextSteps: stringList(parsed.nextSteps, 5),
          cautions: stringList(parsed.cautions, 4),
          questions: stringList(parsed.questions, 4),
        };
      } catch {
        try {
          const fallback = await invokeLLM({
            model: "gpt-5-mini",
            messages: [
              {
                role: "system",
                content:
                  "És o Copiloto de Qualidade do QualiControl. Responde em português europeu, de forma clara e prática, à pergunta da Responsável de Qualidade. Usa apenas os dados fornecidos, declara qualquer limitação e não alteres registos nem decidas NC. Responde apenas com texto, sem JSON.",
              },
              {
                role: "user",
                content: `Pergunta: ${input.question}\n\nResumo operacional disponível:\n${JSON.stringify(briefing, null, 2)}`,
              },
            ],
            reasoning: { effort: "minimal" },
            maxTokens: 900,
          });
          const fallbackAnswer = llmContentToText(
            fallback.choices?.[0]?.message.content
          ).trim();
          if (fallbackAnswer) {
            return {
              answer: fallbackAnswer,
              nextSteps: [],
              cautions: ["Resposta de recuperação: confirme os detalhes no painel antes de agir."],
              questions: [],
            };
          }
        } catch {
          // Preserve the user-facing error below when both response paths fail.
        }
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "O copiloto não conseguiu preparar uma resposta. Tente novamente.",
        });
      }
    }),

  initializeChecklist: qualityManagerProcedure.mutation(async ({ ctx }) => {
    const db = await requireDb();
    const defaultAreaId = await ensureChecklistArea(
      db,
      "Geral",
      ctx.user!.openId
    );
    const existing = await db.select().from(checklistItems);
    const existingLabels = new Set(existing.map(item => item.label.trim()));
    const missingLabels = MONTHLY_CHECKLIST_TEMPLATE.filter(
      label => !existingLabels.has(label)
    );
    if (!missingLabels.length) return { success: true, created: 0 };

    const nextSortOrder =
      Math.max(0, ...existing.map(item => item.sortOrder ?? 0)) + 1;
    const inserted = await db
      .insert(checklistItems)
      .values(
        missingLabels.map((label, index) => ({
          area: "Geral",
          label,
          sortOrder: nextSortOrder + index,
          active: "true" as const,
          createdBy: ctx.user!.openId,
        }))
      )
      .$returningId();
    await db
      .insert(checklistItemAreas)
      .values(
        inserted.map(item => ({
          checklistItemId: item.id,
          checklistAreaId: defaultAreaId,
        }))
      );
    await db
      .insert(checklistItemFactories)
      .values(
        inserted.flatMap(item =>
          [1, 2, 3].map(factoryId => ({
            checklistItemId: item.id,
            factoryId,
          }))
        )
      );
    return { success: true, created: missingLabels.length };
  }),
});
