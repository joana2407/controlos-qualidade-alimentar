import { describe, expect, it, vi } from "vitest";
import {
  catalogPointsForFactory,
  catalogueForTask,
  type ConfigurableControlModule,
  type ControlCatalog,
} from "../shared/control-catalog";
import { defaultControlCatalog } from "./control-catalog.service";
import {
  buildPlannedCoverage,
  completedCoverageSlots,
  isHistoricalPlanTaskSatisfied,
} from "./routers/quality";

// Router imports must not connect to a database or invoke any external service.
vi.mock("./db", () => ({ getDb: vi.fn(() => { throw new Error("No database access in coverage helper tests"); }) }));
vi.mock("./storage", () => ({ storagePut: vi.fn(), storageGetSignedUrl: vi.fn() }));
vi.mock("./_core/llm", () => ({ invokeLLM: vi.fn() }));
vi.mock("./_core/notification", () => ({ notifyOwner: vi.fn() }));

const dueAt = new Date("2026-11-20T12:00:00.000Z");
const slot = (kind: string, ...parts: Array<string | number>) => JSON.stringify([kind, ...parts]);
type Task = Parameters<typeof buildPlannedCoverage>[0];
type Entry = Parameters<typeof isHistoricalPlanTaskSatisfied>[1][number];
function coverage(task: Task) {
  // Deliberately contradictory legacy rows: the snapshot must win.
  return buildPlannedCoverage(task, [],
    [{ name: "Área antiga", group: "bphf", active: "true", factoryId: 1 }],
    [{ id: 11, active: "true", area: "Mensal antigo" }],
    [{ checklistItemId: 11, factoryId: 1 }],
    [{ id: 1, code: "F1_FATIADO" }, { id: 2, code: "F2_GRANEL" }],
    [{ checklistItemId: 11, checklistAreaId: 12 }],
    [{ id: 12, name: "Mensal antigo", active: "true" }], []);
}
function customCatalog(module: ConfigurableControlModule): ControlCatalog {
  return {
    module, revision: 5,
    areas: [
      { id: "area-1", name: "Zona nova", factoryIds: [1], active: true },
      { id: "area-2", name: "Expedição nova", factoryIds: [1], active: true },
      { id: "area-foreign", name: "Zona F2", factoryIds: [2], active: true },
      { id: "area-off", name: "Área desativada", factoryIds: [1], active: false },
    ],
    points: [
      { id: module === "monthly_checklist" ? "903" : "custom-1", label: "Requisito novo", section: "SECÇÃO NOVA", areaIds: ["area-1", "area-2", "area-foreign", "area-off"], factoryIds: [1], active: true, limit: -22 },
      { id: module === "monthly_checklist" ? "904" : "custom-2", label: "Requisito complementar", section: "SECÇÃO NOVA", areaIds: ["area-2"], factoryIds: [1], active: true, limit: 4 },
      { id: module === "monthly_checklist" ? "905" : "foreign", label: "Requisito F2", section: "OUTRA FÁBRICA", areaIds: ["area-foreign"], factoryIds: [2], active: true },
      { id: module === "monthly_checklist" ? "906" : "disabled", label: "Requisito desativado", section: "DESATIVADA", areaIds: ["area-1"], factoryIds: [1], active: false },
    ],
  };
}
const cases: Array<{ module: ConfigurableControlModule; expected: string[]; foreign: string[] }> = [
  { module: "bphf", expected: [slot("bphf", "Zona nova", "Requisito novo"), slot("bphf", "Expedição nova", "Requisito novo"), slot("bphf", "Expedição nova", "Requisito complementar")], foreign: [slot("bphf", "Zona F2", "Requisito F2")] },
  { module: "weekly_checklist", expected: [slot("weekly", "custom-1", "Zona nova"), slot("weekly", "custom-1", "Expedição nova"), slot("weekly", "custom-2", "Expedição nova")], foreign: [slot("weekly", "foreign", "Zona F2")] },
  { module: "temperature_controls", expected: [slot("temperature", "custom-1"), slot("temperature", "custom-2")], foreign: [slot("temperature", "foreign")] },
  { module: "food_defense", expected: [slot("food_defense", "custom-1"), slot("food_defense", "custom-2")], foreign: [slot("food_defense", "foreign")] },
  { module: "suggestion_boxes", expected: [slot("suggestion", "Requisito novo"), slot("suggestion", "Requisito complementar")], foreign: [slot("suggestion", "Requisito F2")] },
  { module: "monthly_checklist", expected: [slot("monthly", 903, "Zona nova"), slot("monthly", 903, "Expedição nova"), slot("monthly", 904, "Expedição nova")], foreign: [slot("monthly", 905, "Zona F2")] },
];
function entryFor(module: ConfigurableControlModule, plannedSlot: string, plannedTaskId: number): Entry {
  const [kind, first, second] = JSON.parse(plannedSlot) as [string, string | number, string | undefined];
  const payload: Record<string, unknown> = { plannedTaskId, actualVerificationDate: "2026-11-20" };
  let area = "Zona nova";
  if (kind === "bphf") { area = String(first); payload.criterion = second; }
  if (kind === "weekly") { area = second!; payload.weeklyChecklistItemId = first; }
  if (kind === "monthly") { area = second!; payload.checklistItemId = first; }
  if (kind === "temperature") payload.equipment = [{ id: first, temperature: -22 }];
  if (kind === "food_defense") payload.foodDefenseCriterionId = first;
  if (kind === "suggestion") area = String(first);
  return { module, factoryId: 1, area, completedAt: dueAt, payload };
}

