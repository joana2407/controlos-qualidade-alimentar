// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { ControlCatalog } from "../shared/control-catalog";
import { createControlEntryInput } from "./control-entry.input";

type Result = "C" | "NC" | "N/A";
type Entry = { id: number; module: string; factoryId: number; area: string; result: Result; notes: string | null; completedAt: Date; payload: Record<string, any> };
type FactoryProgress = { factoryId: number; total: number; completed: number; percentage: number; areas: { areaName: string; total: number; completed: number; minimumMet: boolean }[] };
const mocks = vi.hoisted(() => ({
  catalog: null as ControlCatalog | null,
  snapshots: new Map<number, ControlCatalog>(),
  progress: [] as FactoryProgress[],
  entries: [] as Entry[],
  nativeItems: [] as any[],
  listeners: new Set<() => void>(), version: 0,
  progressLoading: false, progressError: false, historyLoading: false, historyError: false,
  catalogQuery: vi.fn(), progressQuery: vi.fn(), historyQuery: vi.fn(),
  invalidateProgress: vi.fn(), invalidateHistory: vi.fn(), refetch: vi.fn(),
  addItem: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({ activeProfile: { id: 901, name: "Perfil de teste" }, canManage: true }),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>, TooltipContent: () => null,
}));
// Identical selection contract to weekly-checklist.ui.flow: native options use
// Radix textValue and preserve status/focus classes, never nest option markup.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  type State = { value: string; disabled?: boolean; onValueChange: (value: string) => void; options: React.ReactNode[] };
  const Context = React.createContext<State | null>(null);
  function SelectItem({ children, value, textValue, ...props }: React.OptionHTMLAttributes<HTMLOptionElement> & { value: string; textValue?: string }) {
    return <option {...props} value={value}>{textValue ?? children}</option>;
  }
  function optionsFrom(children: React.ReactNode): React.ReactNode[] {
    return React.Children.toArray(children).flatMap(child => {
      if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return [];
      return child.type === SelectItem ? [child] : optionsFrom(child.props.children);
    });
  }
  return {
    Select: ({ children, ...props }: Omit<State, "options"> & { children: React.ReactNode }) => <Context.Provider value={{ ...props, options: optionsFrom(children) }}>{children}</Context.Provider>,
    SelectTrigger: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => {
      const state = React.useContext(Context)!;
      return <select {...props} value={state.value} disabled={state.disabled} onChange={event => state.onValueChange(event.target.value)}><option value="">Selecione</option>{state.options}</select>;
    }, SelectItem, SelectValue: () => null, SelectContent: () => null,
    SelectGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>, SelectLabel: () => null,
  };
});
vi.mock("@/lib/trpc", async () => {
  const React = await import("react");
  function subscribe() {
    React.useSyncExternalStore(listener => { mocks.listeners.add(listener); return () => { mocks.listeners.delete(listener); }; }, () => mocks.version);
  }
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return { trpc: {
    useUtils: () => ({ quality: {
      monthlyChecklistProgress: { invalidate: mocks.invalidateProgress }, monthlyChecklistSavedResults: { invalidate: mocks.invalidateHistory },
      listChecklistItems: { invalidate: vi.fn() }, listChecklistAreas: { invalidate: vi.fn() },
    } }),
    controlConfiguration: { catalog: { useQuery: (input: { module: string; plannedTaskId?: number }) => {
      subscribe(); mocks.catalogQuery(input);
      return { data: mocks.snapshots.get(input.plannedTaskId ?? 0) ?? mocks.catalog, isLoading: false, isError: false, refetch: mocks.refetch };
    } } },
    quality: {
      monthlyChecklistProgress: { useQuery: (input: unknown) => { subscribe(); mocks.progressQuery(input); return { data: mocks.progress, isLoading: mocks.progressLoading, isError: mocks.progressError, refetch: mocks.refetch }; } },
      monthlyChecklistSavedResults: { useQuery: (input: unknown, options: unknown) => { subscribe(); mocks.historyQuery(input, options); return { data: { filteredEntries: mocks.entries }, isLoading: mocks.historyLoading, isError: mocks.historyError, refetch: mocks.refetch }; } },
      listChecklistItems: { useQuery: () => ({ data: mocks.nativeItems, isLoading: false, refetch: mocks.refetch }) },
      listChecklistAreas: { useQuery: () => ({ data: [{ id: 1, name: "Geral", itemCount: 1 }, { id: 2, name: "Zona mensal", itemCount: 2 }], isLoading: false, refetch: mocks.refetch }) },
      addChecklistItem: { useMutation: () => ({ mutate: mocks.addItem, isPending: false }) },
      updateChecklistItem: { useMutation: mutation }, removeChecklistItem: { useMutation: mutation },
      addChecklistArea: { useMutation: mutation }, updateChecklistArea: { useMutation: mutation }, removeChecklistArea: { useMutation: mutation },
      uploadVerificationEvidence: { useMutation: mutation },
    },
  } };
});
import { ControlFactoryContext, MonthlyChecklistV2 } from "../client/src/pages/ModuleControl";

