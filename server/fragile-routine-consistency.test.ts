import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { controlEntries, controlTasks, factories, fragileAreas, fragileItems, qualityPinProfiles } from "../drizzle/schema";
import type { TrpcContext } from "./_core/context";
import { getDb } from "./db";
import { buildPlannedCoverage, isHistoricalPlanTaskSatisfied, qualityRouter } from "./routers/quality";
import type { CatalogPoint, ControlCatalog } from "../shared/control-catalog";
import { lisbonCalendarDateToUtc, lisbonDateInputValue } from "../shared/lisbon-time";

vi.mock("./db", () => ({ getDb: vi.fn() }));
vi.mock("./storage", () => ({ storagePut: vi.fn(), storageGetSignedUrl: vi.fn() }));
vi.mock("./_core/llm", () => ({ invokeLLM: vi.fn() }));
vi.mock("./_core/notification", () => ({ notifyOwner: vi.fn() }));

const date = lisbonCalendarDateToUtc;
const key = (value: Date | null) => value ? lisbonDateInputValue(value) : null;
const slot = JSON.stringify(["fragile", 1]);
const profile = { id: 3, name: "Joana Pina", title: "Resp. Qualidade", role: "manager" as const, active: "true" };
const factoryRows = [{ id: 1, name: "Fábrica 1", code: "F1_FATIADO", active: "true" }];
let items: any[];
let entries: any[];
let tasks: any[];
let reads: Map<unknown, number>;
let writes: ReturnType<typeof vi.fn>;

const point = (settings: Partial<CatalogPoint> = {}): CatalogPoint => ({
  id: "1", label: "Vidro", section: "Produção", areaIds: ["1"], factoryIds: [1], active: true, periodicity: "Q", ...settings,
});
const snapshot = (settings: Partial<CatalogPoint> = {}): ControlCatalog => ({
  module: "fragile_items", revision: 1,
  areas: [{ id: "1", name: "Produção", factoryIds: [1], active: true }], points: [point(settings)],
});
const plan = (due: string, extra: Record<string, unknown> = {}) => ({
  id: 100, module: "fragile_items" as const, factoryId: 1, area: "Plano do Dia", title: "Rotina de Quebráveis",
  status: "pending", dueAt: date(due), assigneeProfileIds: [3], sourceEntryId: null, ...extra,
});
const entry = (actual: string, payload: Record<string, unknown> = {}, id = 1) => ({
  id, module: "fragile_items", factoryId: 1, area: "Produção", title: "Vidro", result: "C", completedAt: date(actual),
  payload: { fragileItemId: 1, actualVerificationDate: actual, ...payload },
});
const coverageSlots = (task: ReturnType<typeof plan>, history = entries, native = items) =>
  buildPlannedCoverage(task, history, [], [], [], factoryRows, [], [], native);
const satisfied = (task: ReturnType<typeof plan>, history = entries, native = items) =>
  isHistoricalPlanTaskSatisfied(task, history, [], [], [], factoryRows, [], [], native);

function mockDatabase() {
  const source = (table: unknown) => {
    if (table === fragileItems) return items;
    if (table === controlEntries) return entries;
    if (table === controlTasks) return tasks;
    if (table === factories) return factoryRows;
    if (table === fragileAreas) return [{ id: 1, factoryId: 1, name: "Produção", active: "true" }];
    if (table === qualityPinProfiles) return [profile];
    return [];
  };
  return {
    select: () => ({ from: (table: unknown) => {
      reads.set(table, (reads.get(table) ?? 0) + 1);
      const records = source(table);
      const query: any = {
        where: () => query, orderBy: () => query, limit: () => query,
        then: (resolve: (value: any[]) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(records).then(resolve, reject),
      };
      return query;
    } }),
    update: () => ({ set: (value: unknown) => ({ where: async () => { writes(value); return {}; } }) }),
    insert: () => ({ values: (value: unknown) => { writes(value); return {}; } }),
  };
}
function caller() {
  return qualityRouter.createCaller({ operatorProfile: profile, user: null, req: {}, res: {} } as TrpcContext);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(date("2026-11-27"));
  items = [{ id: 1, factoryId: 1, name: "Vidro", location: "Produção", periodicity: "Q", status: "active",
    routineAnchorDate: null, anticipationBusinessDays: 0, routineEffectiveFrom: "2026-11-27", createdAt: date("2026-01-01"), referenceImageUrl: "photo.jpg" }];
  entries = [];
  tasks = [];
  reads = new Map();
  writes = vi.fn();
  vi.mocked(getDb).mockResolvedValue(mockDatabase() as any);
});
afterEach(() => vi.useRealTimers());