describe("catálogo — slots planeados a partir das definições publicadas", () => {
  it.each(cases)("$module: inclui definições personalizadas e aplica fábrica/área/estado, sem usar constantes antigas", ({ module, expected, foreign }) => {
    const catalog = customCatalog(module);
    const original = structuredClone(catalog);
    expect(coverage({ module, factoryId: 1, dueAt, catalogSnapshot: catalog })).toEqual(expected);
    expect(coverage({ module, factoryId: 2, dueAt, catalogSnapshot: catalog })).toEqual(foreign);
    expect(coverage({ module, factoryId: 3, dueAt, catalogSnapshot: catalog })).toEqual([]);
    expect(catalog).toEqual(original);
  });

  it("BPHF: seleção publicada escolhe só critérios do catálogo e não fabrica critérios removidos", () => {
    const task = { module: "bphf" as const, factoryId: 1, dueAt, catalogSnapshot: customCatalog("bphf") };
    expect(coverage({ ...task, bphfCriteria: ["Requisito complementar", "Critério antigo"] })).toEqual([slot("bphf", "Expedição nova", "Requisito complementar")]);
    expect(coverage({ ...task, bphfCriteria: [] })).toEqual([]);
  });

  it("temperaturas: a seleção é por id estável e respeita aplicabilidade e desativação", () => {
    const task = { module: "temperature_controls" as const, factoryId: 1, dueAt, catalogSnapshot: customCatalog("temperature_controls") };
    expect(coverage({ ...task, temperatureEquipmentIds: ["custom-2", "foreign", "disabled", "inexistente"] })).toEqual([slot("temperature", "custom-2")]);
    expect(coverage({ ...task, temperatureEquipmentIds: [] })).toEqual([]);
  });

  it("defaults reais mantêm os slots de semana, equipamentos, sugestões e Food Defense sem escrever na base de dados", () => {
    const weekly = defaultControlCatalog("weekly_checklist");
    expect([1, 2, 3].map(factoryId => coverage({ module: "weekly_checklist", factoryId, dueAt, catalogSnapshot: weekly }).length)).toEqual([66, 40, 50]);
    const temperatures = defaultControlCatalog("temperature_controls");
    expect([1, 2, 3].map(factoryId => coverage({ module: "temperature_controls", factoryId, dueAt, catalogSnapshot: temperatures }).length)).toEqual([2, 2, 0]);
    const suggestions = defaultControlCatalog("suggestion_boxes");
    expect([1, 2, 3].map(factoryId => coverage({ module: "suggestion_boxes", factoryId, dueAt, catalogSnapshot: suggestions }).length)).toEqual([3, 2, 2]);
    const foodDefense = defaultControlCatalog("food_defense");
    expect(coverage({ module: "food_defense", factoryId: 1, dueAt, catalogSnapshot: foodDefense })).toEqual(foodDefense.points.map(point => slot("food_defense", point.id)));
    const bphf = defaultControlCatalog("bphf");
    bphf.areas.push({ id: "new-area", name: "Zona inspecionada", active: true, factoryIds: [1] });
    bphf.points.forEach(point => { point.areaIds = ["new-area"]; });
    expect(coverage({ module: "bphf", factoryId: 1, dueAt, catalogSnapshot: bphf })).toEqual(bphf.points.map(point => slot("bphf", "Zona inspecionada", point.label)));
    // Monthly is native: an empty default is not permission to substitute old rows.
    expect(coverage({ module: "monthly_checklist", factoryId: 1, dueAt, catalogSnapshot: defaultControlCatalog("monthly_checklist") })).toEqual([]);
  });

  it("não usa um snapshot de outro módulo", () => {
    const task = { module: "weekly_checklist" as const, factoryId: 1, dueAt, catalogSnapshot: customCatalog("food_defense") };
    const fallback = coverage({ ...task, catalogSnapshot: null });
    expect(coverage(task)).toEqual(fallback);
    expect(fallback).toHaveLength(66);
  });
});