const referenceDate = new Date("2026-11-03T12:00:00.000Z");
const longLabel = `Verificação mensal completa. ${"Texto canónico do requisito publicado. ".repeat(6)}`.trim();
function catalog(): ControlCatalog {
  return { module: "monthly_checklist", revision: 7,
    areas: [
      { id: "g", name: "Geral", factoryIds: [1, 2, 3], active: true },
      { id: "z", name: "Zona mensal", factoryIds: [1, 2], active: true },
      { id: "p", name: "Produção mensal", factoryIds: [1], active: true },
      { id: "f3", name: "locationF3", factoryIds: [3], active: true },
      { id: "off", name: "Área desativada", factoryIds: [1, 2, 3], active: false },
    ],
    points: [
      { id: "101", label: "Ponto mensal geral", section: "Geral", areaIds: ["g", "z"], factoryIds: [1, 2], active: true },
      { id: "102", label: longLabel, section: "Zona mensal", areaIds: ["z"], factoryIds: [1, 2], active: true },
      { id: "103", label: "Ponto mensal produção", section: "Produção mensal", areaIds: ["p"], factoryIds: [1], active: true },
      { id: "301", label: "Ponto mensal fábrica 3", section: "Geral", areaIds: ["g", "f3"], factoryIds: [3], active: true },
      { id: "999", label: "Ponto desativado", section: "Geral", areaIds: ["g"], factoryIds: [1, 2, 3], active: false },
    ],
  };
}
function entry(id: number, itemId: number, area: string, result: Result, factoryId = 1, payload: Record<string, any> = {}, completedAt = new Date("2026-11-08T12:00:00Z")): Entry {
  return { id, module: "monthly_checklist", factoryId, area, result, notes: result === "NC" ? "Nota mensal guardada" : null, completedAt, payload: { checklistItemId: itemId, plannedTaskId: 801, plannedDate: "2026-11-03T12:00:00.000Z", ...payload } };
}
function publish() { mocks.version++; mocks.listeners.forEach(listener => listener()); }
function recount() {
  mocks.progress = [1, 2, 3].map(factoryId => {
    const cat = mocks.snapshots.get(800 + factoryId) ?? mocks.catalog!;
    const expected = cat.points.filter(point => point.active && point.factoryIds.includes(factoryId)).flatMap(point =>
      cat.areas.filter(area => area.active && area.factoryIds.includes(factoryId) && point.areaIds.includes(area.id)).map(area => `${point.id}:${area.name}`));
    const completed = new Set(mocks.entries.filter(entry => entry.module === "monthly_checklist" && entry.factoryId === factoryId &&
      String(entry.payload.plannedDate ?? entry.payload.actualVerificationDate ?? entry.completedAt.toISOString()).startsWith("2026-11") &&
      entry.payload.recordLifecycle?.status !== "deleted" && !entry.payload.followUpTaskId && !entry.payload.sourceEntryId).map(entry => `${entry.payload.checklistItemId}:${entry.area}`));
    const names = Array.from(new Set(expected.map(slot => slot.slice(slot.indexOf(":") + 1))));
    const areas = names.map(areaName => {
      const slots = expected.filter(slot => slot.slice(slot.indexOf(":") + 1) === areaName);
      const done = slots.filter(slot => completed.has(slot)).length;
      return { areaName, total: slots.length, completed: done, minimumMet: done === slots.length && slots.length > 0 };
    });
    const done = expected.filter(slot => completed.has(slot)).length;
    return { factoryId, total: expected.length, completed: done, percentage: expected.length ? done / expected.length * 100 : 0, areas };
  });
}
function persist(input: any) {
  createControlEntryInput.parse(input);
  mocks.entries.push(entry(1000 + mocks.entries.length, input.payload.checklistItemId, input.area, input.result, input.factoryId,
    { ...input.payload, plannedTaskId: input.plannedTaskId, plannedDate: "2026-11-03T12:00:00.000Z" }));
}
function Harness({ factory = "1", mutateAsync, ...props }: { factory?: string; mutateAsync: ReturnType<typeof vi.fn>; [key: string]: any }) {
  const [factoryId, setFactoryId] = React.useState(factory);
  return <ControlFactoryContext.Provider value={{ factories: [1, 2, 3].map(id => ({ id, name: `Fábrica ${id} (teste)` })), factoryId, setFactoryId }}>
    <MonthlyChecklistV2 referenceDate={referenceDate} plannedTaskId={Number(factoryId) + 800} createEntry={{ isPending: false, mutateAsync }} {...props} />
  </ControlFactoryContext.Provider>;
}
function mount(factory = "1", mutateAsync = vi.fn(async (input: any) => { persist(input); }), props = {}) {
  return { mutateAsync, ...render(<Harness factory={factory} mutateAsync={mutateAsync} {...props} />) };
}
function areaSelect() { return screen.getByRole("combobox", { name: "Área / zona" }) as HTMLSelectElement; }
function setArea(value: string) { fireEvent.change(areaSelect(), { target: { value } }); }
function card(id: string) { return screen.getByRole("group", { name: mocks.catalog!.points.find(point => point.id === id)!.label }); }
function choose(id: string, result: Result, notes?: string) {
  fireEvent.click(within(card(id)).getByRole("button", { name: result }));
  if (notes !== undefined) fireEvent.change(within(card(id)).getByRole("textbox"), { target: { value: notes } });
}
function expectArea(name: string, state: "pending" | "completed", done: number, total: number, nc = 0) {
  const option = Array.from(areaSelect().options).find(option => option.value === name)!;
  expect(option.textContent).toBe(`${name} — ${state === "completed" ? "Concluída" : "Pendente"} · ${done}/${total} guardados${nc ? ` · ${nc} NC` : ""}`);
  expect(option.getAttribute("data-area-state")).toBe(state);
  expect(option.className).toContain(state === "completed" ? "focus:bg-emerald-100 focus:text-emerald-950" : "focus:bg-amber-100 focus:text-amber-950");
  expect(option.hasAttribute("textValue")).toBe(false);
  if (areaSelect().value === name) {
    expect(areaSelect().getAttribute("data-area-state")).toBe(state);
    expect(areaSelect().className).toContain(state === "completed" ? "focus-visible:ring-emerald-500/30" : "focus-visible:ring-amber-500/30");
  }
}
function expectFilling(id: number, done: number, total: number) {
  const group = within(screen.getByRole("group", { name: `Preenchimento da Fábrica ${id} (teste)` }));
  const percent = total ? Math.round(done / total * 100) : 0;
  expect(group.getByText(`${percent}%`)).toBeTruthy();
  expect(group.getByText(`${done} de ${total} verificações concluídas`)).toBeTruthy();
  const bar = group.getByRole("progressbar");
  expect(bar.querySelector('[data-slot="progress-indicator"]')?.getAttribute("style")).toContain(`translateX(-${100 - percent}%)`);
}
function save() { return screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement; }
beforeEach(() => {
  mocks.catalog = catalog(); mocks.snapshots.clear(); mocks.entries = []; mocks.nativeItems = [];
  mocks.version = 0; mocks.progressLoading = false; mocks.progressError = false; mocks.historyLoading = false; mocks.historyError = false;
  [mocks.catalogQuery, mocks.progressQuery, mocks.historyQuery, mocks.success, mocks.error, mocks.addItem].forEach(fn => fn.mockClear());
  mocks.invalidateProgress.mockReset().mockImplementation(async () => { recount(); publish(); });
  mocks.invalidateHistory.mockReset().mockImplementation(async () => { publish(); });
  mocks.refetch.mockReset().mockImplementation(async () => { recount(); publish(); return { error: null }; });
  recount();
});
afterEach(() => { cleanup(); mocks.listeners.clear(); });

