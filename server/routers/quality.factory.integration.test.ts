import { beforeEach, describe, expect, it, vi } from "vitest";
import { areas, bphfInspectionEmployees, checklistAreas, checklistItemAreas, checklistItemFactories, checklistItems, controlPlans, correctiveActions, controlEntries, controlTasks, dailyReportArchives, dailyReportArchiveViews, factories, fragileAreas, fragileItems, nonconformities, qualityPinProfiles } from "../../drizzle/schema";
import type { TrpcContext } from "../_core/context";
import { getDb } from "../db";
import { storageGetSignedUrl, storagePut } from "../storage";
import { invokeLLM } from "../_core/llm";
import { notifyOwner } from "../_core/notification";
import { buildPlannedCoverage, coalesceMonthlyCycleTasks, completedCoverageSlots, entryMatchesPlannedTask, isCoveredByCombinedSameScopePlans, isHistoricalPlanTaskSatisfied, qualityRouter, reconcileFactoryCompletion, reconcilePendingQualityTasks, verificationHistoryKey } from "./quality";
import { lisbonDateInputValue } from "../../shared/lisbon-time";
import { weeklyChecklistItemsForFactory } from "../../shared/weekly-checklist";

vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../storage", () => ({ storagePut: vi.fn(), storageGetSignedUrl: vi.fn() }));
vi.mock("../_core/llm", () => ({ invokeLLM: vi.fn() }));
vi.mock("../_core/notification", () => ({ notifyOwner: vi.fn() }));

const now = new Date(2026, 7, 14, 10, 0, 0);
const tasks = [
  { id: 1, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "bphf", area: "Produção T", title: "BPHF F1", responsible: "Ana", assigneeProfileIds: [1] },
  { id: 2, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "metal_detectors", area: "Tradicional 1", title: "Metal F1", responsible: "Ana", assigneeProfileIds: [2] },
  { id: 3, factoryId: 2, status: "completed", dueAt: now, completedAt: now, module: "bphf", area: "Granel", title: "BPHF F2", responsible: "Bruno", assigneeProfileIds: [1] },
];
const initialTasks = tasks.map((task) => ({ ...task, assigneeProfileIds: [...task.assigneeProfileIds] }));
function addPublishedControlTask(module: string, factoryId: number | null, assigneeProfileIds = [1]) {
  tasks.push({ id: 100 + tasks.length, factoryId, status: "pending", dueAt: now, completedAt: null, module, area: "Plano do Dia", title: `Plano do Dia — ${module}`, responsible: "Equipa atribuída", assigneeProfileIds });
}
const entries = [
  { id: 1, factoryId: 1, module: "bphf", area: "Produção T", result: "C", completedAt: now, registeredByProfileId: 3, registeredByName: "Joana Pina", registeredByTitle: "Resp. Qualidade" },
  { id: 2, factoryId: 1, module: "metal_detectors", area: "Tradicional 1", result: "NC", completedAt: now },
  { id: 3, factoryId: 2, module: "bphf", area: "Granel", result: "C", completedAt: now },
  { id: 4, factoryId: 1, module: "fragile_items", area: "Zona Tratamento Térmico", result: "C", completedAt: now, payload: { fragileItemId: 1 } },
];
const ncs = [
  { id: 1, factoryId: 1, status: "open", severity: "critical", module: "metal_detectors", area: "Tradicional 1", title: "NC F1", detectedAt: now, reportedByProfileId: 1, reportedByName: "Sabrina Esteves", reportedByTitle: "Tec. Qualidade" },
  { id: 2, factoryId: 1, status: "closed", severity: "medium", module: "bphf", area: "Produção T", title: "NC fechada F1", detectedAt: now },
  { id: 3, factoryId: 2, status: "open", severity: "high", module: "bphf", area: "Granel", title: "NC F2", detectedAt: now },
];
const actions = [
  { id: 1, factoryId: 1, status: "pending", dueAt: now },
  { id: 2, factoryId: 2, status: "pending", dueAt: now },
];
const factoryRows = [
  { id: 1, code: "F1_FATIADO", name: "Fábrica 1 (Fatiado)" },
  { id: 2, code: "F2_GRANEL", name: "Fábrica 2 (granel)" },
  { id: 3, code: "F3_SEM_GLUTEN", name: "Fabrica 3 (Sem Gluten)" },
];
const areaRows = [{ id: 101, name: "Produção T", group: "bphf", factoryId: 1, active: "true" }];
const monthlyAreaRows = [{ id: 201, name: "Geral", active: "true" }];
const monthlyRows = [{ id: 301, area: "Geral", active: "true" }, { id: 302, area: "Geral", active: "true" }];
const monthlyAssignments = [{ checklistItemId: 301, factoryId: 1 }, { checklistItemId: 302, factoryId: 1 }];
const monthlyAreaAssignments = [{ checklistItemId: 301, checklistAreaId: 201 }, { checklistItemId: 302, checklistAreaId: 201 }];
const archiveRows: any[] = [];
const archiveViewRows: any[] = [];
const profileRows = [{ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", active: "true", role: "technician" }, { id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", active: "true", role: "technician" }, { id: 3, name: "Joana Pina", title: "Resp. Qualidade", active: "true", role: "manager" }];
const collaboratorRows = [
  { id: 71, name: "Maria Silva", active: "true" },
  { id: 72, name: "João Costa", active: "true" },
];
const plans: Array<{ id: number; title: string; module: "bphf"; areaId: number; factoryId: number; frequency: "daily"; active: "true" }> = [];
const fragile = [
  { id: 1, factoryId: 1, periodicity: "D", location: "Zona Tratamento Térmico", name: "Portas forno Anelar 1", status: "active" },
  { id: 2, factoryId: 1, periodicity: "S", location: "Zona Tratamento Térmico", name: "Iluminação Calhas", status: "active" },
  { id: 3, factoryId: 2, periodicity: "M", location: "Z. PRODUÇÃO", name: "Janelas-Exterior", status: "active" },
];
const fragileAreaRows = [
  { id: 1, factoryId: 1, name: "Zona Tratamento Térmico", active: "true" },
  { id: 2, factoryId: 2, name: "Produção", active: "true" },
  { id: 3, factoryId: 3, name: "Embalamento primário", active: "true" },
];
const dbUpdates: Record<string, unknown>[] = [];
const dbInserts: Record<string, unknown>[] = [];
let persistInsertedControlEntries = false;

function createContext(operatorProfile: TrpcContext["operatorProfile"] = { id: 3, name: "Joana Pina", title: "Resp. Qualidade", role: "manager" }): TrpcContext {
  return {
    user: { id: 1, openId: "quality-admin", name: "Ana", email: "ana@example.com", loginMethod: "manus", role: "admin", createdAt: now, updatedAt: now, lastSignedIn: now },
    operatorProfile,
    req: {} as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

describe("catálogo e cobertura do Controlo Semanal", () => {
  it("mantém as contagens esperadas por fábrica e exclui as células pretas", () => {
    expect(weeklyChecklistItemsForFactory(1)).toHaveLength(20);
    expect(weeklyChecklistItemsForFactory(2)).toHaveLength(20);
    expect(weeklyChecklistItemsForFactory(3)).toHaveLength(21);
    expect(weeklyChecklistItemsForFactory(1).reduce((total, item) => total + item.areas.length, 0)).toBe(66);
    expect(weeklyChecklistItemsForFactory(2).reduce((total, item) => total + item.areas.length, 0)).toBe(40);
    expect(weeklyChecklistItemsForFactory(3).reduce((total, item) => total + item.areas.length, 0)).toBe(50);
    expect(weeklyChecklistItemsForFactory(1).find(item => item.id === "F1-03")?.areas).not.toContain("Armazém de Matéria-Prima T");
  });

  it("só conclui a tarefa quando todos os slots ponto/área estão registados, aceitando C, NC e N/A", () => {
    const items = weeklyChecklistItemsForFactory(1);
    const slots = items.flatMap(item => item.areas.map(area => JSON.stringify(["weekly", item.id, area])));
    const task = {
      id: 981,
      module: "weekly_checklist" as const,
      factoryId: 1,
      dueAt: now,
      plannedCoverage: slots,
    };
    const entries = items.flatMap((item, itemIndex) => item.areas.map((area, areaIndex) => ({
      id: itemIndex * 100 + areaIndex,
      module: "weekly_checklist",
      factoryId: 1,
      area,
      result: areaIndex % 3 === 0 ? "C" : areaIndex % 3 === 1 ? "NC" : "N/A",
      completedAt: now,
      payload: { plannedTaskId: 981, weeklyChecklistItemId: item.id },
    })));
    expect(completedCoverageSlots("weekly_checklist", entries)).toHaveProperty("size", 66);
    expect(isHistoricalPlanTaskSatisfied(task, entries, [])).toBe(true);
    expect(isHistoricalPlanTaskSatisfied(task, entries.slice(0, -1), [])).toBe(false);
  });

  it("usa a fotografia plannedCoverage da tarefa e não reabre slots introduzidos depois no catálogo", () => {
    const item = weeklyChecklistItemsForFactory(2)[0];
    const area = item.areas[0];
    const slot = JSON.stringify(["weekly", item.id, area]);
    const task = { id: 982, module: "weekly_checklist" as const, factoryId: 2, dueAt: now, plannedCoverage: [slot] };
    const entry = { id: 982, module: "weekly_checklist", factoryId: 2, area, completedAt: now, payload: { plannedTaskId: 982, weeklyChecklistItemId: item.id } };
    expect(isHistoricalPlanTaskSatisfied(task, [entry], [])).toBe(true);
  });
});

function mockDatabase() {
  const sourceFor = (table: unknown) => {
    if (table === controlTasks) return tasks;
    if (table === controlEntries) return entries;
    if (table === nonconformities) return ncs;
    if (table === correctiveActions) return actions;
    if (table === factories) return factoryRows;
    if (table === areas) return areaRows;
    if (table === checklistAreas) return monthlyAreaRows;
    if (table === checklistItems) return monthlyRows;
    if (table === checklistItemAreas) return monthlyAreaAssignments;
    if (table === checklistItemFactories) return monthlyAssignments;
    if (table === dailyReportArchives) return archiveRows;
    if (table === dailyReportArchiveViews) return archiveViewRows;
    if (table === qualityPinProfiles) return profileRows;
    if (table === bphfInspectionEmployees) return collaboratorRows;
    if (table === controlPlans) return plans;
    if (table === fragileItems) return fragile;
    if (table === fragileAreas) return fragileAreaRows;
    return [];
  };
  return {
    select: () => ({
      from: (table: unknown) => {
        const records = sourceFor(table);
        const orderedQuery = {
          limit: async () => records,
          then: <T>(resolve: (value: unknown[]) => T | PromiseLike<T>) =>
            Promise.resolve(records).then(resolve),
        };
        const filteredQuery = {
          limit: async () => records,
          orderBy: () => ({
            limit: async () => records,
            then: <T>(resolve: (value: unknown[]) => T | PromiseLike<T>) =>
              Promise.resolve(records).then(resolve),
          }),
          then: <T>(resolve: (value: unknown[]) => T | PromiseLike<T>) => Promise.resolve(records).then(resolve),
        };
        return {
          orderBy: () => orderedQuery,
          then: <T>(resolve: (value: unknown[]) => T | PromiseLike<T>) => Promise.resolve(records).then(resolve),
          where: () => filteredQuery,
        };
      },
    }),
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { dbUpdates.push(values); return { success: true }; } }) }),
    insert: (table: unknown) => ({ values: (values: Record<string, unknown>) => { dbInserts.push(values); if (table === controlEntries && persistInsertedControlEntries) entries.push({ id: 10_000 + dbInserts.length, ...values } as any); return { $returningId: async () => [{ id: dbInserts.length }], success: true, onDuplicateKeyUpdate: async () => ({ success: true }) }; } }),
  };
}

