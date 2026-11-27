import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { controlEntries, controlTasks, factories, fragileItems, qualityPanelAccess, qualityPinProfiles } from "../drizzle/schema";
import type { CatalogPoint, ControlCatalog } from "../shared/control-catalog";
import { lisbonCalendarDateToUtc as date, lisbonDateInputValue } from "../shared/lisbon-time";
import { fragileInspectionDueDate } from "./quality.logic";
import { getDb } from "./db";
import { getControlCatalog, saveControlCatalog } from "./control-catalog.service";
import { authorizeFragileRoutineEntry, buildFragileRoutineCoverage, fragileRoutineRowId } from "./fragile-routine.service";
import { completedCoverageSlots, entryMatchesPlannedTask, qualityRouter } from "./routers/quality";
import type { TrpcContext } from "./_core/context";

vi.mock("./db", () => ({ getDb: vi.fn() }));
vi.mock("./control-catalog.service", async original => ({
  ...(await original<typeof import("./control-catalog.service")>()),
  getControlCatalog: vi.fn(), saveControlCatalog: vi.fn(),
}));
vi.mock("./storage", () => ({ storagePut: vi.fn(), storageGetSignedUrl: vi.fn() }));
vi.mock("./_core/llm", () => ({ invokeLLM: vi.fn() }));