describe("catálogo — cobertura histórica preservada após desativação", () => {
  it.each(cases)("$module: alterações atuais não reduzem o snapshot nem completam o plano sem todos os slots", ({ module, expected }) => {
    const current = customCatalog(module);
    const snapshot = structuredClone(current);
    const task = { id: 812, module, factoryId: 1, dueAt, area: "Plano do Dia", catalogSnapshot: snapshot, plannedCoverage: coverage({ module, factoryId: 1, dueAt, catalogSnapshot: snapshot }) };
    expect(task.plannedCoverage).toEqual(expected);
    current.revision += 1;
    current.points.forEach(point => { point.active = false; point.label = "Designação alterada"; point.factoryIds = [2]; });
    current.areas.forEach(area => { area.active = false; area.name = "Área retirada"; });
    expect(catalogPointsForFactory(current, 1)).toEqual([]);
    const selected = catalogueForTask(task, current);
    expect(selected).toBe(snapshot);
    expect(coverage({ ...task, catalogSnapshot: selected })).toEqual(expected);
    const entries = expected.map(plannedSlot => entryFor(module, plannedSlot, task.id));
    expect(completedCoverageSlots(module, entries)).toEqual(new Set(expected));
    const satisfied = (rows: Entry[]) => isHistoricalPlanTaskSatisfied(task, rows, [], [], [], [], [], [], []);
    expect(satisfied([])).toBe(false);
    expect(satisfied(entries.slice(0, -1))).toBe(false);
    expect(satisfied([...entries.slice(0, -1), entries[0]])).toBe(false);
    expect(satisfied(entries.map(entry => ({ ...entry, factoryId: 2 })))).toBe(false);
    const otherTaskEntries = entries.map(entry => ({ ...entry, payload: { ...(entry.payload as Record<string, unknown>), plannedTaskId: 999 } }));
    // Daily monthly tasks intentionally share coverage within one monthly cycle.
    expect(satisfied(otherTaskEntries)).toBe(module === "monthly_checklist");
    if (module === "monthly_checklist") {
      expect(satisfied(entries.map(entry => ({ ...entry, payload: { ...(entry.payload as Record<string, unknown>), actualVerificationDate: "2026-10-20" } })))).toBe(false);
      expect(satisfied(entries.map(entry => ({ ...entry, payload: { ...(entry.payload as Record<string, unknown>), followUpTaskId: 999 } })))).toBe(false);
    }
    expect(satisfied(entries)).toBe(true);
    expect(satisfied([...entries, entries[0]])).toBe(true);
    expect(snapshot.points[0].active).toBe(true);
    expect(task.plannedCoverage).toEqual(expected);
  });

  it("quebráveis: um plano com snapshot preserva o elemento retirado, ao contrário do plano legado sem snapshot", () => {
    const task = { id: 913, module: "fragile_items" as const, factoryId: 1, dueAt, plannedCoverage: [slot("fragile", 51)], catalogSnapshot: { module: "fragile_items" as const, revision: 1, areas: [], points: [{ id: "51", label: "Vidro histórico", section: "Produção", areaIds: [], factoryIds: [1], active: true, periodicity: "D" as const }] } };
    const current = [{ id: 51, factoryId: 1, periodicity: "D" as const, status: "inactive" }];
    expect(isHistoricalPlanTaskSatisfied(task, [], [], [], [], [], [], [], current)).toBe(false);
    const entry = { module: "fragile_items", factoryId: 1, area: "Produção", completedAt: dueAt, payload: { plannedTaskId: task.id, fragileItemId: 51 } };
    expect(isHistoricalPlanTaskSatisfied(task, [entry], [], [], [], [], [], [], current)).toBe(true);
    expect(isHistoricalPlanTaskSatisfied({ ...task, catalogSnapshot: null }, [], [], [], [], [], [], [], current)).toBe(true);
  });
});