describe("procedimentos de qualidade por fábrica", () => {
  it("bloqueia o Copiloto para perfis técnicos e de consulta", async () => {
    const technician = qualityRouter.createCaller(
      createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" })
    );

    await expect(
      technician.qualityManagerAiAssist({ question: "Que controlos devo rever?" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("não atribui um registo explicitamente ligado a outra tarefa do mesmo dia", () => {
    const task = { id: 901, module: "bphf" as const, factoryId: 1, dueAt: now };
    const otherTaskEntry = {
      module: "bphf",
      factoryId: 1,
      completedAt: now,
      payload: { plannedTaskId: 902, plannedDate: now.toISOString() },
    };
    const legacyEntry = {
      module: "bphf",
      factoryId: 1,
      completedAt: now,
      payload: { plannedDate: now.toISOString() },
    };

    expect(entryMatchesPlannedTask(otherTaskEntry, task)).toBe(false);
    expect(entryMatchesPlannedTask(legacyEntry, task)).toBe(true);
  });

  it("separa o histórico Shelf-life por lote, mesmo com o mesmo produto e fábrica", () => {
    const base = {
      module: "shelf_life",
      factoryId: 3,
      title: "Incidência shelf-life — Broa de Milho",
      area: "Shelf-life",
    };
    const lot26259 = verificationHistoryKey(base, {
      product: "Broa de Milho",
      lot: "26259",
    });
    const lot26246 = verificationHistoryKey(base, {
      product: "Broa de milho",
      lot: "26246",
    });

    expect(lot26259).toContain("product:broa de milho|lot:26259");
    expect(lot26259).not.toBe(lot26246);
  });

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); tasks.splice(0, tasks.length, ...initialTasks.map((task) => ({ ...task, assigneeProfileIds: [...task.assigneeProfileIds] }))); monthlyAreaRows.splice(0, monthlyAreaRows.length, { id: 201, name: "Geral", active: "true" }); monthlyRows.splice(0, monthlyRows.length, { id: 301, area: "Geral", active: "true" }, { id: 302, area: "Geral", active: "true" }); monthlyAreaAssignments.splice(0, monthlyAreaAssignments.length, { checklistItemId: 301, checklistAreaId: 201 }, { checklistItemId: 302, checklistAreaId: 201 }); plans.length = 0; archiveRows.length = 0; archiveViewRows.length = 0; dbUpdates.length = 0; dbInserts.length = 0; persistInsertedControlEntries = false; vi.clearAllMocks(); vi.mocked(getDb).mockResolvedValue(mockDatabase() as any); vi.mocked(storagePut).mockResolvedValue({ key: "dispatch-orders/3/encomenda.pdf", url: "/manus-storage/dispatch-orders/3/encomenda.pdf" }); vi.mocked(storageGetSignedUrl).mockResolvedValue("https://storage.example/encomenda.pdf"); });

  it("filtra o painel e as tarefas pela fábrica selecionada", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const dashboard = await caller.dashboard({ factoryId: 1 });
    const filteredTasks = await caller.listTasks({ factoryId: 1 });
    expect(dashboard.tasks.map((task) => task.id)).toEqual([1, 2]);
    expect(dashboard.metrics).toMatchObject({ pending: 1, criticalOpen: 1, completedToday: 3, fragilePending: 0, dailyExecutionRate: 50 });
    expect(dashboard.plannedControls).toEqual([]);
    expect(dashboard.moduleProgress.bphf).toMatchObject({ expected: 0, completed: 0, pending: [], percentage: 0 });
    expect(dashboard.moduleProgress.metal_detectors).toMatchObject({ expected: 0, completed: 0, pending: [], percentage: 0 });
    expect(dashboard.moduleProgressByFactory.bphf).toEqual([{ factoryId: 1, expected: 0, completed: 0, registeredToday: 0, percentage: 0 }]);
    expect(dashboard.moduleProgressByFactory.metal_detectors).toEqual([{ factoryId: 1, expected: 0, completed: 0, registeredToday: 0, percentage: 0 }]);
    expect(filteredTasks.map((task) => task.id)).toEqual([1, 2]);
  });

  it("associa um registo de 00:32 em Lisboa à tarefa do novo dia, mesmo estando no dia UTC anterior", () => {
    const task = { id: 509, module: "bphf" as const, factoryId: 1, dueAt: new Date("2026-09-08T12:00:00.000Z") };
    const entry = { module: "bphf", factoryId: 1, completedAt: new Date("2026-09-07T23:32:39.000Z"), payload: {} };
    expect(entryMatchesPlannedTask(entry, task)).toBe(true);
  });

  it("não associa um registo eliminado à tarefa planeada para efeitos de completitude", () => {
    const task = {
      id: 501,
      module: "sensory" as const,
      factoryId: 1,
      dueAt: now,
    };
    const deletedEntry = {
      module: "sensory",
      factoryId: 1,
      completedAt: now,
      payload: {
        plannedTaskId: 501,
        recordLifecycle: { status: "deleted" },
      },
    };

    expect(entryMatchesPlannedTask(deletedEntry, task)).toBe(false);
  });

  it("não apresenta nem contabiliza um ponto BPHF eliminado como cobertura concluída", () => {
    const slots = completedCoverageSlots("bphf", [
      {
        area: "Embalagem",
        title: "Higienização das mãos dos manipuladores",
        payload: {
          criterion: "Higienização das mãos dos manipuladores",
          recordLifecycle: { status: "deleted" },
        },
      },
      {
        area: "Produção",
        title: "Higienização das mãos dos manipuladores",
        payload: { criterion: "Higienização das mãos dos manipuladores" },
      },
    ]);

    expect(slots.has(JSON.stringify(["bphf", "Embalagem", "Higienização das mãos dos manipuladores"]))).toBe(false);
    expect(slots.has(JSON.stringify(["bphf", "Produção", "Higienização das mãos dos manipuladores"]))).toBe(true);
  });

  it("reabre uma tarefa concluída quando a cobertura ativa fica incompleta após eliminação", async () => {
    const task = {
      id: 501001,
      factoryId: 1,
      status: "completed",
      dueAt: now,
      completedAt: now,
      module: "sensory",
      area: "Plano do Dia",
      title: "Plano do Dia — Sensorial F1",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
    } as any;
    tasks.push(task);
    try {
      await reconcilePendingQualityTasks(mockDatabase() as any);

      expect(dbUpdates).toContainEqual(
        expect.objectContaining({
          status: "pending",
          completedAt: null,
          completedByProfileId: null,
        })
      );
    } finally {
      tasks.pop();
    }
  });

  it("reconcilia uma inspeção de Quebráveis retroativa mesmo quando o registo legado só tem actualVerificationDate", () => {
    const task = {
      id: 1500004,
      module: "fragile_items" as const,
      factoryId: 3,
      dueAt: new Date("2026-09-08T11:00:00.000Z"),
      plannedCoverage: ['["fragile",80]'],
    };
    const entry = {
      module: "fragile_items",
      factoryId: 3,
      completedAt: new Date("2026-09-10T10:00:00.000Z"),
      area: "Produção+lavagem SG",
      payload: {
        fragileItemId: 80,
        actualVerificationDate: "2026-09-08",
      },
    };

    expect(entryMatchesPlannedTask(entry, task)).toBe(true);
    expect(
      isHistoricalPlanTaskSatisfied(
        task,
        [entry],
        [],
        [],
        [],
        [],
        [],
        [],
        [{ id: 80, factoryId: 3, periodicity: "S", status: "active" }],
      ),
    ).toBe(true);
  });

  it("recupera uma tarefa mensal pendente apenas com a aprovação explícita do registo histórico eliminado", async () => {
    const plannedTaskId = 1500017;
    const task = {
      id: plannedTaskId,
      factoryId: 1,
      status: "pending",
      dueAt: new Date(2026, 7, 13, 11, 0, 0),
      completedAt: null,
      module: "monthly_checklist" as const,
      area: "Plano do Dia",
      title: "Checklist Mensal F1 — recuperação aprovada",
      responsible: "Joana Pina",
      assigneeProfileIds: [3],
      plannedCoverage: ['["monthly",301,"Geral"]'],
    };
    const deletedEntry = {
      id: 1500017,
      factoryId: 1,
      module: "monthly_checklist",
      area: "Geral",
      result: "C",
      completedAt: task.dueAt,
      payload: {
        plannedTaskId,
        checklistItemId: 301,
        recordLifecycle: { status: "deleted" },
        historicalCompletionRecovery: {
          status: "approved",
          plannedTaskId,
          approvedByName: "Joana Pina",
        },
      },
    };
    tasks.push(task as any);
    entries.push(deletedEntry as any);
    try {
      const repaired = await reconcilePendingQualityTasks(mockDatabase() as any);

      expect(repaired).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: plannedTaskId,
            module: "monthly_checklist",
            factoryId: 1,
          }),
        ])
      );
      expect(dbUpdates).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: "completed" })])
      );
    } finally {
      tasks.splice(tasks.indexOf(task as any), 1);
      entries.splice(entries.indexOf(deletedEntry as any), 1);
    }
  });

  it("não recupera uma tarefa mensal pendente a partir de um registo eliminado sem aprovação", async () => {
    const plannedTaskId = 1500018;
    const task = {
      id: plannedTaskId,
      factoryId: 1,
      status: "pending",
      dueAt: new Date(2026, 7, 13, 11, 0, 0),
      completedAt: null,
      module: "monthly_checklist" as const,
      area: "Plano do Dia",
      title: "Checklist Mensal F1 — sem recuperação",
      responsible: "Joana Pina",
      assigneeProfileIds: [3],
      plannedCoverage: ['["monthly",301,"Geral"]'],
    };
    const deletedEntry = {
      id: 1500018,
      factoryId: 1,
      module: "monthly_checklist",
      area: "Geral",
      result: "C",
      completedAt: task.dueAt,
      payload: {
        plannedTaskId,
        checklistItemId: 301,
        recordLifecycle: { status: "deleted" },
      },
    };
    tasks.push(task as any);
    entries.push(deletedEntry as any);
    try {
      const repaired = await reconcilePendingQualityTasks(mockDatabase() as any);

      expect(repaired.some(item => item.id === plannedTaskId)).toBe(false);
    } finally {
      tasks.splice(tasks.indexOf(task as any), 1);
      entries.splice(entries.indexOf(deletedEntry as any), 1);
    }
  });

  it("mantém a completitude estável pela cobertura planeada em todos os tipos de controlo", () => {
    const slot = (type: string, ...parts: Array<string | number>) =>
      JSON.stringify([type, ...parts]);
    const cases = [
      {
        module: "bphf" as const,
        plannedCoverage: [slot("bphf", "Produção", "Fardamento")],
        entry: { area: "Produção", title: "Fardamento", payload: {} },
      },
      {
        module: "metal_detectors" as const,
        plannedCoverage: [slot("metal", "Linha 1")],
        entry: { area: "Linha 1", payload: {} },
      },
      {
        module: "temperature_controls" as const,
        plannedCoverage: [slot("temperature", "arca-1")],
        entry: { area: "Temperaturas", payload: { equipment: [{ id: "arca-1" }] } },
      },
      {
        module: "monthly_checklist" as const,
        plannedCoverage: [slot("monthly", 41, "Produção")],
        entry: { area: "Produção", payload: { checklistItemId: 41 } },
      },
      {
        module: "food_defense" as const,
        plannedCoverage: [slot("food_defense", "fd-1")],
        entry: { area: "Segurança geral", payload: { foodDefenseCriterionId: "fd-1" } },
      },
      {
        module: "fragile_items" as const,
        plannedCoverage: [slot("fragile", 71)],
        entry: { area: "Produção", payload: { fragileItemId: 71 } },
      },
      {
        module: "suggestion_boxes" as const,
        plannedCoverage: [slot("suggestion", "Caixa WC feminino")],
        entry: { area: "Caixa WC feminino", payload: {} },
      },
      {
        module: "sensory" as const,
        plannedCoverage: [slot("submission")],
        entry: { area: "Controlo sensorial", payload: {} },
      },
    ];

    cases.forEach((item, index) => {
      const task = {
        id: 700 + index,
        module: item.module,
        factoryId: 1,
        dueAt: now,
        plannedCoverage: item.plannedCoverage,
      };
      const entry = {
        id: 800 + index,
        module: item.module,
        factoryId: 1,
        completedAt: now,
        result: "C",
        title: "title" in item.entry ? item.entry.title : undefined,
        ...item.entry,
        payload: { ...item.entry.payload, plannedTaskId: task.id },
      };

      expect(
        isHistoricalPlanTaskSatisfied(task, [entry], [], [], [], [], [], [], [])
      ).toBe(true);
    });
  });

  it("nunca apresenta 100% quando a tarefa canónica da fábrica continua pendente", () => {
    expect(reconcileFactoryCompletion(12, 12, true)).toEqual({
      completed: 11,
      percentage: 91.7,
    });
    expect(reconcileFactoryCompletion(12, 12, false)).toEqual({
      completed: 12,
      percentage: 100,
    });
  });

  it("devolve os controlos publicados para a data selecionada no painel Hoje", async () => {
    const plannedDate = new Date(2026, 7, 18, 10, 0, 0);
    tasks.push({ id: 88, factoryId: 2, status: "pending", dueAt: plannedDate, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F2", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    const caller = qualityRouter.createCaller(createContext());

    const dashboard = await caller.dashboard({ date: plannedDate });

    expect(dashboard.operationalDate).toEqual(new Date(2026, 7, 18));
    expect(dashboard.plannedControls).toEqual([expect.objectContaining({ id: 88, factoryId: 2, module: "bphf" })]);
  });

  it("identifica as tarefas do Plano do Dia com o módulo para abrir o formulário de controlo", async () => {
    addPublishedControlTask("bphf", 1, [3]);
    const caller = qualityRouter.createCaller(createContext());

    const listedTasks = await caller.listTasks({ factoryId: 1 });

    expect(listedTasks).toEqual(expect.arrayContaining([expect.objectContaining({ area: "Plano do Dia", module: "bphf", qualityModule: "bphf", factoryId: 1 })]));
    expect(listedTasks).toEqual(expect.arrayContaining([expect.objectContaining({ area: "Produção T", qualityModule: null })]));
  });

  it("agrega a completitude canónica, as incidências e a atividade técnica no painel analítico", async () => {
    const originalEntryLength = entries.length;
    const originalNcLength = ncs.length;
    const originalAreaLength = areaRows.length;
    areaRows.push({ id: 102, name: "Produção", group: "bphf", factoryId: 1, active: "true" });
    tasks.push({
      id: 550,
      factoryId: 1,
      status: "pending",
      dueAt: now,
      completedAt: null,
      module: "bphf",
      area: "Plano do Dia",
      title: "Plano analítico BPHF F1",
      responsible: "Equipa atribuída",
      assigneeProfileIds: [1],
      bphfCriteria: ["Higienização das mãos dos manipuladores"],
    } as any);
    entries.push(
      {
        id: 551,
        factoryId: 1,
        module: "bphf",
        area: "Produção",
        title: "Higienização das mãos dos manipuladores",
        result: "C",
        completedAt: now,
        registeredByProfileId: 1,
        registeredByName: "Sabrina Esteves",
        registeredByTitle: "Tec. Qualidade",
        payload: { plannedTaskId: 550 },
      },
      {
        id: 552,
        factoryId: 1,
        module: "metal_detectors",
        area: "Tradicional 1",
        title: "Detetor de metais",
        result: "NC",
        completedAt: now,
        registeredByProfileId: 1,
        registeredByName: "Sabrina Esteves",
        registeredByTitle: "Tec. Qualidade",
        payload: { incidenceTreatment: { status: "in_progress" } },
      }
    );
    ncs.push({
      id: 553,
      sourceEntryId: 552,
      factoryId: 1,
      status: "closed",
      severity: "high",
      module: "metal_detectors",
      area: "Tradicional 1",
      title: "NC analítica",
      detectedAt: now,
    } as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const analytics = await caller.operationalAnalytics({
        period: "day",
        referenceDate: now,
      });

      expect(analytics.completionByControl).toContainEqual(
        expect.objectContaining({ module: "bphf", completed: 3, conforming: 3 })
      );
      expect(analytics.completionByFactory).toContainEqual(
        expect.objectContaining({ factoryId: 1, completed: 2 })
      );
      expect(analytics.incidences.byTreatment).toContainEqual({
        status: "in_progress",
        total: 1,
      });
      expect(analytics.incidences.nonconformities.byStatus).toContainEqual({
        status: "closed",
        total: 2,
      });
      expect(analytics.activityByTechnician).toContainEqual(
        expect.objectContaining({
          profileId: 1,
          name: "Sabrina Esteves",
          total: 2,
          incidences: 1,
          generatedNonconformities: 1,
        })
      );
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === 550), 1);
      entries.splice(originalEntryLength);
      ncs.splice(originalNcLength);
      areaRows.splice(originalAreaLength);
    }
  });

  it("não reabre na análise uma tarefa histórica persistida como concluída quando o catálogo atual mudou", async () => {
    const historicalDate = new Date(2026, 7, 30, 10, 0, 0);
    const historicalTask = {
      id: 590,
      factoryId: 1,
      status: "completed",
      dueAt: historicalDate,
      completedAt: historicalDate,
      module: "bphf",
      area: "Plano do Dia",
      title: "Plano histórico BPHF F1",
      responsible: "Equipa atribuída",
      assigneeProfileIds: [1],
      bphfCriteria: ["Higienização das mãos dos manipuladores"],
      plannedCoverage: ["bphf:area-antiga:criterion-antigo"],
    } as any;
    tasks.push(historicalTask);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const analytics = await caller.operationalAnalytics({ period: "day", referenceDate: historicalDate });
      expect(analytics.completion).toMatchObject({ total: 1, completed: 1, pending: 0, rate: 100 });
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === historicalTask.id), 1);
    }
  });

  it("aceita um intervalo inclusivo personalizado no painel analítico", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const analytics = await caller.operationalAnalytics({
      period: "custom",
      referenceDate: now,
      startDate: new Date(2026, 7, 14, 12, 0, 0),
      endDate: new Date(2026, 7, 14, 12, 0, 0),
    });

    expect(analytics.periodStart).toEqual(new Date("2026-08-13T23:00:00.000Z"));
    expect(analytics.periodEnd).toEqual(new Date("2026-08-14T23:00:00.000Z"));
  });

  it("calcula agosto como um mês completo de Lisboa sem perder o último dia", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const analytics = await caller.operationalAnalytics({ period: "month", referenceDate: new Date("2026-08-14T12:00:00.000Z") });
    expect(analytics.periodStart).toEqual(new Date("2026-07-31T23:00:00.000Z"));
    expect(analytics.periodEnd).toEqual(new Date("2026-08-31T23:00:00.000Z"));
    expect(analytics.activityTrend).toHaveLength(31);
  });

  it("mantém visível um registo BPHF N/A sem colaborador para concluir a área respetiva", async () => {
    const entryId = 740;
    entries.push({
      id: entryId,
      factoryId: 1,
      module: "bphf",
      area: "Limpeza",
      title: "Higienização das mãos dos manipuladores",
      result: "N/A",
      completedAt: now,
      payload: {
        criterion: "Higienização das mãos dos manipuladores",
        plannedTaskId: 750029,
        collaboratorName: "Não aplicável",
      },
    } as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const inspections = await caller.listBphfCollaboratorInspections({
        factoryId: 1,
        operationalDate: now,
        plannedTaskId: 750029,
      });

      expect(inspections).toContainEqual(
        expect.objectContaining({
          id: entryId,
          area: "Limpeza",
          criterion: "Higienização das mãos dos manipuladores",
          result: "N/A",
          collaboratorId: null,
          collaboratorName: "Não aplicável",
        })
      );
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === entryId), 1);
    }
  });

  it("autoriza Food Defense apenas na fábrica incluída na avaliação anual da técnica", async () => {
    addPublishedControlTask("food_defense", 1, [1]);
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    const access = await caller.controlAuthorization({ module: "food_defense", factoryId: 1 });
    const outsideScope = await caller.controlAuthorization({ module: "food_defense", factoryId: 3 });

    expect(access).toMatchObject({ allowed: true, taskId: expect.any(Number) });
    expect(outsideScope).toMatchObject({ allowed: false, taskId: null });
  });

  it("permite ao perfil Gestão consultar, mas bloqueia operações de alteração", async () => {
    const caller = qualityRouter.createCaller(createContext({ id: 9, name: "Gestão", title: "Consulta", role: "viewer" }));

    await caller.metadata();
    await expect(caller.addBphfInspectionEmployee({ name: "Colaborador bloqueado" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.generateMissingDailyReportArchiveBackups()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.createManualDailyReportArchive({ operationalDate: "2026-08-14" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("permite à Responsável guardar manualmente o arquivo diário solicitado nos Relatórios", async () => {
    const caller = qualityRouter.createCaller(createContext());

    const result = await caller.createManualDailyReportArchive({ operationalDate: "2026-08-14" });

    expect(result).toMatchObject({ created: true, revision: 1 });
    expect(dbInserts).toEqual(expect.arrayContaining([
      expect.objectContaining({ archiveKind: "initial", createdBy: "Arquivo manual por Joana Pina" }),
    ]));
  });

  it("permite à Responsável iniciar manualmente a geração quando não há arquivos pendentes", async () => {
    const caller = qualityRouter.createCaller(createContext());

    await expect(caller.generateMissingDailyReportArchiveBackups()).resolves.toEqual({ requested: 0, generated: 0, alreadyPresent: 0 });
  });

  it("gera manualmente cada backup pendente e não duplica os que já existem", async () => {
    archiveRows.push({ id: 901, operationalDate: now, revision: 1, archiveKind: "initial", snapshot: { plannedTasks: [], controlEntries: [], incidences: [], dailyNotes: [] }, backupFileKey: null, backupFileUrl: null, backupGeneratedAt: null, backupSizeBytes: null, createdBy: "Arquivo automático", createdAt: now });
    const caller = qualityRouter.createCaller(createContext());

    await expect(caller.generateMissingDailyReportArchiveBackups()).resolves.toEqual({ requested: 1, generated: 1, alreadyPresent: 0 });
    expect(storagePut).toHaveBeenCalledWith(expect.stringContaining("qualicontrol/backups-diarios/"), expect.anything(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(dbUpdates).toEqual(expect.arrayContaining([expect.objectContaining({ backupFileKey: "dispatch-orders/3/encomenda.pdf" })]));
  });

  it("associa o progresso de uma pendência à tarefa e à data prevista original", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 501, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    const dashboard = await caller.dashboard({ date: previousDate });
    const access = await caller.controlAuthorization({ module: "bphf", factoryId: 1, plannedTaskId: 501 });

    expect(dashboard.moduleProgressByFactory.bphf[0]).toMatchObject({ factoryId: 1, pendingTaskId: 501 });
    expect(access).toMatchObject({ allowed: true, taskId: 501, dueAt: previousDate, isPreviousPending: true });
  });

  it("mostra progresso Food Defense apenas nas fábricas incluídas no Plano do Dia", async () => {
    addPublishedControlTask("food_defense", 1, [1]);
    addPublishedControlTask("food_defense", 3, [1]);
    const caller = qualityRouter.createCaller(createContext());
    const dashboard = await caller.dashboard();

    expect(dashboard.moduleProgressByFactory.food_defense).toEqual([
      expect.objectContaining({ factoryId: 1, expected: 131, completed: 0, registeredToday: 0, percentage: 0, pendingTaskId: expect.any(Number) }),
      { factoryId: 2, expected: 0, completed: 0, registeredToday: 0, percentage: 0 },
      expect.objectContaining({ factoryId: 3, expected: 131, completed: 0, registeredToday: 0, percentage: 0, pendingTaskId: expect.any(Number) }),
    ]);
  });

  it("publica Controlos de Temperatura para F1 e F2 sem bloquear um Plano do Dia que também inclua F3", async () => {
    const caller = qualityRouter.createCaller(createContext());

    const result = await caller.publishDailyPlan({ date: now, factoryIds: [1, 2, 3], assigneeProfileIds: [1, 2, 3], modules: ["temperature_controls"] });

    expect(result).toMatchObject({ success: true, created: 2 });
    expect(dbInserts[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ module: "temperature_controls", factoryId: 1, area: "Plano do Dia", assigneeProfileIds: [1, 2, 3] }),
      expect.objectContaining({ module: "temperature_controls", factoryId: 2, area: "Plano do Dia", assigneeProfileIds: [1, 2, 3] }),
    ]));
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("guarda no Plano do Dia apenas as inspeções BPHF selecionadas", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const planDate = new Date(2026, 7, 19, 10, 0, 0);
    const selectedCriterion = "Higienização das mãos dos manipuladores";

    await caller.publishDailyPlan({
      date: planDate,
      factoryIds: [1],
      assigneeProfileIds: [1, 2, 3],
      modules: ["bphf"],
      bphfCriteria: [selectedCriterion],
    });

    expect(dbInserts.at(-1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          module: "bphf",
          factoryId: 1,
          bphfCriteria: [selectedCriterion],
        }),
      ])
    );
  });

  it("cria uma adenda de Cacifos quando é publicado BPHF para um plano já existente", async () => {
    const originalPlan = {
      id: 890,
      factoryId: 1,
      status: "completed",
      dueAt: now,
      completedAt: now,
      module: "bphf",
      area: "Plano do Dia",
      title: "Plano do Dia — BPHF F1",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1, 2, 3],
      bphfCriteria: [
        "Estado de limpeza e conservação do fardamento",
        "Higienização das mãos dos manipuladores",
        "Cumprimento geral das regras de BPHF",
      ],
      plannedCoverage: [],
      planRevision: 1,
      createdAt: now,
    } as any;
    tasks.push(originalPlan);
    try {
      const result = await qualityRouter.createCaller(createContext()).publishDailyPlan({
        date: now,
        factoryIds: [1],
        assigneeProfileIds: [1, 2, 3],
        modules: ["bphf"],
        bphfCriteria: ["Estado de limpeza e organização dos cacifos do pessoal e de trabalho"],
      });

      expect(result).toMatchObject({ success: true, created: 1, addendaCreated: 1, alreadyPresent: 1 });
      expect(dbInserts.at(-1)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          module: "bphf",
          area: "Plano do Dia",
          parentTaskId: originalPlan.id,
          planRevision: 2,
          bphfCriteria: ["Estado de limpeza e organização dos cacifos do pessoal e de trabalho"],
          status: "pending",
        }),
      ]));
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === originalPlan.id), 1);
    }
  });

  it("bloqueia a publicação de um Plano do Dia duplicado", async () => {
    const existingPlan = {
      id: 891,
      factoryId: 1,
      status: "pending",
      dueAt: now,
      completedAt: null,
      module: "sensory",
      area: "Plano do Dia",
      title: "Plano do Dia — Controlo sensorial F1",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1, 2, 3],
      plannedCoverage: ["[\"submission\"]"],
    } as any;
    tasks.push(existingPlan);
    try {
      await expect(
        qualityRouter.createCaller(createContext()).publishDailyPlan({
          date: now,
          factoryIds: [1],
          assigneeProfileIds: [1, 2, 3],
          modules: ["sensory"],
        })
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringMatching(/já existe.*Plano do Dia/i),
      });
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === existingPlan.id), 1);
    }
  });

  it("guarda no Plano do Dia apenas as linhas de Detetores selecionadas por fábrica", async () => {
    const metalAreas = [
      { id: 901, name: "Linha 1", group: "metal", factoryId: 1, active: "true" },
      { id: 902, name: "Linha 2", group: "metal", factoryId: 1, active: "true" },
      { id: 903, name: "Linha granel", group: "metal", factoryId: 2, active: "true" },
      { id: 904, name: "Linha de embalagem", group: "metal", factoryId: 2, active: "true" },
    ];
    areaRows.push(...metalAreas as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await caller.publishDailyPlan({
        date: new Date(2026, 7, 20, 10, 0, 0),
        factoryIds: [1, 2],
        assigneeProfileIds: [1, 2, 3],
        modules: ["metal_detectors"],
        metalDetectorLinesByFactory: {
          "1": ["Linha 1"],
          "2": ["Linha granel"],
        },
      });

      expect(dbInserts.at(-1)).toEqual(expect.arrayContaining([
        expect.objectContaining({ module: "metal_detectors", factoryId: 1, metalDetectorLines: ["Linha 1"] }),
        expect.objectContaining({ module: "metal_detectors", factoryId: 2, metalDetectorLines: ["Linha granel"] }),
      ]));
    } finally {
      areaRows.splice(-metalAreas.length, metalAreas.length);
    }
  });

  it("considera concluído o BPHF quando todos os critérios selecionados no Plano foram preenchidos", async () => {
    const plannedTaskId = 519;
    const selectedCriterion = "Higienização das mãos dos manipuladores";
    tasks.push({ id: plannedTaskId, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1], bphfCriteria: [selectedCriterion] } as any);
    entries.push(...["Produção", "Embalagem", "Limpeza"].map((area, index) => ({ id: 519 + index, factoryId: 1, module: "bphf", area, title: "Verificação de BPHF", result: "C", completedAt: now, payload: { criterion: selectedCriterion, plannedTaskId, plannedDate: now.toISOString() } } as any)));
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: now });

      expect(dashboard.moduleProgressByFactory.bphf[0]).toMatchObject({ factoryId: 1, expected: 3, completed: 3, percentage: 100 });
    } finally {
      entries.splice(-3, 3);
      tasks.pop();
    }
  });

  it("publica o mesmo Plano do Dia em várias datas úteis e devolve o resumo por data", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const nextDate = new Date(now);
    nextDate.setDate(nextDate.getDate() + 3);

    const result = await caller.publishDailyPlan({ dates: [now, nextDate], factoryIds: [1], assigneeProfileIds: [1, 2, 3], modules: ["internal_analysis"] });

    expect(result).toMatchObject({ success: true, created: 2, alreadyPresent: 0, dates: [
      { date: now.toISOString().slice(0, 10), created: 1, alreadyPresent: 0 },
      { date: nextDate.toISOString().slice(0, 10), created: 1, alreadyPresent: 0 },
    ] });
    expect(dbInserts.at(-1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ module: "internal_analysis", factoryId: null, dueAt: now }),
      expect.objectContaining({ module: "internal_analysis", factoryId: null, dueAt: nextDate }),
    ]));
  });

  it("mantém o BPHF do dia acessível para verificações adicionais depois de cumprir o mínimo", async () => {
    tasks.push({ id: 513, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const authorization = await caller.controlAuthorization({ module: "bphf", factoryId: 1, plannedTaskId: 513 });

      expect(authorization).toMatchObject({ allowed: true, taskId: 513 });
    } finally {
      tasks.pop();
    }
  });

  it("não mantém Temperaturas como pendência retroativa quando a data operacional já está completa", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 510, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    entries.push({ id: 510, factoryId: 1, module: "temperature_controls", area: "Área da Qualidade", result: "C", completedAt: now, payload: { plannedTaskId: 510, plannedDate: previousDate.toISOString(), equipment: [{ id: "f1-freezer-1", temperature: -20 }, { id: "f1-freezer-2", temperature: -21 }] } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const listedTasks = await caller.listTasks();
      const access = await caller.controlAuthorization({ module: "temperature_controls", factoryId: 1, plannedTaskId: 510 });

      expect(dashboard.moduleProgressByFactory.temperature_controls[0]).toMatchObject({ factoryId: 1, expected: 2, completed: 2, percentage: 100 });
      expect(dashboard.moduleProgressByFactory.temperature_controls[0]).not.toHaveProperty("pendingTaskId");
      expect(dashboard.moduleProgress.temperature_controls.pending).toEqual([]);
      expect(listedTasks.map((task) => task.id)).not.toContain(510);
      expect(access).toMatchObject({ allowed: false, isPreviousPending: false });
    } finally {
      entries.pop();
    }
  });

  it("reconcilia no dashboard uma tarefa concluída por registo associado mesmo sem data planeada no payload legado", async () => {
    const previousDate = new Date(2026, 7, 12, 10, 0, 0);
    const plannedTaskId = 530;
    tasks.push({ id: plannedTaskId, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas F1 legado", responsible: "Sabrina Esteves", assigneeProfileIds: [1], temperatureEquipmentIds: ["f1-freezer-1", "f1-freezer-2"] });
    entries.push({ id: plannedTaskId, factoryId: 1, module: "temperature_controls", area: "Área da Qualidade", result: "C", completedAt: now, payload: { plannedTaskId, equipment: [{ id: "f1-freezer-1", temperature: -20 }, { id: "f1-freezer-2", temperature: -21 }] } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const plannedControl = dashboard.plannedControls.find(item => item.id === plannedTaskId);
      const listedTasks = await caller.listTasks({ factoryId: 1 });

      expect(plannedControl).toMatchObject({ id: plannedTaskId, completed: true, missingVerificationCount: 0 });
      expect(listedTasks.map(task => task.id)).not.toContain(plannedTaskId);
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === plannedTaskId), 1);
      tasks.splice(tasks.findIndex(task => task.id === plannedTaskId), 1);
    }
  });

  it("mantém a tarefa F2 de Temperaturas pendente quando falta um equipamento previsto, mesmo com estado técnico concluído", async () => {
    const plannedTaskId = 511;
    tasks.push({ id: plannedTaskId, factoryId: 2, status: "completed", dueAt: now, completedAt: now, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas F2", responsible: "Sabrina Esteves", assigneeProfileIds: [1], temperatureEquipmentIds: ["f2-cold-room", "f2-dispatch-freezer"] });
    entries.push({ id: 511, factoryId: 2, module: "temperature_controls", area: "Câmara de Frio", result: "C", completedAt: now, payload: { plannedTaskId, plannedDate: now.toISOString(), equipment: [{ id: "f2-cold-room" }] } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: now });
      const listedTasks = await caller.listTasks({ factoryId: 2 });
      const access = await caller.controlAuthorization({ module: "temperature_controls", factoryId: 2, plannedTaskId });
      const progress = dashboard.moduleProgressByFactory.temperature_controls.find(item => item.factoryId === 2);
      const plannedControl = dashboard.plannedControls.find(item => item.id === plannedTaskId);

      expect(progress).toMatchObject({ expected: 2, completed: 1, percentage: 50, pendingTaskId: plannedTaskId });
      expect(dashboard.moduleProgress.temperature_controls.pending).toContain("Plano do Dia — Temperaturas F2");
      expect(dashboard.metrics).toMatchObject({ pending: expect.any(Number) });
      expect(dashboard.metrics.pending).toBeGreaterThan(0);
      expect(plannedControl).toMatchObject({ missingVerificationCount: 1, missingVerifications: ["Arca de Congelação expedição"] });
      expect(listedTasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: plannedTaskId, status: "pending" })]));
      expect(access).toMatchObject({ allowed: true, taskId: plannedTaskId });
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === 511), 1);
      tasks.splice(tasks.findIndex(task => task.id === plannedTaskId), 1);
    }
  });

  it("mantém Temperaturas do dia acessíveis para registos adicionais depois da verificação mínima", async () => {
    tasks.push({ id: 512, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const authorization = await caller.controlAuthorization({ module: "temperature_controls", factoryId: 1, plannedTaskId: 512 });

      expect(authorization).toMatchObject({ allowed: true, taskId: 512 });
    } finally {
      tasks.pop();
    }
  });

  it("remove Quebráveis preenchidos das pendências, da autorização e do painel Hoje na data original", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    const plannedTaskId = 520;
    tasks.push({ id: plannedTaskId, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "fragile_items", area: "Plano do Dia", title: "Plano do Dia — Quebráveis F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    entries.push({ id: plannedTaskId, factoryId: 1, module: "fragile_items", area: "Zona Tratamento Térmico", result: "C", completedAt: now, payload: { plannedTaskId, plannedDate: previousDate.toISOString(), fragileItemId: 1 } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const listedTasks = await caller.listTasks({ factoryId: 1 });
      const pendingTasks = await caller.pendingControlTasks({ module: "fragile_items", factoryId: 1 });
      const authorization = await caller.controlAuthorization({ module: "fragile_items", factoryId: 1, plannedTaskId });

      expect(dashboard.plannedControls).toEqual(expect.arrayContaining([expect.objectContaining({ id: plannedTaskId, completed: true })]));
      expect(dashboard.moduleProgressByFactory.fragile_items[0]).toMatchObject({ factoryId: 1, expected: 1, completed: 1, percentage: 100 });
      expect(listedTasks.map((task) => task.id)).not.toContain(plannedTaskId);
      expect(pendingTasks.map((task) => task.id)).not.toContain(plannedTaskId);
      expect(authorization).toMatchObject({ allowed: false, isPreviousPending: false });
    } finally {
      entries.pop();
      tasks.pop();
    }
  });

  it("não apresenta uma tarefa cancelada como pendência, mesmo quando foi atribuída a vários técnicos", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    const cancelledTaskId = 521;
    tasks.push({
      id: cancelledTaskId,
      factoryId: 1,
      status: "cancelled",
      dueAt: previousDate,
      completedAt: null,
      module: "bphf",
      area: "Plano do Dia",
      title: "Plano do Dia — BPHF F1 cancelado",
      responsible: "Sabrina Esteves, Neuza Antunes",
      assigneeProfileIds: [1, 2],
    });
    try {
      const sabrina = qualityRouter.createCaller(
        createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" })
      );
      const neuza = qualityRouter.createCaller(
        createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" })
      );

      const [sabrinaPending, neuzaPending, listedTasks] = await Promise.all([
        sabrina.pendingControlTasks({ module: "bphf", factoryId: 1 }),
        neuza.pendingControlTasks({ module: "bphf", factoryId: 1 }),
        sabrina.listTasks({ factoryId: 1 }),
      ]);

      expect(sabrinaPending.map(task => task.id)).not.toContain(cancelledTaskId);
      expect(neuzaPending.map(task => task.id)).not.toContain(cancelledTaskId);
      expect(listedTasks.map(task => task.id)).not.toContain(cancelledTaskId);
    } finally {
      tasks.pop();
    }
  });

  it("não mostra a Sabrina nem à Joana uma pendência BPHF já concluída quando existe um plano cancelado anterior", async () => {
    const previousDate = new Date(2026, 7, 13, 11, 0, 0);
    const cancelledTaskId = 522;
    const completedTaskId = 523;
    const criteria = [
      "Estado de limpeza e conservação do fardamento",
      "Higienização das mãos dos manipuladores",
      "Cumprimento geral das regras de BPHF",
    ];
    tasks.push(
      {
        id: cancelledTaskId,
        factoryId: 2,
        status: "cancelled",
        dueAt: previousDate,
        completedAt: null,
        module: "bphf",
        area: "Plano do Dia",
        title: "Plano BPHF F2 cancelado",
        responsible: "Sabrina Esteves, Joana Pina",
        assigneeProfileIds: [1, 3],
        bphfCriteria: [...criteria, "Estado de limpeza e organização dos cacifos do pessoal e de trabalho"],
      },
      {
        id: completedTaskId,
        factoryId: 2,
        status: "completed",
        dueAt: previousDate,
        completedAt: now,
        module: "bphf",
        area: "Plano do Dia",
        title: "Plano BPHF F2 concluído",
        responsible: "Sabrina Esteves, Joana Pina",
        assigneeProfileIds: [1, 3],
        bphfCriteria: criteria,
      }
    );
    entries.push(
      ...["Embalagem", "Limpeza", "Produção"].flatMap((area, areaIndex) =>
        criteria.map((criterion, criterionIndex) => ({
          id: 5220 + areaIndex * criteria.length + criterionIndex,
          factoryId: 2,
          module: "bphf",
          area,
          title: criterion,
          result: "C",
          completedAt: now,
          payload: { plannedTaskId: completedTaskId, plannedDate: previousDate.toISOString() },
        } as any))
      )
    );
    try {
      const sabrina = qualityRouter.createCaller(
        createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" })
      );
      const joana = qualityRouter.createCaller(
        createContext({ id: 3, name: "Joana Pina", title: "Resp. Qualidade", role: "manager" })
      );

      const [sabrinaPending, joanaPending, sabrinaTasks, joanaTasks, dashboard] = await Promise.all([
        sabrina.pendingControlTasks({ module: "bphf", factoryId: 2, viewerProfileId: 1 }),
        joana.pendingControlTasks({ module: "bphf", factoryId: 2, viewerProfileId: 3 }),
        sabrina.listTasks({ factoryId: 2, viewerProfileId: 1 }),
        joana.listTasks({ factoryId: 2, viewerProfileId: 3 }),
        sabrina.dashboard({ date: previousDate, viewerProfileId: 1 }),
      ]);

      [sabrinaPending, joanaPending].forEach(taskList => {
        expect(taskList.map(task => task.id)).not.toContain(cancelledTaskId);
        expect(taskList.map(task => task.id)).not.toContain(completedTaskId);
      });
      [sabrinaTasks, joanaTasks].forEach(taskList => {
        expect(taskList.map(task => task.id)).not.toContain(cancelledTaskId);
        expect(taskList.filter(task => task.id === completedTaskId)).toEqual(
          expect.arrayContaining([expect.objectContaining({ status: "completed" })])
        );
      });
      expect(dashboard.plannedControls).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: completedTaskId, completed: true })])
      );
      expect(dashboard.plannedControls.map(task => task.id)).not.toContain(cancelledTaskId);
    } finally {
      entries.splice(-9, 9);
      tasks.splice(-2, 2);
    }
  });

  it("aplica a mesma ausência de pendência a técnicas, responsáveis e perfil de consulta", async () => {
    const previousDate = new Date(2026, 7, 13, 11, 0, 0);
    const cancelledTaskId = 524;
    const completedTaskId = 525;
    tasks.push(
      {
        id: cancelledTaskId,
        factoryId: 2,
        status: "cancelled",
        dueAt: previousDate,
        completedAt: null,
        module: "bphf",
        area: "Plano do Dia",
        title: "Plano BPHF F2 cancelado para todos os perfis",
        responsible: "Equipa",
        assigneeProfileIds: [1, 2, 3, 60001, 90001],
      },
      {
        id: completedTaskId,
        factoryId: 2,
        status: "completed",
        dueAt: previousDate,
        completedAt: now,
        module: "bphf",
        area: "Plano do Dia",
        title: "Plano BPHF F2 concluído para todos os perfis",
        responsible: "Equipa",
        assigneeProfileIds: [1, 2, 3, 60001, 90001],
      }
    );
    const profiles = [
      { id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" as const },
      { id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" as const },
      { id: 3, name: "Joana Pina", title: "Resp. Qualidade", role: "manager" as const },
      { id: 60001, name: "Gestão", title: "Consulta", role: "viewer" as const },
      { id: 90001, name: "Sabrina Almeida Esteves", title: "Resp. Qualidade", role: "manager" as const },
    ];
    try {
      const pendingByProfile = await Promise.all(
        profiles.map(profile =>
          qualityRouter
            .createCaller(createContext(profile))
            .pendingControlTasks({ module: "bphf", factoryId: 2, viewerProfileId: profile.id })
        )
      );
      const cancelledAuthorization = await qualityRouter
        .createCaller(createContext(profiles[0]))
        .controlAuthorization({
          module: "bphf",
          factoryId: 2,
          plannedTaskId: cancelledTaskId,
          viewerProfileId: profiles[0].id,
        });

      pendingByProfile.forEach(pending => {
        expect(pending.map(task => task.id)).not.toContain(cancelledTaskId);
        expect(pending.map(task => task.id)).not.toContain(completedTaskId);
      });
      expect(cancelledAuthorization).toMatchObject({ allowed: false, taskId: null });
    } finally {
      tasks.splice(-2, 2);
    }
  });

  it("mantém o Controlo sensorial do dia acessível para validar produtos adicionais", async () => {
    tasks.push({ id: 514, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Controlo sensorial F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const authorization = await caller.controlAuthorization({ module: "sensory", factoryId: 1, plannedTaskId: 514 });

      expect(authorization).toMatchObject({ allowed: true, taskId: 514, isPreviousPending: false });
    } finally {
      tasks.pop();
    }
  });

  it("mantém o Shelf-life acessível para registos adicionais na data do plano já concluído", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    const shelfLifePlan = { id: 5141, factoryId: 3, status: "completed", dueAt: previousDate, completedAt: previousDate, module: "shelf_life", area: "Plano do Dia", title: "Plano do Dia — Shelf-life F3", responsible: "Sabrina Esteves", assigneeProfileIds: [1] };
    const shelfLifeEntry = { id: 51411, factoryId: 3, module: "shelf_life", area: "Shelf-life", title: "Shelf-life — Conforme", result: "C", completedAt: previousDate, payload: { plannedTaskId: shelfLifePlan.id, plannedDate: previousDate.toISOString() } };
    tasks.push(shelfLifePlan as any);
    entries.push(shelfLifeEntry as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "shelf_life", factoryId: 3, plannedDate: previousDate })).resolves.toMatchObject({ allowed: true, taskId: shelfLifePlan.id, isPreviousPending: true });
    } finally {
      entries.splice(entries.indexOf(shelfLifeEntry as any), 1);
      tasks.splice(tasks.indexOf(shelfLifePlan as any), 1);
    }
  });

  it("mantém as Análises internas do dia acessíveis para validar outra análise após a primeira", async () => {
    tasks.push({ id: 517, factoryId: null, status: "completed", dueAt: now, completedAt: now, module: "internal_analysis", area: "Plano do Dia", title: "Plano do Dia — Análises internas", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "internal_analysis", plannedTaskId: 517 })).resolves.toMatchObject({ allowed: true, taskId: 517, isPreviousPending: false });
      await expect(caller.createEntry({ module: "internal_analysis", title: "Teste rápido mostarda", area: "Mostarda", result: "C", plannedTaskId: 517, payload: { category: "Mostarda", test: "Teste rápido mostarda", tests: ["Teste rápido mostarda"], analyses: [{ category: "Mostarda", test: "Teste rápido mostarda" }], samples: [{ product: "Produto 2", client: "Cliente", lot: "L-2", result: "negative", controlResult: "C" }] }, createNonconformity: false, severity: "medium" })).resolves.toMatchObject({ success: true });
      expect(dbInserts).toEqual(expect.arrayContaining([expect.objectContaining({ module: "internal_analysis", title: "Teste rápido mostarda", factoryId: null })]));
    } finally {
      tasks.pop();
    }
  });

  it("mantém as Análises internas retroativas acessíveis para um registo adicional", async () => {
    const taskId = 5171;
    const previousDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    tasks.push({ id: taskId, factoryId: null, status: "completed", dueAt: previousDate, completedAt: previousDate, module: "internal_analysis", area: "Plano do Dia", title: "Plano do Dia — Análises internas retroativas", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    entries.push({
      id: taskId,
      factoryId: null,
      module: "internal_analysis",
      area: "Ovo",
      result: "C",
      completedAt: previousDate,
      payload: { plannedTaskId: taskId, plannedDate: previousDate.toISOString(), tests: ["Teste rápido ovo"] },
    } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
      await expect(caller.controlAuthorization({ module: "internal_analysis", plannedTaskId: taskId })).resolves.toMatchObject({ allowed: true, taskId, isPreviousPending: true });
      await expect(caller.controlAuthorization({ module: "internal_analysis", plannedDate: previousDate })).resolves.toMatchObject({ allowed: true, taskId, isPreviousPending: true });
    } finally {
      entries.pop();
      tasks.pop();
    }
  });

  it("considera completo o controlo analítico com um registo e conserva registos adicionais do mesmo dia", async () => {
    const taskId = 519;
    const entryIds = [5191, 5192];
    tasks.push({ id: taskId, factoryId: null, status: "pending", dueAt: now, completedAt: null, module: "internal_analysis", area: "Plano do Dia", title: "Plano do Dia — Análises internas múltiplas", responsible: "Equipa", assigneeProfileIds: [1] });
    entries.push(
      ...entryIds.map((id, index) => ({
        id,
        factoryId: null,
        module: "internal_analysis",
        area: index === 0 ? "Ovo" : "Mostarda",
        result: "C",
        completedAt: new Date(now.getTime() + index * 60_000),
        payload: { plannedTaskId: taskId, tests: [index === 0 ? "Teste rápido ovo" : "Teste rápido mostarda"] },
      })) as any
    );
    try {
      const dashboard = await qualityRouter.createCaller(createContext()).dashboard({ date: now });
      expect(dashboard.moduleProgress.internal_analysis).toMatchObject({ expected: 1, completed: 1, percentage: 100 });
      expect(entries.filter(entry => entry.module === "internal_analysis" && entry.payload?.plannedTaskId === taskId)).toHaveLength(2);
      expect(dashboard.plannedControls).toEqual(expect.arrayContaining([expect.objectContaining({ id: taskId, completed: true })]));
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === entryIds[0]), entryIds.length);
      tasks.splice(tasks.findIndex(task => task.id === taskId), 1);
    }
  });

  it("aceita submeter outro produto sensorial depois de o primeiro ter concluído a tarefa", async () => {
    tasks.push({ id: 515, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Controlo sensorial F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const result = await caller.createEntry({ module: "sensory", title: "Controlo sensorial — Produto 2", area: "Controlo sensorial", factoryId: 1, result: "C", payload: { product: "Produto 2", lot: "L2", validity: "2026-09-01" }, createNonconformity: false, severity: "medium" });

      expect(result).toMatchObject({ success: true });
      expect(dbInserts).toEqual(expect.arrayContaining([expect.objectContaining({ module: "sensory", title: "Controlo sensorial — Produto 2", factoryId: 1 })]));
      expect(dbUpdates).toEqual(expect.arrayContaining([expect.objectContaining({ status: "completed", completedByProfileId: 1 })]));
    } finally {
      tasks.pop();
    }
  });

  it("guarda o colaborador responsável no produto sensorial e na incidência associada", async () => {
    tasks.push({ id: 5151, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial com colaborador", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.createEntry({
        module: "sensory",
        title: "Controlo sensorial — Pão de mistura",
        area: "Controlo sensorial",
        factoryId: 1,
        result: "NC",
        payload: {
          product: "Pão de mistura",
          lot: "L-26264",
          validity: "2026-09-30",
          collaboratorId: 71,
          collaboratorName: "Nome não validado pelo cliente",
        },
        createNonconformity: false,
        severity: "medium",
      })).resolves.toMatchObject({ success: true, incidence: true });

      expect(dbInserts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          module: "sensory",
          result: "NC",
          payload: expect.objectContaining({
            collaboratorId: 71,
            collaboratorName: "Maria Silva",
          }),
        }),
      ]));
    } finally {
      tasks.pop();
    }
  });

  it("permite atualizar o colaborador responsável num registo sensorial", async () => {
    const sensoryEntry = {
      id: 5152,
      factoryId: 1,
      module: "sensory",
      area: "Controlo sensorial",
      title: "Controlo sensorial — Pão de mistura",
      result: "NC",
      notes: "Desvio de aspeto.",
      completedAt: now,
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      registeredByTitle: "Resp. Qualidade",
      payload: { product: "Pão de mistura", lot: "L-26264", validity: "2026-09-30" },
    };
    entries.unshift(sensoryEntry);
    try {
      await expect(qualityRouter.createCaller(createContext()).updateControlEntry({
        id: sensoryEntry.id,
        title: sensoryEntry.title,
        area: sensoryEntry.area,
        factoryId: 1,
        result: "NC",
        notes: sensoryEntry.notes,
        productName: "Pão de mistura",
        lot: "L-26264",
        validity: "2026-09-30",
        collaboratorId: 71,
      })).resolves.toMatchObject({ success: true });

      expect(dbUpdates.at(-1)).toMatchObject({
        payload: expect.objectContaining({
          collaboratorId: 71,
          collaboratorName: "Maria Silva",
          editHistory: [
            expect.objectContaining({
              previousCollaboratorId: null,
              collaboratorId: 71,
            }),
          ],
        }),
      });
    } finally {
      entries.shift();
    }
  });

  it("mantém os Detetores de Metais do dia acessíveis para registar produtos adicionais depois do mínimo", async () => {
    tasks.push({ id: 518, factoryId: 2, status: "completed", dueAt: now, completedAt: now, module: "metal_detectors", area: "Plano do Dia", title: "Plano do Dia — Detetores de metais F2", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "metal_detectors", factoryId: 2, plannedTaskId: 518 })).resolves.toMatchObject({ allowed: true, taskId: 518, isPreviousPending: false });
      await expect(caller.createEntry({ module: "metal_detectors", title: "Detetor de metais — Linha principal · Produto adicional", area: "Linha principal", factoryId: 2, result: "C", plannedTaskId: 518, payload: { product: "Produto adicional", lot: "L-2", productValidation: "C" }, createNonconformity: false, severity: "critical" })).resolves.toMatchObject({ success: true });
    } finally {
      tasks.pop();
    }
  });

  it("mantém as Caixas de Sugestões incompletas quando só uma localização foi verificada", async () => {
    tasks.push({ id: 516, factoryId: 1, status: "completed", dueAt: now, completedAt: now, module: "suggestion_boxes", area: "Plano do Dia", title: "Plano do Dia — Caixas F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    entries.push({ id: 516, factoryId: 1, module: "suggestion_boxes", area: "Caixa WC feminino", result: "C", completedAt: now, payload: { plannedTaskId: 516, plannedDate: now.toISOString(), location: "Caixa WC feminino" } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: now });
      const access = await caller.controlAuthorization({ module: "suggestion_boxes", factoryId: 1, plannedTaskId: 516 });

      expect(dashboard.moduleProgressByFactory.suggestion_boxes[0]).toMatchObject({ factoryId: 1, expected: 3, completed: 1, percentage: 33.3 });
      expect(dashboard.moduleProgress.suggestion_boxes).toMatchObject({ expected: 3, completed: 1, percentage: 33.3 });
      expect(dashboard.moduleProgress.suggestion_boxes.pending).toContain("Plano do Dia — Caixas F1");
      expect(access).toMatchObject({ allowed: true, taskId: 516 });
    } finally {
      entries.pop();
      tasks.pop();
    }
  });

  it("não mantém Detetores de Metais como pendência quando todas as linhas planeadas foram verificadas", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 511, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "metal_detectors", area: "Plano do Dia", title: "Plano do Dia — Detetores F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    areaRows.push({ id: 201, name: "Linha 1", group: "metal", factoryId: 1, active: "true" } as any, { id: 202, name: "Linha 2", group: "metal", factoryId: 1, active: "true" } as any, { id: 203, name: "Linha Croutons", group: "metal", factoryId: 1, active: "true" } as any);
    entries.push(...["Linha 1", "Linha 2", "Linha Croutons"].map((area, index) => ({ id: 511 + index, factoryId: 1, module: "metal_detectors", area, result: "C", completedAt: now, payload: { plannedTaskId: 511, plannedDate: previousDate.toISOString() } } as any)));
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const listedTasks = await caller.listTasks();
      const access = await caller.controlAuthorization({ module: "metal_detectors", factoryId: 1, plannedTaskId: 511 });

      expect(dashboard.moduleProgressByFactory.metal_detectors[0]).toMatchObject({ factoryId: 1, expected: 3, completed: 3, percentage: 100 });
      expect(dashboard.moduleProgressByFactory.metal_detectors[0]).not.toHaveProperty("pendingTaskId");
      expect(dashboard.moduleProgress.metal_detectors.pending).toEqual([]);
      expect(listedTasks.map((task) => task.id)).not.toContain(511);
      expect(access).toMatchObject({ allowed: false, isPreviousPending: false });
    } finally {
      entries.splice(-3, 3);
      areaRows.splice(-3, 3);
    }
  });

  it("fecha a tarefa de Detetores quando a única linha selecionada no Plano fica verificada", async () => {
    const plannedTaskId = 519;
    tasks.push({ id: plannedTaskId, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "metal_detectors", area: "Plano do Dia", title: "Plano do Dia — Detetores F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1], metalDetectorLines: ["Linha 1"] });
    areaRows.push({ id: 204, name: "Linha 1", group: "metal", factoryId: 1, active: "true" } as any, { id: 205, name: "Linha 2", group: "metal", factoryId: 1, active: "true" } as any);
    persistInsertedControlEntries = true;
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.createEntry({ module: "metal_detectors", title: "Detetor de metais — Linha 1 · Produto adicional", area: "Linha 1", factoryId: 1, result: "C", plannedTaskId, payload: { product: "Produto adicional", lot: "L-1", productValidation: "C" }, createNonconformity: false, severity: "critical" })).resolves.toMatchObject({ success: true });

      expect(dbUpdates).toEqual(expect.arrayContaining([expect.objectContaining({ status: "completed", completedByProfileId: 1 })]));
    } finally {
      persistInsertedControlEntries = false;
      entries.splice(-1, 1);
      areaRows.splice(-2, 2);
      tasks.pop();
    }
  });

  it("não mantém Checklist Mensal como pendência quando todos os itens aplicáveis foram registados", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 512, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "monthly_checklist", area: "Plano do Dia", title: "Plano do Dia — Checklist F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    entries.push({ id: 512, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId: 512, plannedDate: previousDate.toISOString(), checklistItemId: 301 } } as any, { id: 513, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId: 512, plannedDate: previousDate.toISOString(), checklistItemId: 302 } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const listedTasks = await caller.listTasks();
      const access = await caller.controlAuthorization({ module: "monthly_checklist", factoryId: 1, plannedTaskId: 512 });

      expect(dashboard.moduleProgressByFactory.monthly_checklist[0]).toMatchObject({ factoryId: 1, expected: 2, completed: 2, percentage: 100 });
      expect(dashboard.moduleProgressByFactory.monthly_checklist[0]).not.toHaveProperty("pendingTaskId");
      expect(dashboard.moduleProgress.monthly_checklist.pending).toEqual([]);
      expect(listedTasks.map((task) => task.id)).not.toContain(512);
      expect(access).toMatchObject({ allowed: false, isPreviousPending: false });
    } finally {
      entries.splice(-2, 2);
    }
  });

  it("mantém a Checklist Mensal pendente até todas as Áreas/Zonas de cada ponto serem preenchidas", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    const plannedTaskId = 520;
    tasks.push({ id: plannedTaskId, factoryId: 1, status: "pending", dueAt: previousDate, completedAt: null, module: "monthly_checklist", area: "Plano do Dia", title: "Plano do Dia — Checklist F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    monthlyAreaRows.push({ id: 202, name: "Embalamento", active: "true" });
    monthlyAreaAssignments.push({ checklistItemId: 301, checklistAreaId: 202 });
    entries.push(
      { id: 520, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId, plannedDate: previousDate.toISOString(), checklistItemId: 301 } } as any,
      { id: 521, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId, plannedDate: previousDate.toISOString(), checklistItemId: 302 } } as any
    );
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      const dashboard = await caller.dashboard({ date: previousDate });
      const listedTasks = await caller.listTasks();
      const access = await caller.controlAuthorization({ module: "monthly_checklist", factoryId: 1, plannedTaskId });
      const pendingControls = await caller.pendingControlTasks({ module: "monthly_checklist", factoryId: 1 });

      expect(dashboard.moduleProgressByFactory.monthly_checklist[0]).toMatchObject({ factoryId: 1, expected: 3, completed: 2, percentage: 66.7, pendingTaskId: plannedTaskId });
      expect(listedTasks.map(task => task.id)).toContain(plannedTaskId);
      expect(access).toMatchObject({ allowed: true, taskId: plannedTaskId, isPreviousPending: false });
      expect(pendingControls.map(task => task.id)).toContain(plannedTaskId);
    } finally {
      entries.splice(-2, 2);
      monthlyAreaAssignments.pop();
      monthlyAreaRows.pop();
      tasks.pop();
    }
  });

  it("abre em 27/11 o ciclo mensal de 02/11 sem o classificar como retroativo", async () => {
    const today = new Date("2026-11-27T12:00:00Z");
    const dueAt = new Date("2026-11-02T12:00:00Z");
    vi.setSystemTime(today);
    tasks.push({ id: 5820004, factoryId: 1, status: "pending", dueAt, completedAt: null, module: "monthly_checklist", area: "Plano do Dia", title: "Controlo Mensal novembro F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    await expect(caller.controlAuthorization({ module: "monthly_checklist", factoryId: 1, plannedDate: today })).resolves.toMatchObject({ allowed: true, taskId: 5820004, dueAt, isPreviousPending: false });
    await expect(caller.controlAuthorization({ module: "monthly_checklist", factoryId: 1, plannedDate: today, plannedTaskId: 5820004 })).resolves.toMatchObject({ allowed: true, taskId: 5820004, isPreviousPending: false });
    const dashboard = await caller.dashboard({ date: today });
    expect(dashboard.moduleProgressByFactory.monthly_checklist[0]).toMatchObject({ expected: 2, completed: 0, pendingTaskId: 5820004 });
    expect(dashboard.plannedControls.filter(task => task.module === "monthly_checklist")).toHaveLength(1);
    const briefing = await qualityRouter.createCaller(createContext()).qualityManagerAiBriefing({});
    expect(briefing.priorities.overdueTasks.some(task => task.id === 5820004)).toBe(false);
    expect(briefing.priorities.todayTasks.some(task => task.id === 5820004)).toBe(true);
  });

  it("agrupa duplicados legados de outubro num único ciclo sem esconder os pontos reais em falta", async () => {
    vi.setSystemTime(new Date("2026-11-27T12:00:00Z"));
    for (const [id, day, assignee] of [[27, 2, 1], [28, 15, 2], [29, 21, 1], [30, 28, 2]]) {
      tasks.push({ id, factoryId: 1, status: "pending", dueAt: new Date(`2026-10-${String(day).padStart(2, "0")}T12:00:00Z`), completedAt: null, module: "monthly_checklist", area: "Plano do Dia", title: "Controlo Mensal outubro F1", responsible: "Equipa", assigneeProfileIds: [assignee] });
    }
    entries.push({ id: 782, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: new Date("2026-10-28T12:00:00Z"), payload: { plannedTaskId: 30, plannedDate: "2026-10-28T12:00:00Z", checklistItemId: 301 } } as any);
    try {
      for (const profile of [profileRows[0]!, profileRows[1]!, profileRows[2]!]) {
        const caller = qualityRouter.createCaller(createContext(profile as any));
        await expect(caller.controlAuthorization({ module: "monthly_checklist", factoryId: 1, plannedTaskId: 30, plannedDate: new Date("2026-10-31T12:00:00Z") })).resolves.toMatchObject({ allowed: true, taskId: 27, isPreviousPending: true });
        const pending = await caller.pendingControlTasks({ module: "monthly_checklist", factoryId: 1 });
        expect(pending).toHaveLength(1);
        expect(pending[0]?.id).toBe(27);
      }
      const dashboard = await qualityRouter.createCaller(createContext()).dashboard({ date: new Date("2026-10-31T12:00:00Z") });
      expect(dashboard.moduleProgressByFactory.monthly_checklist[0]).toMatchObject({ expected: 2, completed: 1, percentage: 50, pendingTaskId: 27 });
      const briefing = await qualityRouter.createCaller(createContext()).qualityManagerAiBriefing({});
      expect(briefing.priorities.overdueTasks.filter(task => [27,28,29,30].includes(task.id))).toHaveLength(1);
    } finally { entries.pop(); }
  });

  it("identifica para cada perfil as revisões retroativas que ainda não abriu", async () => {
    const previousDate = new Date(2026, 7, 13, 10, 0, 0);
    archiveRows.push({ id: 701, operationalDate: previousDate, revision: 2, archiveKind: "retroactive_revision", revisionReason: "Registo retroativo concluído.", createdBy: "Sabrina Esteves", createdAt: now, snapshot: {} }, { id: 702, operationalDate: previousDate, revision: 1, archiveKind: "initial", revisionReason: null, createdBy: "Sistema", createdAt: now, snapshot: {} });
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    const attention = await caller.dailyReportArchiveAttention();
    const marked = await caller.markDailyReportArchiveViewed({ archiveId: 701 });

    expect(attention).toMatchObject({ count: 1, revisions: [expect.objectContaining({ id: 701, revision: 2 })] });
    expect(marked).toEqual({ success: true, tracked: true });
    expect(dbInserts.at(-1)).toMatchObject({ archiveId: 701, profileId: 1 });
  });

  it("filtra os resultados de Temperaturas por período e equipamento", async () => {
    entries.push({ id: 77, factoryId: 1, module: "temperature_controls", area: "Área da Qualidade", result: "NC", completedAt: now, registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade", payload: { equipment: [{ id: "f1-freezer-1", name: "Equipamento de congelação 1", area: "Área da Qualidade", limit: -18, temperature: -16, result: "NC", notes: "Ajuste solicitado" }, { id: "f1-freezer-2", name: "Equipamento de congelação 2", area: "Área da Qualidade", limit: -18, temperature: -19, result: "C", notes: "" }] } } as any);
    const caller = qualityRouter.createCaller(createContext());

    const results = await caller.temperatureHistory({ startDate: now, endDate: now, equipmentId: "f1-freezer-1" });

    expect(results).toEqual([expect.objectContaining({ equipmentId: "f1-freezer-1", temperature: -16, result: "NC", notes: "Ajuste solicitado", completedAt: now, registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade" })]);
    entries.pop();
  });

  it("consulta as observações de uma fábrica sem exigir a conclusão global do módulo", async () => {
    const originalNotes = entries[0]!.notes;
    entries[0]!.notes = "Registo concluído, com acompanhamento parcial noutra fábrica.";
    const caller = qualityRouter.createCaller(createContext());

    const observations = await caller.controlObservations({ module: "bphf", factoryId: 1 });

    expect(observations.entries).toHaveLength(1);
    expect(observations.entries[0]).toMatchObject({ area: "Produção T", notes: "Registo concluído, com acompanhamento parcial noutra fábrica." });
    entries[0]!.notes = originalNotes;
  });

  it("permite consultar a operação com um perfil PIN mesmo sem conta Manus", async () => {
    const pinOnlyContext = { ...createContext(), user: null, operatorProfile: { id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" as const } };
    const caller = qualityRouter.createCaller(pinOnlyContext);

    await expect(caller.metadata()).resolves.toMatchObject({ factories: factoryRows });
    await expect(caller.dashboard({ factoryId: 1 })).resolves.toMatchObject({ metrics: { dailyExecutionRate: 50 } });
  });

  it("não cria obrigações automáticas a partir do catálogo de planos", async () => {
    plans.push({ id: 1, title: "BPHF diário", module: "bphf", areaId: 101, factoryId: 1, frequency: "daily", active: "true" });
    const caller = qualityRouter.createCaller(createContext());
    const dashboard = await caller.dashboard({ factoryId: 1 });

    expect(dashboard.metrics.dailyExecutionRate).toBe(50);
    expect(dashboard.moduleProgress.bphf).toMatchObject({ expected: 0, completed: 0, percentage: 0 });
  });

  it("não apresenta controlos pendentes quando não existe Plano do Dia", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const dateWithoutSchedule = new Date(2026, 7, 23, 10, 0, 0);
    const dashboard = await caller.dashboard({ factoryId: 1, date: dateWithoutSchedule });

    expect(dashboard.metrics.dailyExecutionRate).toBe(0);
    expect(dashboard.metrics).toMatchObject({ pending: 0, overdue: 0, completedToday: 0 });
    expect(dashboard.tasks).toEqual([]);
    expect(dashboard.taskGroups).toEqual({ today: [], tomorrow: [], thisWeek: [] });
    expect(dashboard.plannedControls).toEqual([]);
    expect(dashboard.moduleProgress.bphf).toMatchObject({ expected: 0, completed: 0, registeredToday: 0, percentage: 0 });
  });

  it("não agenda automaticamente a expedição comum", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const dashboard = await caller.dashboard();
    expect(dashboard.moduleProgress.dispatch_control).toMatchObject({ expected: 0, completed: 0, registeredToday: 0, percentage: 0, pending: [] });
    expect(dashboard.moduleProgressByFactory.dispatch_control.every((entry) => entry.expected === 0)).toBe(true);
  });

  it("apresenta o estado previsto dos controlos comuns quando estão no Plano do Dia", async () => {
    addPublishedControlTask("dispatch_control", null, [1]);
    addPublishedControlTask("internal_analysis", null, [1]);
    const caller = qualityRouter.createCaller(createContext());

    const dashboard = await caller.dashboard();

    expect(dashboard.moduleProgress.dispatch_control).toMatchObject({ expected: 1, completed: 0, registeredToday: 0, percentage: 0, pending: ["Plano do Dia — dispatch_control"] });
    expect(dashboard.moduleProgress.internal_analysis).toMatchObject({ expected: 1, completed: 0, registeredToday: 0, percentage: 0, pending: ["Plano do Dia — internal_analysis"] });
  });

  it("mostra o progresso apenas das fábricas incluídas no Plano do Dia", async () => {
    tasks.push(
      { id: 4, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Ana", assigneeProfileIds: [1] },
      { id: 5, factoryId: 2, status: "pending", dueAt: now, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F2", responsible: "Ana", assigneeProfileIds: [1] },
    );
    const caller = qualityRouter.createCaller(createContext());
    const dashboard = await caller.dashboard();

    expect(dashboard.plannedControls.map((control) => control.factoryId)).toEqual([1, 2]);
    expect(dashboard.moduleProgress.bphf).toMatchObject({ expected: 24, completed: 0, percentage: 0 });
    expect(dashboard.moduleProgressByFactory.bphf).toEqual([
      { factoryId: 1, expected: 12, completed: 0, registeredToday: 0, percentage: 0, pendingTaskId: 4 },
      { factoryId: 2, expected: 12, completed: 0, registeredToday: 0, percentage: 0, pendingTaskId: 5 },
      { factoryId: 3, expected: 0, completed: 0, registeredToday: 0, percentage: 0 },
    ]);
  });

  it("agrega uma adenda BPHF de Cacifos no Plano do Dia da Fábrica 3", async () => {
    const originalAreas = [...areaRows];
    const bphfAreas = ["Embalagem", "Limpeza", "Produção"].map((name, index) => ({
      id: 930 + index,
      name,
      group: "bphf",
      factoryId: 3,
      active: "true",
    }));
    const originalTaskId = 931;
    const addendumTaskId = 932;
    const originalCriteria = [
      "Estado de limpeza e conservação do fardamento",
      "Higienização das mãos dos manipuladores",
      "Cumprimento geral das regras de BPHF",
    ];
    const cacifos = "Estado de limpeza e organização dos cacifos do pessoal e de trabalho";
    const originalTask = {
      id: originalTaskId,
      factoryId: 3,
      status: "completed",
      dueAt: now,
      completedAt: now,
      module: "bphf",
      area: "Plano do Dia",
      title: "Plano do Dia — BPHF F3",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
      bphfCriteria: originalCriteria,
      plannedCoverage: [],
      planRevision: 1,
    } as any;
    const addendumTask = {
      id: addendumTaskId,
      factoryId: 3,
      status: "pending",
      dueAt: now,
      completedAt: null,
      module: "bphf",
      area: "Plano do Dia",
      title: "Adenda ao Plano do Dia — bphf",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
      bphfCriteria: [cacifos],
      plannedCoverage: [],
      parentTaskId: originalTaskId,
      planRevision: 2,
    } as any;
    const bphfEntries = bphfAreas.flatMap((area, areaIndex) =>
      originalCriteria.map((criterion, criterionIndex) => ({
        id: 940 + areaIndex * originalCriteria.length + criterionIndex,
        factoryId: 3,
        module: "bphf",
        area: area.name,
        title: criterion,
        result: "C",
        completedAt: now,
        payload: { plannedTaskId: originalTaskId, plannedDate: now.toISOString() },
      }))
    );
    areaRows.splice(0, areaRows.length, ...bphfAreas);
    tasks.push(originalTask, addendumTask);
    entries.push(...bphfEntries);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const dashboard = await caller.dashboard({ date: now });
      const authorization = await caller.controlAuthorization({
        module: "bphf",
        factoryId: 3,
        plannedTaskId: originalTaskId,
      });
      const f3Progress = dashboard.moduleProgressByFactory.bphf.find(item => item.factoryId === 3);
      const addendumControl = dashboard.plannedControls.find(item => item.id === addendumTaskId);

      expect(f3Progress).toMatchObject({
        factoryId: 3,
        expected: 12,
        completed: 9,
        percentage: 75,
        pendingTaskId: addendumTaskId,
      });
      expect(addendumControl).toMatchObject({ id: addendumTaskId, completed: false, missingVerificationCount: 3 });
      expect(authorization).toMatchObject({
        allowed: true,
        taskId: originalTaskId,
        bphfCriteria: [...originalCriteria, cacifos],
        bphfCriterionTaskIds: {
          [originalCriteria[0]!]: originalTaskId,
          [originalCriteria[1]!]: originalTaskId,
          [originalCriteria[2]!]: originalTaskId,
          [cacifos]: addendumTaskId,
        },
      });
    } finally {
      areaRows.splice(0, areaRows.length, ...originalAreas);
      entries.splice(entries.length - bphfEntries.length, bphfEntries.length);
      tasks.splice(tasks.findIndex(task => task.id === originalTaskId), 1);
      tasks.splice(tasks.findIndex(task => task.id === addendumTaskId), 1);
    }
  });

  it("filtra NC e agrega os relatórios sem misturar a fábrica 2", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const filteredNcs = await caller.listNcs({ factoryId: 1 });
    const report = await caller.reports({ factoryId: 1 });
    expect(filteredNcs.map((nc) => nc.id)).toEqual([1, 2]);
    expect(report).toMatchObject({ planCompliance: 50, openNcs: 1, criticalOpen: 1 });
    expect(report.modules.find((module) => module.module === "bphf")).toMatchObject({ total: 1, conformity: 100, nc: 0 });
    expect(report.modules.find((module) => module.module === "metal_detectors")).toMatchObject({ total: 1, conformity: 0, nc: 1 });
    expect(report.recentEntries[0]).toMatchObject({ registeredByName: "Joana Pina", registeredByTitle: "Resp. Qualidade" });
  });

  it("filtra o dashboard analítico por período, módulo, resultado e estado de NC", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const report = await caller.reports({ factoryId: 1, startDate: new Date(2026, 7, 14), endDate: new Date(2026, 7, 15), module: "bphf", result: "C", ncStatus: "open" });

    expect(report.modules.find((module) => module.module === "bphf")).toMatchObject({ total: 1, conformity: 100, nc: 0 });
    expect(report.modules.find((module) => module.module === "metal_detectors")).toMatchObject({ total: 0, conformity: 0, nc: 0 });
    expect(report.openNcs).toBe(0);
    expect(report.filteredEntries).toHaveLength(1);
    expect(report.filteredEntries[0]).toMatchObject({ module: "bphf", result: "C" });
    expect(report.filters).toMatchObject({ module: "bphf", result: "C", ncStatus: "open" });
  });

  it("filtra relatórios pelas variáveis específicas de cada controlo", async () => {
    const originalEntries = [...entries];
    entries.push(
      { id: 101, factoryId: 1, module: "bphf", area: "Embalagem", result: "C", completedAt: new Date(2026, 7, 14, 11, 0), payload: { criterion: "Higiene pessoal", collaboratorName: "Maria Silva", line: "Linha 2" } },
      { id: 102, factoryId: 1, module: "sensory", area: "Controlo sensorial", result: "NC", completedAt: new Date(2026, 7, 14, 12, 0), payload: { product: "Pão de centeio", lot: "L-2026-08", validity: "2026-09-01", calculation: { percentage: 42 } } },
      { id: 103, factoryId: 1, module: "temperature_controls", area: "Fábrica 1", result: "C", completedAt: new Date(2026, 7, 14, 13, 0), payload: { equipment: [{ name: "Arca de congelação 1", area: "Qualidade", temperature: -20 }] } },
    );
    const caller = qualityRouter.createCaller(createContext());
    const bphf = await caller.reports({ module: "bphf", inspectedCollaborator: "Maria", verificationType: "Higiene" });
    expect(bphf.filteredEntries.map((entry) => entry.id)).toEqual([101]);
    const sensory = await caller.reports({ module: "sensory", productName: "centeio", lot: "L-2026-08" });
    expect(sensory.filteredEntries.map((entry) => entry.id)).toEqual([102]);
    const temperatures = await caller.reports({ module: "temperature_controls", equipment: "Arca de congelação 1" });
    expect(temperatures.filteredEntries.map((entry) => entry.id)).toEqual([103]);
    const freeSearch = await caller.reports({ detailSearch: "L-2026-08" });
    expect(freeSearch.filteredEntries.map((entry) => entry.id)).toEqual([102]);
    entries.splice(0, entries.length, ...originalEntries);
  });

  it("filtra relatórios por colaborador e alerta ao acumular três incidências sem NC em seis meses", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const report = await caller.reports({ collaboratorProfileId: 3 });
    expect(report.filteredEntries.map((entry) => entry.id)).toEqual([1]);

    const originalEntries = [...entries];
    entries.push(
      { id: 91, factoryId: 1, module: "bphf", area: "Produção", result: "NC", completedAt: new Date(2026, 6, 4), payload: { collaboratorId: 42, collaboratorName: "Marco Monteiro" } },
      { id: 92, factoryId: 1, module: "bphf", area: "Produção", result: "NC", completedAt: new Date(2026, 6, 18), payload: { collaboratorId: 42, collaboratorName: "Marco Monteiro" } },
      { id: 93, factoryId: 1, module: "bphf", area: "Produção", result: "NC", completedAt: new Date(2026, 7, 2), payload: { collaboratorId: 42, collaboratorName: "Marco Monteiro" } },
    );
    const alerts = await caller.incidenceRecurrenceAlerts();
    expect(alerts).toContainEqual(expect.objectContaining({ collaboratorId: 42, collaboratorName: "Marco Monteiro", total: 3 }));
    entries.splice(0, entries.length, ...originalEntries);
  });

  it("conta seguimentos NC como reincidências sem criar novas incidências", async () => {
    const originalEntries = [...entries];
    entries.push({
      id: 940,
      factoryId: 1,
      module: "bphf",
      area: "Produção",
      result: "NC",
      completedAt: new Date(2026, 8, 7),
      payload: {
        collaboratorId: 990001,
        collaboratorName: "Baljit Singh",
        criterion: "Estado de limpeza e organização dos cacifos",
        incidenceTreatment: { status: "in_progress", responsible: "Neuza Antunes" },
        followUpReviewAlerts: [
          {
            followUpTaskId: 941,
            completedAt: new Date(2026, 8, 10).toISOString(),
            result: "NC",
            notes: "Mantém-se.",
            registeredByName: "Neuza Antunes",
          },
          {
            followUpTaskId: 942,
            completedAt: new Date(2026, 8, 28).toISOString(),
            result: "NC",
            notes: "Reincidência confirmada.",
            registeredByName: "Neuza Antunes",
          },
        ],
      },
    });
    try {
      const caller = qualityRouter.createCaller(createContext());
      const collaboratorAlerts = await caller.incidenceRecurrenceAlerts();
      const pointAlerts = await caller.similarIncidenceAlerts();
      expect(collaboratorAlerts).toContainEqual(
        expect.objectContaining({ collaboratorId: 990001, total: 3 })
      );
      expect(pointAlerts).toContainEqual(
        expect.objectContaining({ collaboratorId: 990001, total: 3 })
      );
    } finally {
      entries.splice(0, entries.length, ...originalEntries);
    }
  });

  it("aceita uma data inicial e final iguais para consultar um único dia", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const sameDay = new Date(2026, 7, 14);

    const report = await caller.reports({ factoryId: 1, startDate: sameDay, endDate: sameDay });

    expect(report.filteredEntries).toHaveLength(3);
  });

  it("gera uma incidência shelf-life e apresenta o relatório diário por fábrica", async () => {
    addPublishedControlTask("shelf_life", 2, [3]);
    const caller = qualityRouter.createCaller(createContext());
    await caller.createEntry({
      module: "shelf_life",
      title: "Incidência shelf-life — Pão de forma",
      area: "Shelf-life",
      result: "NC",
      notes: "Bolor identificado na amostra.",
      payload: { product: "Pão de forma", lot: "L-001", validity: "2026-08-13", reason: "Bolor identificado" },
      createNonconformity: false,
      severity: "medium",
      factoryId: 2,
    });
    expect(dbInserts[0]).toMatchObject({ module: "shelf_life", registeredByProfileId: 3, registeredByName: "Joana Pina", registeredByTitle: "Resp. Qualidade" });
    expect(dbInserts).toHaveLength(1);

    const daily = await caller.dailyIncidences({ date: now, factoryId: 1 });
    expect(daily.total).toBe(1);
    expect(daily.byFactory).toEqual([{ factoryName: "Fábrica 1 (Fatiado)", total: 1 }]);
    expect(daily.incidences.map((incidence) => incidence.id)).toEqual([2]);
  });

  it("exige um perfil PIN ativo para registar controlos e reserva as tarefas à Responsável", async () => {
    const noOperator = qualityRouter.createCaller(createContext(null));
    await expect(noOperator.createEntry({ module: "bphf", title: "Verificação BPHF", area: "Produção", result: "C" })).rejects.toMatchObject({ code: "FORBIDDEN" });

    const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    await expect(technician.createTask({ title: "Tarefa pontual", factoryId: 1, dueAt: now, assigneeProfileIds: [1] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(technician.addArea({ name: "Área reservada", module: "bphf", factoryId: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("só permite preencher controlos publicados para o técnico atribuído ou para a Responsável", async () => {
    const sabrina = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    const neuza = qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" }));
    const joana = qualityRouter.createCaller(createContext());

    await expect(sabrina.createEntry({ module: "bphf", title: "Fardamento", area: "Produção", factoryId: 1, result: "C" })).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/Plano do Dia/i) });

    addPublishedControlTask("bphf", 1, [1]);
    await expect(neuza.createEntry({ module: "bphf", title: "Fardamento", area: "Produção", factoryId: 1, result: "C" })).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/outro colaborador/i) });
    await expect(sabrina.createEntry({ module: "bphf", title: "Fardamento", area: "Produção", factoryId: 1, result: "C" })).resolves.toMatchObject({ success: true });

    addPublishedControlTask("shelf_life", 2, [1]);
    await expect(joana.createEntry({ module: "shelf_life", title: "Verificação de amostra", area: "Shelf-life", factoryId: 2, result: "C" })).resolves.toMatchObject({ success: true });
    expect(dbInserts).toHaveLength(2);
  });

  it("permite ao responsável concluir um controlo pendente de um dia útil anterior com rastreabilidade", async () => {
    const previousDueAt = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 77, factoryId: 1, status: "pending", dueAt: previousDueAt, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    const sabrina = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    const authorization = await sabrina.controlAuthorization({ module: "bphf", factoryId: 1 });
    await expect(sabrina.createEntry({ module: "bphf", title: "Verificação BPHF", area: "Produção T", factoryId: 1, result: "C", performedAt: "2026-08-13", payload: { criterion: "Fardamento" } })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/justificação/i) });
    await expect(sabrina.createEntry({ module: "bphf", title: "Verificação BPHF", area: "Produção T", factoryId: 1, result: "C", retroactiveReason: "technical_unavailability", payload: { criterion: "Fardamento" } })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/data real/i) });
    await expect(sabrina.createEntry({ module: "bphf", title: "Verificação BPHF", area: "Produção T", factoryId: 1, result: "C", performedAt: "2026-08-13", retroactiveReason: "verified_not_registered", payload: { criterion: "Fardamento" } })).resolves.toMatchObject({ success: true });

    expect(authorization).toMatchObject({ allowed: true, taskId: 77, dueAt: previousDueAt, isPreviousPending: true });
    expect(dbInserts.at(-1)).toMatchObject({ completedAt: new Date("2026-08-13T12:00:00"), payload: { criterion: "Estado de limpeza e conservação do fardamento", plannedTaskId: 77, plannedDate: previousDueAt.toISOString(), registeredAgainstPreviousPlan: true, actualVerificationDate: "2026-08-13", retroactiveJustification: { code: "verified_not_registered", label: "Controlo verificado no dia agendado, mas não registado", details: null } } });
  });

  it("prioriza o Plano do Dia atual e abre uma pendência específica apenas quando é solicitada", async () => {
    const previousDueAt = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push(
      { id: 78, factoryId: 1, status: "pending", dueAt: previousDueAt, completedAt: null, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial F1 anterior", responsible: "Sabrina Esteves", assigneeProfileIds: [1] },
      { id: 79, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial F1 hoje", responsible: "Sabrina Esteves", assigneeProfileIds: [1] },
    );
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    await expect(caller.controlAuthorization({ module: "sensory", factoryId: 1 })).resolves.toMatchObject({ taskId: 79, isPreviousPending: false });
    await expect(caller.controlAuthorization({ module: "sensory", factoryId: 1, plannedTaskId: 78 })).resolves.toMatchObject({ taskId: 78, isPreviousPending: true, dueAt: previousDueAt });
  });

  it("rejeita uma pendência quando o plannedTaskId e a plannedDate não correspondem", async () => {
    const previousDueAt = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 780, factoryId: 1, status: "pending", dueAt: previousDueAt, completedAt: null, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial F1 com data incompatível", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "sensory", factoryId: 1, plannedTaskId: 780, plannedDate: now })).resolves.toMatchObject({ allowed: false, taskId: null });
    } finally {
      tasks.pop();
    }
  });

  it("mantém o controlo sensorial de hoje aberto a registos adicionais quando a completitude já foi atingida", async () => {
    const sensoryPlan = { id: 81, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] };
    const sensoryEntry = { id: 810, factoryId: 1, module: "sensory", area: "Controlo sensorial", title: "Controlo sensorial — Pão de forma", result: "C", completedAt: now, payload: { plannedTaskId: 81, plannedDate: now.toISOString() } };
    tasks.push(sensoryPlan);
    entries.push(sensoryEntry);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "sensory", factoryId: 1, plannedTaskId: 81 })).resolves.toMatchObject({ allowed: true, taskId: 81 });
    } finally {
      tasks.splice(tasks.indexOf(sensoryPlan), 1);
      entries.splice(entries.indexOf(sensoryEntry), 1);
    }
  });

  it("conclui uma pendência sensorial após o registo integral da verificação", async () => {
    const previousDueAt = new Date(2026, 7, 13, 10, 0, 0);
    tasks.push({ id: 80, factoryId: 1, status: "pending", dueAt: previousDueAt, completedAt: null, module: "sensory", area: "Plano do Dia", title: "Plano do Dia — Sensorial F1", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    await caller.createEntry({ module: "sensory", title: "Controlo sensorial — Pão de forma", area: "Produção", factoryId: 1, result: "C", plannedTaskId: 80, performedAt: "2026-08-13", retroactiveReason: "technical_unavailability", payload: { product: "Pão de forma", lot: "L-1" } });

    expect(dbUpdates.at(-1)).toMatchObject({ status: "completed", completedByProfileId: 1, completedByName: "Sabrina Esteves" });
  });

  it("permite antecipar um controlo futuro atribuído e regista a data prevista", async () => {
    const futureDueAt = new Date(2026, 7, 18, 10, 0, 0);
    const initialEntryCount = entries.length;
    tasks.push({ id: 89, factoryId: 1, status: "pending", dueAt: futureDueAt, completedAt: null, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas antecipado", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    persistInsertedControlEntries = true;
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    try {
      const authorization = await caller.controlAuthorization({ module: "temperature_controls", factoryId: 1, plannedTaskId: 89 });
      await caller.createEntry({ module: "temperature_controls", title: "Temperaturas antecipadas", area: "Área da Qualidade", factoryId: 1, result: "C", plannedTaskId: 89, payload: { equipment: [{ id: "f1-freezer-1", temperature: -20 }, { id: "f1-freezer-2", temperature: -21 }] } });

      expect(authorization).toMatchObject({ allowed: true, taskId: 89, dueAt: futureDueAt, isPreviousPending: false, isFuturePlanned: true });
      expect(dbInserts.at(-1)).toMatchObject({ payload: { equipment: [{ id: "f1-freezer-1", temperature: -20 }, { id: "f1-freezer-2", temperature: -21 }], plannedTaskId: 89, plannedDate: futureDueAt.toISOString(), registeredAgainstPreviousPlan: false, registeredAheadOfPlannedDate: true, actualVerificationDate: "2026-08-14" } });
      expect(dbUpdates.at(-1)).toMatchObject({ status: "completed", completedByProfileId: 1, completedByName: "Sabrina Esteves" });
    } finally {
      entries.splice(initialEntryCount);
      persistInsertedControlEntries = false;
    }
  });

  it("mantém Temperaturas pendente até existir uma leitura por equipamento e aceita leituras adicionais", async () => {
    const task = { id: 96, factoryId: 2, status: "pending", dueAt: now, completedAt: null, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas F2", responsible: "Sabrina Esteves", assigneeProfileIds: [1], temperatureEquipmentIds: ["f2-cold-room", "f2-dispatch-freezer"] };
    const initialEntryCount = entries.length;
    tasks.push(task);
    persistInsertedControlEntries = true;
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    try {
      await caller.createEntry({ module: "temperature_controls", title: "Temperatura — Câmara de Frio", area: "Câmara de Frio", factoryId: 2, result: "C", payload: { equipment: [{ id: "f2-cold-room", temperature: 6 }] } });

      expect(dbUpdates).not.toEqual(expect.arrayContaining([expect.objectContaining({ status: "completed" })]));
      await expect(caller.controlAuthorization({ module: "temperature_controls", factoryId: 2, plannedTaskId: task.id })).resolves.toMatchObject({ allowed: true, taskId: task.id });

      await caller.createEntry({ module: "temperature_controls", title: "Temperatura — Arca de Congelação expedição", area: "Expedição", factoryId: 2, result: "C", payload: { equipment: [{ id: "f2-dispatch-freezer", temperature: -19 }] } });
      expect(dbUpdates.at(-1)).toMatchObject({ status: "completed", completedByProfileId: 1, completedByName: "Sabrina Esteves" });

      task.status = "completed";
      await expect(caller.createEntry({ module: "temperature_controls", title: "Temperatura adicional — Câmara de Frio", area: "Câmara de Frio", factoryId: 2, result: "C", payload: { equipment: [{ id: "f2-cold-room", temperature: 5 }] } })).resolves.toMatchObject({ success: true });
    } finally {
      entries.splice(initialEntryCount);
      const taskIndex = tasks.findIndex(item => item.id === task.id);
      if (taskIndex >= 0) tasks.splice(taskIndex, 1);
      persistInsertedControlEntries = false;
    }
  });

  it("resolve uma tarefa planeada pela data selecionada, sem exigir o identificador da tarefa", async () => {
    const futureDueAt = new Date(2026, 7, 18, 10, 0, 0);
    tasks.push({ id: 91, factoryId: 1, status: "pending", dueAt: futureDueAt, completedAt: null, module: "temperature_controls", area: "Plano do Dia", title: "Plano do Dia — Temperaturas pela data", responsible: "Sabrina Esteves", assigneeProfileIds: [1] });
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

      await expect(caller.controlAuthorization({ module: "temperature_controls", factoryId: 1, plannedDate: futureDueAt })).resolves.toMatchObject({ allowed: true, taskId: 91, dueAt: futureDueAt, isFuturePlanned: true });
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === 91), 1);
    }
  });

  it("cria uma tarefa pontual com descrição e responsáveis atribuídos", async () => {
    const caller = qualityRouter.createCaller(createContext());
    await caller.createTask({ title: "Verificação geral", description: "Confirmar a condição da área.", factoryId: 1, dueAt: now, assigneeProfileIds: [1, 2] });

    expect(dbInserts[0]).toMatchObject({ title: "Verificação geral", description: "Confirmar a condição da área.", area: "Sem área", factoryId: 1, assigneeProfileIds: [1, 2], responsible: "Sabrina Esteves, Neuza Antunes" });
  });

  it("permite à Responsável criar uma tarefa de seguimento ligada a uma incidência NC", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry };
    Object.assign(sourceEntry, {
      module: "bphf",
      factoryId: 1,
      area: "Produção T",
      result: "NC",
      payload: { criterion: "Cacifos", collaboratorName: "Colaborador A" },
    });
    const manager = qualityRouter.createCaller(createContext());
    const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    try {
      await expect(
        technician.createIncidenceFollowUpTask({
          sourceEntryId: sourceEntry.id,
          title: "Repetir inspeção aos cacifos",
          description: "Repetir a verificação para o colaborador indicado.",
          dueAt: now,
          assigneeProfileIds: [2],
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        manager.createIncidenceFollowUpTask({
          sourceEntryId: sourceEntry.id,
          title: "Repetir inspeção aos cacifos",
          description: "Repetir a verificação para o colaborador indicado.",
          dueAt: now,
          assigneeProfileIds: [2],
        })
      ).resolves.toMatchObject({ success: true });
      expect(dbInserts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          title: "Repetir inspeção aos cacifos",
          module: "bphf",
          area: "Produção T",
          factoryId: 1,
          sourceEntryId: sourceEntry.id,
          assigneeProfileIds: [2],
          responsible: "Neuza Antunes",
        }),
      ]));
    } finally {
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("funde um seguimento coincidente com a verificação operacional num único resultado", async () => {
    const sourceEntry = {
      id: 9078,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Quebrável — Balanças",
      result: "NC",
      completedAt: new Date(2026, 8, 25, 10, 0, 0),
      payload: { fragileItemId: 1, state: "Danificado" },
    };
    const operationalTask = {
      id: 9085,
      factoryId: 1,
      status: "pending" as const,
      dueAt: new Date(2026, 9, 2, 11, 0, 0),
      completedAt: null,
      module: "fragile_items" as const,
      area: "Produção",
      title: "Quebrável — Balanças",
      responsible: "Neuza Antunes",
      assigneeProfileIds: [2],
      sourceEntryId: null,
      plannedCoverage: [JSON.stringify(["fragile", 1])],
    };
    const followUpTask = {
      id: 9086,
      factoryId: 1,
      status: "pending" as const,
      dueAt: operationalTask.dueAt,
      completedAt: null,
      module: "fragile_items" as const,
      area: "Produção",
      title: "Seguimento — Quebrável — Balanças",
      responsible: "Neuza Antunes",
      assigneeProfileIds: [2],
      sourceEntryId: sourceEntry.id,
      parentTaskId: operationalTask.id,
    };
    const operationalEntry = {
      id: 9087,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: operationalTask.title,
      result: "C",
      completedAt: new Date(2026, 9, 2, 12, 0, 0),
      payload: { taskId: operationalTask.id, fragileItemId: 1, state: "Íntegro" },
    };
    entries.unshift(sourceEntry as any, operationalEntry as any);
    tasks.unshift(operationalTask as any, followUpTask as any);
    try {
      const result = await qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" })).completeTask({
        id: followUpTask.id,
        result: "C",
        notes: "Ponto verificado no controlo operacional coincidente.",
      });
      expect(result).toMatchObject({ followUpCompleted: true });
      expect(dbUpdates).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "completed" }),
        expect.objectContaining({ result: "C", notes: "Ponto verificado no controlo operacional coincidente." }),
      ]));
      expect(dbInserts).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ payload: expect.objectContaining({ taskId: followUpTask.id }) }),
      ]));
    } finally {
      tasks.splice(0, 2);
      entries.splice(0, 2);
    }
  });

  it("encaminha uma incidência com NC gerada para gestão externa sem tratamento ou seguimento interno", async () => {
    const incidence = {
      id: 9076,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Quebrável — Janela",
      result: "NC",
      completedAt: now,
      payload: { generatedNonconformity: true, fragileItemId: 1 },
    };
    entries.unshift(incidence as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await expect(
        caller.updateIncidence({
          id: incidence.id,
          treatment: {
            status: "in_progress",
            correction: "Não deve ser aceite internamente.",
            responsible: "Joana Pina",
          },
        })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.createIncidenceFollowUpTask({
          sourceEntryId: incidence.id,
          title: "Seguimento externo",
          description: "Não deve ser criado no QualiControl.",
          dueAt: now,
          assigneeProfileIds: [1],
        })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      entries.shift();
    }
  });

  it("retira a incidência ativa e cancela apenas os seguimentos pendentes quando a verificação passa a Conforme", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry };
    const followUpTask = {
      id: 980,
      factoryId: 1,
      status: "pending" as const,
      dueAt: now,
      completedAt: null,
      module: "bphf" as const,
      area: "Produção T",
      title: "Seguimento — Cacifos",
      responsible: "Neuza Antunes",
      assigneeProfileIds: [2],
      sourceEntryId: sourceEntry.id,
    };
    Object.assign(sourceEntry, {
      module: "bphf",
      factoryId: 1,
      area: "Produção T",
      result: "NC",
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      payload: { criterion: "Cacifos" },
    });
    tasks.push(followUpTask);
    try {
      const result = await qualityRouter
        .createCaller(createContext())
        .updateControlEntry({
          id: sourceEntry.id,
          title: "Cacifos — verificação corrigida",
          area: "Produção T",
          factoryId: 1,
          result: "C",
          notes: "Verificação revista e conforme.",
        });
      expect(result).toMatchObject({ success: true, incidenciaResolvida: true });
      expect(dbUpdates).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "cancelled" }),
        expect.objectContaining({
          result: "C",
          payload: expect.objectContaining({
            editHistory: [expect.objectContaining({ incidenceResolved: true })],
          }),
        }),
      ]));
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === followUpTask.id), 1);
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("sincroniza todos os dados de Quebráveis quando o estado passa de Danificado para Íntegro", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry };
    Object.assign(sourceEntry, {
      module: "fragile_items",
      factoryId: 3,
      area: "Z. PREPARAÇÃO DE MASSAS",
      result: "NC",
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      payload: {
        fragileItemId: 254,
        state: "Danificado",
        containmentAction: "Plástico a descolar-se.",
        periodicity: "S",
        referenceImageUrl: "/manus-storage/frágil.jpg",
        evidencePhotos: [
          {
            key: "fragile-evidence/254/dano.jpg",
            url: "/manus-storage/dano.jpg",
            fileName: "dano.jpg",
            mimeType: "image/jpeg",
          },
        ],
      },
    });
    try {
      await expect(
        qualityRouter.createCaller(createContext()).updateControlEntry({
          id: sourceEntry.id,
          title: "Quebrável — Painel de Comandos Doseador Água",
          area: "Z. PREPARAÇÃO DE MASSAS",
          factoryId: 3,
          result: "C",
          notes: "Verificação revista e conforme.",
          fragileState: "Danificado",
          fragileContainmentAction: "Dado antigo do desvio",
          fragilePeriodicity: "S",
          fragileEvidencePhotos: [
            {
              key: "fragile-evidence/254/old.jpg",
              url: "/manus-storage/old.jpg",
              fileName: "old.jpg",
              mimeType: "image/jpeg",
            },
          ],
        })
      ).resolves.toMatchObject({ success: true, incidenciaResolvida: true });
      expect(dbUpdates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            result: "C",
            payload: expect.objectContaining({
              fragileItemId: 254,
              state: "Íntegro",
              periodicity: "S",
              evidencePhotos: [],
            }),
            notes: null,
          }),
        ])
      );
      const updatedEntry = dbUpdates.find(
        update =>
          update.result === "C" &&
          update.payload &&
          typeof update.payload === "object" &&
          (update.payload as Record<string, unknown>).fragileItemId === 254
      );
      expect(updatedEntry?.payload).not.toHaveProperty("containmentAction");
    } finally {
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("força Danificado quando uma edição NC recebe um estado Íntegro incoerente", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry };
    Object.assign(sourceEntry, {
      module: "fragile_items",
      factoryId: 3,
      area: "Z. PREPARAÇÃO DE MASSAS",
      result: "C",
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      payload: {
        fragileItemId: 254,
        state: "Íntegro",
        containmentAction: "",
      },
    });
    try {
      await expect(
        qualityRouter.createCaller(createContext()).updateControlEntry({
          id: sourceEntry.id,
          title: "Quebrável — Painel de Comandos Doseador Água",
          area: "Z. PREPARAÇÃO DE MASSAS",
          factoryId: 3,
          result: "NC",
          notes: "Dano identificado.",
          fragileState: "Íntegro",
          fragileContainmentAction: "Dano identificado.",
        })
      ).resolves.toMatchObject({ success: true });
      expect(dbUpdates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            result: "NC",
            payload: expect.objectContaining({
              state: "Danificado",
              containmentAction: "Dano identificado.",
            }),
          }),
        ])
      );
    } finally {
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("cancela o seguimento de Quebráveis quando a verificação de origem é corrigida para Conforme", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry };
    const followUpTask = {
      id: 981,
      factoryId: 1,
      status: "pending" as const,
      dueAt: now,
      completedAt: null,
      module: "fragile_items" as const,
      area: "Zona Tratamento Térmico",
      title: "Seguimento — Porta do forno",
      responsible: "Neuza Antunes",
      assigneeProfileIds: [2],
      sourceEntryId: sourceEntry.id,
    };
    Object.assign(sourceEntry, {
      module: "fragile_items",
      factoryId: 1,
      area: "Zona Tratamento Térmico",
      result: "NC",
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      payload: { fragileItemId: 1 },
    });
    tasks.push(followUpTask);
    try {
      await expect(
        qualityRouter.createCaller(createContext()).updateControlEntry({
          id: sourceEntry.id,
          title: sourceEntry.title ?? "Portas forno Anelar 1",
          area: "Zona Tratamento Térmico",
          factoryId: 1,
          result: "C",
          notes: "Ponto revisto sem desvio.",
        })
      ).resolves.toMatchObject({ incidenciaResolvida: true });
      expect(dbUpdates).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: "cancelled" })])
      );
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === followUpTask.id), 1);
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("reserva a consulta e a conclusão das tarefas aos responsáveis atribuídos ou à Responsável", async () => {
    const originalAssignees = tasks[1]!.assigneeProfileIds;
    tasks[1]!.assigneeProfileIds = [1];
    const assignee = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    const otherTechnician = qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" }));

    await expect(assignee.listTasks({ factoryId: 1 })).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 2 })]));
    await expect(otherTechnician.listTasks({ factoryId: 1 })).resolves.not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 2 })]));
    await expect(otherTechnician.completeTask({ id: 2, result: "C", notes: "Relatório executado." })).rejects.toMatchObject({ code: "FORBIDDEN" });
    tasks[1]!.assigneeProfileIds = originalAssignees;
  });

  it("permite apenas à Responsável atualizar ou eliminar tarefas pendentes", async () => {
    const originalStatus = tasks[0]!.status;
    tasks[0]!.status = "pending";
    const manager = qualityRouter.createCaller(createContext());
    const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));

    await expect(technician.updateTask({ id: 1, title: "Tarefa revista", description: "Descrição revista", factoryId: 1, dueAt: now, assigneeProfileIds: [1] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await manager.updateTask({ id: 1, title: "Tarefa revista", description: "Descrição revista", factoryId: 1, dueAt: now, assigneeProfileIds: [1] });
    expect(dbUpdates[0]).toMatchObject({ title: "Tarefa revista", description: "Descrição revista", assigneeProfileIds: [1] });
    await manager.deleteTask({ id: 1 });
    expect(dbUpdates[1]).toMatchObject({ status: "cancelled" });
    tasks[0]!.status = originalStatus;
  });

  it("permite editar ou eliminar um registo concluído apenas ao técnico executor ou à Responsável", async () => {
    const entry = entries[0]!;
    const originalEntry = { ...entry };
    Object.assign(entry, { registeredByProfileId: 1, registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade", payload: { criterion: "Fardamento" } });
    const executor = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    const otherTechnician = qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" }));
    const manager = qualityRouter.createCaller(createContext());

    await expect(otherTechnician.updateControlEntry({ id: entry.id, title: "Registo revisto", area: "Produção", result: "C", notes: "Observação revista" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await executor.updateControlEntry({ id: entry.id, title: "Registo revisto", area: "Produção", result: "C", notes: "Observação revista" });
    expect(dbUpdates[0]).toMatchObject({ title: "Registo revisto", notes: "Observação revista", payload: { criterion: "Fardamento", editHistory: [expect.objectContaining({ action: "updated", byProfileId: 1 })] } });
    await manager.deleteControlEntry({ id: entry.id });
    expect(dbUpdates[1]).toMatchObject({ payload: { recordLifecycle: expect.objectContaining({ status: "deleted", deletedByProfileId: 3 }), editHistory: [expect.objectContaining({ action: "deleted", byProfileId: 3 })] } });
    Object.assign(entry, originalEntry);
  });

  it("permite corrigir a fábrica de uma verificação e preserva a alteração no registo", async () => {
    const entry = entries[0]!;
    const originalEntry = { ...entry };
    Object.assign(entry, {
      registeredByProfileId: 3,
      registeredByName: "Joana Pina",
      payload: { criterion: "Fardamento" },
    });
    try {
      await qualityRouter.createCaller(createContext()).updateControlEntry({
        id: entry.id,
        title: entry.title ?? "Verificação BPHF",
        area: entry.area,
        factoryId: 2,
        result: "C",
        notes: "Registo corrigido.",
      });
      expect(dbUpdates[0]).toMatchObject({
        factoryId: 2,
        payload: {
          editHistory: [expect.objectContaining({ action: "updated" })],
        },
      });
    } finally {
      Object.assign(entry, originalEntry);
    }
  });

  it("guarda o perfil que concluiu a tarefa e cria o respetivo registo de controlo", async () => {
    const originalStatus = tasks[0]!.status;
    const originalAssignees = tasks[0]!.assigneeProfileIds;
    tasks[0]!.status = "pending";
    tasks[0]!.assigneeProfileIds = [2];
    const caller = qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" }));
    await caller.completeTask({ id: 1, result: "C", notes: "Verificação concluída sem desvios.", evidencePhotos: [{ url: "/manus-storage/task-reports/1/2/evidencia.png", fileName: "evidencia.png", mimeType: "image/png" }] });
    expect(dbUpdates[0]).toMatchObject({ status: "completed", completedByProfileId: 2, completedByName: "Neuza Antunes", completedByTitle: "Tec. Qualidade" });
    expect(dbInserts[0]).toMatchObject({ registeredByProfileId: 2, registeredByName: "Neuza Antunes", registeredByTitle: "Tec. Qualidade", notes: "Verificação concluída sem desvios.", payload: { taskId: 1, executionReport: { evidencePhotos: [{ url: "/manus-storage/task-reports/1/2/evidencia.png", fileName: "evidencia.png", mimeType: "image/png" }] } } });
    tasks[0]!.status = originalStatus;
    tasks[0]!.assigneeProfileIds = originalAssignees;
  });

  it("guarda as observações e mantém o alerta apenas no painel quando uma técnica conclui um seguimento", async () => {
    const task = tasks[0]!;
    const originalTask = { ...task, assigneeProfileIds: [...task.assigneeProfileIds] };
    Object.assign(task, {
      status: "pending",
      assigneeProfileIds: [2],
      sourceEntryId: 1,
      title: "Repetir inspeção aos cacifos",
    });
    vi.mocked(notifyOwner).mockResolvedValue(true);
    try {
      await expect(
        qualityRouter
          .createCaller(
            createContext({
              id: 2,
              name: "Neuza Antunes",
              title: "Tec. Qualidade",
              role: "technician",
            })
          )
          .completeTask({
            id: task.id,
            result: "C",
            notes: "Cacifo revisto e conforme na nova verificação.",
          })
      ).resolves.toMatchObject({ followUpCompleted: true, managerAlerted: false });
      expect(dbInserts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            notes: "Cacifo revisto e conforme na nova verificação.",
            payload: expect.objectContaining({
              taskId: task.id,
              sourceEntryId: task.sourceEntryId,
              followUpTaskId: task.id,
            }),
          }),
        ])
      );
      expect(notifyOwner).not.toHaveBeenCalled();
    } finally {
      Object.assign(task, originalTask);
    }
  });

  it("mostra o colaborador da incidência de origem mesmo quando o seguimento já terminou", async () => {
    const task = tasks[0]!;
    const sourceEntry = entries[0]!;
    const originalSourcePayload = sourceEntry.payload;
    const originalSourceEntryId = (task as any).sourceEntryId;
    sourceEntry.payload = { collaboratorId: 71, criterion: "Cacifos" };
    (task as any).sourceEntryId = sourceEntry.id;
    try {
      const listed = await qualityRouter.createCaller(createContext()).listTasks({ factoryId: 1 });
      expect(listed).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: task.id,
          incidenceOrigin: expect.objectContaining({ collaboratorName: "Maria Silva" }),
        }),
      ]));
    } finally {
      sourceEntry.payload = originalSourcePayload;
      (task as any).sourceEntryId = originalSourceEntryId;
    }
  });

  it("assinala a incidência de origem para revisão quando um seguimento é concluído", async () => {
    const task = tasks[0]!;
    const sourceEntry = entries[0]!;
    const originalTask = { ...task, assigneeProfileIds: [...task.assigneeProfileIds] };
    const originalSource = { ...sourceEntry, payload: sourceEntry.payload };
    Object.assign(task, {
      status: "pending",
      assigneeProfileIds: [2],
      sourceEntryId: sourceEntry.id,
      title: "Repetir inspeção ao ponto de Quebráveis",
    });
    Object.assign(sourceEntry, {
      result: "NC",
      payload: { plannedTaskId: 999, fragileItemId: 80 },
    });
    try {
      const caller = qualityRouter.createCaller(
        createContext({
          id: 2,
          name: "Neuza Antunes",
          title: "Tec. Qualidade",
          role: "technician",
        })
      );
      await expect(
        caller.completeTask({
          id: task.id,
          result: "C",
          notes: "Ponto substituído e verificado como conforme.",
        })
      ).resolves.toMatchObject({
        followUpCompleted: true,
        incidenceReviewRequired: true,
      });
      expect(dbUpdates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              followUpReviewAlerts: [
                expect.objectContaining({
                  followUpTaskId: task.id,
                  result: "C",
                  registeredByName: "Neuza Antunes",
                }),
              ],
            }),
          }),
        ])
      );
    } finally {
      Object.assign(task, originalTask);
      Object.assign(sourceEntry, originalSource);
    }
  });

  it("mostra um alerta de revisão para seguimentos concluídos antes desta atualização", async () => {
    const task = tasks[0]!;
    const sourceEntry = entries[0]!;
    const originalTask = { ...task, assigneeProfileIds: [...task.assigneeProfileIds] };
    const originalSource = { ...sourceEntry, payload: sourceEntry.payload };
    Object.assign(task, {
      status: "completed",
      completedAt: new Date("2026-08-14T11:00:00.000Z"),
      sourceEntryId: sourceEntry.id,
      title: "Seguimento histórico concluído",
      completedByProfileId: 2,
      completedByName: "Neuza Antunes",
      completedByTitle: "Tec. Qualidade",
    });
    Object.assign(sourceEntry, {
      result: "NC",
      payload: {},
    });
    try {
      const incidences = await qualityRouter
        .createCaller(createContext())
        .listIncidences();
      const incidence = incidences.find(item => item.id === sourceEntry.id);
      expect(incidence?.followUpReviewAlerts).toEqual([
        expect.objectContaining({
          followUpTaskId: task.id,
          title: "Seguimento histórico concluído",
          registeredByName: "Neuza Antunes",
        }),
      ]);
    } finally {
      Object.assign(task, originalTask);
      delete (task as any).sourceEntryId;
      Object.assign(sourceEntry, originalSource);
    }
  });

  it("reserva o reconhecimento de um alerta de seguimento à Responsável de Qualidade", async () => {
    const entry = entries[0]!;
    const originalEntry = { ...entry, payload: entry.payload };
    Object.assign(entry, {
      result: "NC",
      payload: {
        followUpReviewAlerts: [
          {
            followUpTaskId: 801,
            title: "Seguimento concluído",
            result: "C",
            notes: "Resultado conforme.",
            completedAt: "2026-08-14T10:00:00.000Z",
            registeredByProfileId: 2,
            registeredByName: "Neuza Antunes",
            registeredByTitle: "Tec. Qualidade",
          },
        ],
      },
    });
    const treatment = {
      status: "in_progress" as const,
      correction: "Tratamento revisto.",
      responsible: "Joana Pina",
      dueDate: "2026-08-21",
      completedAt: "",
      notes: "A acompanhar.",
      evidencePhotos: [],
    };
    try {
      await expect(
        qualityRouter
          .createCaller(
            createContext({
              id: 1,
              name: "Sabrina Esteves",
              title: "Tec. Qualidade",
              role: "technician",
            })
          )
          .updateIncidence({ id: entry.id, treatment })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        qualityRouter.createCaller(createContext()).updateIncidence({
          id: entry.id,
          treatment,
        })
      ).resolves.toEqual({ success: true });
      expect(dbUpdates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              followUpReviewAcknowledgedByName: "Joana Pina",
            }),
          }),
        ])
      );
    } finally {
      Object.assign(entry, originalEntry);
    }
  });

  it("aceita evidência fotográfica apenas do responsável atribuído ou da Responsável", async () => {
    const originalStatus = tasks[0]!.status;
    const originalAssignees = tasks[0]!.assigneeProfileIds;
    tasks[0]!.status = "pending";
    tasks[0]!.assigneeProfileIds = [1];
    const assignee = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    const otherTechnician = qualityRouter.createCaller(createContext({ id: 2, name: "Neuza Antunes", title: "Tec. Qualidade", role: "technician" }));

    vi.mocked(storagePut).mockResolvedValue({ key: "task-reports/1/1/evidencia.png", url: "/manus-storage/task-reports/1/1/evidencia.png" });
    await expect(otherTechnician.uploadTaskReportPhoto({ taskId: 1, fileName: "evidencia.png", mimeType: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await assignee.uploadTaskReportPhoto({ taskId: 1, fileName: "evidencia.png", mimeType: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" });
    expect(storagePut).toHaveBeenCalledWith(expect.stringContaining("task-reports/1/1/"), expect.any(Buffer), "image/png");
    tasks[0]!.status = originalStatus;
    tasks[0]!.assigneeProfileIds = originalAssignees;
  });

  it("gere Áreas/Zonas da Checklist Mensal sem apagar pontos associados", async () => {
    const caller = qualityRouter.createCaller(createContext());
    monthlyAreaRows.splice(0, monthlyAreaRows.length);
    const created = await caller.addChecklistArea({ name: "  Preparação  " });
    expect(created).toMatchObject({ success: true, name: "Preparação" });
    expect(dbInserts).toContainEqual(expect.objectContaining({ name: "Preparação", active: "true" }));

    monthlyAreaRows.push({ id: 201, name: "Geral", active: "true" });
    monthlyRows.splice(0, monthlyRows.length);
    monthlyAreaAssignments.splice(0, monthlyAreaAssignments.length);
    const listed = await caller.listChecklistAreas();
    expect(listed).toEqual([{ id: 201, name: "Geral", itemCount: 0 }]);

    await caller.updateChecklistArea({ id: 201, name: "Higiene" });
    expect(dbUpdates).toContainEqual(expect.objectContaining({ name: "Higiene" }));
    expect(dbUpdates).toContainEqual(expect.objectContaining({ area: "Higiene" }));
    monthlyRows.push({ id: 303, area: "Geral", active: "true" });
    monthlyAreaAssignments.push({ checklistItemId: 303, checklistAreaId: 201 });
    await expect(caller.removeChecklistArea({ id: 201 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    monthlyRows.splice(0, monthlyRows.length);
    monthlyAreaAssignments.splice(0, monthlyAreaAssignments.length);
    await caller.removeChecklistArea({ id: 201 });
    expect(dbUpdates).toContainEqual(expect.objectContaining({ active: "false" }));
  });

  it("protege a gestão de Áreas/Zonas para a Responsável de Qualidade", async () => {
    const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    await expect(technician.addChecklistArea({ name: "Área reservada" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(technician.updateChecklistArea({ id: 201, name: "Área reservada" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(technician.removeChecklistArea({ id: 201 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("inclui a monitorização do plano de manutenção preventiva na área Geral e por fábrica", async () => {
    const itemId = 304;
    monthlyRows.push({
      id: itemId,
      area: "Geral",
      label: "Monitorização do grau de cumprimento do plano de manutenção preventiva",
      active: "true",
    } as any);
    monthlyAreaAssignments.push({ checklistItemId: itemId, checklistAreaId: 201 });
    monthlyAssignments.push(
      { checklistItemId: itemId, factoryId: 1 },
      { checklistItemId: itemId, factoryId: 2 },
      { checklistItemId: itemId, factoryId: 3 }
    );
    try {
      const caller = qualityRouter.createCaller(createContext());
      const factoryOne = await caller.listChecklistItems({ factoryId: 1 });
      const factoryThree = await caller.listChecklistItems({ factoryId: 3 });
      expect(factoryOne).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: itemId,
            label: "Monitorização do grau de cumprimento do plano de manutenção preventiva",
            areaNames: ["Geral"],
          }),
        ])
      );
      expect(factoryThree).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: itemId })])
      );
    } finally {
      monthlyRows.splice(monthlyRows.findIndex(item => item.id === itemId), 1);
      monthlyAreaAssignments.splice(
        monthlyAreaAssignments.findIndex(item => item.checklistItemId === itemId),
        1
      );
      monthlyAssignments.splice(
        monthlyAssignments.findIndex(item => item.checklistItemId === itemId),
        3
      );
    }
  });

  it("devolve e contabiliza o mesmo ponto em todas as Áreas/Zonas atribuídas", async () => {
    monthlyAreaRows.push({ id: 202, name: "Produção", active: "true" });
    monthlyAreaAssignments.push({ checklistItemId: 301, checklistAreaId: 202 });
    entries.push({ id: 990, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { checklistItemId: 301 } });
    try {
      const caller = qualityRouter.createCaller(createContext());
      const listed = await caller.listChecklistItems({ factoryId: 1 });
      expect(listed.find(item => item.id === 301)?.areaNames).toEqual(["Geral", "Produção"]);
      const progress = await caller.monthlyChecklistProgress();
      expect(progress.find(item => item.factoryId === 1)).toMatchObject({
        total: 3,
        completed: 1,
        percentage: 33.3,
        areas: [
          expect.objectContaining({ areaName: "Geral", minimumMet: false }),
          expect.objectContaining({ areaName: "Produção", minimumMet: false }),
        ],
      });
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === 990), 1);
    }
  });

  it("filtra os pontos de quebráveis pela fábrica e pela periodicidade", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const factoryOneWeekly = await caller.listFragileItems({ factoryId: 1, periodicity: "S" });
    const factoryTwo = await caller.listFragileItems({ factoryId: 2 });
    expect(factoryOneWeekly.map((item) => item.id)).toEqual([2]);
    expect(factoryTwo.map((item) => item.id)).toEqual([3]);
  });

  it("indica a próxima data prevista em cada ponto de Quebráveis", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const points = await caller.listFragileItems();
    const dailyPoint = points.find((item) => item.id === 1);
    const weeklyPoint = points.find((item) => item.id === 2);

    expect(lisbonDateInputValue(dailyPoint!.nextInspectionAt)).toBe("2026-08-17");
    expect(lisbonDateInputValue(weeklyPoint!.nextInspectionAt)).toBe("2026-08-14");
  });

  it("calcula o próximo ciclo pela data efetiva de uma inspeção retroativa, e não pela hora de gravação", async () => {
    const retroactivePoint = {
      id: 700,
      factoryId: 1,
      periodicity: "S",
      location: "Produção T",
      name: "Ponto retroativo",
      status: "active",
    };
    const retroactiveEntry = {
      id: 701,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção T",
      result: "C",
      completedAt: new Date("2026-08-17T10:00:00.000Z"),
      payload: { fragileItemId: 700, actualVerificationDate: "2026-08-14" },
    };
    fragile.push(retroactivePoint);
    entries.push(retroactiveEntry);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const point = (await caller.listFragileItems({ factoryId: 1 })).find((item) => item.id === 700);
      expect(point?.lastInspectionAt?.toISOString().slice(0, 10)).toBe("2026-08-14");
      expect(lisbonDateInputValue(point!.nextInspectionAt)).toBe("2026-08-21");
    } finally {
      entries.pop();
      fragile.pop();
    }
  });

  it("volta a vencer em 27/11 quando a inspeção semanal de 20/11 só é registada em 23/11", async () => {
    vi.setSystemTime(new Date("2026-11-27T12:00:00Z"));
    const point = { id: 870, factoryId: 1, periodicity: "S", location: "Produção T", name: "Ponto de ciclo semanal", status: "active" };
    fragile.push(point);
    entries.push({ id: 871, factoryId: 1, module: "fragile_items", area: "Produção T", result: "C", completedAt: new Date("2026-11-23T12:00:00Z"), payload: { fragileItemId: 870, plannedDate: "2026-11-20T12:00:00Z", actualVerificationDate: "2026-11-23" } } as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const item = (await caller.listFragileItems({ factoryId: 1 })).find(item => item.id === 870)!;
      expect(lisbonDateInputValue(item.lastInspectionAt!)).toBe("2026-11-23");
      expect(lisbonDateInputValue(item.lastCycleAt!)).toBe("2026-11-20");
      expect(lisbonDateInputValue(item.nextInspectionAt)).toBe("2026-11-27");
      const pending = (await caller.fragilePending({ factoryId: 1 })).find(item => item.id === 870)!;
      expect(lisbonDateInputValue(pending.dueAt)).toBe("2026-11-27");
      const coverage = buildPlannedCoverage({ module: "fragile_items", factoryId: 1, dueAt: new Date("2026-11-27T12:00:00Z") }, entries, [], [], [], [], [], [], fragile as any);
      expect(coverage).toContain(JSON.stringify(["fragile", 870]));
      entries.push({ id: 872, factoryId: 1, module: "fragile_items", area: "Produção T", result: "C", completedAt: new Date("2026-11-27T12:00:00Z"), payload: { fragileItemId: 870, plannedDate: "2026-11-27T12:00:00Z", actualVerificationDate: "2026-11-27" } } as any);
      expect((await caller.fragilePending({ factoryId: 1 })).some(item => item.id === 870)).toBe(false);
      entries.pop();
    } finally { entries.pop(); fragile.pop(); }
  });

  it("calcula as pendências por período sem antecipar a rotina mensal a meio do mês", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const factoryOne = await caller.fragilePending({ factoryId: 1 });
    const factoryTwoMonthly = await caller.fragilePending({ factoryId: 2, periodicity: "M" });
    expect(factoryOne.map((item) => item.id)).toEqual([2]);
    expect(factoryTwoMonthly).toEqual([]);
    const monthEnd = await caller.fragilePending({ factoryId: 2, periodicity: "M", referenceDate: new Date("2026-08-31T12:00:00Z") });
    expect(monthEnd.map(item => item.id)).toEqual([3]);
    expect(lisbonDateInputValue(monthEnd[0]!.dueAt)).toBe("2026-08-31");
    expect(factoryOne[0]?.lastInspectionAt).toBeNull();
  });

  it("não mostra zero pontos quando a tarefa do dia continua pendente apesar de existir um registo contra outra tarefa", async () => {
    const plannedTask = { id: 200, factoryId: 1, status: "pending", dueAt: new Date(2026, 8, 17, 12, 0, 0), completedAt: null, module: "fragile_items", area: "Plano do Dia", title: "Quebráveis F1 — 17/09", responsible: "Equipa", assigneeProfileIds: [1] };
    const otherTaskEntry = { id: 201, factoryId: 1, module: "fragile_items", area: "Zona Tratamento Térmico", result: "C", completedAt: new Date(2026, 8, 17, 13, 0, 0), payload: { fragileItemId: 1, plannedTaskId: 999, actualVerificationDate: "2026-09-17" } };
    tasks.push(plannedTask);
    entries.push(otherTaskEntry);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const pending = await caller.fragilePending({ factoryId: 1, referenceDate: plannedTask.dueAt, plannedTaskId: plannedTask.id });
      expect(pending.map(item => item.id)).toContain(1);
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === otherTaskEntry.id), 1);
      tasks.splice(tasks.findIndex(task => task.id === plannedTask.id), 1);
    }
  });

  it("seleciona automaticamente o plano da data e ignora inspeções posteriores ao dia consultado", async () => {
    const plannedTask = {
      id: 202,
      factoryId: 1,
      status: "pending" as const,
      dueAt: new Date(2026, 8, 17, 12, 0, 0),
      completedAt: null,
      module: "fragile_items" as const,
      area: "Plano do Dia",
      title: "Quebráveis F1 — 17/09",
      responsible: "Equipa",
      assigneeProfileIds: [1],
      plannedCoverage: ['["fragile",1]'],
    };
    const laterEntry = {
      id: 203,
      factoryId: 1,
      module: "fragile_items" as const,
      area: "Zona Tratamento Térmico",
      result: "C" as const,
      completedAt: new Date(2026, 8, 25, 13, 0, 0),
      payload: { fragileItemId: 1, plannedTaskId: 999, actualVerificationDate: "2026-09-25" },
    };
    tasks.push(plannedTask);
    entries.push(laterEntry);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const pending = await caller.fragilePending({ factoryId: 1, referenceDate: plannedTask.dueAt });
      expect(pending.map(item => item.id)).toContain(1);
    } finally {
      entries.splice(entries.findIndex(entry => entry.id === laterEntry.id), 1);
      tasks.splice(tasks.findIndex(task => task.id === plannedTask.id), 1);
    }
  });

  it("devolve as mesmas percentagens de Quebráveis para todos os perfis", async () => {
    const profileTaskIds = [701, 702, 703];
    tasks.push(
      ...profileTaskIds.map((id, index) => ({
        id,
        factoryId: index + 1,
        status: "pending" as const,
        dueAt: now,
        completedAt: null,
        module: "fragile_items" as const,
        area: "Plano do Dia",
        title: `Quebráveis — perfil comum F${index + 1}`,
        responsible: "Equipa",
        assigneeProfileIds: [index + 1],
      }))
    );
    try {
      const dashboards = await Promise.all(
        [1, 2, 3].map(viewerProfileId =>
          qualityRouter
            .createCaller(createContext())
            .dashboard({ date: now, viewerProfileId })
        )
      );
      const progressByProfile = dashboards.map(
        dashboard => dashboard.moduleProgressByFactory.fragile_items
      );
      expect(progressByProfile[1]).toEqual(progressByProfile[0]);
      expect(progressByProfile[2]).toEqual(progressByProfile[0]);
      expect(progressByProfile[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ factoryId: 1 }),
          expect.objectContaining({ factoryId: 2 }),
          expect.objectContaining({ factoryId: 3 }),
        ])
      );
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === profileTaskIds[0]), profileTaskIds.length);
    }
  });

  it("calcula Quebráveis apenas com os pontos publicados no Plano do Dia", async () => {
    const plannedTask = {
      id: 704,
      factoryId: 1,
      status: "completed" as const,
      dueAt: now,
      completedAt: now,
      module: "fragile_items" as const,
      area: "Plano do Dia",
      title: "Plano do Dia — Quebráveis F1",
      responsible: "Equipa",
      assigneeProfileIds: [1],
      plannedCoverage: ['["fragile",1]'],
    };
    tasks.push(plannedTask);
    try {
      const dashboard = await qualityRouter
        .createCaller(createContext())
        .dashboard({ date: now });
      const progress = dashboard.moduleProgressByFactory.fragile_items.find(
        item => item.factoryId === 1
      );

      expect(progress).toMatchObject({
        expected: 1,
        completed: 1,
        percentage: 100,
      });
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === plannedTask.id), 1);
    }
  });

  it("lista o histórico anterior do ponto de Quebráveis com estado, autoria e observações", async () => {
    const historyEntries = [
      { id: 950, factoryId: 1, module: "fragile_items", area: "Zona Tratamento Térmico", title: "Quebrável — Portas forno Anelar 1", result: "NC", notes: "Substituir proteção antes do próximo turno.", completedAt: new Date(2026, 7, 13, 9, 30, 0), registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade", payload: { fragileItemId: 1, state: "Danificado", evidencePhotos: [{ url: "/manus-storage/dano.png", fileName: "dano.png" }] } },
      { id: 951, factoryId: 2, module: "fragile_items", area: "Produção", title: "Quebrável — Janelas-Exterior", result: "C", notes: "Sem alterações.", completedAt: new Date(2026, 7, 13, 10, 0, 0), registeredByName: "Neuza Antunes", registeredByTitle: "Tec. Qualidade", payload: { fragileItemId: 3, state: "Íntegro", evidencePhotos: [] } },
    ];
    entries.push(...historyEntries);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const history = await caller.fragileInspectionHistory({ itemId: 1 });

      expect(history).toHaveLength(2);
      expect(history).toEqual(expect.arrayContaining([expect.objectContaining({ id: 950, state: "Danificado", result: "NC", notes: "Substituir proteção antes do próximo turno.", registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade", evidencePhotos: [{ url: "/manus-storage/dano.png", fileName: "dano.png" }] })]));
      expect(history.map((entry) => entry.id)).not.toContain(951);
    } finally {
      entries.splice(entries.length - historyEntries.length, historyEntries.length);
    }
  });

  it("mantém as observações no histórico de uma verificação de Quebráveis classificada como íntegra", async () => {
    const intactEntry = {
      id: 952,
      factoryId: 3,
      module: "fragile_items",
      area: "Embalagem",
      title: "Quebrável — Proteção acrílica",
      result: "C",
      notes: "Proteção limpa, fixa e sem fissuras.",
      completedAt: new Date(2026, 7, 14, 10, 0, 0),
      registeredByName: "Neuza Antunes",
      registeredByTitle: "Tec. Qualidade",
      payload: { fragileItemId: 9952, state: "Íntegro", evidencePhotos: [] },
    };
    entries.push(intactEntry);
    try {
      const history = await qualityRouter
        .createCaller(createContext())
        .fragileInspectionHistory({ itemId: 9952 });

      expect(history).toEqual([
        expect.objectContaining({
          id: 952,
          state: "Íntegro",
          result: "C",
          notes: "Proteção limpa, fixa e sem fissuras.",
        }),
      ]);
    } finally {
      entries.splice(entries.length - 1, 1);
    }
  });

  it("devolve apenas os resultados do controlo, fábrica e data operacional consultados", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const results = await caller.dailyControlResults({ module: "bphf", factoryId: 1, operationalDate: now });

    expect(results.entries).toEqual([expect.objectContaining({ id: 1, title: undefined, area: "Produção T", result: "C", registeredByName: "Joana Pina" })]);
  });

  it("lista apenas as pendências anteriores do controlo acessíveis ao utilizador", async () => {
    tasks.push({ id: 99, factoryId: 1, status: "pending", dueAt: new Date(2026, 7, 13, 10, 0, 0), completedAt: null, module: "metal_detectors", area: "Plano do Dia", title: "Plano do Dia — Metal F1", responsible: "Ana", assigneeProfileIds: [3] });
    const caller = qualityRouter.createCaller(createContext());
    const pendingTasks = await caller.pendingControlTasks({ module: "metal_detectors", factoryId: 1 });

    expect(pendingTasks).toEqual([expect.objectContaining({ id: 99, factoryId: 1 })]);
  });

  it("remove uma pendência histórica de Quebráveis quando o ponto foi registado retroativamente na data prevista", async () => {
    const task = {
      id: 1001,
      factoryId: 3,
      status: "pending",
      dueAt: new Date(2026, 7, 13, 10, 0, 0),
      completedAt: null,
      module: "fragile_items" as const,
      area: "Plano do Dia",
      title: "Plano do Dia — Quebráveis F3",
      responsible: "Sabrina Esteves, Neuza Antunes",
      assigneeProfileIds: [1, 2],
      plannedCoverage: ['["fragile",700]'],
    };
    const point = {
      id: 700,
      factoryId: 3,
      periodicity: "S",
      location: "Produção SG",
      name: "Ponto retroativo F3",
      status: "active",
    };
    const entry = {
      id: 1002,
      factoryId: 3,
      module: "fragile_items",
      area: "Produção SG",
      result: "C",
      completedAt: new Date(2026, 7, 14, 10, 0, 0),
      payload: { fragileItemId: 700, actualVerificationDate: "2026-08-13" },
    };
    tasks.push(task);
    fragile.push(point);
    entries.push(entry);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
      const pendingTasks = await caller.pendingControlTasks({ module: "fragile_items", factoryId: 3 });
      expect(pendingTasks.some((pending) => pending.id === task.id)).toBe(false);
    } finally {
      entries.pop();
      fragile.pop();
      tasks.pop();
    }
  });

  it("não apresenta como pendente uma tarefa de Quebráveis sem pontos aplicáveis nesse dia", async () => {
    const task = {
      id: 1003,
      factoryId: 3,
      status: "pending",
      dueAt: new Date(2026, 7, 13, 10, 0, 0),
      completedAt: null,
      module: "fragile_items" as const,
      area: "Plano do Dia",
      title: "Plano do Dia — Quebráveis sem pontos vencidos",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
      plannedCoverage: [],
    };
    tasks.push(task);
    try {
      const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
      const pendingTasks = await caller.pendingControlTasks({ module: "fragile_items", factoryId: 3 });
      expect(pendingTasks.some((pending) => pending.id === task.id)).toBe(false);
    } finally {
      tasks.pop();
    }
  });

  it("mantém BPHF pendente quando falta um critério numa área e só fecha com todos os critérios", async () => {
    const bphfPlan = { id: 122, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "bphf", area: "Plano do Dia", title: "Plano do Dia — BPHF F1", responsible: "Ana", assigneeProfileIds: [3] };
    const bphfAreas = ["Produção", "Embalagem", "Limpeza"].map((name, index) => ({ id: 810 + index, name, group: "bphf", factoryId: 1, active: "true" }));
    const criteria = ["Estado de limpeza e conservação do fardamento", "Higienização das mãos dos manipuladores", "Cumprimento geral das regras de BPHF", "Estado de limpeza e organização dos cacifos do pessoal e de trabalho"];
    const bphfEntries = bphfAreas.flatMap((area, areaIndex) => criteria.slice(0, areaIndex === 2 ? 3 : 4).map((criterion, criterionIndex) => ({ id: 820 + areaIndex * 10 + criterionIndex, factoryId: 1, module: "bphf", area: area.name, title: criterion, result: "C", completedAt: now, payload: { criterion, plannedTaskId: 122, plannedDate: now.toISOString() } })));
    const originalAreas = [...areaRows];
    tasks.push(bphfPlan);
    areaRows.splice(0, areaRows.length, ...bphfAreas);
    entries.push(...bphfEntries);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const dashboard = await caller.dashboard({ date: now });
      const progress = dashboard.moduleProgressByFactory.bphf.find((item) => item.factoryId === 1);

      expect(progress).toMatchObject({ expected: 12, completed: 11, percentage: 91.7 });
      expect(dashboard.moduleProgress.bphf.pending).toContain("Plano do Dia — BPHF F1");

      bphfPlan.status = "completed";
      await expect(caller.controlAuthorization({ module: "bphf", factoryId: 1, plannedTaskId: 122 })).resolves.toMatchObject({ allowed: true, taskId: 122 });

      entries.push({ id: 899, factoryId: 1, module: "bphf", area: "Limpeza", title: criteria[3], result: "C", completedAt: now, payload: { criterion: criteria[3], plannedTaskId: 122, plannedDate: now.toISOString() } });
      const completedDashboard = await caller.dashboard({ date: now });
      const completedProgress = completedDashboard.moduleProgressByFactory.bphf.find((item) => item.factoryId === 1);
      expect(completedProgress).toMatchObject({ expected: 12, completed: 12, percentage: 100 });
      expect(completedDashboard.moduleProgress.bphf.pending).not.toContain("Plano do Dia — BPHF F1");
      entries.pop();
    } finally {
      tasks.splice(tasks.indexOf(bphfPlan), 1);
      entries.splice(entries.length - bphfEntries.length, bphfEntries.length);
      areaRows.splice(0, areaRows.length, ...originalAreas);
    }
  });

  it("mantém os Detetores de Metais abaixo de 100% até todas as linhas previstas terem uma verificação", async () => {
    const metalPlan = { id: 123, factoryId: 1, status: "pending", dueAt: now, completedAt: null, module: "metal_detectors", area: "Plano do Dia", title: "Plano do Dia — Metais F1", responsible: "Ana", assigneeProfileIds: [3], metalDetectorLines: ["Linha 1"] };
    const metalAreas = [{ id: 830, name: "Linha 1", group: "metal", factoryId: 1, active: "true" }, { id: 831, name: "Linha 2", group: "metal", factoryId: 1, active: "true" }];
    const metalEntry = { id: 832, factoryId: 1, module: "metal_detectors", area: "Linha 1", title: "Detetor de metais — Linha 1", result: "C", completedAt: now, payload: { plannedTaskId: 123, plannedDate: now.toISOString() } };
    const originalAreas = [...areaRows];
    tasks.push(metalPlan);
    areaRows.splice(0, areaRows.length, ...metalAreas);
    entries.push(metalEntry);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const dashboard = await caller.dashboard({ date: now });
      const progress = dashboard.moduleProgressByFactory.metal_detectors.find((item) => item.factoryId === 1);

      expect(progress).toMatchObject({ expected: 1, completed: 1, percentage: 100 });
      expect(progress).not.toHaveProperty("pendingTaskId");
    } finally {
      tasks.splice(tasks.indexOf(metalPlan), 1);
      entries.splice(entries.length - 1, 1);
      areaRows.splice(0, areaRows.length, ...originalAreas);
    }
  });

  it("reconcilia um plano legado de detetores quando as linhas foram registadas em planos complementares do mesmo dia", async () => {
    const fullPlan = {
      id: 124,
      factoryId: 1,
      status: "pending",
      dueAt: now,
      completedAt: null,
      module: "metal_detectors" as const,
      area: "Plano do Dia",
      title: "Plano do Dia — Detetores F1",
      responsible: "Ana",
      assigneeProfileIds: [3],
      metalDetectorLines: ["Linha 1", "Linha 2", "Linha Croutons"],
      plannedCoverage: [
        '["metal","Linha 1"]',
        '["metal","Linha 2"]',
        '["metal","Linha Croutons"]',
      ],
    };
    const complementaryPlan = {
      ...fullPlan,
      id: 125,
      status: "completed",
      metalDetectorLines: ["Linha 1", "Linha 2"],
      plannedCoverage: ['["metal","Linha 1"]', '["metal","Linha 2"]'],
    };
    const metalEntries = [
      { id: 833, factoryId: 1, module: "metal_detectors", area: "Linha 1", result: "C", completedAt: now, payload: { plannedTaskId: 125, plannedDate: now.toISOString() } },
      { id: 834, factoryId: 1, module: "metal_detectors", area: "Linha 2", result: "C", completedAt: now, payload: { plannedTaskId: 125, plannedDate: now.toISOString() } },
      { id: 835, factoryId: 1, module: "metal_detectors", area: "Linha Croutons", result: "C", completedAt: now, payload: { plannedTaskId: 124, plannedDate: now.toISOString() } },
    ];
    tasks.push(fullPlan, complementaryPlan);
    entries.push(...metalEntries);
    try {
      expect(isHistoricalPlanTaskSatisfied(fullPlan, entries, areaRows)).toBe(false);
      expect(isCoveredByCombinedSameScopePlans(fullPlan, tasks, entries)).toBe(true);

      const repaired = await reconcilePendingQualityTasks(mockDatabase() as any);

      expect(repaired).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: fullPlan.id, module: "metal_detectors", factoryId: 1 }),
      ]));
      expect(dbUpdates).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "completed" }),
      ]));
    } finally {
      tasks.splice(tasks.indexOf(fullPlan), 1);
      tasks.splice(tasks.indexOf(complementaryPlan), 1);
      entries.splice(entries.length - metalEntries.length, metalEntries.length);
    }
  });

  it("agrupa alertas BPHF obrigatórios pelo colaborador inspecionado, mesmo entre pontos e fábricas distintos", async () => {
    const bphfEntries = [
      { id: 901, factoryId: 1, module: "bphf", area: "Produção", title: "Higienização das mãos", result: "NC", completedAt: new Date(2026, 7, 10, 10, 0, 0), payload: { collaboratorId: 71, collaboratorName: "Maria Silva" } },
      { id: 902, factoryId: 2, module: "bphf", area: "Embalagem", title: "Uso de touca", result: "NC", completedAt: new Date(2026, 7, 11, 10, 0, 0), payload: { collaboratorId: 71, collaboratorName: "Maria Silva" } },
      { id: 903, factoryId: 3, module: "bphf", area: "Limpeza", title: "Estado do fardamento", result: "NC", completedAt: new Date(2026, 7, 12, 10, 0, 0), payload: { collaboratorId: 71, collaboratorName: "Maria Silva" } },
    ];
    entries.push(...bphfEntries);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const alerts = await caller.similarIncidenceAlerts();

      expect(alerts).toEqual(expect.arrayContaining([expect.objectContaining({ module: "bphf", factoryId: null, factoryName: "Várias fábricas / linhas", title: "Colaborador: Maria Silva", collaboratorId: 71, collaboratorName: "Maria Silva", total: 3 })]));
    } finally {
      entries.splice(entries.length - bphfEntries.length, bphfEntries.length);
    }
  });

  it("agrupa alertas obrigatórios de outros controlos pelo mesmo ponto controlado", async () => {
    const pointEntries = [
      { id: 904, factoryId: 1, module: "fragile_items", area: "Produção", title: "Quebrável — Quadro elétrico", result: "NC", completedAt: new Date(2026, 7, 10, 10, 0, 0), payload: { fragileItemId: 87 } },
      { id: 905, factoryId: 1, module: "fragile_items", area: "Produção", title: "Quebrável — Quadro elétrico", result: "NC", completedAt: new Date(2026, 7, 11, 10, 0, 0), payload: { fragileItemId: 87 } },
      { id: 906, factoryId: 1, module: "fragile_items", area: "Produção", title: "Quebrável — Quadro elétrico", result: "NC", completedAt: new Date(2026, 7, 12, 10, 0, 0), payload: { fragileItemId: 87 } },
      { id: 907, factoryId: 1, module: "fragile_items", area: "Produção", title: "Quebrável — Quadro elétrico", result: "NC", completedAt: new Date(2026, 7, 12, 12, 0, 0), payload: { fragileItemId: 88 } },
    ];
    entries.push(...pointEntries);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const alerts = await caller.similarIncidenceAlerts();

      expect(alerts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          module: "fragile_items",
          factoryId: 1,
          title: "Quebrável — Quadro elétrico",
          pointKey: "fragile_items|1|id:87",
          total: 3,
        }),
      ]));
      expect(alerts.some(alert => alert.pointKey === "fragile_items|1|id:88")).toBe(false);
    } finally {
      entries.splice(entries.length - pointEntries.length, pointEntries.length);
    }
  });

  it("não soma incidências manuais ou produtos com o mesmo título sem um ponto de controlo identificável", async () => {
    const unlinkedIncidences = [
      { id: 9081, factoryId: 2, module: "not_applicable", area: "Não aplicável", title: "Broa da Serra", result: "NC", notes: "Algumas unidades queimadas.", completedAt: new Date(2026, 7, 10, 10, 0, 0), payload: {} },
      { id: 9082, factoryId: 2, module: "not_applicable", area: "Não aplicável", title: "Broa da Serra", result: "NC", notes: "Falta de ingrediente numa produção diferente.", completedAt: new Date(2026, 7, 11, 10, 0, 0), payload: {} },
      { id: 9083, factoryId: 2, module: "not_applicable", area: "Não aplicável", title: "Broa da Serra", result: "NC", notes: "Embalagem danificada.", completedAt: new Date(2026, 7, 12, 10, 0, 0), payload: {} },
    ];
    entries.push(...unlinkedIncidences);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const alerts = await caller.similarIncidenceAlerts();

      expect(alerts.some(alert => alert.title === "Broa da Serra")).toBe(false);
    } finally {
      entries.splice(entries.length - unlinkedIncidences.length, unlinkedIncidences.length);
    }
  });

  it("apresenta uma reincidência NC de Quebráveis no histórico da incidência anterior em tratamento", async () => {
    const sourceIncidence = {
      id: 9077,
      factoryId: 1,
      module: "fragile_items",
      area: "Zona Tratamento Térmico",
      title: "Quebrável — Portas forno Anelar 1",
      result: "NC",
      completedAt: new Date(2026, 7, 12, 10, 0, 0),
      payload: {
        fragileItemId: 1,
        state: "Danificado",
        incidenceTreatment: { status: "in_progress", responsible: "Joana Pina" },
        fragileRecurrenceHistory: [
          {
            verificationEntryId: 9079,
            operationalDate: "2026-08-14",
            completedAt: now.toISOString(),
            state: "Danificado",
            containmentAction: "Isolar o ponto e solicitar substituição.",
            notes: "Dano reincidente confirmado.",
            evidencePhotos: [],
            registeredByProfileId: 1,
            registeredByName: "Sabrina Esteves",
            registeredByTitle: "Tec. Qualidade",
          },
        ],
      },
    };
    const mergedVerification = {
      id: 9079,
      factoryId: 1,
      module: "fragile_items",
      area: "Zona Tratamento Térmico",
      title: "Quebrável — Portas forno Anelar 1",
      result: "NC",
      completedAt: now,
      payload: { fragileItemId: 1, mergedIntoFragileIncidenceId: sourceIncidence.id },
    };
    entries.unshift(sourceIncidence as any, mergedVerification as any);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const incidences = await caller.listIncidences({ date: now, factoryId: 1 });
      const daily = await caller.dailyIncidences({ date: now, factoryId: 1 });
      const history = await caller.incidenceVerificationHistory({
        sourceEntryId: sourceIncidence.id,
      });

      expect(incidences).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: sourceIncidence.id,
            fragileRecurrenceHistory: [
              expect.objectContaining({
                state: "Danificado",
                registeredByName: "Sabrina Esteves",
              }),
            ],
          }),
        ])
      );
      expect(incidences.some(item => item.id === mergedVerification.id)).toBe(false);
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: sourceIncidence.id,
            isSourceVerification: true,
            state: "Danificado",
          }),
          expect.objectContaining({
            id: mergedVerification.id,
            isSourceVerification: false,
          }),
        ])
      );
      expect(daily.incidences.some(item => item.id === sourceIncidence.id)).toBe(true);
      expect(daily.incidences.some(item => item.id === mergedVerification.id)).toBe(false);
    } finally {
      entries.splice(0, 2);
    }
  });

  it("inclui no histórico o seguimento associado mesmo quando ocorre no mesmo dia do controlo", async () => {
    const sourceIncidence = {
      id: 9081,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Quebrável — Balanças",
      result: "NC",
      completedAt: new Date(2026, 8, 25, 10, 0, 0),
      payload: { fragileItemId: 1, state: "Danificado" },
    };
    const operationalVerification = {
      id: 9082,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Quebrável — Balanças",
      result: "C",
      completedAt: new Date(2026, 9, 2, 10, 0, 0),
      payload: { fragileItemId: 1, state: "Íntegro" },
    };
    const followUpTask = {
      id: 9083,
      factoryId: 1,
      status: "completed" as const,
      dueAt: new Date(2026, 9, 2, 11, 0, 0),
      completedAt: new Date(2026, 9, 2, 12, 0, 0),
      module: "fragile_items" as const,
      area: "Produção",
      title: "Seguimento — Quebrável — Balanças",
      assigneeProfileIds: [2],
      sourceEntryId: sourceIncidence.id,
    };
    const followUpReport = {
      id: 9084,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Seguimento — Quebrável — Balanças",
      result: "NC",
      notes: "Mantém-se.",
      completedAt: new Date(2026, 9, 2, 12, 0, 0),
      registeredByName: "Neuza Antunes",
      registeredByTitle: "Tec. Qualidade",
      payload: { taskId: followUpTask.id },
    };
    entries.unshift(sourceIncidence as any, operationalVerification as any, followUpReport as any);
    tasks.unshift(followUpTask as any);
    try {
      const history = await qualityRouter.createCaller(createContext()).incidenceVerificationHistory({
        sourceEntryId: sourceIncidence.id,
      });
      expect(history).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: operationalVerification.id, result: "C", isFollowUpVerification: false }),
        expect.objectContaining({ id: followUpReport.id, result: "NC", isFollowUpVerification: true, followUpTaskId: followUpTask.id }),
      ]));
    } finally {
      entries.splice(0, 3);
      tasks.splice(0, 1);
    }
  });

  it("aceita a data de conclusão portuguesa ao guardar o tratamento da incidência", async () => {
    const incidence = { id: 908, factoryId: 1, module: "fragile_items", area: "Produção", title: "Quebrável — Quadro elétrico", result: "NC", completedAt: now, payload: {} };
    entries.unshift(incidence);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await caller.updateIncidence({
        id: 908,
        treatment: {
          status: "completed",
          correction: "Substituição executada.",
          responsible: "Joana Pina",
          completedAt: "28/08/2026",
        },
      });

      expect(dbUpdates.at(-1)).toMatchObject({
        payload: expect.objectContaining({
          incidenceTreatment: expect.objectContaining({ completedAt: "2026-08-28" }),
        }),
      });
    } finally {
      entries.shift();
    }
  });

  it("guarda uma revisão rastreável sempre que o tratamento da incidência é editado", async () => {
    const incidence = {
      id: 909,
      factoryId: 1,
      module: "fragile_items",
      area: "Produção",
      title: "Quebrável — Luminária",
      result: "NC",
      completedAt: now,
      payload: {},
    };
    entries.unshift(incidence);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await caller.updateIncidence({
        id: 909,
        treatment: {
          status: "in_progress",
          correction: "Agendada substituição da luminária.",
          responsible: "Joana Pina",
          dueDate: "2026-08-20",
        },
      });

      expect(dbUpdates.at(-1)).toMatchObject({
        payload: expect.objectContaining({
          incidenceTreatment: expect.objectContaining({
            status: "in_progress",
            responsible: "Joana Pina",
          }),
          incidenceTreatmentHistory: [
            expect.objectContaining({
              revision: 1,
              status: "in_progress",
              responsible: "Joana Pina",
              recordedByName: "Joana Pina",
              recordedByTitle: "Resp. Qualidade",
              recordedAt: expect.any(String),
            }),
          ],
        }),
      });
    } finally {
      entries.shift();
    }
  });

  it("preserva as revisões anteriores quando o tratamento é atualizado novamente", async () => {
    const initialHistory = {
      revision: 1,
      recordedAt: "2026-08-14T09:30:00.000Z",
      recordedByProfileId: 2,
      recordedByName: "Neuza Antunes",
      recordedByTitle: "Tec. Qualidade",
      status: "pending" as const,
      correction: "Aguardar substituição.",
      responsible: "Manutenção",
    };
    const incidence = {
      id: 910,
      factoryId: 1,
      module: "bphf",
      area: "Produção",
      title: "Higienização das mãos",
      result: "NC",
      completedAt: now,
      payload: { incidenceTreatmentHistory: [initialHistory] },
    };
    entries.unshift(incidence);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await caller.updateIncidence({
        id: 910,
        treatment: {
          status: "in_progress",
          correction: "Acompanhamento iniciado.",
          responsible: "Joana Pina",
        },
      });

      expect(dbUpdates.at(-1)).toMatchObject({
        payload: expect.objectContaining({
          incidenceTreatmentHistory: [
            expect.objectContaining({
              revision: 1,
              recordedByName: "Neuza Antunes",
              responsible: "Manutenção",
            }),
            expect.objectContaining({
              revision: 2,
              recordedByName: "Joana Pina",
              status: "in_progress",
              responsible: "Joana Pina",
            }),
          ],
        }),
      });
    } finally {
      entries.shift();
    }
  });

  it("vence a semanal à sexta-feira e a mensal apenas no último dia útil do mês", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const friday = new Date(2026, 7, 14, 12, 0, 0);

    const pending = await caller.fragilePending({ referenceDate: friday });

    expect(pending.map((item) => item.periodicity)).toContain("S");
    expect(pending.some(item => item.periodicity === "M")).toBe(false);
    expect(lisbonDateInputValue(pending.filter((item) => item.periodicity === "S")[0]!.dueAt)).toBe("2026-08-14");
    const monthlyPending = await caller.fragilePending({ referenceDate: new Date("2026-08-31T12:00:00Z"), periodicity: "M" });
    expect(monthlyPending.map(item => item.id)).toEqual([3]);
    expect(lisbonDateInputValue(monthlyPending[0]!.dueAt)).toBe("2026-08-31");
  });

  it("atualiza o ponto de quebráveis e guarda a imagem de referência associada", async () => {
    vi.mocked(storagePut).mockResolvedValue({ key: "fragile-reference/1.png", url: "/manus-storage/fragile-reference/1.png" });
    const caller = qualityRouter.createCaller(createContext());
    await caller.updateFragileItem({ id: 1, name: "Portas forno Anelar 1 — revista", location: "Zona Tratamento Térmico", factoryId: 2, periodicity: "S", itemType: "Outro" });
    await caller.uploadFragileReferenceImage({ itemId: 1, fileName: "porta.png", mimeType: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" });
    expect(dbUpdates[0]).toMatchObject({ name: "Portas forno Anelar 1 — revista", factoryId: 2, periodicity: "S" });
    expect(storagePut).toHaveBeenCalledWith(expect.stringContaining("fragile-reference/1/"), expect.any(Buffer), "image/png");
    expect(dbUpdates[1]).toMatchObject({ referenceImageKey: "fragile-reference/1.png", referenceImageUrl: "/manus-storage/fragile-reference/1.png", referenceImageName: "porta.png" });
  });

  it("reserva a gestão de pontos de quebráveis à Responsável de Qualidade", async () => {
    const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    await expect(technician.updateFragileItem({ id: 1, name: "Ponto alterado", location: "Produção", factoryId: 1, periodicity: "D", itemType: "Vidro" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(technician.deleteFragileItem({ id: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(technician.addFragileItem({ name: "Novo ponto", location: "Produção", factoryId: 1, periodicity: "S", itemType: "Vidro" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbUpdates).toHaveLength(0);
    expect(dbInserts).toHaveLength(0);
    const caller = qualityRouter.createCaller(createContext());
    await caller.updateFragileItem({ id: 1, name: "Portas forno anelar — revista", location: "Produção", factoryId: 1, periodicity: "D", itemType: "Vidro" });
    await caller.deleteFragileItem({ id: 1 });
    expect(dbUpdates).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Portas forno anelar — revista", location: "Produção", factoryId: 1 }), { status: "inactive" }]));
  });

  it("aceita fotografia de evidência de dano apenas num controlo de Quebráveis autorizado", async () => {
    addPublishedControlTask("fragile_items", 1, [1]);
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    vi.mocked(storagePut).mockResolvedValue({ key: "fragile-evidence/1/1/dano.png", url: "/manus-storage/fragile-evidence/1/1/dano.png" });

    const result = await caller.uploadFragileInspectionEvidence({ itemId: 1, fileName: "dano.png", mimeType: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" });

    expect(result).toMatchObject({ success: true, url: "/manus-storage/fragile-evidence/1/1/dano.png", fileName: "dano.png" });
    expect(storagePut).toHaveBeenCalledWith(expect.stringContaining("fragile-evidence/1/1/"), expect.any(Buffer), "image/png");
  });

  it("cria um ponto de quebráveis com fábrica, área e periodicidade", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const result = await caller.addFragileItem({ name: "Proteção acrílica da linha", location: "Embalamento primário", factoryId: 3, periodicity: "Q", itemType: "Plástico rígido" });
    expect(result).toEqual({ success: true });
    expect(dbInserts[0]).toMatchObject({ name: "Proteção acrílica da linha", location: "Embalamento primário", factoryId: 3, periodicity: "Q", itemType: "Plástico rígido", status: "active", createdBy: "quality-admin", createdByProfileId: 3, createdByName: "Joana Pina", updatedByName: "Joana Pina" });
  });

  it("extrai cliente, número e linhas de produto de uma encomenda PDF", async () => {
    vi.mocked(invokeLLM).mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ orderNumber: "ENC-345", customer: "Cliente Norte", products: [{ name: "Pão de forma", orderedQuantity: 24 }, { name: "Pão brioche", orderedQuantity: 12 }], warnings: [] }) } }] } as any);
    addPublishedControlTask("dispatch_control", null, [1]);
    const caller = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
    const result = await caller.parseDispatchOrderPdf({ fileName: "encomenda.pdf", mimeType: "application/pdf", dataUrl: `data:application/pdf;base64,${Buffer.from("%PDF-1.4\nordem").toString("base64")}` });
    expect(result).toMatchObject({ orderNumber: "ENC-345", customer: "Cliente Norte", document: { name: "encomenda.pdf", url: "/manus-storage/dispatch-orders/3/encomenda.pdf" } });
    expect(result.products).toContainEqual({ name: "Pão de forma", orderedQuantity: 24 });
    expect(storagePut).toHaveBeenCalledWith(expect.stringContaining("dispatch-orders/1/"), expect.any(Buffer), "application/pdf");
    expect(invokeLLM).toHaveBeenCalledWith(expect.objectContaining({ model: "gemini-3-flash-preview" }));
  });

  it("regista a expedição como incidência quando a temperatura falha", async () => {
    addPublishedControlTask("dispatch_control", null, [3]);
    const caller = qualityRouter.createCaller(createContext());
    const result = await caller.registerDispatchControl({ factoryId: 1, profile: "congelado", orderNumber: "ENC-100", customer: "Cliente Norte", deliveryNote: "GR-50", product: "Pão congelado", lot: "L-100", orderedBoxes: 24, dispatchedBoxes: 24, productLabelResult: "C", boxLabelResult: "C", productTemperature: -17, vehicleTemperature: -18, observations: "Produto acima do limite para congelados." });
    expect(result.conformity).toMatchObject({ result: "NC", vehicleTemperatureResult: "C", productValidations: [expect.objectContaining({ conformity: expect.objectContaining({ productTemperatureResult: "NC" }) })] });
    expect(result.incidence).toBe(true);
    expect(dbInserts[0]).toMatchObject({ module: "dispatch_control", result: "NC", factoryId: null, area: "Expedição congelado", registeredByName: "Joana Pina" });
    expect(dbInserts).toHaveLength(1);
  });

  it("mantém a Expedição acessível para uma segunda encomenda depois de cumprir a completitude mínima do dia", async () => {
    const plannedTaskId = 713;
    tasks.push({
      id: plannedTaskId,
      factoryId: null,
      status: "pending",
      dueAt: now,
      completedAt: null,
      module: "dispatch_control",
      area: "Plano do Dia",
      title: "Plano do Dia — Expedição",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
    });
    persistInsertedControlEntries = true;
    const initialEntryCount = entries.length;
    try {
      const caller = qualityRouter.createCaller(
        createContext({
          id: 1,
          name: "Sabrina Esteves",
          title: "Tec. Qualidade",
          role: "technician",
        })
      );
      const baseInput = {
        plannedTaskId,
        profile: "ambiente" as const,
        customer: "Cliente Norte",
        product: "Pão de forma",
        lot: "L-EXP",
        orderedBoxes: 12,
        dispatchedBoxes: 12,
        productLabelResult: "C" as const,
        boxLabelResult: "C" as const,
        productTemperature: 20,
        vehicleTemperature: 20,
      };

      await caller.registerDispatchControl({ ...baseInput, orderNumber: "ENC-201" });
      const afterFirstOrder = await caller.controlAuthorization({
        module: "dispatch_control",
        plannedTaskId,
      });
      await caller.registerDispatchControl({ ...baseInput, orderNumber: "ENC-202", lot: "L-EXP-2" });

      const dispatchEntries = entries.filter(
        entry => entry.module === "dispatch_control" && (entry as any).payload?.plannedTaskId === plannedTaskId
      );
      expect(afterFirstOrder).toMatchObject({ allowed: true, taskId: plannedTaskId });
      expect(dispatchEntries).toHaveLength(2);
      expect(dispatchEntries.map(entry => (entry as any).payload.orderNumber)).toEqual(["ENC-201", "ENC-202"]);
      expect(dbInserts.filter(entry => entry.module === "dispatch_control")).toHaveLength(2);
    } finally {
      persistInsertedControlEntries = false;
      entries.splice(initialEntryCount);
      tasks.splice(tasks.findIndex(task => task.id === plannedTaskId), 1);
    }
  });

  it("associa uma pendência de Expedição à data prevista, mesmo quando é registada mais tarde", async () => {
    const previousDueAt = new Date(2026, 7, 13, 11, 0, 0);
    const plannedTaskId = 714;
    tasks.push({
      id: plannedTaskId,
      factoryId: null,
      status: "pending",
      dueAt: previousDueAt,
      completedAt: null,
      module: "dispatch_control",
      area: "Plano do Dia",
      title: "Plano do Dia — dispatch_control",
      responsible: "Sabrina Esteves",
      assigneeProfileIds: [1],
    });
    persistInsertedControlEntries = true;
    try {
      const caller = qualityRouter.createCaller(
        createContext({
          id: 1,
          name: "Sabrina Esteves",
          title: "Tec. Qualidade",
          role: "technician",
        })
      );
      await caller.registerDispatchControl({
        plannedTaskId,
        performedAt: "2026-08-13",
        retroactiveReason: "verified_not_registered",
        profile: "ambiente",
        orderNumber: "ENC-RETRO-1",
        customer: "Cliente Retroativo",
        product: "Pão de forma",
        lot: "L-RETRO-1",
        orderedBoxes: 12,
        dispatchedBoxes: 12,
        productLabelResult: "C",
        boxLabelResult: "C",
        productTemperature: 20,
        vehicleTemperature: 20,
      });

      expect(dbInserts.at(-1)).toMatchObject({
        module: "dispatch_control",
        completedAt: new Date("2026-08-13T12:00:00"),
        payload: expect.objectContaining({
          plannedTaskId,
          plannedDate: previousDueAt.toISOString(),
          registeredAgainstPreviousPlan: true,
          actualVerificationDate: "2026-08-13",
          retroactiveJustification: expect.objectContaining({
            code: "verified_not_registered",
          }),
        }),
      });
    } finally {
      persistInsertedControlEntries = false;
      const taskIndex = tasks.findIndex(task => task.id === plannedTaskId);
      if (taskIndex >= 0) tasks.splice(taskIndex, 1);
      entries.splice(4);
    }
  });

  it("regista desvios de expedição sem criar NC automática", async () => {
    addPublishedControlTask("dispatch_control", null, [3]);
    const caller = qualityRouter.createCaller(createContext());
    await caller.registerDispatchControl({ factoryId: 2, profile: "ambiente", orderNumber: "ENC-101", customer: "Cliente Centro", product: "Pão de forma", lot: "L-101", orderedBoxes: 25, dispatchedBoxes: 24, productLabelResult: "NC", boxLabelResult: "C", productTemperature: 18, vehicleTemperature: 20, observations: "Quantidade e rotulagem do produto divergentes." });
    expect(dbInserts[0]).toMatchObject({ module: "dispatch_control", result: "NC", factoryId: null, area: "Expedição ambiente" });
    expect(dbInserts).toHaveLength(1);
  });

  it("fecha a expedição com referências não verificadas sem as tratar como conformes", async () => {
    addPublishedControlTask("dispatch_control", null, [3]);
    const caller = qualityRouter.createCaller(createContext());
    const result = await caller.registerDispatchControl({
      factoryId: 1, profile: "ambiente", orderNumber: "ENC-102", customer: "Cliente Sul", product: "Pão de forma", lot: "L-102", orderedBoxes: 12, dispatchedBoxes: 12, productLabelResult: "C", boxLabelResult: "C", productTemperature: 20, vehicleTemperature: 20,
      productChecks: [
        { verificationStatus: "verified", name: "Pão de forma", orderedQuantity: 12, lots: [{ lot: "L-102", dispatchedQuantity: 12 }], productLabelResult: "C", boxLabelResult: "C", productTemperature: 20 },
        { verificationStatus: "not_verified", name: "Pão rústico", orderedQuantity: 8, notVerifiedReason: "Referência indisponível no cais de expedição." },
      ],
    });

    expect(result).toMatchObject({ incidence: false, conformity: { result: "N/A", verificationSummary: { verified: 1, notVerified: 1 }, productValidations: [expect.objectContaining({ verificationStatus: "verified", conformity: expect.objectContaining({ result: "C" }) }), expect.objectContaining({ verificationStatus: "not_verified", notVerifiedReason: "Referência indisponível no cais de expedição.", conformity: expect.objectContaining({ result: "N/A" }) })] } });
    expect(dbInserts[0]).toMatchObject({ module: "dispatch_control", result: "N/A", payload: expect.objectContaining({ verificationSummary: { verified: 1, notVerified: 1 } }) });
  });

  it("separa um seguimento pendente da lista de controlos em atraso do Copiloto", async () => {
    const sourceEntry = entries[0]!;
    const originalSourceEntry = { ...sourceEntry, payload: sourceEntry.payload };
    const followUpTask = {
      id: 999_001,
      factoryId: 1,
      status: "pending" as const,
      dueAt: new Date(2026, 7, 13, 10, 0, 0),
      completedAt: null,
      module: "bphf" as const,
      area: "Produção T",
      title: "Seguimento — Cacifos",
      responsible: "Neuza Antunes",
      assigneeProfileIds: [2],
      sourceEntryId: sourceEntry.id,
    };
    Object.assign(sourceEntry, { result: "NC", payload: { criterion: "Cacifos" } });
    tasks.push(followUpTask);
    try {
      const briefing = await qualityRouter.createCaller(createContext()).qualityManagerAiBriefing({});

      expect(briefing.priorities.overdueTasks.some(task => task.id === followUpTask.id)).toBe(false);
      expect(briefing.priorities.overdueFollowUpTasks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: followUpTask.id, title: "Seguimento — Cacifos", url: "/incidencias" }),
      ]));
      expect(briefing.counts.overdueFollowUps).toBeGreaterThanOrEqual(1);
    } finally {
      tasks.splice(tasks.findIndex(task => task.id === followUpTask.id), 1);
      Object.assign(sourceEntry, originalSourceEntry);
    }
  });

  it("converte a resposta JSON estruturada do Copiloto num objeto consumível pela interface", async () => {
    vi.mocked(invokeLLM).mockResolvedValue({
      choices: [{
        message: {
          role: "assistant",
          content: [{
            type: "text",
            text: JSON.stringify({
              answer: "Comece por confirmar os controlos em atraso.",
              nextSteps: ["Abrir a primeira tarefa pendente."],
              cautions: ["Confirme a data operacional."],
              questions: ["Existe alguma justificação retroativa pendente?"],
            }),
          }],
        },
      }],
    } as any);
    const caller = qualityRouter.createCaller(createContext());
    await expect(caller.qualityManagerAiAssist({
      question: "E depois dessa pendência, o que devo confirmar?",
      conversation: [
        { role: "user", content: "Por onde devo começar?" },
        { role: "assistant", content: "Comece pela pendência mais antiga." },
      ],
    })).resolves.toEqual({
      answer: "Comece por confirmar os controlos em atraso.",
      nextSteps: ["Abrir a primeira tarefa pendente."],
      cautions: ["Confirme a data operacional."],
      questions: ["Existe alguma justificação retroativa pendente?"],
    });
    const request = vi.mocked(invokeLLM).mock.calls.at(-1)?.[0] as any;
    expect(request.messages).toEqual(expect.arrayContaining([
      { role: "user", content: "Por onde devo começar?" },
      { role: "assistant", content: "Comece pela pendência mais antiga." },
    ]));
  });
  it("aceita uma resposta do Copiloto em bloco Markdown mesmo sem listas opcionais", async () => {
    vi.mocked(invokeLLM).mockResolvedValue({
      choices: [{
        message: {
          role: "assistant",
          content: "```json\n{\"answer\":\"Confirme primeiro a pendência mais antiga.\"}\n```",
        },
      }],
    } as any);
    const caller = qualityRouter.createCaller(createContext());
    await expect(caller.qualityManagerAiAssist({ question: "Qual é a prioridade?" })).resolves.toEqual({
      answer: "Confirme primeiro a pendência mais antiga.",
      nextSteps: [],
      cautions: [],
      questions: [],
    });
  });

  it("usa uma resposta textual de recuperação quando a resposta estruturada falha", async () => {
    vi.mocked(invokeLLM)
      .mockRejectedValueOnce(new Error("resposta estruturada indisponível"))
      .mockResolvedValueOnce({
        choices: [{
          message: {
            role: "assistant",
            content: "Existem pendências anteriores a confirmar no painel de controlos.",
          },
        }],
      } as any);
    const caller = qualityRouter.createCaller(createContext());
    await expect(caller.qualityManagerAiAssist({ question: "Mostra-me as pendências dos dias anteriores." })).resolves.toEqual({
      answer: "Existem pendências anteriores a confirmar no painel de controlos.",
      nextSteps: [],
      cautions: ["Resposta de recuperação: confirme os detalhes no painel antes de agir."],
      questions: [],
    });
  });

  it("permite à Responsável classificar relações e aplicar tratamento global a cada incidência", async () => {
    const groupedIncidences = [
      { id: 99401, module: "bphf", factoryId: 2, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: now, payload: {} },
      { id: 99402, module: "bphf", factoryId: 2, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: now, payload: {} },
      { id: 99403, module: "bphf", factoryId: 2, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: now, payload: {} },
    ];
    entries.push(...groupedIncidences as any[]);
    try {
      const caller = qualityRouter.createCaller(createContext());
      await expect(caller.applyIncidenceGroupTreatment({
        incidenceIds: groupedIncidences.map(entry => entry.id),
        assignments: [
          { incidenceId: 99401, relationshipLabel: "Causa comum — turno noite" },
          { incidenceId: 99402, relationshipLabel: null },
          { incidenceId: 99403, relationshipLabel: "Causa comum — turno noite" },
        ],
        decision: "no_nc",
        treatment: {
          status: "in_progress",
          correction: "Reforço de higienização e verificação diária.",
          responsible: "Joana Pina",
          dueDate: "2026-08-20",
          notes: "Aplicado como tratamento conjunto.",
          evidencePhotos: [],
        },
      })).resolves.toMatchObject({ success: true, updatedCount: 3 });

      const updates = dbUpdates.filter(update => "payload" in update);
      expect(updates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            treatmentDecision: "no_nc",
            incidenceRelationship: expect.objectContaining({ kind: "related", label: "Causa comum — turno noite" }),
            incidenceTreatment: expect.objectContaining({ responsible: "Joana Pina", status: "in_progress" }),
            incidenceTreatmentHistory: [expect.objectContaining({ revision: 1, recordedByName: "Joana Pina" })],
          }),
        }),
        expect.objectContaining({
          payload: expect.objectContaining({
            incidenceRelationship: expect.objectContaining({ kind: "isolated" }),
          }),
        }),
      ]));
      expect(dbInserts).toContainEqual(expect.objectContaining({
        topic: "Classificação de relações entre incidências",
        guidance: expect.stringContaining("Causa comum — turno noite"),
        createdByName: "Joana Pina",
      }));

      const technician = qualityRouter.createCaller(createContext({ id: 1, name: "Sabrina Esteves", title: "Tec. Qualidade", role: "technician" }));
      await expect(technician.applyIncidenceGroupTreatment({
        incidenceIds: [99401], assignments: [], decision: "none",
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      entries.splice(entries.length - groupedIncidences.length, groupedIncidences.length);
    }
  });

  it("apresenta as incidências relacionadas num grupo manual distinto e exclui as isoladas", async () => {
    const manuallyClassified = [
      { id: 99501, module: "bphf", factoryId: 1, area: "Produção", title: "Cacifos", result: "NC", completedAt: new Date(2026, 7, 10), payload: { incidenceRelationship: { kind: "related", groupId: "rel-turno-noite", label: "Causa comum — turno noite", classifiedAt: "2026-08-14T10:00:00.000Z", classifiedByProfileId: 3, classifiedByName: "Joana Pina" } } },
      { id: 99502, module: "bphf", factoryId: 2, area: "Produção", title: "Cacifos", result: "NC", completedAt: new Date(2026, 7, 11), payload: { incidenceRelationship: { kind: "related", groupId: "rel-turno-noite", label: "Causa comum — turno noite", classifiedAt: "2026-08-14T10:00:00.000Z", classifiedByProfileId: 3, classifiedByName: "Joana Pina" } } },
      { id: 99503, module: "bphf", factoryId: 3, area: "Produção", title: "Cacifos", result: "NC", completedAt: new Date(2026, 7, 12), payload: { incidenceRelationship: { kind: "related", groupId: "rel-turno-noite", label: "Causa comum — turno noite", classifiedAt: "2026-08-14T10:00:00.000Z", classifiedByProfileId: 3, classifiedByName: "Joana Pina" } } },
      { id: 99504, module: "bphf", factoryId: 1, area: "Produção", title: "Cacifos", result: "NC", completedAt: new Date(2026, 7, 12), payload: { incidenceRelationship: { kind: "isolated", classifiedAt: "2026-08-14T10:00:00.000Z", classifiedByProfileId: 3, classifiedByName: "Joana Pina" } } },
    ];
    entries.push(...manuallyClassified as any[]);
    try {
      const alerts = await qualityRouter.createCaller(createContext()).similarIncidenceAlerts();
      expect(alerts).toContainEqual(expect.objectContaining({
        title: "Causa comum — turno noite",
        relationshipGroupId: "rel-turno-noite",
        total: 3,
      }));
      expect(alerts.some(alert => alert.total === 4 && alert.title === "Cacifos")).toBe(false);
    } finally {
      entries.splice(entries.length - manuallyClassified.length, manuallyClassified.length);
    }
  });

  it("reinicia a contagem após tratamento concluído e só reabre o alerta com três incidências ativas", async () => {
    const treatedGroup = [
      { id: 99601, module: "bphf", factoryId: 1, area: "Produção", title: "Utilização correta de fardamento", result: "NC", completedAt: new Date(2026, 7, 10), payload: { collaboratorId: 996, collaboratorName: "Colaborador Tratado", incidenceTreatment: { status: "completed", correction: "Correção aplicada", responsible: "Joana Pina", completedAt: "2026-08-10" } } },
      { id: 99602, module: "bphf", factoryId: 1, area: "Produção", title: "Utilização correta de fardamento", result: "NC", completedAt: new Date(2026, 7, 11), payload: { collaboratorId: 996, collaboratorName: "Colaborador Tratado", incidenceTreatment: { status: "completed", correction: "Correção aplicada", responsible: "Joana Pina", completedAt: "2026-08-11" } } },
      { id: 99603, module: "bphf", factoryId: 1, area: "Produção", title: "Utilização correta de fardamento", result: "NC", completedAt: new Date(2026, 7, 12), payload: { collaboratorId: 996, collaboratorName: "Colaborador Tratado", incidenceTreatment: { status: "completed", correction: "Correção aplicada", responsible: "Joana Pina", completedAt: "2026-08-12" } } },
      { id: 99604, module: "bphf", factoryId: 1, area: "Produção", title: "Higienização das mãos", result: "NC", completedAt: new Date(2026, 7, 13), payload: { collaboratorId: 996, collaboratorName: "Colaborador Tratado" } },
    ];
    entries.push(...treatedGroup as any[]);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const [collaboratorAlerts, similarAlerts] = await Promise.all([
        caller.incidenceRecurrenceAlerts(),
        caller.similarIncidenceAlerts(),
      ]);

      expect(collaboratorAlerts.some(alert => alert.collaboratorId === 996)).toBe(false);
      expect(similarAlerts.some(alert => alert.collaboratorId === 996)).toBe(false);
    } finally {
      entries.splice(entries.length - treatedGroup.length, treatedGroup.length);
    }
  });

  it("conta o seguimento NC na origem sem o apresentar como incidência autónoma", async () => {
    const followUpTask = {
      ...tasks[0],
      id: 99710,
      sourceEntryId: 99701,
      status: "completed",
      dueAt: new Date(2026, 7, 12),
      completedAt: new Date(2026, 7, 12),
    };
    const groupedEntries = [
      { id: 99701, module: "bphf", factoryId: 1, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: new Date(2026, 7, 10), payload: { collaboratorId: 997, collaboratorName: "Colaborador com seguimento", criterion: "Estado dos cacifos", incidenceTreatment: { status: "in_progress" }, followUpReviewAlerts: [{ followUpTaskId: 99710, title: "Seguimento — Estado dos cacifos", result: "NC", notes: "A situação voltou a verificar-se.", completedAt: "2026-08-12T10:00:00.000Z", registeredByProfileId: 1, registeredByName: "Sabrina Esteves", registeredByTitle: "Tec. Qualidade" }] } },
      { id: 99702, module: "bphf", factoryId: 1, area: "Produção", title: "Seguimento — Estado dos cacifos", result: "NC", completedAt: new Date(2026, 7, 12), payload: { taskId: 99710, collaboratorId: 997, collaboratorName: "Colaborador com seguimento" } },
      { id: 99703, module: "not_applicable", factoryId: 1, area: "Produção", title: "Incidência manual ligada ao colaborador", result: "NC", completedAt: new Date(2026, 7, 13), payload: { collaboratorId: 997, collaboratorName: "Colaborador com seguimento", incidenceTreatment: { status: "pending" } } },
    ];
    tasks.push(followUpTask as any);
    entries.push(...groupedEntries as any[]);
    try {
      const caller = qualityRouter.createCaller(createContext());
      const [alerts, listedIncidences, similarAlerts] = await Promise.all([
        caller.incidenceRecurrenceAlerts(),
        caller.listIncidences({ collaboratorId: 997, startDate: new Date(2026, 7, 1) }),
        caller.similarIncidenceAlerts(),
      ]);
      expect(alerts).toContainEqual(expect.objectContaining({ collaboratorId: 997, total: 3, incidenceCount: 2 }));
      expect(listedIncidences.map(incidence => incidence.id)).toEqual([99701, 99703]);
      expect(similarAlerts.some(alert => alert.collaboratorId === 997)).toBe(false);
    } finally {
      entries.splice(entries.length - groupedEntries.length, groupedEntries.length);
      tasks.splice(tasks.findIndex(task => task.id === followUpTask.id), 1);
    }
  });

  it("separa o histórico BPHF de colaboradores diferentes no mesmo critério", async () => {
    const bphfEntries = [
      { id: 99801, module: "bphf", factoryId: 1, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: new Date(2026, 7, 10), payload: { collaboratorId: 998, collaboratorName: "Colaborador A", criterion: "Estado dos cacifos", checklistItemId: 501 } },
      { id: 99802, module: "bphf", factoryId: 1, area: "Produção", title: "Estado dos cacifos", result: "NC", completedAt: new Date(2026, 7, 11), payload: { collaboratorId: 999, collaboratorName: "Colaborador B", criterion: "Estado dos cacifos", checklistItemId: 501 } },
    ];
    entries.push(...bphfEntries as any[]);
    try {
      expect(
        verificationHistoryKey(bphfEntries[0], bphfEntries[0].payload)
      ).not.toBe(
        verificationHistoryKey(bphfEntries[1], bphfEntries[1].payload)
      );
    } finally {
      entries.splice(entries.length - bphfEntries.length, bphfEntries.length);
    }
  });
  it("partilha a cobertura mensal entre planos do mesmo ciclo, mantendo seguimentos, meses e fábricas separados", () => {
    const task = { id: 880, module: "monthly_checklist" as const, factoryId: 1, area: "Plano do Dia", dueAt: now, plannedCoverage: [JSON.stringify(["monthly", 301, "Geral"])] };
    const entry = { module: "monthly_checklist", factoryId: 1, area: "Geral", completedAt: now, payload: { plannedTaskId: 881, checklistItemId: 301, plannedDate: now.toISOString() } };
    expect(isHistoricalPlanTaskSatisfied(task, [entry], [])).toBe(true);
    expect(isHistoricalPlanTaskSatisfied({ ...task, sourceEntryId: 99 }, [entry], [])).toBe(false);
    expect(isHistoricalPlanTaskSatisfied(task, [{ ...entry, factoryId: 2 }], [])).toBe(false);
    expect(isHistoricalPlanTaskSatisfied(task, [{ ...entry, payload: { ...entry.payload, plannedDate: "2026-09-01T12:00:00Z" } }], [])).toBe(false);
    expect(isHistoricalPlanTaskSatisfied(task, [{ ...entry, payload: { ...entry.payload, followUpTaskId: 99, sourceEntryId: 99 } }], [])).toBe(false);
    expect(isHistoricalPlanTaskSatisfied(task, [{ ...entry, completedAt: new Date("2026-09-01T12:00:00Z") }], [])).toBe(true);
  });

  it("harmoniza o mês repartido por planos em todos os perfis e preserva um ponto mensal realmente em falta", async () => {
    const length = entries.length;
    const date1 = new Date("2026-08-12T12:00:00Z");
    const date2 = new Date("2026-08-13T12:00:00Z");
    const slots = [301, 302].map(id => JSON.stringify(["monthly", id, "Geral"]));
    for (const factoryId of [1, 2, 3]) {
      for (const [offset, date] of [date1, date2].entries())
        tasks.push({ id: 8800 + factoryId * 10 + offset, factoryId, module: "monthly_checklist", area: "Plano do Dia", dueAt: date, completedAt: null, status: "pending", title: "Checklist Mensal", responsible: "Equipa", assigneeProfileIds: [1, 2, 3], plannedCoverage: slots } as any);
      for (const [offset, itemId] of [301, 302].entries()) {
        if (factoryId === 2 && itemId === 302) continue;
        entries.push({ id: 9900 + factoryId * 10 + offset, factoryId, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId: 8800 + factoryId * 10 + offset, plannedDate: (offset ? date2 : date1).toISOString(), checklistItemId: itemId } } as any);
      }
    }
    try {
      for (const profile of profileRows) {
        const caller = qualityRouter.createCaller(createContext(profile as any));
        const dashboard = await caller.dashboard({ date: date2 });
        expect(dashboard.moduleProgressByFactory.monthly_checklist.map(item => [item.factoryId, item.expected, item.completed, item.percentage])).toEqual([[1, 2, 2, 100], [2, 2, 1, 50], [3, 2, 2, 100]]);
        expect((await caller.pendingControlTasks({ module: "monthly_checklist", factoryId: 1 }))).toEqual([]);
        expect((await caller.pendingControlTasks({ module: "monthly_checklist", factoryId: 2 }))).toHaveLength(1);
        const monthly = await caller.operationalAnalytics({ period: "month", referenceDate: date2, module: "monthly_checklist" });
        expect(monthly.completion).toMatchObject({ total: 3, completed: 2, pending: 1 });
        expect(monthly.completionByControl).toHaveLength(1);
      }
    } finally { entries.splice(length); }
  });

  it("impede duplicar a Checklist Mensal noutra data do mesmo mês ou num pedido com duas datas desse mês", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const nextDate = new Date("2026-08-17T12:00:00Z");
    await expect(caller.publishDailyPlan({ dates: [now, nextDate], factoryIds: [1, 2, 3], assigneeProfileIds: [1, 2, 3], modules: ["monthly_checklist"] })).rejects.toMatchObject({ code: "CONFLICT" });
    addPublishedControlTask("monthly_checklist", 1);
    await expect(caller.publishDailyPlan({ date: nextDate, factoryIds: [1, 2, 3], assigneeProfileIds: [1, 2, 3], modules: ["monthly_checklist"] })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dbInserts).toHaveLength(0);
  });

  it("filtra todos os indicadores analíticos por controlo incluindo resultados sem tarefa", async () => {
    const caller = qualityRouter.createCaller(createContext());
    const data = await caller.operationalAnalytics({ period: "day", referenceDate: now, module: "metal_detectors" });
    expect(data.module).toBe("metal_detectors");
    expect(data.results.total).toBe(1);
    expect(data.resultsByFactory.find(item => item.factoryId === 1)).toMatchObject({ total: 1, nonconforming: 1 });
    expect(data.completion.total).toBe(1);
    expect(data.completionByControl.every(item => item.module === "metal_detectors")).toBe(true);
    expect(data.incidences.nonconformities.byStatus.find(item => item.status === "open")?.total).toBe(1);
    const noTask = await caller.operationalAnalytics({ period: "day", referenceDate: now, module: "fragile_items" });
    expect(noTask.completion.total).toBe(0);
    expect(noTask.completionByControl).toEqual([expect.objectContaining({ module: "fragile_items", registrations: 1 })]);
    expect((await caller.operationalAnalytics({ period: "day", referenceDate: now })).results.total).toBe(entries.length);
  });

  it("publica o Controlo Semanal apenas para F1 e F3 quando selecionadas", async () => {
    const caller = qualityRouter.createCaller(createContext());
    await caller.publishDailyPlan({ date: now, factoryIds: [1, 3], assigneeProfileIds: [1, 2, 3], modules: ["weekly_checklist"] });
    const published = dbInserts.flatMap(value => Array.isArray(value) ? value : [value]);
    expect(published.map(value => value.factoryId)).toEqual([1, 3]);
    expect(published.map(value => (value.plannedCoverage as string[]).length)).toEqual([66, 50]);
  });

  it("valida C, NC e N/A semanais individualmente, cria incidência NC e só fecha após todos os slots", async () => {
    const items = weeklyChecklistItemsForFactory(1);
    const checks = items.slice(0, 3).map(item => ({ item, area: item.areas[0] }));
    const plannedTaskId = 889;
    tasks.push({ id: plannedTaskId, factoryId: 1, module: "weekly_checklist", area: "Plano do Dia", dueAt: now, completedAt: null, status: "pending", title: "Controlo Semanal", responsible: "Equipa", assigneeProfileIds: [1, 2, 3], plannedCoverage: checks.map(({ item, area }) => JSON.stringify(["weekly", item.id, area])) } as any);
    const caller = qualityRouter.createCaller(createContext());
    const length = entries.length;
    persistInsertedControlEntries = true;
    try {
      const input = ({ item, area }: typeof checks[number], result: "C" | "NC" | "N/A", notes?: string) => ({ module: "weekly_checklist" as const, factoryId: 1, plannedTaskId, title: item.label, area, result, notes, payload: { weeklyChecklistItemId: item.id } });
      await expect(caller.createEntry(input(checks[1], "NC", "   "))).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(entries.length).toBe(length);
      await caller.createEntry(input(checks[0], "C"));
      expect(dbUpdates.some(value => value.status === "completed")).toBe(false);
      await expect(caller.createEntry(input(checks[0], "C"))).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await caller.createEntry(input(checks[1], "NC", "Rede danificada"))).incidence).toBe(true);
      expect(dbUpdates.some(value => value.status === "completed")).toBe(false);
      await caller.createEntry(input(checks[2], "N/A"));
      expect(entries.slice(length).map(entry => entry.result)).toEqual(["C", "NC", "N/A"]);
      expect(entries.slice(length).every(entry => (entry.payload as any).plannedTaskId === plannedTaskId)).toBe(true);
      expect(dbUpdates.some(value => value.status === "completed")).toBe(true);
      expect(await caller.weeklyChecklistProgress({ factoryId: 1, plannedTaskId })).toMatchObject({ expected: 3, completedCount: 3 });
    } finally { persistInsertedControlEntries = false; entries.splice(length); }
  });

  it("mede o mês operacional por todos os pontos, aceita retroativos e exclui eliminados e seguimentos", async () => {
    const length = entries.length;
    const slots = [301, 302].map(id => JSON.stringify(["monthly", id, "Geral"]));
    tasks.push({ id: 8890, factoryId: 1, module: "monthly_checklist", area: "Plano do Dia", dueAt: now, completedAt: null, status: "pending", title: "Checklist Mensal", responsible: "Equipa", assigneeProfileIds: [1, 2, 3], plannedCoverage: slots } as any);
    const base = { module: "monthly_checklist", factoryId: 1, area: "Geral", result: "C", completedAt: new Date("2026-09-20T12:00:00Z") };
    entries.push(
      { ...base, id: 88901, payload: { plannedTaskId: 8890, plannedDate: now.toISOString(), checklistItemId: 301 } },
      { ...base, id: 88902, payload: { plannedDate: now.toISOString(), checklistItemId: 302, recordLifecycle: { status: "deleted" } } },
      { ...base, id: 88903, payload: { plannedDate: now.toISOString(), checklistItemId: 302, followUpTaskId: 8899, sourceEntryId: 88 } },
      { ...base, id: 88904, payload: { plannedDate: "2026-09-01T12:00:00Z", checklistItemId: 302 } },
      { ...base, id: 88905, factoryId: 2, payload: { plannedDate: now.toISOString(), checklistItemId: 302 } }
    );
    try {
      const caller = qualityRouter.createCaller(createContext());
      const progress = (await caller.monthlyChecklistProgress({ date: now })).find(item => item.factoryId === 1);
      expect(progress).toMatchObject({ total: 2, completed: 1, percentage: 50, completedAreas: 0, totalAreas: 1 });
      expect(progress?.areas).toEqual([{ areaName: "Geral", total: 2, completed: 1, minimumMet: false }]);
      expect((await caller.monthlyChecklistProgress({ date: new Date("2026-07-14T12:00:00Z") })).find(item => item.factoryId === 1)?.percentage).toBe(0);
      entries.push({ ...base, id: 88906, result: "N/A", payload: { plannedTaskId: 8890, plannedDate: now.toISOString(), checklistItemId: 302 } });
      expect((await caller.monthlyChecklistProgress({ date: now })).find(item => item.factoryId === 1)).toMatchObject({ total: 2, completed: 2, percentage: 100, completedAreas: 1 });
    } finally { entries.splice(length); }
  });

  it("preserva todos os pontos de um plano mensal legado ao agrupá-lo com uma fotografia parcial", async () => {
    const slot = JSON.stringify(["monthly", 301, "Geral"]);
    const fullSlots = [301, 302].map(id => JSON.stringify(["monthly", id, "Geral"]));
    const base = { factoryId: 1, module: "monthly_checklist" as const, area: "Plano do Dia", dueAt: new Date("2026-08-12T12:00:00Z"), completedAt: null, status: "pending", title: "Checklist Mensal", responsible: "Equipa", assigneeProfileIds: [1, 2, 3] };
    const partial = { ...base, id: 8891, plannedCoverage: [slot] };
    const legacy = { ...base, id: 8892 };
    tasks.push(partial, legacy);
    const length = entries.length;
    entries.push({ id: 88910, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "C", completedAt: now, payload: { plannedTaskId: 8891, plannedDate: now.toISOString(), checklistItemId: 301 } });
    try {
      const grouped = coalesceMonthlyCycleTasks([partial, legacy], task => buildPlannedCoverage(task, entries, areaRows, monthlyRows, monthlyAssignments, factoryRows, monthlyAreaAssignments, monthlyAreaRows, fragile as any));
      expect(grouped).toHaveLength(1);
      expect(grouped[0].plannedCoverage).toEqual(fullSlots);
      expect(partial.plannedCoverage).toEqual([slot]);
      const caller = qualityRouter.createCaller(createContext());
      expect(await caller.pendingControlTasks({ module: "monthly_checklist", factoryId: 1 })).toHaveLength(1);
      expect((await caller.monthlyChecklistProgress({ date: now })).find(item => item.factoryId === 1)).toMatchObject({ total: 2, completed: 1, percentage: 50 });
    } finally { entries.splice(length); }
  });

  it("rejeita um slot semanal preto, um ponto de outra fábrica e uma validação em falta", async () => {
    addPublishedControlTask("weekly_checklist", 1);
    const caller = qualityRouter.createCaller(createContext());
    const base = { module: "weekly_checklist" as const, factoryId: 1, title: "Controlo Semanal", area: "Armazém de Matéria-Prima T", result: "C" as const };
    await expect(caller.createEntry({ ...base, payload: { weeklyChecklistItemId: "F1-03" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.createEntry({ ...base, payload: { weeklyChecklistItemId: "F2-01" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.createEntry({ ...base, result: undefined, payload: { weeklyChecklistItemId: "F1-01" } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(dbInserts).toHaveLength(0);
  });

});

describe("operationalAnalytics — isolamento por fábrica e intervalo manual", () => {
  const analysisDate = new Date("2026-09-01T12:00:00.000Z");
  const dateBefore = new Date("2026-08-31T12:00:00.000Z");
  const dateAfter = new Date("2026-09-02T12:00:00.000Z");
  const filter = { period: "custom" as const, startDate: analysisDate, endDate: analysisDate };
  const factoryIds = [1, 2, 3, null];
  const statuses = ["open", "in_progress", "awaiting_validation", "closed"];
  const severities = ["critical", "high", "medium", "low"];
  const treatments = ["pending", "in_progress", "completed", "pending"];
  let fixtureEntries: any[];
  let fixtureTasks: any[];
  let fixtureNcs: any[];
  let fixtureFragile: any[];
  let dbWrite: ReturnType<typeof vi.fn>;

  function installAnalyticsDatabase() {
    const rows = new Map<unknown, any[]>([
      [controlEntries, fixtureEntries], [controlTasks, fixtureTasks], [nonconformities, fixtureNcs],
      [factories, factoryRows], [areas, []], [checklistItems, []], [checklistItemFactories, []],
      [checklistItemAreas, []], [checklistAreas, []], [fragileItems, fixtureFragile],
    ]);
    vi.mocked(getDb).mockResolvedValue({
      select: () => ({ from: (table: unknown) => {
        if (!rows.has(table)) throw new Error("Consulta inesperada no teste de análise operacional");
        return Promise.resolve(rows.get(table)!);
      } }),
      insert: dbWrite, update: dbWrite, delete: dbWrite,
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dbWrite = vi.fn(() => { throw new Error("A análise operacional não deve escrever na DB"); });
    fixtureFragile = [];
    fixtureEntries = factoryIds.flatMap((factoryId, index) => ["C", "NC", "N/A"].map((result, resultIndex) => ({
      id: 60000 + index * 10 + resultIndex,
      factoryId, module: "sensory", area: "Controlo sensorial", result, completedAt: analysisDate,
      registeredByProfileId: index + 10, registeredByName: `Técnica ${factoryId ?? "transversal"}`,
      registeredByTitle: "Tec. Qualidade",
      payload: result === "NC" ? { incidenceTreatment: { status: treatments[index] } } : {},
    })));
    fixtureTasks = factoryIds.flatMap((factoryId, index) => [
      { id: 61000 + index * 10, factoryId, module: "sensory", area: "Plano do Dia", dueAt: analysisDate, status: "completed", plannedCoverage: ['["submission"]'] },
      { id: 61001 + index * 10, factoryId, module: "food_defense", area: "Plano do Dia", dueAt: analysisDate, status: "pending", plannedCoverage: ['["food_defense","fd-pendente"]'] },
      { id: 61002 + index * 10, factoryId, module: "sensory", area: "Plano do Dia", dueAt: analysisDate, status: "cancelled", plannedCoverage: ['["submission"]'] },
    ]);
    fixtureNcs = factoryIds.flatMap((factoryId, index) => [
      { id: 62000 + index * 10, factoryId, module: "sensory", sourceEntryId: 60001 + index * 10, detectedAt: analysisDate, status: statuses[index], severity: severities[index] },
      { id: 62001 + index * 10, factoryId, module: "sensory", sourceEntryId: null, detectedAt: analysisDate, status: "closed", severity: "low" },
    ]);
    installAnalyticsDatabase();
  });

  function expectSingleFactory(data: Awaited<ReturnType<ReturnType<typeof qualityRouter.createCaller>["operationalAnalytics"]>>, factoryId: number, sensoryOnly = false) {
    const index = factoryIds.indexOf(factoryId);
    const selectedFactory = factoryRows.find(factory => factory.id === factoryId)!;
    expect(data.factoryId).toBe(factoryId);
    expect(data.factories).toEqual(factoryRows.map(({ id, name }) => ({ id, name })));
    expect(data.period).toBe("custom");
    expect(data.periodStart).toEqual(new Date("2026-08-31T23:00:00.000Z"));
    expect(data.periodEnd).toEqual(new Date("2026-09-01T23:00:00.000Z"));
    const completion = sensoryOnly
      ? { total: 1, completed: 1, pending: 0, rate: 100 }
      : { total: 2, completed: 1, pending: 1, rate: 50 };
    expect(data.completion).toEqual(completion);
    expect(data.completionByFactory).toEqual([{ factoryId, label: selectedFactory.name, ...completion }]);
    expect(data.results).toEqual({ total: 3, conforming: 1, nonconforming: 1, notApplicable: 1, conformity: 50 });
    expect(data.resultsByFactory).toEqual([{ factoryId, label: selectedFactory.name, ...data.results }]);
    expect(data.completionByControl).toEqual([
      { module: "sensory", total: 1, completed: 1, pending: 0, rate: 100, registrations: 3, conforming: 1, nonconforming: 1, notApplicable: 1 },
      ...(sensoryOnly ? [] : [{ module: "food_defense", total: 1, completed: 0, pending: 1, rate: 0, registrations: 0, conforming: 0, nonconforming: 0, notApplicable: 0 }]),
    ]);
    expect(data.incidences.total).toBe(1);
    expect(data.incidences.byTreatment).toEqual(["pending", "in_progress", "completed"].map(status => ({ status, total: status === treatments[index] ? 1 : 0 })));
    expect(data.incidences.byDecision).toEqual([{ status: "pending", total: 0 }, { status: "no_nc", total: 0 }, { status: "nc_generated", total: 1 }]);
    expect(data.incidences.nonconformities.total).toBe(2);
    expect(data.incidences.nonconformities.byStatus).toEqual(statuses.map(status => ({ status, total: Number(status === statuses[index]) + Number(status === "closed") })));
    expect(data.incidences.nonconformities.bySeverity).toEqual(severities.map(severity => ({ severity, total: Number(severity === severities[index]) + Number(severity === "low") })));
    expect(data.activityByTechnician).toEqual([{ profileId: index + 10, name: `Técnica ${factoryId}`, title: "Tec. Qualidade", total: 3, conforming: 1, incidences: 1, nonconforming: 1, generatedNonconformities: 1, conformity: 50 }]);
    expect(data.activityTrend).toEqual([{ label: "01/09", registrations: 3, incidences: 1, generatedNonconformities: 1, completedTasks: 1, plannedTasks: sensoryOnly ? 1 : 2 }]);
    expect(dbWrite).not.toHaveBeenCalled();
  }

  it.each([1, 2, 3])("isola F%s em todos os agregados, incluindo tarefas, técnicos e NC ligadas e autónomas", async factoryId => {
    const data = await qualityRouter.createCaller(createContext()).operationalAnalytics({ ...filter, factoryId });
    expectSingleFactory(data, factoryId);
  });

  it("sem filtro inclui F1/F2/F3 e os dados null apenas nos grupos transversais", async () => {
    const caller = qualityRouter.createCaller(createContext());
    await caller.operationalAnalytics({ ...filter, factoryId: 1 });
    const data = await caller.operationalAnalytics(filter);
    expect(data.factoryId).toBeNull();
    expect(data.factories).toEqual(factoryRows.map(({ id, name }) => ({ id, name })));
    expect(data.results).toEqual({ total: 12, conforming: 4, nonconforming: 4, notApplicable: 4, conformity: 50 });
    expect(data.resultsByFactory.map(item => [item.factoryId, item.total])).toEqual([[1, 3], [2, 3], [3, 3], [null, 3]]);
    expect(data.completion).toEqual({ total: 8, completed: 4, pending: 4, rate: 50 });
    expect(data.completionByFactory.map(item => [item.factoryId, item.total, item.completed])).toEqual([[1, 2, 1], [2, 2, 1], [3, 2, 1], [null, 2, 1]]);
    expect(data.completionByFactory.at(-1)?.label).toBe("Controlos transversais");
    expect(data.completionByControl).toEqual([
      { module: "sensory", total: 4, completed: 4, pending: 0, rate: 100, registrations: 12, conforming: 4, nonconforming: 4, notApplicable: 4 },
      { module: "food_defense", total: 4, completed: 0, pending: 4, rate: 0, registrations: 0, conforming: 0, nonconforming: 0, notApplicable: 0 },
    ]);
    expect(data.incidences.total).toBe(4);
    expect(data.incidences.byTreatment).toEqual([{ status: "pending", total: 2 }, { status: "in_progress", total: 1 }, { status: "completed", total: 1 }]);
    expect(data.incidences.byDecision).toEqual([{ status: "pending", total: 0 }, { status: "no_nc", total: 0 }, { status: "nc_generated", total: 4 }]);
    expect(data.incidences.nonconformities.total).toBe(8);
    expect(data.incidences.nonconformities.byStatus).toEqual(statuses.map(status => ({ status, total: status === "closed" ? 5 : 1 })));
    expect(data.incidences.nonconformities.bySeverity).toEqual(severities.map(severity => ({ severity, total: severity === "low" ? 5 : 1 })));
    expect(data.activityByTechnician).toHaveLength(4);
    expect(data.activityByTechnician.map(item => item.profileId).sort()).toEqual([10, 11, 12, 13]);
    expect(data.activityByTechnician.every(item => item.total === 3 && item.generatedNonconformities === 1)).toBe(true);
    expect(data.activityTrend).toEqual([{ label: "01/09", registrations: 12, incidences: 4, generatedNonconformities: 4, completedTasks: 4, plannedTasks: 8 }]);
    expect(dbWrite).not.toHaveBeenCalled();
  });

  it("combina fábrica, controlo e datas e exclui limites externos, outros módulos e registos eliminados", async () => {
    for (const [index, completedAt] of [dateBefore, dateAfter].entries()) {
      fixtureEntries.push({ ...fixtureEntries[3], id: 64000 + index, result: "NC", completedAt });
      fixtureTasks.push({ ...fixtureTasks[3], id: 64100 + index, dueAt: completedAt });
      fixtureNcs.push({ ...fixtureNcs[2], id: 64200 + index, sourceEntryId: 64000 + index, detectedAt: completedAt });
    }
    fixtureEntries.push(
      { ...fixtureEntries[3], id: 64300, module: "bphf", result: "NC" },
      { ...fixtureEntries[3], id: 64301, result: "NC", payload: { recordLifecycle: { status: "deleted" } } },
      { ...fixtureEntries[3], id: 64302, completedAt: new Date("2026-09-01T23:00:00.000Z") },
    );
    fixtureTasks.push({ ...fixtureTasks[3], id: 64400, module: "bphf" });
    fixtureNcs.push({ ...fixtureNcs[2], id: 64500, module: "bphf", sourceEntryId: 64300 });
    const caller = qualityRouter.createCaller(createContext());
    const data = await caller.operationalAnalytics({ ...filter, factoryId: 2, module: "sensory" });
    expect(data.module).toBe("sensory");
    expectSingleFactory(data, 2, true);
    fixtureEntries.push({ ...fixtureEntries[3], id: 64600, completedAt: new Date("2026-08-31T23:00:00.000Z") });
    const startBoundary = await caller.operationalAnalytics({ ...filter, factoryId: 2, module: "sensory" });
    expect(startBoundary.results).toMatchObject({ total: 4, conforming: 2, nonconforming: 1, notApplicable: 1 });
    expect(startBoundary.activityTrend[0].registrations).toBe(4);
  });

  it("não usa uma NC null ou de outra fábrica para gerar decisões ou atividade na fábrica selecionada", async () => {
    fixtureNcs.splice(0, 1);
    fixtureNcs.push(
      { id: 65000, factoryId: null, module: "sensory", sourceEntryId: 60001, detectedAt: analysisDate, status: "open", severity: "critical" },
      { id: 65001, factoryId: 2, module: "sensory", sourceEntryId: 60001, detectedAt: analysisDate, status: "open", severity: "high" },
    );
    const caller = qualityRouter.createCaller(createContext());
    const selected = await caller.operationalAnalytics({ ...filter, factoryId: 1 });
    expect(selected.incidences.nonconformities.total).toBe(1);
    expect(selected.incidences.nonconformities.byStatus.find(item => item.status === "open")?.total).toBe(0);
    expect(selected.incidences.byDecision).toContainEqual({ status: "pending", total: 1 });
    expect(selected.incidences.byDecision).toContainEqual({ status: "nc_generated", total: 0 });
    expect(selected.activityByTechnician[0].generatedNonconformities).toBe(0);
    expect(selected.activityTrend[0].generatedNonconformities).toBe(0);
    const all = await caller.operationalAnalytics(filter);
    expect(all.incidences.byDecision).toContainEqual({ status: "nc_generated", total: 4 });
    expect(all.activityByTechnician.find(item => item.profileId === 10)?.generatedNonconformities).toBe(1);
  });

  it("devolve zeros e só a fábrica selecionada nas séries, mas mantém o catálogo completo", async () => {
    const data = await qualityRouter.createCaller(createContext()).operationalAnalytics({ ...filter, factoryId: 3, module: "temperature_controls" });
    const zeroCompletion = { total: 0, completed: 0, pending: 0, rate: 0 };
    expect(data.completion).toEqual(zeroCompletion);
    expect(data.completionByFactory).toEqual([{ factoryId: 3, label: factoryRows[2].name, ...zeroCompletion }]);
    expect(data.completionByControl).toEqual([]);
    expect(data.results).toEqual({ total: 0, conforming: 0, nonconforming: 0, notApplicable: 0, conformity: 0 });
    expect(data.resultsByFactory).toEqual([{ factoryId: 3, label: factoryRows[2].name, ...data.results }]);
    expect(data.incidences.total).toBe(0);
    expect(data.incidences.nonconformities.total).toBe(0);
    expect([...data.incidences.byTreatment, ...data.incidences.byDecision, ...data.incidences.nonconformities.byStatus, ...data.incidences.nonconformities.bySeverity].every(item => item.total === 0)).toBe(true);
    expect(data.activityByTechnician).toEqual([]);
    expect(data.activityTrend).toEqual([{ label: "01/09", registrations: 0, incidences: 0, generatedNonconformities: 0, completedTasks: 0, plannedTasks: 0 }]);
    expect(data.factories).toEqual(factoryRows.map(({ id, name }) => ({ id, name })));
    expect(dbWrite).not.toHaveBeenCalled();
  });

  it("preserva cobertura retroativa fora do intervalo e inferência de Quebráveis com todos os registos ativos", async () => {
    fixtureFragile.push({ id: 999, factoryId: 1, periodicity: "D", status: "active", name: "Ponto histórico", location: "Produção" });
    fixtureTasks.push(
      { id: 66000, factoryId: 1, module: "monthly_checklist", area: "Plano do Dia", dueAt: analysisDate, status: "pending", plannedCoverage: ['["monthly",301,"Geral"]'] },
      { id: 66001, factoryId: 1, module: "fragile_items", area: "Plano do Dia", dueAt: analysisDate, status: "pending", plannedCoverage: ['["fragile",999]'] },
    );
    fixtureEntries.push(
      { id: 66002, factoryId: 1, module: "monthly_checklist", area: "Geral", result: "N/A", completedAt: dateAfter, payload: { plannedTaskId: 66000, plannedDate: analysisDate.toISOString(), checklistItemId: 301 } },
      { id: 66003, factoryId: 1, module: "fragile_items", area: "Produção", result: "C", completedAt: dateAfter, payload: { fragileItemId: 999, actualVerificationDate: "2026-09-02" } },
    );
    const caller = qualityRouter.createCaller(createContext());
    const monthly = await caller.operationalAnalytics({ ...filter, factoryId: 1, module: "monthly_checklist" });
    expect(monthly.results.total).toBe(0);
    expect(monthly.completion).toEqual({ total: 1, completed: 1, pending: 0, rate: 100 });
    expect(monthly.activityTrend[0]).toMatchObject({ registrations: 0, completedTasks: 1, plannedTasks: 1 });
    const fragile = await caller.operationalAnalytics({ ...filter, factoryId: 1, module: "fragile_items" });
    expect(fragile.results.total).toBe(0);
    expect(fragile.completion).toEqual({ total: 1, completed: 0, pending: 1, rate: 0 });
    expect(dbWrite).not.toHaveBeenCalled();
  });

  it("exige uma sessão PIN mesmo com utilizador autenticado e filtros válidos", async () => {
    vi.mocked(getDb).mockClear();
    const caller = qualityRouter.createCaller(createContext(null));
    await expect(caller.operationalAnalytics({ ...filter, factoryId: 1, module: "sensory" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(getDb).not.toHaveBeenCalled();
    expect(dbWrite).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5])("rejeita factoryId inválido %s antes de consultar a DB", async factoryId => {
    vi.mocked(getDb).mockClear();
    await expect(qualityRouter.createCaller(createContext()).operationalAnalytics({ ...filter, factoryId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(getDb).not.toHaveBeenCalled();
  });
});