type RecordRow = Record<string, any>;
const manager = { id: 9, name: "RQ", title: "Qualidade", role: "manager" as const, active: "true" };
const technician = { id: 1, name: "Técnico", title: "Qualidade", role: "technician" as const, active: "true" };
const viewer = { id: 2, name: "Gestão", title: "Gestão", role: "viewer" as const, active: "true" };
function ctx(role: "manager" | "technician" | "viewer" = "manager"): TrpcContext {
  return { user: null, operatorProfile: role === "manager" ? manager : role === "viewer" ? viewer : technician,
    req: {} as TrpcContext["req"], res: {} as TrpcContext["res"] };
}
const point = (id = 11, overrides: Partial<CatalogPoint> = {}): CatalogPoint => ({
  id: String(id), label: `Vidro ${id}`, section: "Produção", areaIds: ["a1"], factoryIds: [1], active: true,
  periodicity: "S", routineEffectiveFrom: "2026-11-27", anticipationBusinessDays: 0,
  responsibleProfileId: 1, substituteProfileId: 9, ...overrides,
});
function catalogue(points = [point()]): ControlCatalog {
  return { module: "fragile_items", revision: 3, points,
    areas: [1, 2, 3].map(id => ({ id: `a${id}`, name: `Produção F${id}`, factoryIds: [id], active: true })) };
}
const task = (id = 10, overrides: RecordRow = {}): RecordRow => ({
  id, module: "fragile_items", area: "Plano do Dia", factoryId: 1, dueAt: date("2026-11-27"), status: "pending",
  plannedCoverage: [JSON.stringify(["fragile", 11])], catalogSnapshot: catalogue(), assigneeProfileIds: [1, 9],
  parentTaskId: null, sourceEntryId: null, planRevision: 1, ...overrides,
});
const entry = (overrides: RecordRow = {}): RecordRow => ({
  id: 50, module: "fragile_items", factoryId: 1, area: "Produção F1", title: "Vidro 11", result: "C",
  completedAt: date("2026-11-27"), payload: { fragileItemId: 11, inspectionKind: "additional", actualVerificationDate: "2026-11-27" }, ...overrides,
});
function data(catalog = catalogue()) {
  return { catalog, items: catalog.points.map(point => ({ id: Number(point.id), createdAt: date("2020-01-01"), factoryId: point.factoryIds[0], periodicity: point.periodicity, status: point.active ? "active" : "inactive" })),
    entries: [] as RecordRow[], tasks: [] as RecordRow[], factories: [1, 2, 3].map(id => ({ id, active: "true", name: `Fábrica ${id}` })),
    profiles: [technician, viewer, manager], access: [] as RecordRow[] };
}
let state: ReturnType<typeof data>;
let fake: ReturnType<typeof database>;
function database(state: ReturnType<typeof data>) {
  const dialect = new MySqlDialect();
  const tables = new Map<unknown, RecordRow[]>([[controlEntries, state.entries], [controlTasks, state.tasks], [factories, state.factories], [fragileItems, state.items], [qualityPinProfiles, state.profiles], [qualityPanelAccess, state.access]]);
  const events: string[] = [];
  const select = vi.fn(() => ({ from: (table: unknown) => {
    let rows = tables.get(table) ?? []; let limit = Infinity;
    const query = {
      where: (predicate: any) => {
        const compiled = dialect.sqlToQuery(predicate);
        if (compiled.params.length === 1 && /\.`id` = \?/.test(compiled.sql)) rows = rows.filter(row => row.id === compiled.params[0]);
        return query;
      }, orderBy: (..._args: unknown[]) => query, limit: (n: number) => { limit = n; return query; },
      for: (mode: string) => { events.push(`lock:${mode}`); return query; },
      then: (resolve: any, reject: any) => { events.push(`read:${table === controlTasks ? "tasks" : "other"}`); return Promise.resolve(structuredClone(rows.slice(0, limit))).then(resolve, reject); },
    }; return query;
  } }));
  const insert = vi.fn((table: unknown) => ({ values: async (values: RecordRow) => {
    const rows = tables.get(table) ?? []; const id = Math.max(0, ...rows.map(row => row.id)) + 1;
    rows.push({ ...structuredClone(values), id }); events.push("insert"); return [{ insertId: id }];
  } }));
  const update = vi.fn((table: unknown) => ({ set: (values: RecordRow) => ({ where: async (predicate: any) => {
    const compiled = dialect.sqlToQuery(predicate); const rows = tables.get(table) ?? [];
    rows.filter(row => row.id === compiled.params[0]).forEach(row => Object.assign(row, values)); return [{}];
  } }) }));
  const remove = vi.fn(() => { throw new Error("Deletion forbidden"); });
  // Serialize transactions like the production factory-row lock; this tests server revalidation.
  let queue = Promise.resolve();
  const db = { select, insert, update, delete: remove, transaction: vi.fn((callback: any) => {
    const run = queue.then(async () => {
      const snapshot = new Map(Array.from(tables.entries()).map(([table, rows]) => [table, structuredClone(rows)]));
      try { return await callback(db); } catch (error) {
        for (const [table, original] of Array.from(snapshot.entries())) { const rows = tables.get(table)!; rows.splice(0, rows.length, ...original); }
        throw error;
      }
    }); queue = run.then(() => undefined, () => undefined); return run;
  }) };
  return { db, events, insert, update, remove };
}
function useData(next = data()) {
  state = next; fake = database(state); vi.mocked(getDb).mockResolvedValue(fake.db as any);
  vi.mocked(getControlCatalog).mockImplementation(async () => structuredClone(state.catalog));
  vi.mocked(saveControlCatalog).mockImplementation(async (_db, input) => ({ ...input.catalog, revision: input.expectedRevision + 1 }));
}
const publish = (ids = [fragileRoutineRowId(1, 11, "2026-11-27")]) => qualityRouter.createCaller(ctx()).publishFragileRoutineBatch({ factoryId: 1, horizon: "week", referenceDate: date("2026-11-27"), rowIds: ids, assigneeProfileIds: [1] });
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(date("2026-11-27")); useData(); });
afterEach(() => vi.useRealTimers());