describe("Controlo Mensal — layout semanal com dados do ciclo mensal", () => {
  it("unifica cartões de fábrica, linha Fábrica/Área/Conformidade e classes mobile/desktop, sem descrição Excel ou filtros NC", () => {
    mount("2");
    expect(screen.getByRole("heading", { level: 1, name: "Controlo Mensal" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Preenchimento por fábrica" })).toBeTruthy();
    expectFilling(1, 0, 4); expectFilling(2, 0, 3); expectFilling(3, 0, 2);
    const factory = screen.getByRole("combobox", { name: "Fábrica do Controlo Mensal" }) as HTMLSelectElement;
    expect(factory.value).toBe("2");
    const row = factory.closest('[data-slot="card-content"]')!;
    expect(row.className).toContain("grid gap-4");
    expect(row.className).toContain("md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_220px]");
    expect(row.className).toContain("md:items-end");
    expect(areaSelect().className).toContain("whitespace-normal");
    expect(areaSelect().className).toContain("min-h-14");
    expect(within(row as HTMLElement).getByText("Conformidade")).toBeTruthy();
    expect(screen.getByLabelText("Legenda do estado das áreas")).toBeTruthy();
    for (const text of [/modelo Excel/, /Filtros rápidos/, /Apenas NC/, /Mostrar todos os pontos/]) expect(screen.queryByText(text)).toBeNull();
    const source = readFileSync(`${process.cwd()}/client/src/pages/ModuleControl.tsx`, "utf8").split("export function MonthlyChecklistV2")[1].split("type AnalysisResult")[0];
    expect(source).toContain('SelectContent className="max-w-[calc(100vw-2rem)]"');
    expect(source).toContain('!line-clamp-none');
    expect(source).not.toContain('weeklyChecklistProgress');
    expect(source).not.toContain('weeklyChecklistItemsForFactory');
    expect(source).toContain('monthlyChecklistSavedResults.useQuery(historyInput');
    expect(source).not.toContain('quality.reports');
  });

  it("F2 usa áreas e pontos mensais do snapshot, nunca locationF3 nem dados semanais", () => {
    mount("2");
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", "Geral", "Zona mensal"]);
    expect(screen.queryByText("locationF3")).toBeNull();
    expect(screen.queryByRole("group", { name: "Ponto mensal fábrica 3" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Ponto desativado" })).toBeNull();
    expect(mocks.catalogQuery).toHaveBeenCalledWith({ module: "monthly_checklist", plannedTaskId: 802 });
    expect(mocks.historyQuery).toHaveBeenCalledWith({ factoryId: 2, cycleDate: "2026-11" }, { enabled: true });
    setArea("Zona mensal");
    expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(2);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Mensal" }), { target: { value: "3" } });
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", "Geral", "locationF3"]);
    expect(screen.queryByRole("group", { name: "Ponto mensal geral" })).toBeNull();
  });

  it("trocar o mês muda a chave da consulta mensal sem tarefa/data de conclusão nos argumentos", () => {
    const mutateAsync = vi.fn();
    const mounted = render(<Harness factory="2" mutateAsync={mutateAsync} />);
    expect(mocks.historyQuery).toHaveBeenLastCalledWith({ factoryId: 2, cycleDate: "2026-11" }, { enabled: true });
    mounted.rerender(<Harness factory="2" mutateAsync={mutateAsync} referenceDate={new Date("2026-12-03T12:00:00Z")} />);
    expect(mocks.historyQuery).toHaveBeenLastCalledWith({ factoryId: 2, cycleDate: "2026-12" }, { enabled: true });
    expect(mocks.progressQuery).toHaveBeenLastCalledWith({ date: new Date("2026-12-03T12:00:00Z") });
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("payload mínimo preserva revisão mais recente, resultado/nota apenas de consulta e slots do snapshot", () => {
    mocks.entries = [
      entry(10, 101, "Geral", "NC", 1, {}, new Date("2026-12-01T12:00:00Z")),
      entry(9, 101, "Geral", "C", 1, {}, new Date("2026-12-01T12:00:00Z")),
      entry(11, 999, "Geral", "NC"),
    ].map(entry => ({ ...entry, payload: { checklistItemId: entry.payload.checklistItemId, plannedDate: entry.payload.plannedDate } }));
    recount();
    const { mutateAsync } = mount();
    expect(within(card("101")).getByText("NC", { exact: true })).toBeTruthy();
    expect(within(card("101")).getByText(/Nota mensal guardada/)).toBeTruthy();
    expect(within(card("101")).queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("group", { name: "Ponto desativado" })).toBeNull();
    expectFilling(1, 1, 4);
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("ordena áreas pendentes primeiro sem ordenar internamente o catálogo; área completa pode conter NC", () => {
    mocks.entries = [entry(1, 101, "Geral", "NC"), entry(2, 103, "Produção mensal", "N/A")]; recount();
    mount();
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", "Zona mensal", "Geral", "Produção mensal"]);
    expect(areaSelect().value).toBe("Geral");
    expectArea("Geral", "completed", 1, 1, 1);
    expectArea("Zona mensal", "pending", 0, 2);
    expectArea("Produção mensal", "completed", 1, 1);
    expect(screen.getByText("Área/Zona concluída")).toBeTruthy();
    expect(within(card("101")).getByText("Ponto guardado")).toBeTruthy();
    expect(within(card("101")).queryByRole("button", { name: "C" })).toBeNull();
    expectFilling(1, 2, 4);
  });

  it("usa C/NC guardados e rascunhos na conformidade mas exclui N/A; rascunhos nunca aumentam cobertura", () => {
    mocks.entries = [entry(1, 101, "Zona mensal", "C")]; recount(); mount(); setArea("Zona mensal");
    choose("102", "NC", "Desvio mensal");
    const row = areaSelect().closest('[data-slot="card-content"]') as HTMLElement;
    expect(within(row).getByText("50%")).toBeTruthy();
    expectArea("Zona mensal", "pending", 1, 2, 1); expectFilling(1, 1, 4);
    choose("102", "N/A"); expect(within(row).getByText("100%")).toBeTruthy();
    expectArea("Zona mensal", "pending", 1, 2); expectFilling(1, 1, 4);
  });

  it("cada combinação ponto/área tem rascunho independente e preserva-o ao regressar", () => {
    mount(); choose("101", "NC", "Nota só Geral");
    setArea("Zona mensal");
    expect((within(card("101")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(within(card("101")).getByRole("button", { name: "NC" }).className).not.toContain("result-nc");
    choose("101", "C"); setArea("Geral");
    expect((within(card("101")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Nota só Geral");
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Mensal" }), { target: { value: "2" } });
    expect((within(card("101")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("valida NC e limite de 3000, guarda vários pontos sequencialmente e não reenvia sucesso após falha parcial", async () => {
    let rejectSecond = true;
    const mutateAsync = vi.fn(async (input: any) => {
      if (input.payload.checklistItemId === 102 && rejectSecond) { rejectSecond = false; throw new Error("Falha no segundo ponto mensal"); }
      persist(input);
    });
    mount("2", mutateAsync); setArea("Zona mensal"); choose("101", "C"); choose("102", "NC");
    expect(save().disabled).toBe(true);
    const textarea = within(card("102")).getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.required).toBe(true); expect(textarea.maxLength).toBe(3000);
    fireEvent.submit(save().closest("form")!);
    expect(mocks.error).toHaveBeenCalledWith("Inclua observações em todos os pontos NC.");
    expect(mutateAsync).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "x".repeat(3001) } });
    fireEvent.submit(save().closest("form")!);
    expect(mocks.error).toHaveBeenCalledWith("As observações não podem ultrapassar 3000 caracteres.");
    fireEvent.change(textarea, { target: { value: "  Nota NC parcial preservada  " } });
    fireEvent.click(save());
    await waitFor(() => expect(mocks.invalidateProgress).toHaveBeenCalledTimes(1));
    expect(mocks.invalidateHistory).toHaveBeenCalledWith({ factoryId: 2, cycleDate: "2026-11" });
    expect(screen.getByRole("alert").textContent).toContain("Os pontos já guardados não serão reenviados");
    expect(within(card("101")).getByText("Ponto guardado")).toBeTruthy();
    expectArea("Zona mensal", "pending", 1, 2, 1); expectFilling(2, 1, 3);
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => input.payload.checklistItemId)).toEqual([101, 102, 102]);
    const input = mutateAsync.mock.calls[2][0];
    expect(input).toMatchObject({ module: "monthly_checklist", factoryId: 2, plannedTaskId: 802, area: "Zona mensal", result: "NC", notes: "Nota NC parcial preservada", createNonconformity: false,
      payload: { checklistItemId: 102, catalogPointId: "102", checklistItemLabel: longLabel, evidencePhotos: [] } });
    expect(input.title.length).toBeLessThanOrEqual(180); expect(input.payload.checklistItemLabel.length).toBeGreaterThan(180);
    expectArea("Zona mensal", "completed", 2, 2, 1); expectFilling(2, 2, 3);
    expect(areaSelect().value).toBe("Zona mensal");
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", "Geral", "Zona mensal"]);
  });

  it("retoma ciclo canónico do mês sem reenviar registos legados e sem alterar datas originais", async () => {
    mocks.entries = [
      entry(1, 101, "Geral", "NC", 1, { plannedTaskId: 777 }, new Date("2026-12-02T12:00:00Z")),
      entry(2, 101, "Zona mensal", "C", 1, { plannedDate: "2026-10-03T12:00:00Z" }),
      entry(3, 102, "Zona mensal", "C", 2),
      entry(4, 102, "Zona mensal", "NC", 1, { followUpTaskId: 99 }),
      entry(5, 102, "Zona mensal", "NC", 1, { recordLifecycle: { status: "deleted" } }),
    ]; recount();
    const original = structuredClone(mocks.entries);
    const { mutateAsync } = mount();
    expect(within(card("101")).getByText("Nota mensal guardada", { exact: false })).toBeTruthy();
    expectArea("Geral", "completed", 1, 1, 1);
    setArea("Zona mensal");
    expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(2);
    choose("101", "C"); choose("102", "N/A"); fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(mocks.entries.slice(0, original.length)).toEqual(original);
    expectFilling(1, 3, 4);
  });

  it("publicação histórica é autoritativa mesmo após ponto/área desaparecerem do catálogo ativo", () => {
    const snapshot = catalog();
    snapshot.areas.push({ id: "hist", name: "Zona histórica mensal", factoryIds: [2], active: true });
    snapshot.points.push({ id: "401", label: "Requisito mensal histórico publicado", section: "Histórico", areaIds: ["hist"], factoryIds: [2], active: true });
    mocks.snapshots.set(802, snapshot); recount(); mount("2");
    setArea("Zona histórica mensal");
    expect(screen.getByRole("group", { name: "Requisito mensal histórico publicado" })).toBeTruthy();
    expectArea("Zona histórica mensal", "pending", 0, 1);
    expect(screen.queryByText("Área desativada")).toBeNull();
  });

  it("registrationAllowed=false preserva visibilidade/navegação mas não permite submit", () => {
    mocks.entries = [entry(1, 101, "Geral", "NC")]; recount();
    const { mutateAsync } = mount("1", undefined, { registrationAllowed: false, authorizationReason: "Consulta sem autorização" });
    expect(screen.getByText("Consulta sem autorização")).toBeTruthy();
    expect(within(card("101")).getByText("Ponto guardado")).toBeTruthy();
    expect(areaSelect().disabled).toBe(false); setArea("Zona mensal");
    expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(2);
    expect(within(card("101")).getByRole("button", { name: "C" }).closest("fieldset")?.disabled).toBe(true);
    expect(save().disabled).toBe(true); fireEvent.submit(save().closest("form")!);
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith("Consulta sem autorização");
  });

  it("bloqueia duplo submit e trocas de fábrica/área/data durante guarda e mantém sucessos locais sem refetch", async () => {
    let resolve!: () => void;
    const first = new Promise<void>(res => { resolve = res; });
    const mutateAsync = vi.fn(async (_input: any) => { await first; });
    // Keep queries stale to verify immediate local confirmed successes.
    mocks.invalidateProgress.mockImplementation(async () => {}); mocks.invalidateHistory.mockImplementation(async () => {});
    mount("2", mutateAsync); choose("101", "C");
    const form = save().closest("form")!;
    fireEvent.submit(form); fireEvent.submit(form);
    expect(mutateAsync).toHaveBeenCalledTimes(1); expect(areaSelect().disabled).toBe(true);
    setArea("Zona mensal");
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Mensal" }), { target: { value: "3" } });
    const headerFactory = screen.getAllByRole("combobox").find(select => !select.getAttribute("aria-label"))!;
    fireEvent.change(headerFactory, { target: { value: "3" } });
    expect(areaSelect().value).toBe("Geral");
    expect((screen.getByRole("combobox", { name: "Fábrica do Controlo Mensal" }) as HTMLSelectElement).value).toBe("2");
    await act(async () => { resolve(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expectFilling(2, 1, 3); expectArea("Geral", "completed", 1, 1);
  });

  it("erro de histórico/progresso impede guardar e permite atualização explícita", async () => {
    mocks.historyError = true; const { mutateAsync } = mount();
    expect(screen.getByText(/Não foi possível confirmar o progresso mensal/)).toBeTruthy();
    fireEvent.submit(save().closest("form")!); expect(mutateAsync).not.toHaveBeenCalled();
    mocks.historyError = false;
    fireEvent.click(screen.getByRole("button", { name: "Atualizar progresso" }));
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalledTimes(2));
    choose("101", "C"); expect(save().disabled).toBe(false);
  });

  it("preserva gestão de pontos com seleção Todas as Áreas/Zonas", () => {
    mount(); fireEvent.click(screen.getByRole("button", { name: "Novo ponto" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Todas as Áreas/Zonas" }));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Novo requisito mensal" } });
    fireEvent.click(dialog.getByRole("button", { name: "Adicionar ponto" }));
    expect(mocks.addItem).toHaveBeenCalledWith({ factoryIds: [1], areaNames: ["Geral", "Zona mensal"], label: "Novo requisito mensal" });
  });
});
