import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { controlEntries, controlTasks, factories, fragileItems, qualityPanelAccess, qualityPinProfiles } from "../drizzle/schema";
import { catalogueForTask, type CatalogPoint, type ControlCatalog } from "../shared/control-catalog";
import { fragileRoutineEntryDueDate, getFragileRoutinePeriod, isFragileRoutineEntry, listFragileRoutinePeriods } from "../shared/fragile-routine";
import { lisbonCalendarDateToUtc, lisbonDateInputValue } from "../shared/lisbon-time";
import { getControlCatalog, saveControlCatalog, type ControlCatalogActor } from "./control-catalog.service";
import { fragileInspectionDueDate } from "./quality.logic";

/** Adoption affects only unpublished cycles. An explicit RQ effective date overrides it. */
export const FRAGILE_ROUTINE_POLICY_START = "2026-11-27";
type Profile = { id: number; role: string; name: string; active?: string };
type RowRecord = Record<string, any>;
export type FragileRoutineCoverageRow = {
  id: string; itemId: number; factoryId: number; name: string; location: string;
  periodicity: "D" | "S" | "Q" | "M"; periodKey: string; periodStart: string;
  periodEnd: string; dueDate: string; windowStartDate: string;
  status: "unplanned" | "planned" | "completed" | "overdue";
  plannedTaskId?: number; completedEntryId?: number; responsibleProfileId: number | null;
  substituteProfileId: number | null; responsibleName: string | null; substituteName: string | null;
  canInspect: boolean; legacyPlan?: boolean; routineAnchorDate?: string | null;
};
export type FragileRoutineCoverageInput = { factoryId?: number; referenceDate?: Date; horizon?: "week" | "month" };
export const fragileRoutinePayload = (entry: { payload?: unknown }): RowRecord =>
  entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload) ? entry.payload as RowRecord : {};