describe("rotinas — calendário e qualificação do cumprimento", () => {
  it("segunda-feira semanal não suprime a sexta-feira da mesma semana", () => {
    expect(lisbonDateInputValue(fragileInspectionDueDate("S", date("2026-11-23"), date("2026-11-27")))).toBe("2026-11-27");
  });
  it("mensal legado dia 28 passa ao último útil do mês seguinte, não à sexta após mês", () => {
    expect(lisbonDateInputValue(fragileInspectionDueDate("M", date("2026-10-28"), date("2026-10-29")))).toBe("2026-11-30");
  });
  it.each(["additional", "followup"])("%s sem rotina ligada não cumpre slots nem o plano", inspectionKind => {
    const row = entry({ payload: { fragileItemId: 11, inspectionKind, plannedTaskId: inspectionKind === "additional" ? 10 : null, actualVerificationDate: "2026-11-27" } });
    expect(completedCoverageSlots("fragile_items", [row as any]).size).toBe(0);
    expect(entryMatchesPlannedTask(row as any, task() as any)).toBe(false);
    state.tasks.push(task()); state.entries.push(row);
    expect(buildFragileRoutineCoverage(state, { factoryId: 1, referenceDate: date("2026-11-27") }, manager).rows[0].status).toBe("planned");
  });
  it("um registo atrasado fecha apenas o período antigo explicitamente ligado", () => {
    const snapshot = catalogue([point(11, { routineEffectiveFrom: "2026-11-01" })]);
    useData(data(snapshot)); state.tasks.push(task(10, { dueAt: date("2026-11-20"), catalogSnapshot: snapshot }), task(20, { catalogSnapshot: snapshot }));
    state.entries.push(entry({ payload: { fragileItemId: 11, inspectionKind: "routine", routineDueDate: "2026-11-20", plannedTaskId: 10, plannedDate: date("2026-11-20").toISOString(), actualVerificationDate: "2026-11-27" } }));
    const result = buildFragileRoutineCoverage(state, { referenceDate: date("2026-11-20"), horizon: "month" }, manager);
    expect(result.rows.find(row => row.dueDate === "2026-11-20")?.status).toBe("completed");
    expect(result.rows.find(row => row.dueDate === "2026-11-27")?.status).toBe("planned");
    expect(entryMatchesPlannedTask(state.entries[0] as any, state.tasks[1] as any)).toBe(false);
  });
  it("sem effectiveFrom não fabrica passados anteriores à adoção/existência", () => {
    const result = buildFragileRoutineCoverage(data(catalogue([point(11, { periodicity: "D", routineEffectiveFrom: null })])), { referenceDate: date("2026-11-27"), horizon: "month" }, manager);
    expect(result.rows.every(row => row.dueDate >= "2026-11-27")).toBe(true);
    const future = data(catalogue([point(11, { routineEffectiveFrom: null })])); future.items[0].createdAt = date("2026-12-07");
    expect(buildFragileRoutineCoverage(future, { referenceDate: date("2026-11-27") }, manager).rows).toEqual([]);
  });
  it("pendências publicadas antigas sobrevivem desativação e mudança de início", () => {
    state.catalog.points[0].active = false; state.catalog.points[0].routineEffectiveFrom = "2026-12-01";
    state.tasks.push(task(10, { dueAt: date("2020-05-15") }));
    const row = buildFragileRoutineCoverage(state, { referenceDate: date("2026-11-28") }, manager).rows[0];
    expect(row).toMatchObject({ dueDate: "2020-05-15", status: "overdue", plannedTaskId: 10, legacyPlan: true, name: "Vidro 11" });
  });
  it("mensal plano dia 28 não fabrica nova rotina no último dia do mesmo mês", () => {
    const snapshot = catalogue([point(11, { periodicity: "M", routineEffectiveFrom: "2026-10-01" })]);
    useData(data(snapshot)); state.tasks.push(task(10, { dueAt: date("2026-10-28"), catalogSnapshot: snapshot }));
    state.entries.push(entry({ payload: { fragileItemId: 11, plannedTaskId: 10, plannedDate: date("2026-10-28").toISOString(), actualVerificationDate: "2026-10-28" } }));
    const october = buildFragileRoutineCoverage(state, { referenceDate: date("2026-10-28"), horizon: "month" }, manager);
    expect(october.rows).toHaveLength(1); expect(october.rows[0]).toMatchObject({ dueDate: "2026-10-28", status: "completed" });
    const november = buildFragileRoutineCoverage(state, { referenceDate: date("2026-11-27"), horizon: "month" }, manager);
    expect(november.rows).toHaveLength(1); expect(november.rows[0]).toMatchObject({ dueDate: "2026-11-30", status: "unplanned" });
  });
  it("Q sem âncora usa ciclo pré-adoção fixo, não novas inspeções", () => {
    const snapshot = catalogue([point(11, { periodicity: "Q", routineAnchorDate: null })]);
    useData(data(snapshot)); state.tasks.push(task(10, { dueAt: date("2026-11-13"), catalogSnapshot: snapshot }));
    state.entries.push(entry({ completedAt: date("2026-11-20"), payload: { fragileItemId: 11, inspectionKind: "additional", actualVerificationDate: "2026-11-20" } }));
    const result = buildFragileRoutineCoverage(state, { referenceDate: date("2026-11-27") }, manager);
    expect(result.rows.find(row => row.dueDate === "2026-11-27")?.routineAnchorDate).toBe("2026-11-13");
  });
});