describe("consistência de rotinas entre consultas nativas, cobertura e dashboard (sem BD real)", () => {
  it("Q configurada na paridade oposta a 27/11 governa listagem, pendências, slots e cobertura", async () => {
    items[0].routineAnchorDate = "2026-12-04";
    const api = caller();
    const listed = await api.listFragileItems({ factoryId: 1 });
    expect(key(listed[0].nextInspectionAt)).toBe("2026-12-04");
    expect(listed[0].routineAnchorDate).toBe("2026-12-04");
    // With an explicit anchor list needs no task read.
    expect(reads.get(controlTasks) ?? 0).toBe(0);
    expect(await api.fragilePending({ factoryId: 1, referenceDate: date("2026-11-27") })).toEqual([]);
    expect(coverageSlots(plan("2026-11-27"))).toEqual([]);
    expect(coverageSlots(plan("2026-12-04"))).toEqual([slot]);
    const pending = await api.fragilePending({ factoryId: 1, referenceDate: date("2026-12-04") });
    const coverage = await api.fragileRoutineCoverage({ factoryId: 1, referenceDate: date("2026-12-04") });
    expect(pending.map(item => key(item.dueAt))).toEqual(["2026-12-04"]);
    expect(coverage.rows.map(row => row.dueDate)).toContain("2026-12-04");
    expect(coverage.rows.map(row => row.dueDate)).not.toContain("2026-11-27");
    expect(writes).not.toHaveBeenCalled();
  });

  it("Q sem âncora infere plannedDate anterior à adoção, não a data real nem extras novos", async () => {
    vi.setSystemTime(date("2026-12-04"));
    entries = [entry("2026-12-02", { plannedDate: "2026-11-20", plannedTaskId: 90 })];
    const api = caller();
    const nativeBefore = structuredClone(items);
    const first = await api.listFragileItems({ factoryId: 1 });
    expect(first[0].routineAnchorDate).toBe("2026-11-20");
    expect(key(first[0].lastCycleAt)).toBe("2026-11-20");
    expect(key(first[0].lastInspectionAt)).toBe("2026-12-02");
    expect(key(first[0].nextInspectionAt)).toBe("2026-12-04");
    entries.push(entry("2026-12-04", { inspectionKind: "additional", plannedDate: "2026-11-27" }, 2));
    entries.push(entry("2026-12-03", { inspectionKind: "additional" }, 3));
    const second = await api.listFragileItems({ factoryId: 1 });
    expect(second[0].routineAnchorDate).toBe(first[0].routineAnchorDate);
    expect(key(second[0].lastCycleAt)).toBe("2026-11-20");
    expect(key(second[0].nextInspectionAt)).toBe("2026-12-04");
    const pending = await api.fragilePending({ factoryId: 1, referenceDate: date("2026-12-04") });
    const coverage = await api.fragileRoutineCoverage({ factoryId: 1, referenceDate: date("2026-12-04") });
    expect(pending.map(item => key(item.dueAt))).toEqual(["2026-12-04"]);
    expect(coverage.rows.find(row => row.dueDate === "2026-12-04")?.status).toBe("unplanned");
    expect(coverage.rows.find(row => row.dueDate === "2026-12-04")?.routineAnchorDate).toBe("2026-11-20");
    expect(coverageSlots(plan("2026-12-04"))).toEqual([slot]);
    expect(items).toEqual(nativeBefore);
    expect(writes).not.toHaveBeenCalled();
  });

  it("reutiliza tarefas já carregadas para inferir Q nos dashboards e autorização de planos", async () => {
    tasks = [plan("2026-11-20", { id: 90, plannedCoverage: [slot], status: "completed" }), plan("2026-11-27")];
    entries = [entry("2026-11-20", { plannedDate: "2026-11-20", plannedTaskId: 90 })];
    const api = caller();
    const listed = await api.listFragileItems({ factoryId: 1 });
    expect(listed[0].routineAnchorDate).toBe("2026-11-20");
    const dashboard = await api.dashboard({ factoryId: 1, date: date("2026-11-27") });
    expect(dashboard.moduleProgressByFactory.fragile_items[0].expected).toBe(0);
    expect(dashboard.metrics.fragilePending).toBe(0);
    expect(dashboard.plannedControls.find(task => task.id === 100)?.completed).toBe(true);
    const access = await api.controlAuthorization({ module: "fragile_items", factoryId: 1, plannedTaskId: 100 });
    expect(access.allowed).toBe(false);
  });

  it("inferência baseada apenas em tarefa congelada coincide com cobertura e lê tarefas uma vez por consulta", async () => {
    tasks = [plan("2026-11-20", { id: 90, plannedCoverage: [slot], status: "completed" })];
    const api = caller();
    const listed = await api.listFragileItems({ factoryId: 1 });
    expect(listed[0].routineAnchorDate).toBe("2026-11-20");
    expect(key(listed[0].nextInspectionAt)).toBe("2026-12-04");
    expect(reads.get(controlTasks)).toBe(1);
    const pending = await api.fragilePending({ factoryId: 1, referenceDate: date("2026-12-04") });
    expect(reads.get(controlTasks)).toBe(2);
    expect(pending.map(item => key(item.dueAt))).toEqual(["2026-12-04"]);
    const coverage = await api.fragileRoutineCoverage({ factoryId: 1, referenceDate: date("2026-12-04") });
    expect(coverage.rows.find(row => row.dueDate === "2026-12-04")?.routineAnchorDate).toBe("2026-11-20");
    expect(writes).not.toHaveBeenCalled();
  });

  it("antecipação configurada qualifica o mesmo período sem o reancorar à realização", async () => {
    vi.setSystemTime(date("2026-12-04"));
    items[0].routineAnchorDate = "2026-12-04";
    items[0].anticipationBusinessDays = 2;
    entries = [entry("2026-12-02")];
    const api = caller();
    const listed = await api.listFragileItems({ factoryId: 1 });
    expect(key(listed[0].lastCycleAt)).toBe("2026-12-04");
    expect(key(listed[0].lastInspectionAt)).toBe("2026-12-02");
    expect(key(listed[0].nextInspectionAt)).toBe("2026-12-18");
    expect(await api.fragilePending({ factoryId: 1, referenceDate: date("2026-12-04") })).toEqual([]);
    const coverage = await api.fragileRoutineCoverage({ factoryId: 1, referenceDate: date("2026-12-04") });
    expect(coverage.rows.find(row => row.dueDate === "2026-12-04")?.status).toBe("completed");
    expect(coverageSlots(plan("2026-12-11"))).toEqual([]);
    expect(coverageSlots(plan("2026-12-18"))).toEqual([slot]);
    entries.push(entry("2026-12-04", { inspectionKind: "additional" }, 2));
    expect(key((await api.listFragileItems({ factoryId: 1 }))[0].nextInspectionAt)).toBe("2026-12-18");
    expect(writes).not.toHaveBeenCalled();
  });

  it("plano legado original sobrevive à ativação, mudança de âncora e desativação atual", async () => {
    vi.setSystemTime(date("2026-12-04"));
    items[0].routineAnchorDate = "2026-12-04";
    items[0].status = "inactive";
    tasks = [plan("2026-11-13", { catalogSnapshot: snapshot({ routineAnchorDate: "2026-11-27" }), plannedCoverage: [slot] })];
    const api = caller();
    const pending = await api.fragilePending({ factoryId: 1, plannedTaskId: 100, referenceDate: date("2026-12-04") });
    expect(pending).toHaveLength(1);
    expect(key(pending[0].dueAt)).toBe("2026-11-13");
    expect(pending[0].delayDays).toBe(21);
    expect(pending[0].routineAnchorDate).toBe("2026-11-27");
    expect(pending[0].referenceImageUrl).toBe("photo.jpg");
    expect(satisfied(tasks[0])).toBe(false);
    entries = [entry("2026-12-02", { plannedTaskId: 100, plannedDate: "2026-11-13" })];
    expect(satisfied(tasks[0])).toBe(true);
    expect(await api.fragilePending({ factoryId: 1, plannedTaskId: 100, referenceDate: date("2026-12-04") })).toEqual([]);
    expect(writes).not.toHaveBeenCalled();
  });

  it("snapshot sem settings novos não herda âncora ou antecipação editadas posteriormente", () => {
    items[0].routineAnchorDate = "2026-12-04";
    items[0].anticipationBusinessDays = 10;
    const historic = plan("2026-11-27", { catalogSnapshot: snapshot() });
    expect(coverageSlots(historic)).toEqual([slot]);
    expect(coverageSlots(plan("2026-11-27"))).toEqual([]);
    expect(satisfied(historic)).toBe(false);
    const completed = [entry("2026-12-02", { plannedTaskId: 100, plannedDate: "2026-11-27" })];
    expect(satisfied(historic, completed)).toBe(true);
    expect(historic.catalogSnapshot).toEqual(snapshot());
  });

  it("fallback Q é fixo em 27/11 e ignora extras anteriores e posteriores à adoção", async () => {
    entries = [entry("2026-11-20", { inspectionKind: "additional", plannedDate: "2026-11-20" }), entry("2026-11-27", { inspectionKind: "additional" }, 2)];
    const api = caller();
    const listed = await api.listFragileItems({ factoryId: 1 });
    expect(listed[0].routineAnchorDate).toBe("2026-11-27");
    expect(listed[0].lastCycleAt).toBeNull();
    expect(key(listed[0].nextInspectionAt)).toBe("2026-11-27");
    expect((await api.fragilePending({ factoryId: 1, referenceDate: date("2026-11-27") })).map(item => key(item.dueAt))).toEqual(["2026-11-27"]);
    expect(writes).not.toHaveBeenCalled();
  });

  it("dashboard usa slots publicados mesmo após mudança da âncora atual", async () => {
    items[0].routineAnchorDate = "2026-12-04";
    tasks = [plan("2026-11-27", { plannedCoverage: [slot], catalogSnapshot: snapshot({ routineAnchorDate: "2026-11-27" }) })];
    const api = caller();
    const dashboard = await api.dashboard({ factoryId: 1, date: date("2026-11-27") });
    expect(dashboard.metrics.fragilePending).toBe(1);
    expect(dashboard.moduleProgressByFactory.fragile_items[0]).toMatchObject({ expected: 1, completed: 0 });
    expect(dashboard.plannedControls[0]).toMatchObject({ completed: false, missingVerificationCount: 1 });
    const pending = await api.fragilePending({ factoryId: 1, plannedTaskId: 100 });
    expect(key(pending[0].dueAt)).toBe("2026-11-27");
    expect(pending[0].routineAnchorDate).toBe("2026-11-27");
    expect(writes).not.toHaveBeenCalled();
  });

  it("a antecipação omitida no snapshot antigo vale zero, não a nova janela nativa", () => {
    items[0].routineAnchorDate = "2026-11-27";
    items[0].anticipationBusinessDays = 4;
    entries = [entry("2026-11-13"), entry("2026-11-23", {}, 2)];
    const frozen = plan("2026-12-04", { catalogSnapshot: snapshot({ routineAnchorDate: "2026-11-27" }) });
    // Native anticipation qualifies Monday as 27/11 and advances to 11/12.
    expect(coverageSlots(plan("2026-12-04"))).toEqual([]);
    // The old snapshot never authorized that Monday; 27/11 is still pending.
    expect(coverageSlots(frozen)).toEqual([slot]);
    expect(satisfied(frozen)).toBe(false);
  });
});