const day = (value: Date | string) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : lisbonDateInputValue(new Date(value));
const alive = (entry: RowRecord) => !fragileRoutinePayload(entry).deletedAt && fragileRoutinePayload(entry).recordLifecycle?.status !== "deleted";
const invalid = (message: string): never => { throw new TRPCError({ code: "BAD_REQUEST", message }); };
const forbidden = (message: string): never => { throw new TRPCError({ code: "FORBIDDEN", message }); };
const slot = (id: number) => JSON.stringify(["fragile", id]);
export const fragileRoutineRowId = (factoryId: number, itemId: number, dueDate: string) => `fragile:${factoryId}:${itemId}:${dueDate}`;
function addDays(key: string, days: number) {
  const date = lisbonCalendarDateToUtc(key); date.setUTCDate(date.getUTCDate() + days); return day(date);
}
export function fragileRoutineSettings(point: CatalogPoint, native?: RowRecord) {
  const created = native?.createdAt ? day(native.createdAt) : FRAGILE_ROUTINE_POLICY_START;
  const requestedEffective = point.routineEffectiveFrom ?? native?.routineEffectiveFrom ?? FRAGILE_ROUTINE_POLICY_START;
  return { ...native, ...point, periodicity: point.periodicity ?? native?.periodicity ?? "M",
    routineEffectiveFrom: created > day(requestedEffective) ? created : day(requestedEffective),
    anticipationBusinessDays: point.anticipationBusinessDays ?? native?.anticipationBusinessDays ?? 0 };
}
function horizonBounds(reference: string, horizon: "week" | "month") {
  if (horizon === "month") {
    const start = `${reference.slice(0, 7)}-01`;
    const date = lisbonCalendarDateToUtc(start); date.setUTCMonth(date.getUTCMonth() + 1);
    return { start, end: addDays(day(date), -1) };
  }
  const weekday = lisbonCalendarDateToUtc(reference).getUTCDay();
  const start = addDays(reference, -((weekday + 6) % 7)); return { start, end: addDays(start, 6) };
}
function activePlan(task: RowRecord) {
  return task.module === "fragile_items" && task.area === "Plano do Dia" && task.status !== "cancelled" && !task.sourceEntryId;
}
export function inferredFragileRoutineAnchor(point: CatalogPoint, tasks: RowRecord[], entries: RowRecord[]) {
  if (point.routineAnchorDate) return point.routineAnchorDate;
  const itemId = Number(point.id);
  const dates = tasks.filter(task => activePlan(task) && point.factoryIds.includes(task.factoryId) && day(task.dueAt) < FRAGILE_ROUTINE_POLICY_START && (
    Array.isArray(task.plannedCoverage) ? task.plannedCoverage.includes(slot(itemId)) : task.catalogSnapshot?.points?.some((candidate: CatalogPoint) => Number(candidate.id) === itemId && candidate.active)
  )).map(task => day(task.dueAt));
  for (const entry of entries) {
    const payload = fragileRoutinePayload(entry);
    if (entry.module === "fragile_items" && point.factoryIds.includes(entry.factoryId) && Number(payload.fragileItemId) === itemId && payload.inspectionKind !== "additional" && payload.inspectionKind !== "followup" && payload.plannedDate && day(payload.plannedDate) < FRAGILE_ROUTINE_POLICY_START)
      dates.push(day(payload.plannedDate));
  }
  return dates.sort().at(-1) ?? FRAGILE_ROUTINE_POLICY_START;
}
/** Frozen slots take precedence. For pre-slot plans preserve their historic applicability. */
export function fragilePlanItemIds(task: RowRecord, catalog: ControlCatalog, nativeItems: RowRecord[], entries: RowRecord[]) {
  if (Array.isArray(task.plannedCoverage)) return Array.from(new Set<number>(task.plannedCoverage.flatMap((value: string) => {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) && parsed[0] === "fragile" && Number.isInteger(Number(parsed[1])) ? [Number(parsed[1])] : []; } catch { return []; }
  })));
  const snapshot = catalogueForTask(task, catalog);
  return snapshot.points.filter(point => point.active && point.factoryIds.includes(task.factoryId)).filter(point => {
    const settings = fragileRoutineSettings(point, nativeItems.find(item => item.id === Number(point.id)));
    const previous = entries.filter(entry => entry.module === "fragile_items" && entry.factoryId === task.factoryId && Number(fragileRoutinePayload(entry).fragileItemId) === Number(point.id) && alive(entry) && isFragileRoutineEntry(entry))
      .map(entry => fragileRoutineEntryDueDate(entry, settings)).filter((key): key is string => Boolean(key) && key! < day(task.dueAt)).sort().at(-1);
    return day(fragileInspectionDueDate(settings.periodicity, previous ? lisbonCalendarDateToUtc(previous) : null, new Date(task.dueAt), settings)) <= day(task.dueAt);
  }).map(point => Number(point.id)).filter(Number.isInteger);
}
export function profileHasFragileAccess(profile: Profile, access: RowRecord[]) {
  if (profile.role === "manager") return true;
  const row = access.find(item => item.profileId === profile.id);
  return !row || (Array.isArray(row.allowedPanels) && row.allowedPanels.includes("operational_controls"));
}
function validateProfiles(ids: number[], profiles: Profile[], access: RowRecord[]) {
  if (new Set(ids).size !== ids.length) invalid("Não repita os perfis selecionados.");
  for (const id of ids) {
    const profile = profiles.find(item => item.id === id);
    if (!profile || profile.active !== "true" || profile.role === "viewer" || !profileHasFragileAccess(profile, access))
      invalid("Selecione responsáveis ativos com permissão para os Controlos Operacionais.");
  }
}
export function buildFragileRoutineCoverage(data: {
  catalog: ControlCatalog; items: RowRecord[]; entries: RowRecord[]; tasks: RowRecord[];
  factories: RowRecord[]; profiles: Profile[]; access: RowRecord[];
}, input: FragileRoutineCoverageInput = {}, profile?: Profile) {
  // Inferred references are read-only and fixed to pre-adoption evidence, never new extras.
  data = { ...data, catalog: { ...data.catalog, points: data.catalog.points.map(point => point.periodicity === "Q" && !point.routineAnchorDate ? { ...point, routineAnchorDate: inferredFragileRoutineAnchor(point, data.tasks, data.entries) } : point) } };
  const reference = day(input.referenceDate ?? new Date());
  const bounds = horizonBounds(reference, input.horizon ?? "week");
  const plans = data.tasks.filter(activePlan);
  const planItems = new Map(plans.map(task => [task.id, fragilePlanItemIds(task, data.catalog, data.items, data.entries)]));
  const entryIndex = new Map<string, RowRecord[]>();
  for (const entry of data.entries) {
    if (entry.module !== "fragile_items" || !alive(entry) || !isFragileRoutineEntry(entry)) continue;
    const key = `${entry.factoryId}:${Number(fragileRoutinePayload(entry).fragileItemId)}`;
    entryIndex.set(key, [...(entryIndex.get(key) ?? []), entry]);
  }
  const rows = new Map<string, FragileRoutineCoverageRow>();
  const canAccess = Boolean(profile && profile.role !== "viewer" && profileHasFragileAccess(profile, data.access));
  const visibleFactories = data.factories.filter(factory => (!input.factoryId || factory.id === input.factoryId) && factory.active !== "false");
  let truncated = false;
  const makeRow = (point: CatalogPoint, factoryId: number, period: ReturnType<typeof getFragileRoutinePeriod>, task?: RowRecord, legacyPlan = false, rowCatalog = data.catalog) => {
    if (task) {
      rowCatalog = catalogueForTask(task, data.catalog);
      point = rowCatalog.points.find(candidate => candidate.id === point.id) ?? point;
    }
    const itemId = Number(point.id); if (!Number.isInteger(itemId)) return;
    const settings = fragileRoutineSettings(point, data.items.find(item => item.id === itemId));
    const relevant = entryIndex.get(`${factoryId}:${itemId}`) ?? [];
    const completed = relevant.find(entry => {
      const payload = fragileRoutinePayload(entry);
      const linked = Number(payload.plannedTaskId);
      // Explicit late linkage NEVER completes the newer current period.
      if (linked > 0) {
        if (task?.id === linked) return true;
        const legacyTask = plans.find(candidate => candidate.id === linked && candidate.factoryId === factoryId);
        // Monthly historic plans can have been due on the 28th: keep the exact
        // plan, but do not fabricate another routine at that month's last day.
        // Never apply this alias to S/Q (Monday must not suppress Friday).
        return !task && settings.periodicity === "M" && Boolean(legacyTask && day(legacyTask.dueAt).slice(0, 7) === period.startDate.slice(0, 7) && planItems.get(legacyTask.id)?.includes(itemId));
      }
      return fragileRoutineEntryDueDate(entry, settings) === period.dueDate;
    });
    const responsibleProfileId = point.responsibleProfileId ?? null;
    const substituteProfileId = point.substituteProfileId ?? null;
    const assigned = task && (profile?.role === "manager" || task.assigneeProfileIds?.includes(profile?.id));
    const row: FragileRoutineCoverageRow = {
      id: fragileRoutineRowId(factoryId, itemId, period.dueDate), itemId, factoryId,
      name: point.label, location: rowCatalog.areas.find(area => point.areaIds.includes(area.id) && area.factoryIds.includes(factoryId))?.name ?? point.section ?? "",
      periodicity: settings.periodicity, periodKey: period.key, periodStart: period.startDate,
      periodEnd: period.endDate, dueDate: period.dueDate, windowStartDate: period.windowStartDate,
      status: completed ? "completed" : period.dueDate < reference ? "overdue" : task ? "planned" : "unplanned",
      ...(task ? { plannedTaskId: task.id } : {}), ...(completed ? { completedEntryId: completed.id } : {}),
      responsibleProfileId, substituteProfileId,
      responsibleName: data.profiles.find(item => item.id === responsibleProfileId)?.name ?? null,
      substituteName: data.profiles.find(item => item.id === substituteProfileId)?.name ?? null,
      canInspect: Boolean(canAccess && task && assigned && !completed && reference >= period.windowStartDate),
      routineAnchorDate: settings.periodicity === "Q" ? settings.routineAnchorDate ?? inferredFragileRoutineAnchor(point, data.tasks, data.entries) : null,
      ...(legacyPlan ? { legacyPlan: true } : {}),
    };
    const existing = rows.get(row.id);
    if (!existing || (!existing.plannedTaskId && task) || (!existing.completedEntryId && completed)) rows.set(row.id, row);
  };
  for (const factory of visibleFactories) for (const point of data.catalog.points.filter(point => point.active && point.factoryIds.includes(factory.id))) {
    const settings = fragileRoutineSettings(point, data.items.find(item => item.id === Number(point.id)));
    const effective = day(settings.routineEffectiveFrom);
    // Retain all incomplete cycles since activation, not just the displayed week/month.
    // A large history is explicit rather than silently swallowed by calendar limits.
    let from = effective < bounds.start ? effective : bounds.start;
    while (from <= bounds.end) {
      const to = addDays(from, 365) < bounds.end ? addDays(from, 365) : bounds.end;
      const periods = listFragileRoutinePeriods(settings, from, to);
      for (const period of periods) {
        if (period.dueDate < effective) continue;
        const task = plans.find(task => task.factoryId === factory.id && day(task.dueAt) === period.dueDate && planItems.get(task.id)?.includes(Number(point.id)));
        const legacyMonthly = !task && settings.periodicity === "M" ? plans.find(task => task.factoryId === factory.id && day(task.dueAt).slice(0, 7) === period.startDate.slice(0, 7) && planItems.get(task.id)?.includes(Number(point.id))) : undefined;
        // A published monthly cycle is already planned, even with a noncanonical
        // legacy date. It is rendered below with that exact immutable date.
        if (!legacyMonthly) makeRow(point, factory.id, period, task);
      }
      from = addDays(to, 1);
      if (rows.size > 100_000) { truncated = true; break; }
    }
  }
  // Published historic tasks survive effective-date cuts, deactivation and rule changes.
  for (const task of plans) {
    if ((input.factoryId && task.factoryId !== input.factoryId) || day(task.dueAt) > bounds.end) continue;
    const snapshot = catalogueForTask(task, data.catalog);
    for (const itemId of planItems.get(task.id) ?? []) {
      const point = snapshot.points.find(point => Number(point.id) === itemId) ?? data.catalog.points.find(point => Number(point.id) === itemId);
      if (!point) continue;
      const settings = fragileRoutineSettings({ ...point, routineAnchorDate: point.routineAnchorDate ?? inferredFragileRoutineAnchor(point, data.tasks, data.entries) }, data.items.find(item => item.id === itemId));
      const canonical = getFragileRoutinePeriod(settings, day(task.dueAt));
      const period = { ...canonical, dueDate: day(task.dueAt), windowStartDate: canonical.dueDate === day(task.dueAt) ? canonical.windowStartDate : day(task.dueAt) };
      makeRow(point, task.factoryId, period, task, canonical.dueDate !== day(task.dueAt) || day(task.dueAt) < day(settings.routineEffectiveFrom), snapshot);
    }
  }
  const result = Array.from(rows.values()).filter(row => row.status !== "completed" || row.dueDate >= bounds.start).sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.factoryId - b.factoryId || a.name.localeCompare(b.name, "pt-PT"));
  const counts = { total: result.length, unplanned: 0, planned: 0, completed: 0, overdue: 0 };
  for (const row of result) counts[row.status]++;
  return { rows: result, counts, catalogRevision: data.catalog.revision, ...(truncated ? { truncated } : {}) };
}
export async function loadFragileRoutineData(db: any) {
  const [catalog, items, entries, tasks, factoryRows, profiles, access] = await Promise.all([
    getControlCatalog(db, "fragile_items"), db.select().from(fragileItems), db.select().from(controlEntries).where(eq(controlEntries.module, "fragile_items")),
    db.select().from(controlTasks).where(eq(controlTasks.module, "fragile_items")), db.select().from(factories), db.select().from(qualityPinProfiles), db.select().from(qualityPanelAccess),
  ]);
  catalog.points = catalog.points.map(point => point.periodicity === "Q" && !point.routineAnchorDate ? { ...point, routineAnchorDate: inferredFragileRoutineAnchor(point, tasks, entries) } : point);
  return { catalog, items, entries, tasks, factories: factoryRows, profiles, access };
}
export async function fragileRoutineCoverage(db: any, input: FragileRoutineCoverageInput, profile: Profile) {
  const data = await loadFragileRoutineData(db);
  if (!profileHasFragileAccess(profile, data.access)) forbidden("Não tem acesso aos Controlos Operacionais.");
  if (input.factoryId && !data.factories.some((factory: RowRecord) => factory.id === input.factoryId && factory.active !== "false")) invalid("Fábrica inválida ou inativa.");
  return buildFragileRoutineCoverage(data, input, profile);
}
export async function publishFragileRoutineBatch(db: any, input: FragileRoutineCoverageInput & { factoryId: number; horizon: "week" | "month"; rowIds: string[]; assigneeProfileIds: number[] }, profile: Profile, actor: ControlCatalogActor) {
  if (profile.role !== "manager") forbidden("Apenas a Responsável de Qualidade pode publicar rotinas.");
  return db.transaction(async (tx: any) => {
    // Stable factory row serializes concurrent publications across all server processes.
    // Re-read AFTER obtaining the lock; never mutate old published snapshots/coverage.
    const factory = (await tx.select().from(factories).where(eq(factories.id, input.factoryId)).for("update"))[0];
    if (!factory || factory.active !== "true") invalid("Fábrica inválida ou inativa.");
    const data = await loadFragileRoutineData(tx);
    validateProfiles(input.assigneeProfileIds, data.profiles, data.access);
    const coverage = buildFragileRoutineCoverage(data, input, profile);
    const ids = Array.from(new Set(input.rowIds));
    const selected = ids.map(id => coverage.rows.find(row => row.id === id) ?? invalid("A seleção contém um período inválido ou fora da cobertura. Atualize a pré-visualização."));
    const groups = new Map<string, FragileRoutineCoverageRow[]>();
    let skipped = input.rowIds.length - ids.length;
    for (const row of selected) {
      if (row.plannedTaskId || row.status === "completed") { skipped++; continue; }
      const assigned = [row.responsibleProfileId, row.substituteProfileId].filter((id): id is number => id !== null);
      validateProfiles(assigned, data.profiles, data.access);
      groups.set(row.dueDate, [...(groups.get(row.dueDate) ?? []), row]);
    }
    const taskIds: number[] = []; let created = 0;
    for (const [dueDate, rows] of Array.from(groups.entries())) {
      const parent = data.tasks.filter(activePlan).find((task: RowRecord) => task.factoryId === input.factoryId && day(task.dueAt) === dueDate && !task.parentTaskId);
      const assigneeProfileIds = Array.from(new Set(rows.flatMap(row => row.responsibleProfileId !== null || row.substituteProfileId !== null ? [row.responsibleProfileId, row.substituteProfileId].filter((id): id is number => id !== null) : input.assigneeProfileIds)));
      if (!assigneeProfileIds.length) invalid("Selecione pelo menos um responsável para publicar o plano.");
      const result = await tx.insert(controlTasks).values({
        module: "fragile_items", title: parent ? "Adenda — Rotina de Quebráveis" : "Rotina de Quebráveis", area: "Plano do Dia",
        factoryId: input.factoryId, dueAt: lisbonCalendarDateToUtc(dueDate), status: "pending",
        responsible: data.profiles.filter((item: Profile) => assigneeProfileIds.includes(item.id)).map((item: Profile) => item.name).join(", ").slice(0, 120),
        assigneeProfileIds, plannedCoverage: rows.map(row => slot(row.itemId)),
        catalogSnapshot: structuredClone(data.catalog), parentTaskId: parent?.id ?? null,
        planRevision: parent ? Math.max(...data.tasks.filter((task: RowRecord) => task.id === parent.id || task.parentTaskId === parent.id).map((task: RowRecord) => task.planRevision ?? 1)) + 1 : 1,
        description: `Publicação manual RQ; ${rows.length} ponto(s).`, createdBy: actor.openId,
      });
      const taskId = Number(result?.[0]?.insertId ?? result?.insertId);
      if (!Number.isInteger(taskId) || taskId <= 0) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Não foi possível confirmar a tarefa publicada." });
      taskIds.push(taskId); created++;
    }
    return { created, skipped, taskIds };
  });
}
export async function updateFragileRoutine(db: any, input: {
  itemId: number; expectedRevision: number; reason: string; routineAnchorDate?: string | null;
  routineEffectiveFrom?: string | null; anticipationBusinessDays: number;
  responsibleProfileId: number | null; substituteProfileId: number | null;
}, actor: ControlCatalogActor) {
  const data = await loadFragileRoutineData(db);
  const point = data.catalog.points.find((point: CatalogPoint) => Number(point.id) === input.itemId);
  if (!point) throw new TRPCError({ code: "NOT_FOUND", message: "Ponto de Quebráveis não encontrado." });
  validateProfiles([input.responsibleProfileId, input.substituteProfileId].filter((id): id is number => id !== null), data.profiles, data.access);
  const { itemId, expectedRevision, reason, ...settings } = input;
  const catalog = { ...data.catalog, points: data.catalog.points.map((candidate: CatalogPoint) => candidate.id === point.id ? { ...candidate, ...settings } : candidate) };
  const next = await saveControlCatalog(db, { catalog, expectedRevision, reason }, actor);
  return { revision: next.revision };
}
/** Dedicated write boundary: extras need module/factory access, never a plan; routines do. */
export async function authorizeFragileRoutineEntry(db: any, input: { factoryId?: number; plannedTaskId?: number; payload: RowRecord; performedAt?: string; result?: string }, profile: Profile) {
  const data = await loadFragileRoutineData(db);
  if (profile.role === "viewer" || !profileHasFragileAccess(profile, data.access)) forbidden("Não tem permissão para registar verificações de Quebráveis.");
  if (!input.factoryId || !data.factories.some((factory: RowRecord) => factory.id === input.factoryId && factory.active === "true")) invalid("Selecione uma fábrica ativa.");
  const itemId = Number(input.payload.fragileItemId);
  if (!Number.isInteger(itemId) || itemId <= 0) invalid("Selecione um ponto de Quebráveis válido.");
  const kind = input.payload.inspectionKind ?? "routine";
  if (!["routine", "additional", "followup"].includes(kind)) invalid("Tipo de verificação inválido.");
  const today = day(new Date());
  const actualDate = input.performedAt ?? input.payload.actualVerificationDate ?? today;
  if (typeof actualDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(actualDate) || day(lisbonCalendarDateToUtc(actualDate)) !== actualDate || actualDate > today) invalid("A data real da verificação é inválida ou futura.");
  let task: RowRecord | null = null;
  if (kind !== "additional") {
    const requestedId = input.plannedTaskId ?? Number(input.payload.plannedTaskId);
    const candidates = data.tasks.filter((task: RowRecord) => activePlan(task) && task.factoryId === input.factoryId && fragilePlanItemIds(task, data.catalog, data.items, data.entries).includes(itemId) && (profile.role === "manager" || task.assigneeProfileIds?.includes(profile.id)));
    task = requestedId > 0 ? candidates.find((task: RowRecord) => task.id === requestedId) ?? null : kind === "followup" ? null : candidates.filter((task: RowRecord) => day(task.dueAt) === today)[0] ?? null;
    if (kind === "routine" && !task) forbidden("Esta rotina precisa de uma tarefa publicada e atribuída. Pode registar uma verificação adicional sem criar um plano.");
    if (kind === "followup") {
      const source = data.entries.find((entry: RowRecord) => entry.id === Number(input.payload.sourceEntryId) && entry.module === "fragile_items" && entry.factoryId === input.factoryId && Number(fragileRoutinePayload(entry).fragileItemId) === itemId && alive(entry));
      if (!source || source.result !== "NC") invalid("O seguimento deve estar ligado à incidência de origem deste ponto e fábrica.");
      if (requestedId > 0 && !task) forbidden("A tarefa de rotina associada ao seguimento é inválida ou não está atribuída.");
    }
  }
  const catalog = catalogueForTask(task, data.catalog);
  const point = catalog.points.find((point: CatalogPoint) => Number(point.id) === itemId && point.factoryIds.includes(input.factoryId!) && (point.active || Boolean(task)));
  if (!point) invalid("O ponto não pertence ao catálogo aplicável a esta fábrica.");
  const settings = fragileRoutineSettings({ ...point!, routineAnchorDate: point!.routineAnchorDate ?? inferredFragileRoutineAnchor(point!, data.tasks, data.entries) }, data.items.find((item: RowRecord) => item.id === itemId));
  const period = getFragileRoutinePeriod(settings, task ? day(task.dueAt) : actualDate);
  const dueDate = task ? day(task.dueAt) : null;
  const windowStart = dueDate && dueDate !== period.dueDate ? dueDate : period.windowStartDate;
  if (task && actualDate < windowStart) forbidden("A verificação está fora da janela de antecipação autorizada pela Responsável de Qualidade.");
  const sameDay = data.entries.filter((entry: RowRecord) => entry.module === "fragile_items" && entry.factoryId === input.factoryId && Number(fragileRoutinePayload(entry).fragileItemId) === itemId && alive(entry) && (fragileRoutinePayload(entry).actualVerificationDate ?? day(entry.completedAt)) === actualDate);
  for (const existing of sameDay) {
    const stored = fragileRoutinePayload(existing);
    const distinctLink = input.payload.inspectionKind != null && stored.inspectionKind != null && (
      Boolean(task && Number(stored.plannedTaskId) !== task.id) || (!task && kind !== stored.inspectionKind)
    );
    const result = input.result ?? (input.payload.state === "Íntegro" ? "C" : input.payload.state === "Danificado" || input.payload.state === "Em falta" ? "NC" : undefined);
    const sameState = input.payload.state && stored.state ? input.payload.state === stored.state : result !== undefined && result === existing.result;
    if (!distinctLink || !sameState)
      throw new TRPCError({ code: "CONFLICT", message: distinctLink ? "Já existe uma observação diferente deste ponto na mesma data. Reveja o registo existente antes de associar outra rotina." : "Este ponto de Quebráveis já foi verificado nesta data e vínculo. Utilize o registo existente." });
  }
  const alreadyCompleted = task && data.entries.some((entry: RowRecord) => alive(entry) && entry.module === "fragile_items" && entry.factoryId === input.factoryId && Number(fragileRoutinePayload(entry).fragileItemId) === itemId && isFragileRoutineEntry(entry) && Number(fragileRoutinePayload(entry).plannedTaskId) === task!.id);
  if (alreadyCompleted) throw new TRPCError({ code: "CONFLICT", message: "Este ponto já cumpriu a rotina desta tarefa. Use o registo adicional para uma nova observação." });
  const payload: RowRecord = { ...input.payload, fragileItemId: itemId, inspectionKind: kind,
    routineDueDate: task ? dueDate : null, plannedTaskId: task?.id ?? null,
    plannedDate: task ? new Date(task.dueAt).toISOString() : null,
    periodKey: task ? period.key : null, periodStart: task ? period.startDate : null, periodEnd: task ? period.endDate : null,
    actualVerificationDate: actualDate, periodicity: settings.periodicity };
  if (kind === "additional") { delete payload.sourceEntryId; delete payload.followUpTaskId; delete payload.taskId; }
  return { allowed: true, reason: "Verificação autorizada.", task, catalog, point: point!, payload,
    actualDate, isPreviousPending: Boolean(dueDate && dueDate < today), isFuturePlanned: Boolean(dueDate && dueDate > today) };
}