describe("API de cobertura — fábricas, perfis e consultas sem escritas", () => {
  it.each(["manager", "technician", "viewer"] as const)("%s vê todos os pontos/períodos, incluindo não planeados", async role => {
    useData(data(catalogue([point(11, { factoryIds: [1, 2, 3], areaIds: ["a1", "a2", "a3"] })])));
    const result = await qualityRouter.createCaller(ctx(role)).fragileRoutineCoverage({ referenceDate: date("2026-11-27"), horizon: "week" });
    expect(result.rows.map(row => row.factoryId)).toEqual([1, 2, 3]); expect(result.counts).toMatchObject({ total: 3, unplanned: 3 });
    expect(result.rows.every(row => !row.canInspect)).toBe(true);
    expect(fake.insert).not.toHaveBeenCalled(); expect(fake.update).not.toHaveBeenCalled(); expect(fake.db.transaction).not.toHaveBeenCalled();
  });
  it("fim de semana continua a mostrar atraso; contagens não são limitadas aos planeados", async () => {
    state.tasks.push(task());
    const result = await qualityRouter.createCaller(ctx("technician")).fragileRoutineCoverage({ referenceDate: date("2026-11-28"), horizon: "week" });
    expect(result.rows[0]).toMatchObject({ status: "overdue", canInspect: true }); expect(result.counts.overdue).toBe(1);
  });
  it("mês em horizonte semanal mantém o período mensal mesmo vencendo na semana seguinte", () => {
    useData(data(catalogue([point(11, { periodicity: "M" })])));
    expect(buildFragileRoutineCoverage(state, { referenceDate: date("2026-11-27") }, manager).rows[0].dueDate).toBe("2026-11-30");
  });
  it("acesso módulo recusado bloqueia consultas e adicionais", async () => {
    state.access.push({ profileId: 1, allowedPanels: ["dashboard"] });
    await expect(qualityRouter.createCaller(ctx("technician")).fragileRoutineCoverage()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, payload: { fragileItemId: 11, inspectionKind: "additional" } }, technician)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("publicação manual RQ — snapshots, adendas e concorrência", () => {
  it.each(["technician", "viewer"] as const)("%s não publica nem altera rotina", async role => {
    const caller = qualityRouter.createCaller(ctx(role));
    await expect(caller.publishFragileRoutineBatch({ factoryId: 1, horizon: "week", rowIds: ["x"], assigneeProfileIds: [1] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.updateFragileRoutine({ itemId: 11, expectedRevision: 3, reason: "Razão", anticipationBusinessDays: 0, responsibleProfileId: 1, substituteProfileId: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(fake.insert).not.toHaveBeenCalled();
  });
  it("publica slots e snapshot completos e revalida depois do bloqueio", async () => {
    expect(await publish()).toMatchObject({ created: 1, skipped: 0, taskIds: [1] });
    expect(state.tasks[0]).toMatchObject({ area: "Plano do Dia", factoryId: 1, assigneeProfileIds: [1, 9], plannedCoverage: ['["fragile",11]'], catalogSnapshot: catalogue() });
    expect(fake.events.indexOf("lock:update")).toBeLessThan(fake.events.indexOf("read:tasks"));
    expect(await publish()).toMatchObject({ created: 0, skipped: 1, taskIds: [] }); expect(state.tasks).toHaveLength(1);
  });
  it("IDs duplicados no mesmo lote não duplicam pontos", async () => {
    const id = fragileRoutineRowId(1, 11, "2026-11-27");
    expect(await publish([id, id])).toMatchObject({ created: 1, skipped: 1 });
  });
  it("created conta tarefas, agrupando vários pontos no mesmo vencimento", async () => {
    useData(data(catalogue([point(), point(12)])));
    expect(await publish([fragileRoutineRowId(1, 11, "2026-11-27"), fragileRoutineRowId(1, 12, "2026-11-27")])).toMatchObject({ created: 1, skipped: 0, taskIds: [1] });
    expect(state.tasks[0].plannedCoverage).toEqual(['["fragile",11]', '["fragile",12]']);
  });
  it("plano cancelado não impede nova publicação", async () => {
    state.tasks.push(task(10, { status: "cancelled" }));
    expect(await publish()).toMatchObject({ created: 1, skipped: 0 }); expect(state.tasks).toHaveLength(2);
  });
  it("rejeita lote inteiro se incluir IDs inválidos ou outra fábrica", async () => {
    await expect(publish([fragileRoutineRowId(1, 11, "2026-11-27"), "invalid"])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(publish([fragileRoutineRowId(2, 11, "2026-11-27")])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fake.insert).not.toHaveBeenCalled();
  });
  it.each([2, 99])("rejeita perfil viewer/inexistente %s", async profileId => {
    await expect(qualityRouter.createCaller(ctx()).publishFragileRoutineBatch({ factoryId: 1, horizon: "week", referenceDate: date("2026-11-27"), rowIds: [fragileRoutineRowId(1, 11, "2026-11-27")], assigneeProfileIds: [profileId] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fake.insert).not.toHaveBeenCalled();
  });
  it("duas publicações concorrentes revalidam e só uma cria", async () => {
    const results = await Promise.all([publish(), publish()]);
    expect(results.map(result => result.created).sort()).toEqual([0, 1]); expect(state.tasks).toHaveLength(1);
  });
  it("adenda de ponto novo mantém inalterados snapshot e cobertura publicados", async () => {
    useData(data(catalogue([point(), point(12)]))); const original = task(); state.tasks.push(original);
    const frozen = structuredClone(original);
    expect(await publish([fragileRoutineRowId(1, 12, "2026-11-27")])).toMatchObject({ created: 1 });
    expect(original).toEqual(frozen); expect(state.tasks[1]).toMatchObject({ parentTaskId: 10, planRevision: 2, plannedCoverage: ['["fragile",12]'] });
    expect(state.tasks[1].catalogSnapshot.points).toHaveLength(2); expect(fake.update).not.toHaveBeenCalled();
  });
});

describe("gravação — adicional independente, janela e seguimento", () => {
  it("técnico pode adicional sem plano; backend remove associação forjada e não escreve tarefa", async () => {
    const result = await qualityRouter.createCaller(ctx("technician")).createEntry({ module: "fragile_items", title: "Vidro", area: "Produção", factoryId: 1, result: "C", inspectionKind: "additional", payload: { fragileItemId: 11, routineDueDate: "1999-01-01", plannedTaskId: 10 } });
    expect(result.success).toBe(true); expect(state.tasks).toHaveLength(0);
    expect(state.entries[0].payload).toMatchObject({ inspectionKind: "additional", routineDueDate: null, plannedTaskId: null, actualVerificationDate: "2026-11-27" });
  });
  it("rotina sem plano é recusada sem escrever", async () => {
    await expect(qualityRouter.createCaller(ctx("technician")).createEntry({ module: "fragile_items", title: "Vidro", area: "Produção", factoryId: 1, result: "C", payload: { fragileItemId: 11, inspectionKind: "routine" } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(fake.insert).not.toHaveBeenCalled();
  });
  it("normaliza vencimento e data real de uma tarefa antiga explicitamente selecionada", async () => {
    state.tasks.push(task(10, { dueAt: date("2026-11-20") }));
    const result = await authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 10, payload: { fragileItemId: 11, inspectionKind: "routine", routineDueDate: "2030-01-01" } }, technician);
    expect(result.payload).toMatchObject({ routineDueDate: "2026-11-20", actualVerificationDate: "2026-11-27", plannedTaskId: 10 });
  });
  it("não permite antecipação fora da janela, nem a RQ", async () => {
    vi.setSystemTime(date("2026-11-25")); state.tasks.push(task());
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 10, payload: { fragileItemId: 11, inspectionKind: "routine" } }, manager)).rejects.toMatchObject({ code: "FORBIDDEN" });
    state.tasks[0].catalogSnapshot.points[0].anticipationBusinessDays = 2;
    state.tasks[0].catalogSnapshot.points[0].routineEffectiveFrom = "2026-11-23";
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 10, payload: { fragileItemId: 11, inspectionKind: "routine" } }, manager)).resolves.toMatchObject({ payload: { routineDueDate: "2026-11-27" } });
  });
  it("seguimento sem ligação explícita à rotina não aproveita plano coincidente", async () => {
    state.tasks.push(task()); state.entries.push(entry({ id: 80, result: "NC", completedAt: date("2026-11-20"), payload: { fragileItemId: 11, actualVerificationDate: "2026-11-20" } }));
    const result = await authorizeFragileRoutineEntry(fake.db, { factoryId: 1, payload: { fragileItemId: 11, inspectionKind: "followup", sourceEntryId: 80 } }, technician);
    expect(result.task).toBeNull(); expect(result.payload).toMatchObject({ sourceEntryId: 80, routineDueDate: null, plannedTaskId: null });
    const linked = await authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 10, payload: { fragileItemId: 11, inspectionKind: "followup", sourceEntryId: 80 } }, technician);
    expect(linked.payload).toMatchObject({ sourceEntryId: 80, routineDueDate: "2026-11-27", plannedTaskId: 10 });
  });
  it("deduplica ponto/dia, incluindo adicionais, sem regravar nem deslocar rotina", async () => {
    state.entries.push(entry());
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, payload: { fragileItemId: 11, inspectionKind: "additional" } }, technician)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fake.insert).not.toHaveBeenCalled();
  });
  it("adicional na sexta não impede cumprir a rotina da mesma data com o mesmo estado", async () => {
    state.entries.push(entry()); state.tasks.push(task());
    const result = await qualityRouter.createCaller(ctx("technician")).createEntry({ module: "fragile_items", title: "Vidro", area: "Produção", factoryId: 1, result: "C", plannedTaskId: 10, inspectionKind: "routine", payload: { fragileItemId: 11, state: "Íntegro" } });
    expect(result.success).toBe(true); expect(state.entries).toHaveLength(2);
    expect(state.tasks[0].status).toBe("completed");
    expect(state.entries[1].payload).toMatchObject({ inspectionKind: "routine", routineDueDate: "2026-11-27", plannedTaskId: 10 });
  });
  it("dois períodos no mesmo dia são distintos, estados contraditórios recusados", async () => {
    state.tasks.push(task(10, { dueAt: date("2026-11-20") }), task(20));
    state.entries.push(entry({ payload: { fragileItemId: 11, inspectionKind: "routine", routineDueDate: "2026-11-20", plannedTaskId: 10, actualVerificationDate: "2026-11-27", state: "Íntegro" } }));
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 20, result: "C", payload: { fragileItemId: 11, inspectionKind: "routine", state: "Íntegro" } }, technician)).resolves.toMatchObject({ payload: { routineDueDate: "2026-11-27" } });
    await expect(authorizeFragileRoutineEntry(fake.db, { factoryId: 1, plannedTaskId: 20, result: "NC", payload: { fragileItemId: 11, inspectionKind: "routine", state: "Danificado" } }, technician)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("editar configuração usa catálogo inteiro, motivo e expectedRevision", async () => {
    const result = await qualityRouter.createCaller(ctx()).updateFragileRoutine({ itemId: 11, expectedRevision: 3, reason: "Antecipação autorizada", anticipationBusinessDays: 2, responsibleProfileId: 1, substituteProfileId: 9 });
    expect(result).toEqual({ revision: 4 });
    expect(saveControlCatalog).toHaveBeenCalledWith(fake.db, expect.objectContaining({ expectedRevision: 3, reason: "Antecipação autorizada", catalog: expect.objectContaining({ points: [expect.objectContaining({ anticipationBusinessDays: 2 })] }) }), expect.objectContaining({ profileId: 9 }));
  });
});
