// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { weeklyChecklistAreaCounts, weeklyChecklistItemsForFactory } from "../shared/weekly-checklist";
import { createControlEntryInput } from "./control-entry.input";
import { defaultControlCatalog } from "./control-catalog.service";
import { catalogPointsForFactory, type ControlCatalog } from "../shared/control-catalog";

type Result = "C" | "NC" | "N/A";
type Point = { itemId: string; area: string; result: Result | null; notes: string | null };
type Progress = { taskId: number | null; expectedSlots: string[]; completed: Point[]; expected: number; completedCount: number };
const mocks = vi.hoisted(() => ({
  progress: new Map<number, Progress>(),
  listeners: new Set<() => void>(),
  catalog: null as ControlCatalog | null,
  taskCatalogs: new Map<number, ControlCatalog>(),
  catalogQuery: vi.fn(),
  version: 0,
  progressLoading: false,
  progressError: null as Error | null,
  summaryOverride: {} as Partial<React.ContextType<typeof ModuleProgressContext>>,
  query: vi.fn(),
  invalidate: vi.fn(),
  refetch: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({ activeProfile: { id: 901, name: "Perfil de teste" }, canManage: true }),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
// Native selects keep these flow tests independent of Radix's portal/pointer
// implementation while exercising the component's real selection callbacks.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  type SelectState = { value: string; disabled?: boolean; onValueChange: (value: string) => void; options: React.ReactNode[] };
  const Context = React.createContext<SelectState | null>(null);
  function SelectItem({ children, value, textValue, ...props }: React.OptionHTMLAttributes<HTMLOptionElement> & {
    value: string; textValue?: string; "data-area-state"?: "completed" | "pending";
  }) {
    // Radix's textValue becomes plain option text, not an invalid DOM attribute
    // or nested markup inside the native select used by these flow tests.
    return <option {...props} value={value}>{textValue ?? children}</option>;
  }
  function optionsFrom(children: React.ReactNode): React.ReactNode[] {
    return React.Children.toArray(children).flatMap(child => {
      if (!React.isValidElement<{ children?: React.ReactNode; value?: string }>(child)) return [];
      if (child.type === SelectItem) return [child];
      return optionsFrom(child.props.children);
    });
  }
  return {
    Select: ({ children, ...props }: Omit<SelectState, "options"> & { children: React.ReactNode }) => (
      <Context.Provider value={{ ...props, options: optionsFrom(children) }}>{children}</Context.Provider>
    ),
    SelectTrigger: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => {
      const state = React.useContext(Context)!;
      return <select {...props} value={state.value} disabled={state.disabled} onChange={event => state.onValueChange(event.target.value)}>
        <option value="">Selecione</option>{state.options}
      </select>;
    },
    SelectItem,
    SelectValue: () => null,
    SelectContent: () => null,
    SelectGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectLabel: () => null,
  };
});
vi.mock("@/lib/trpc", async () => {
  const React = await import("react");
  return { trpc: {
    useUtils: () => ({ quality: { weeklyChecklistProgress: { invalidate: mocks.invalidate } } }),
    controlConfiguration: { catalog: { useQuery: (input: { module: string; plannedTaskId?: number }) => {
      mocks.catalogQuery(input);
      return { data: mocks.taskCatalogs.get(input.plannedTaskId ?? 0) ?? mocks.catalog, isLoading: false, isError: false, refetch: vi.fn() };
    } } },
    quality: { weeklyChecklistProgress: { useQuery: (input: { factoryId: number; plannedTaskId?: number }, options: { enabled: boolean }) => {
      React.useSyncExternalStore(listener => {
        mocks.listeners.add(listener);
        return () => { mocks.listeners.delete(listener); };
      }, () => mocks.version);
      mocks.query(input, options);
      return { data: options.enabled ? mocks.progress.get(input.factoryId) : undefined, isLoading: mocks.progressLoading, error: mocks.progressError, refetch: mocks.refetch };
    } } },
  } };
});
import { ControlFactoryContext, ModuleProgressContext, WeeklyChecklist } from "../client/src/pages/ModuleControl";

const slot = (itemId: string, area: string) => JSON.stringify(["weekly", itemId, area]);
// Mirror the title transport limit independently of the production helper.
// Canonical weekly labels remain complete in the payload, even above 180 chars.
const weeklyEntryTransport = z.object({
  title: z.string().max(180),
  payload: z.object({ weeklyChecklistLabel: z.string() }).passthrough(),
}).passthrough();
function publish() {
  mocks.version += 1;
  mocks.listeners.forEach(listener => listener());
}
function progressFor(factoryId: number, slots?: string[]): Progress {
  const expectedSlots = slots ?? weeklyChecklistItemsForFactory(factoryId).flatMap(item => item.areas.map(area => slot(item.id, area)));
  return { taskId: 700 + factoryId, expectedSlots, expected: expectedSlots.length, completed: [], completedCount: 0 };
}
function persist(input: { factoryId: number; area: string; result: Result; notes?: string; payload: { weeklyChecklistItemId: string } }) {
  const previous = mocks.progress.get(input.factoryId)!;
  mocks.progress.set(input.factoryId, { ...previous,
    completed: [...previous.completed, { itemId: input.payload.weeklyChecklistItemId, area: input.area, result: input.result, notes: input.notes ?? null }],
    completedCount: previous.completedCount + 1,
  });
}
function summaryFor(factoryId: number) {
  const progress = mocks.progress.get(factoryId)!;
  const weeklyAreaCounts = weeklyChecklistAreaCounts(factoryId,
    progress.taskId === null ? [] : progress.expectedSlots,
    progress.completed.filter(point => point.result !== null).map(point => slot(point.itemId, point.area)));
  return {
    factoryId, expected: progress.expected, completed: progress.completedCount,
    registeredToday: progress.completedCount, percentage: progress.expected ? Math.round(progress.completedCount / progress.expected * 100) : 0,
    ...(progress.taskId !== null ? { pendingTaskId: progress.taskId } : {}),
    weeklyAreaCounts,
  };
}
const operationalDate = new Date("2026-11-27T12:00:00.000Z");
function Harness({ factory = "1", plannedTaskId, mutateAsync }: { factory?: string; plannedTaskId?: number; mutateAsync: ReturnType<typeof vi.fn> }) {
  const [factoryId, setFactoryId] = React.useState(factory);
  React.useSyncExternalStore(listener => {
    mocks.listeners.add(listener);
    return () => { mocks.listeners.delete(listener); };
  }, () => mocks.version);
  return <ControlFactoryContext.Provider value={{
    factories: [1, 2, 3].map(id => ({ id, name: `Fábrica ${id} (teste)` })), factoryId, setFactoryId,
  }}>
    <ModuleProgressContext.Provider value={{
      items: {}, byFactory: { weekly_checklist: [1, 2, 3].filter(id => mocks.progress.has(id)).map(summaryFor) },
      isLoading: false, isError: false, operationalDate, ...mocks.summaryOverride,
    }}>
      <WeeklyChecklist plannedTaskId={plannedTaskId} createEntry={{ isPending: false, mutateAsync }} />
    </ModuleProgressContext.Provider>
  </ControlFactoryContext.Provider>;
}
function mount(factoryId = 1, mutateAsync = vi.fn(async input => { persist(input); }), plannedTaskId?: number) {
  return { mutateAsync, ...render(<Harness factory={String(factoryId)} plannedTaskId={plannedTaskId} mutateAsync={mutateAsync} />) };
}
function setArea(area: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Área / zona" }), { target: { value: area } });
}
function areaSelect() {
  return screen.getByRole("combobox", { name: "Área / zona" }) as HTMLSelectElement;
}
function expectAreaState(area: string, state: "completed" | "pending", completed: number, total: number, nc = 0) {
  const select = areaSelect();
  const option = Array.from(select.options).find(option => option.value === area)!;
  expect(option, `Opção da área ${area}`).toBeTruthy();
  expect(option.getAttribute("data-area-state")).toBe(state);
  expect(option.className).toContain(state === "completed" ? "emerald" : "amber");
  expect(option.textContent).toBe(`${area} — ${state === "completed" ? "Concluída" : "Pendente"} · ${completed}/${total} guardados${nc ? ` · ${nc} NC` : ""}`);
  expect(option.hasAttribute("textValue")).toBe(false);
  if (select.value === area) {
    expect(select.getAttribute("data-area-state")).toBe(state);
    expect(select.className).toContain(state === "completed" ? "emerald" : "amber");
    expect(select.className).not.toContain(state === "completed" ? "amber" : "emerald");
  }
}
function card(itemId: string) {
  const item = [...Array.from(mocks.taskCatalogs.values()), mocks.catalog!].flatMap(catalog => catalog.points).find(item => item.id === itemId)!;
  return screen.getByRole("group", { name: item.label });
}
function factoryFillingCard(factoryId: number) {
  return screen.getByRole("group", { name: `Preenchimento da Fábrica ${factoryId} (teste)` });
}
function expectFactoryFilling(factoryId: number, total: number, completed: number, pending: number) {
  const group = factoryFillingCard(factoryId);
  expect(completed + pending).toBe(total);
  const percentage = total ? Math.round(completed / total * 100) : 0;
  expect(within(group).getByText(`${percentage}%`)).toBeTruthy();
  expect(within(group).getByRole("progressbar")).toBeTruthy();
  expect(group.querySelector('[data-slot="progress-indicator"]')?.getAttribute("style")).toContain(`translateX(-${100 - percentage}%)`);
  if (total > 0) expect(within(group).getByText(`${completed} de ${total} verificações concluídas`)).toBeTruthy();
  else expect(within(group).getByText("Sem plano semanal nesta data")).toBeTruthy();
  expect(within(group).queryByText(/áreas no plano/)).toBeNull();
  expect(within(group).queryByTestId(`weekly-pending-areas-${factoryId}`)).toBeNull();
  expect(within(group).queryByTestId(`weekly-completed-areas-${factoryId}`)).toBeNull();
  expect(within(group).queryByRole("button")).toBeNull();
}
function expectNoFactoryFilling(factoryId: number, message: RegExp) {
  const group = factoryFillingCard(factoryId);
  expect(within(group).getByText(message)).toBeTruthy();
  expect(within(group).queryByTestId(`weekly-pending-areas-${factoryId}`)).toBeNull();
  expect(within(group).queryByTestId(`weekly-completed-areas-${factoryId}`)).toBeNull();
  expect(within(group).queryByText(/\d+ de \d+ verificações concluídas/)).toBeNull();
  expect(within(group).queryByText(/^\d+%$/)).toBeNull();
  expect(within(group).queryByText("Sem plano semanal nesta data")).toBeNull();
}
function visibleCards(factoryId = 1) {
  return weeklyChecklistItemsForFactory(factoryId).flatMap(item => {
    const point = screen.queryByRole("group", { name: item.label });
    return point ? [point] : [];
  });
}
function expectNoQuickFilters() {
  expect(screen.queryByRole("group", { name: "Filtros rápidos do Controlo Semanal" })).toBeNull();
  expect(screen.queryByText("Filtros rápidos")).toBeNull();
  expect(screen.queryByText("Inclui pontos guardados e seleções em curso na área escolhida.")).toBeNull();
  for (const name of ["Todos os pontos", "Apenas NC", "Mostrar todos os pontos"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(screen.queryByText(/A mostrar \d+ de \d+ pontos nesta área/)).toBeNull();
  expect(screen.queryAllByRole("status").some(status => /A mostrar|NC na fábrica selecionada/.test(status.textContent ?? ""))).toBe(false);
  expect(screen.queryByText(/O filtro é apenas visual|valide também os pontos ocultos/)).toBeNull();
  expect(screen.queryByText("Não existem pontos NC nesta área.")).toBeNull();
  expect(screen.queryByText("Consulte outra área ou volte à lista completa para continuar o preenchimento.")).toBeNull();
}
function choose(itemId: string, result: Result, notes?: string) {
  fireEvent.click(within(card(itemId)).getByRole("button", { name: result }));
  if (notes !== undefined) fireEvent.change(within(card(itemId)).getByRole("textbox"), { target: { value: notes } });
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
beforeEach(() => {
  mocks.progress.clear();
  mocks.catalog = defaultControlCatalog("weekly_checklist");
  mocks.taskCatalogs.clear();
  mocks.catalogQuery.mockClear();
  [1, 2, 3].forEach(id => mocks.progress.set(id, progressFor(id)));
  mocks.version = 0;
  mocks.progressLoading = false;
  mocks.progressError = null;
  mocks.summaryOverride = {};
  mocks.query.mockClear();
  mocks.success.mockClear();
  mocks.error.mockClear();
  mocks.invalidate.mockReset().mockImplementation(async () => { publish(); });
  mocks.refetch.mockReset().mockImplementation(async () => { publish(); return { error: null }; });
});
afterEach(() => { cleanup(); mocks.listeners.clear(); });

describe("Controlo Semanal — fluxo UI por ponto/área", () => {
  it("omite a descrição Excel do cabeçalho mantendo título, data e fábrica", () => {
    mount();
    expect(screen.getByRole("heading", { level: 1, name: "Controlo Semanal" })).toBeTruthy();
    expect(screen.queryByText("Checklist semanal específica para a fábrica e área selecionadas, baseada no modelo Excel R-P8.3(08).")).toBeNull();
    const date = screen.getByLabelText("Data do controlo") as HTMLInputElement;
    expect(date.type).toBe("date");
    expect(date.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(screen.getByText("Fábrica / linha")).toBeTruthy();
    const factory = screen.getAllByRole("combobox").find(select => !select.getAttribute("aria-label")) as HTMLSelectElement;
    expect(factory.value).toBe("1");
    expect(Array.from(factory.options).slice(1).map(option => option.textContent)).toEqual([
      "Fábrica 1 (teste)", "Fábrica 2 (teste)", "Fábrica 3 (teste)",
    ]);
  });

  it.each([1, 2, 3])("F%s: não apresenta células pretas/não aplicáveis e mantém todos os pontos válidos", factoryId => {
    mount(factoryId);
    const items = weeklyChecklistItemsForFactory(factoryId);
    const areas = Array.from(new Set(items.flatMap(item => item.areas)));
    for (const area of areas) {
      setArea(area);
      for (const item of items) {
        const group = screen.queryByRole("group", { name: item.label });
        expect(Boolean(group), `${item.id} / ${area}`).toBe(item.areas.includes(area));
      }
      expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(items.filter(item => item.areas.includes(area)).length);
    }
    expect(screen.queryByRole("button", { name: "Concluir Controlo Semanal" })).toBeNull();
    expect(screen.getByText(/Guardar esta área não conclui toda a fábrica/)).toBeTruthy();
  });

  it("consulta a tarefa explícita apenas com fábrica definida e respeita a fotografia expectedSlots", () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, [slot("F1-01", area)]));
    mount(1, undefined, 701);
    expect(mocks.query).toHaveBeenCalledWith({ factoryId: 1, plannedTaskId: 701 }, { enabled: true });
    expect(card("F1-01")).toBeTruthy();
    expect(screen.queryByRole("group", { name: weeklyChecklistItemsForFactory(1)[1].label })).toBeNull();
    expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(1);
    cleanup();
    render(<ControlFactoryContext.Provider value={{ factories: [], factoryId: "", setFactoryId: vi.fn() }}><WeeklyChecklist createEntry={{ isPending: false, mutateAsync: vi.fn() }} /></ControlFactoryContext.Provider>);
    expect(mocks.query).toHaveBeenLastCalledWith({ factoryId: 0, plannedTaskId: undefined }, { enabled: false });
  });

  it("inclui um ponto e área personalizados apenas na fábrica aplicável, contando o slot e guardando o texto canónico completo", async () => {
    const customArea = { id: "weekly-f1-zona-nova", name: "Zona de embalamento nova", factoryIds: [1], active: true };
    const customPoint = {
      id: "weekly-custom-f1", label: `Verificação personalizada de integridade e higiene da nova zona. ${"Confirmar todos os requisitos documentados. ".repeat(5)}`.trim(),
      section: "HIGIENE PERSONALIZADA", areaIds: [customArea.id], factoryIds: [1], active: true,
    };
    const catalog = { ...defaultControlCatalog("weekly_checklist"), revision: 4 };
    catalog.areas.push(customArea);
    catalog.points.push(customPoint);
    mocks.catalog = catalog;
    const customSlot = slot(customPoint.id, customArea.name);
    const factory1Slots = catalogPointsForFactory(catalog, 1).flatMap(point => point.areas.map(area => slot(point.id, area)));
    expect(factory1Slots).toContain(customSlot);
    expect(factory1Slots.length).toBe(progressFor(1).expected + 1);
    mocks.progress.set(1, progressFor(1, factory1Slots));
    const { mutateAsync } = mount();
    expect(mocks.catalogQuery).toHaveBeenCalledWith({ module: "weekly_checklist", plannedTaskId: 701 });
    expectFactoryFilling(1, factory1Slots.length, 0, factory1Slots.length);
    expect(Array.from(areaSelect().options).map(option => option.value)).toContain(customArea.name);
    setArea(customArea.name);
    expect(screen.getAllByRole("button", { name: "C" })).toHaveLength(1);
    expect(within(card(customPoint.id)).getByText(customPoint.label)).toBeTruthy();
    expectAreaState(customArea.name, "pending", 0, 1);
    choose(customPoint.id, "NC", "  Desvio no ponto personalizado  ");
    expectFactoryFilling(1, factory1Slots.length, 0, factory1Slots.length);
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    const input = mutateAsync.mock.calls[0][0];
    weeklyEntryTransport.parse(input);
    expect(createControlEntryInput.parse(input)).toMatchObject(input);
    expect(input).toMatchObject({
      module: "weekly_checklist", factoryId: 1, plannedTaskId: 701,
      area: customArea.name, title: `Controlo Semanal · ${customPoint.id} — ${customPoint.section}`,
      result: "NC", notes: "Desvio no ponto personalizado", createNonconformity: true,
      payload: { weeklyChecklistItemId: customPoint.id, weeklyChecklistLabel: customPoint.label,
        weeklyChecklistSection: customPoint.section, weeklyFactoryId: 1 },
    });
    expect(input.title.length).toBeLessThanOrEqual(180);
    expect(input.payload.weeklyChecklistLabel.length).toBeGreaterThan(180);
    expectFactoryFilling(1, factory1Slots.length, 1, factory1Slots.length - 1);
    expectAreaState(customArea.name, "completed", 1, 1, 1);
    expect(within(card(customPoint.id)).queryByRole("textbox")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    expect(Array.from(areaSelect().options).map(option => option.value)).not.toContain(customArea.name);
    expect(screen.queryByRole("group", { name: customPoint.label })).toBeNull();
    expect(mocks.progress.get(2)!.expectedSlots).not.toContain(customSlot);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it("mostra e guarda a definição histórica da tarefa quando o ponto e a área já estão desativados no catálogo atual", async () => {
    const snapshot = { ...defaultControlCatalog("weekly_checklist"), revision: 8 };
    const historicalArea = { id: "weekly-historical-area", name: "Zona histórica", factoryIds: [1], active: true };
    const historicalPoint = { id: "weekly-historical-point", label: "Verificação histórica publicada", section: "SECÇÃO HISTÓRICA",
      areaIds: [historicalArea.id], factoryIds: [1], active: true };
    snapshot.areas.push(historicalArea);
    snapshot.points.push(historicalPoint);
    const current = structuredClone(snapshot);
    current.revision = 9;
    Object.assign(current.areas.find(area => area.id === historicalArea.id)!, { active: false, name: "Zona retirada" });
    Object.assign(current.points.find(point => point.id === historicalPoint.id)!, { active: false, label: "Definição atual retirada", section: "ALTERADA" });
    mocks.catalog = current;
    mocks.taskCatalogs.set(701, snapshot);
    expect(catalogPointsForFactory(current, 1).some(point => point.id === historicalPoint.id)).toBe(false);
    const defaultArea = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, [slot("F1-01", defaultArea), slot(historicalPoint.id, historicalArea.name)]));
    const { mutateAsync } = mount(1, undefined, 701);
    expect(mocks.catalogQuery).toHaveBeenCalledWith({ module: "weekly_checklist", plannedTaskId: 701 });
    expectFactoryFilling(1, 2, 0, 2);
    setArea(historicalArea.name);
    expect(card(historicalPoint.id)).toBeTruthy();
    expect(screen.queryByText("Definição atual retirada")).toBeNull();
    choose(historicalPoint.id, "NC");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
    choose(historicalPoint.id, "NC", "Nota sobre o requisito histórico");
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expectAreaState(historicalArea.name, "completed", 1, 1, 1));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({
      plannedTaskId: 701, factoryId: 1, area: historicalArea.name,
      result: "NC", notes: "Nota sobre o requisito histórico", createNonconformity: true,
      payload: { weeklyChecklistItemId: historicalPoint.id, weeklyChecklistLabel: historicalPoint.label,
        weeklyChecklistSection: historicalPoint.section, weeklyFactoryId: 1 },
    });
    expectFactoryFilling(1, 2, 1, 1);
    expect(within(card(historicalPoint.id)).getByText("Ponto guardado")).toBeTruthy();
    expect(within(card(historicalPoint.id)).queryByRole("button", { name: "NC" })).toBeNull();
    expect(mocks.catalog!.points.find(point => point.id === historicalPoint.id)!.active).toBe(false);
  });

  it("exige C/NC/N/A individual e nota NC, guarda só novos pontos e mostra os guardados read-only", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    const progress = progressFor(1, ["F1-01", "F1-02", "F1-05", "F1-06"].map(id => slot(id, area)));
    progress.completed = [{ itemId: "F1-01", area, result: "NC", notes: "Observação guardada no teste" }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    const registered = within(card("F1-01"));
    expect(registered.getByText("NC")).toBeTruthy();
    expect(registered.getByText(/Observação guardada no teste/)).toBeTruthy();
    expect(registered.queryByRole("button", { name: "C" })).toBeNull();
    expect(registered.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/Cobertura total da fábrica: 1 de 4/)).toBeTruthy();
    const save = screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    choose("F1-02", "C");
    choose("F1-05", "NC");
    choose("F1-06", "N/A");
    const observations = within(card("F1-05")).getByRole("textbox") as HTMLTextAreaElement;
    expect(observations.required).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.closest("form")!);
    expect(mocks.error).toHaveBeenCalledWith("Inclua observações em todos os pontos NC.");
    expect(mutateAsync).not.toHaveBeenCalled();
    fireEvent.change(observations, { target: { value: "  Desvio de teste  " } });
    expect(save.disabled).toBe(false);
    // The saved NC also contributes; N/A does not enter conformity.
    expect(screen.getByText("33%")).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => [input.payload.weeklyChecklistItemId, input.result])).toEqual([
      ["F1-02", "C"], ["F1-05", "NC"], ["F1-06", "N/A"],
    ]);
    expect(mutateAsync.mock.calls[1][0]).toMatchObject({ plannedTaskId: 701, factoryId: 1, area, notes: "Desvio de teste", createNonconformity: true });
    expect(mocks.invalidate).toHaveBeenCalledWith({ factoryId: 1, plannedTaskId: undefined });
    expect(screen.getByText(/Cobertura total da fábrica: 4 de 4/)).toBeTruthy();
    expect(screen.getByText(/Cobertura da área: 4 de 4/)).toBeTruthy();
    expect(mocks.success).toHaveBeenCalledWith(expect.stringMatching(/^Área guardada/));
  });

  it.each([
    [1, "C"], [2, "N/A"], [3, "C"],
  ] as const)("F%s: guarda os pontos reais 13/15 com título <=180 e texto canónico completo", async (factoryId, firstResult) => {
    const items = weeklyChecklistItemsForFactory(factoryId);
    const item13 = items.find(item => item.id === `F${factoryId}-13`)!;
    const item15 = items.find(item => item.id === `F${factoryId}-15`)!;
    const area13 = item13.areas[0];
    const area15 = item15.areas.includes(area13) ? area13 : item15.areas[0];
    expect(item13.label.length).toBe(196);
    expect(item15.label.length).toBe(186);
    expect(item15.areas).toContain(area15);
    const points = [
      { item: item13, area: area13, result: firstResult, notes: `Nota do ponto 13 da fábrica ${factoryId}` },
      { item: item15, area: area15, result: "NC" as const, notes: `Desvio NC do ponto 15 da fábrica ${factoryId}` },
    ];
    const areas = Array.from(new Set(points.map(point => point.area)));
    mocks.progress.set(factoryId, progressFor(factoryId, points.map(point => slot(point.item.id, point.area))));
    const mutateAsync = vi.fn(async input => {
      weeklyEntryTransport.parse(input); // throws a real ZodError if title exceeds 180
      expect(createControlEntryInput.parse(input)).toMatchObject(input);
      persist(input);
    });
    mount(factoryId, mutateAsync);
    expectFactoryFilling(factoryId, 2, 0, 2);

    for (const area of areas) {
      setArea(area);
      const areaPoints = points.filter(point => point.area === area);
      for (const point of areaPoints) {
        expect(within(card(point.item.id)).getByText(point.item.label)).toBeTruthy();
        choose(point.item.id, point.result, `  ${point.notes}  `);
      }
      fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
      expect(screen.getByText(new RegExp(`Cobertura da área: ${areaPoints.length} de ${areaPoints.length}`))).toBeTruthy();
      expectAreaState(area, "completed", areaPoints.length, areaPoints.length, areaPoints.filter(point => point.result === "NC").length);
      for (const point of areaPoints) {
        const saved = within(card(point.item.id));
        expect(saved.getByText(point.item.label)).toBeTruthy();
        expect(saved.getByText(`Observações: ${point.notes}`)).toBeTruthy();
        expect(saved.getByText("Ponto guardado")).toBeTruthy();
        expect(saved.queryByRole("textbox")).toBeNull();
      }
    }

    expect(mutateAsync).toHaveBeenCalledTimes(2);
    for (const point of points) {
      const input = mutateAsync.mock.calls.find(([input]) => input.payload.weeklyChecklistItemId === point.item.id)![0];
      expect(input.title.length).toBeLessThanOrEqual(180);
      expect(input).toMatchObject({
        module: "weekly_checklist", plannedTaskId: 700 + factoryId, factoryId,
        title: `Controlo Semanal · ${point.item.id} — ${point.item.section}`,
        area: point.area, result: point.result, notes: point.notes,
        createNonconformity: point.result === "NC",
        payload: {
          weeklyChecklistItemId: point.item.id, weeklyChecklistSection: point.item.section,
          weeklyFactoryId: factoryId, weeklyChecklistLabel: point.item.label,
        },
      });
    }
    expect(mocks.progress.get(factoryId)!.completed).toEqual(points.map(point => ({
      itemId: point.item.id, area: point.area, result: point.result, notes: point.notes,
    })));
    expect(mocks.progress.get(factoryId)!.completedCount).toBe(2);
    expect(screen.getByText(/Cobertura total da fábrica: 2 de 2/)).toBeTruthy();
    expectFactoryFilling(factoryId, 2, 2, 0);
    expect(mocks.success).toHaveBeenCalledTimes(areas.length);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("retoma o ponto longo 15 após falha parcial sem reenviar o ponto longo 13 guardado", async () => {
    const factoryId = 2;
    const items = weeklyChecklistItemsForFactory(factoryId);
    const item13 = items.find(item => item.id === "F2-13")!;
    const item15 = items.find(item => item.id === "F2-15")!;
    const area = item13.areas[0];
    expect(item13.label.length).toBeGreaterThan(180);
    expect(item15.label.length).toBeGreaterThan(180);
    expect(item15.areas).toContain(area);
    mocks.progress.set(factoryId, progressFor(factoryId, [slot(item13.id, area), slot(item15.id, area)]));
    let failNextPoint15 = true;
    const mutateAsync = vi.fn(async input => {
      weeklyEntryTransport.parse(input);
      expect(createControlEntryInput.parse(input)).toMatchObject(input);
      if (input.payload.weeklyChecklistItemId === item15.id && failNextPoint15) {
        failNextPoint15 = false;
        throw new Error("Falha simulada no ponto longo 15");
      }
      persist(input);
    });
    mount(factoryId, mutateAsync);
    setArea(area);
    choose(item13.id, "C");
    choose(item15.id, "NC", "  Nota NC longa preservada na retoma  ");
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
    expect(mocks.error).toHaveBeenCalledWith("Falha simulada no ponto longo 15");
    expect(screen.getByRole("alert").textContent).toContain("Os pontos já guardados não serão reenviados");
    expect(screen.getByText(/Cobertura total da fábrica: 1 de 2/)).toBeTruthy();
    expect(within(card(item13.id)).getByText(item13.label)).toBeTruthy();
    expect(within(card(item13.id)).getByText("Ponto guardado")).toBeTruthy();
    expect(within(card(item13.id)).queryByRole("button", { name: "C" })).toBeNull();
    expect(within(card(item15.id)).getByText(item15.label)).toBeTruthy();
    expect((within(card(item15.id)).getByRole("textbox") as HTMLTextAreaElement).value).toBe("  Nota NC longa preservada na retoma  ");
    expectAreaState(area, "pending", 1, 2, 1);
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => input.payload.weeklyChecklistItemId)).toEqual([item13.id, item15.id, item15.id]);
    for (const [input] of mutateAsync.mock.calls) {
      const item = input.payload.weeklyChecklistItemId === item13.id ? item13 : item15;
      expect(input.title).toBe(`Controlo Semanal · ${item.id} — ${item.section}`);
      expect(input.title.length).toBeLessThanOrEqual(180);
      expect(input.payload.weeklyChecklistLabel).toBe(item.label);
    }
    expect(mutateAsync.mock.calls[2][0]).toMatchObject({ result: "NC", notes: "Nota NC longa preservada na retoma", createNonconformity: true });
    expect(mocks.progress.get(factoryId)!.completed.map(point => point.itemId)).toEqual([item13.id, item15.id]);
    expect(mocks.progress.get(factoryId)!.completedCount).toBe(2);
    expect(within(card(item15.id)).getByText("Observações: Nota NC longa preservada na retoma")).toBeTruthy();
    expect(screen.getByText(/Cobertura total da fábrica: 2 de 2/)).toBeTruthy();
    expectAreaState(area, "completed", 2, 2, 1);
    expectFactoryFilling(factoryId, 2, 2, 0);
  });

  it("trocar área não reutiliza resultado ou nota do mesmo item; voltar preserva o rascunho da área", () => {
    const [first, second] = weeklyChecklistItemsForFactory(1)[0].areas;
    mocks.progress.set(1, progressFor(1, [slot("F1-01", first), slot("F1-01", second)]));
    mount();
    choose("F1-01", "NC", "Nota apenas da primeira área");
    setArea(second);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(within(card("F1-01")).getByRole("button", { name: "NC" }).className).not.toContain("result-nc");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
    setArea(first);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Nota apenas da primeira área");
    expect(within(card("F1-01")).getByRole("button", { name: "NC" }).className).toContain("result-nc");
  });

  it("limpa rascunhos quando fábrica ou taskId muda", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, [slot("F1-01", area)]));
    mount();
    choose("F1-01", "NC", "Não transportar esta nota");
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    expect(screen.getAllByRole("textbox").every(input => (input as HTMLTextAreaElement).value === "")).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "1" } });
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    choose("F1-01", "NC", "Nota da tarefa anterior");
    await act(async () => {
      mocks.progress.set(1, { ...mocks.progress.get(1)!, taskId: 1701 });
      publish();
    });
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("guarda sequencialmente, bloqueia duplo submit/troca de scope e retoma falha parcial sem reenviar sucessos", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    const secondArea = weeklyChecklistItemsForFactory(1)[0].areas[1];
    mocks.progress.set(1, progressFor(1, [slot("F1-01", area), slot("F1-02", area), slot("F1-05", area), slot("F1-01", secondArea)]));
    const first = deferred();
    const second = deferred();
    const mutateAsync = vi.fn().mockImplementationOnce(async input => { await first.promise; persist(input); })
      .mockImplementationOnce(async () => { await second.promise; })
      .mockImplementation(async input => { persist(input); });
    mount(1, mutateAsync);
    expectAreaState(area, "pending", 0, 3);
    choose("F1-01", "C"); choose("F1-02", "NC", "Nota NC parcial"); choose("F1-05", "N/A");
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", area, secondArea]);
    const save = screen.getByRole("button", { name: "Guardar área" });
    const form = save.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("combobox", { name: "Área / zona" }) as HTMLSelectElement).disabled).toBe(true);
    setArea(secondArea);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    const headerFactory = screen.getAllByRole("combobox").find(select => !select.getAttribute("aria-label"))!;
    fireEvent.change(headerFactory, { target: { value: "3" } });
    expect((screen.getByRole("combobox", { name: "Área / zona" }) as HTMLSelectElement).value).toBe(area);
    expect((screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }) as HTMLSelectElement).value).toBe("1");
    await act(async () => { first.resolve(); });
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(within(card("F1-01")).getByText("Ponto guardado")).toBeTruthy();
    expectAreaState(area, "pending", 1, 3, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", area, secondArea]);
    await act(async () => { second.reject(new Error("Falha simulada no segundo ponto")); });
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert").textContent).toContain("Os pontos já guardados não serão reenviados");
    expectAreaState(area, "pending", 1, 3, 1);
    expectAreaState(secondArea, "pending", 0, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", area, secondArea]);
    expect(areaSelect().value).toBe(area);
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Cobertura total da fábrica: 1 de 4/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => input.payload.weeklyChecklistItemId)).toEqual(["F1-01", "F1-02", "F1-02", "F1-05"]);
    expect(mutateAsync.mock.calls[2][0]).toMatchObject({ result: "NC", notes: "Nota NC parcial" });
    expect(screen.getByText(/Cobertura total da fábrica: 3 de 4/)).toBeTruthy();
    expect(screen.getByText(/Cobertura da área: 3 de 3/)).toBeTruthy();
    expectAreaState(area, "completed", 3, 3, 1);
    expectAreaState(secondArea, "pending", 0, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", secondArea, area]);
    expect(areaSelect().value).toBe(area);
  });

  it("não permite retomar se atualizar o progresso falhar, preservando sucessos locais", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, [slot("F1-01", area), slot("F1-02", area)]));
    mocks.invalidate.mockRejectedValue(new Error("Rede indisponível"));
    const mutateAsync = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Falha parcial"));
    mount(1, mutateAsync);
    choose("F1-01", "C"); choose("F1-02", "C");
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Atualizar progresso" })).toBeTruthy());
    expect(within(card("F1-01")).getByText("Ponto guardado")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Atualizar progresso" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(false));
    expect(mutateAsync).toHaveBeenCalledTimes(2);
  });
});

describe("Controlo Semanal — todos os pontos sem filtros rápidos", () => {
  it("não apresenta bloco, explicações, botões ou status de filtros e mantém C/NC/N/A guardados, rascunhos e pontos por preencher", () => {
    const [area, otherArea] = weeklyChecklistItemsForFactory(1)[0].areas;
    const ids = ["F1-01", "F1-02", "F1-05", "F1-06", "F1-08", "F1-11", "F1-13"];
    const progress = progressFor(1, [...ids.map(id => slot(id, area)), slot("F1-01", otherArea)]);
    progress.completed = [
      { itemId: "F1-01", area, result: "NC", notes: "NC guardado de teste" },
      { itemId: "F1-02", area, result: "C", notes: "C guardado de teste" },
      { itemId: "F1-05", area, result: "N/A", notes: null },
      { itemId: "F1-01", area: otherArea, result: "NC", notes: "NC noutra área de teste" },
    ];
    progress.completedCount = progress.completed.length;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    choose("F1-06", "NC", "NC em rascunho de teste");
    choose("F1-08", "C");
    choose("F1-11", "N/A");
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(ids.length);
    for (const [id, result] of [["F1-01", "NC"], ["F1-02", "C"], ["F1-05", "N/A"]] as const) {
      const saved = within(card(id));
      expect(saved.getByText(result)).toBeTruthy();
      expect(saved.getByText("Ponto guardado")).toBeTruthy();
      expect(saved.queryByRole("button", { name: "C" })).toBeNull();
      expect(saved.queryByRole("textbox")).toBeNull();
    }
    expect(within(card("F1-01")).getByText(/NC guardado de teste/)).toBeTruthy();
    expect(within(card("F1-02")).getByText(/C guardado de teste/)).toBeTruthy();
    expect((within(card("F1-06")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("NC em rascunho de teste");
    for (const [id, result, style] of [["F1-06", "NC", "nc"], ["F1-08", "C", "c"], ["F1-11", "N/A", "na"]] as const) {
      expect(within(card(id)).getByRole("button", { name: result }).className).toContain(`result-${style}`);
    }
    for (const result of ["C", "NC", "N/A"]) {
      expect(within(card("F1-13")).getByRole("button", { name: result }).className).not.toContain("result-");
    }
    expect((within(card("F1-13")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expectAreaState(area, "pending", 3, 7, 2);
    expectAreaState(otherArea, "completed", 1, 1, 1);
    expect(screen.queryByText(/NC noutra área de teste/)).toBeNull();
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("mantém resultados e notas de todos os pontos, com conformidade e cobertura calculadas sobre a área completa", () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    const progress = progressFor(1, ["F1-01", "F1-02", "F1-05", "F1-06"].map(id => slot(id, area)));
    progress.completed = [{ itemId: "F1-01", area, result: "NC", notes: "NC guardado de teste" }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    choose("F1-02", "C", "Nota C preservada");
    choose("F1-05", "NC", "Nota NC preservada");
    choose("F1-06", "N/A", "Nota N/A preservada");
    const factoryCoverage = screen.getByText(/Cobertura total da fábrica: 1 de 4/).textContent;
    const areaCoverage = screen.getByText(/Cobertura da área: 1 de 4/).textContent;
    expect(screen.getByText("33%")).toBeTruthy();
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(4);
    for (const [id, result, note] of [
      ["F1-02", "C", "Nota C preservada"],
      ["F1-05", "NC", "Nota NC preservada"],
      ["F1-06", "N/A", "Nota N/A preservada"],
    ] as const) {
      expect(within(card(id)).getByRole("button", { name: result }).className).toContain(`result-${result === "N/A" ? "na" : result.toLowerCase()}`);
      expect((within(card(id)).getByRole("textbox") as HTMLTextAreaElement).value).toBe(note);
    }
    expect(screen.getByText("33%")).toBeTruthy();
    expect(screen.getByText(/Cobertura total da fábrica:/).textContent).toBe(factoryCoverage);
    expect(screen.getByText(/Cobertura da área:/).textContent).toBe(areaCoverage);
    expectAreaState(area, "pending", 1, 4, 2);
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(false);
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("não esconde pontos nem mostra estado vazio quando não existem NC ou o último rascunho deixa de ser NC", () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, ["F1-01", "F1-02"].map(id => slot(id, area))));
    const { mutateAsync } = mount();
    choose("F1-01", "C", "Nota preservada ao trocar resultado");
    choose("F1-02", "N/A");
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(2);
    expectAreaState(area, "pending", 0, 2);
    choose("F1-01", "NC");
    expect(visibleCards()).toHaveLength(2);
    expectAreaState(area, "pending", 0, 2, 1);
    choose("F1-01", "C");
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(2);
    expectAreaState(area, "pending", 0, 2);
    expect(within(card("F1-01")).getByRole("button", { name: "C" }).className).toContain("result-c");
    expect(within(card("F1-02")).getByRole("button", { name: "N/A" }).className).toContain("result-na");
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Nota preservada ao trocar resultado");
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("mantém todos os pontos ao mudar de área/fábrica/tarefa, preserva rascunhos por área e limpa-os ao mudar de scope", async () => {
    const [first, second] = weeklyChecklistItemsForFactory(1)[0].areas;
    mocks.progress.set(1, progressFor(1, [slot("F1-01", first), slot("F1-01", second)]));
    const factory2Area = weeklyChecklistItemsForFactory(2)[0].areas[0];
    mocks.progress.set(2, progressFor(2, [slot("F2-01", factory2Area)]));
    const { mutateAsync, rerender } = mount();
    choose("F1-01", "NC", "Rascunho NC da primeira área");
    const areaSelect = screen.getByRole("combobox", { name: "Área / zona" }) as HTMLSelectElement;
    expect(areaSelect.disabled).toBe(false);
    expect(Array.from(areaSelect.options).map(option => option.value)).toEqual(["", first, second]);
    setArea(second);
    expect(areaSelect.value).toBe(second);
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(1);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(within(card("F1-01")).getByRole("button", { name: "NC" }).className).not.toContain("result-nc");
    choose("F1-01", "N/A", "Rascunho N/A da segunda área");
    setArea(first);
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(1);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Rascunho NC da primeira área");
    expect(within(card("F1-01")).getByRole("button", { name: "NC" }).className).toContain("result-nc");
    setArea(second);
    expect(within(card("F1-01")).getByRole("button", { name: "N/A" }).className).toContain("result-na");
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Rascunho N/A da segunda área");
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    expectNoQuickFilters();
    expect(visibleCards(2)).toHaveLength(1);
    expect((within(card("F2-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "1" } });
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(1);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    choose("F1-01", "NC", "Rascunho da tarefa anterior");
    await act(async () => {
      mocks.progress.set(1, { ...mocks.progress.get(1)!, taskId: 1701 });
      publish();
    });
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(1);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
    choose("F1-01", "NC", "Rascunho da tarefa explícita anterior");
    rerender(<Harness plannedTaskId={1701} mutateAsync={mutateAsync} />);
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(1);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.query).toHaveBeenLastCalledWith({ factoryId: 1, plannedTaskId: 1701 }, { enabled: true });
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("pontos por preencher e NC sem nota continuam visíveis e bloqueiam Guardar área e a validação de submissão", () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, progressFor(1, ["F1-01", "F1-02"].map(id => slot(id, area))));
    const { mutateAsync } = mount();
    choose("F1-01", "NC", "NC já validado");
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(2);
    expect(within(card("F1-02")).getByRole("button", { name: "C" })).toBeTruthy();
    const save = screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.closest("form")!);
    expect(mocks.error).toHaveBeenCalledWith("Escolha C, NC ou N/A em todos os pontos por preencher desta área.");
    expect(mutateAsync).not.toHaveBeenCalled();
    choose("F1-02", "C");
    choose("F1-01", "NC", "   ");
    expect(visibleCards()).toHaveLength(2);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).required).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.closest("form")!);
    expect(mocks.error).toHaveBeenLastCalledWith("Inclua observações em todos os pontos NC.");
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("Guardar área persiste sequencialmente todos os novos C/NC/N/A visíveis, sem reenviar guardados ou duplicar submissões", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    const progress = progressFor(1, ["F1-01", "F1-02", "F1-05", "F1-06"].map(id => slot(id, area)));
    progress.completed = [{ itemId: "F1-01", area, result: "NC", notes: "NC já guardado de teste" }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    const firstSave = deferred();
    const mutateAsync = vi.fn().mockImplementationOnce(async input => { await firstSave.promise; persist(input); })
      .mockImplementation(async input => { persist(input); });
    mount(1, mutateAsync);
    choose("F1-02", "C", "Nota C preservada");
    choose("F1-05", "NC", "  Nota NC preservada  ");
    choose("F1-06", "N/A", "Nota N/A preservada");
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(4);
    const save = screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ result: "C", notes: "Nota C preservada", payload: { weeklyChecklistItemId: "F1-02" } });
    fireEvent.submit(save.closest("form")!);
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    await act(async () => { firstSave.resolve(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => [input.payload.weeklyChecklistItemId, input.result, input.notes])).toEqual([
      ["F1-02", "C", "Nota C preservada"], ["F1-05", "NC", "Nota NC preservada"], ["F1-06", "N/A", "Nota N/A preservada"],
    ]);
    expect(mutateAsync.mock.calls.map(([input]) => input.createNonconformity)).toEqual([false, true, false]);
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
    expectNoQuickFilters();
    expect(visibleCards()).toHaveLength(4);
    for (const id of ["F1-01", "F1-02", "F1-05", "F1-06"]) {
      expect(within(card(id)).getByText("Ponto guardado")).toBeTruthy();
      expect(within(card(id)).queryByRole("textbox")).toBeNull();
    }
    expect(screen.getByText(/Cobertura total da fábrica: 4 de 4/)).toBeTruthy();
    expect(screen.getByText(/Cobertura da área: 4 de 4/)).toBeTruthy();
    expect(screen.getByText("33%")).toBeTruthy();
    expect(within(card("F1-02")).getByText(/Nota C preservada/)).toBeTruthy();
    expect(within(card("F1-05")).getByText(/Nota NC preservada/)).toBeTruthy();
    expect(within(card("F1-06")).getByText(/Nota N\/A preservada/)).toBeTruthy();
    expectAreaState(area, "completed", 4, 4, 2);
  });
});
describe("Controlo Semanal — estado de conclusão no seletor de área", () => {
  it("ordena pendentes antes de concluídas, incluindo NC, mantendo o catálogo em cada grupo e a seleção original", () => {
    const [first, second, third, fourth, fifth] = weeklyChecklistItemsForFactory(1)[0].areas;
    // Snapshot and saved-point order deliberately differ from catalogue order.
    const progress = progressFor(1, [
      slot("F1-01", fifth), slot("F1-01", fourth), slot("F1-01", third),
      slot("F1-05", second), slot("F1-01", second), slot("F1-01", first),
    ]);
    progress.completed = [
      { itemId: "F1-01", area: third, result: "N/A", notes: null },
      { itemId: "F1-01", area: first, result: "NC", notes: "NC numa área concluída" },
      { itemId: "F1-01", area: second, result: "C", notes: null },
    ];
    progress.completedCount = 3;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    const expectedOrder = ["", second, fourth, fifth, first, third];
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(expectedOrder);
    // Reordering options must not change the initial catalogue-based selection.
    expect(areaSelect().value).toBe(first);
    expectAreaState(first, "completed", 1, 1, 1);
    expectAreaState(second, "pending", 1, 2);
    expectAreaState(third, "completed", 1, 1);
    expectAreaState(fourth, "pending", 0, 1);
    expectAreaState(fifth, "pending", 0, 1);
    expect(areaSelect().value).toBe(first);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(expectedOrder);
    expect(within(card("F1-01")).getByText(/NC numa área concluída/)).toBeTruthy();
    setArea(third);
    expect(areaSelect().value).toBe(third);
    expect(within(card("F1-01")).getByText("N/A")).toBeTruthy();
    setArea(fourth);
    expect(areaSelect().value).toBe(fourth);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(expectedOrder);
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("guardar move a área para o grupo concluído sem mudar seleção ou rascunhos de outras áreas", async () => {
    const [first, otherArea, area, fourth, fifth] = weeklyChecklistItemsForFactory(1)[0].areas;
    const progress = progressFor(1, [
      ...[first, otherArea, area, fourth, fifth].map(itemArea => slot("F1-01", itemArea)),
      slot("F1-05", area),
    ]);
    progress.completed = [{ itemId: "F1-01", area: first, result: "C", notes: null }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    const firstSave = deferred();
    const lastSave = deferred();
    const mutateAsync = vi.fn()
      .mockImplementationOnce(async input => { await firstSave.promise; persist(input); })
      .mockImplementationOnce(async input => { await lastSave.promise; persist(input); });
    mount(1, mutateAsync);
    const pendingOrder = ["", otherArea, area, fourth, fifth, first];
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(pendingOrder);
    setArea(otherArea);
    choose("F1-01", "NC", "Rascunho de outra área preservado");
    setArea(area);
    choose("F1-01", "NC", "NC da área a guardar");
    choose("F1-05", "C", "C da área a guardar");
    expect(visibleCards()).toHaveLength(2);
    expectAreaState(area, "pending", 0, 2, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(pendingOrder);
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(pendingOrder);
    await act(async () => { firstSave.resolve(); });
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expectAreaState(area, "pending", 1, 2, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(pendingOrder);
    expect(areaSelect().value).toBe(area);
    await act(async () => { lastSave.resolve(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    const completedOrder = ["", otherArea, fourth, fifth, first, area];
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(completedOrder);
    expect(areaSelect().value).toBe(area);
    expectAreaState(area, "completed", 2, 2, 1);
    expect(visibleCards()).toHaveLength(2);
    expect(within(card("F1-01")).getByText(/NC da área a guardar/)).toBeTruthy();
    expect(within(card("F1-05")).getByText(/C da área a guardar/)).toBeTruthy();
    expect(mutateAsync.mock.calls.map(([input]) => [input.area, input.payload.weeklyChecklistItemId, input.result])).toEqual([
      [area, "F1-01", "NC"], [area, "F1-05", "C"],
    ]);
    setArea(otherArea);
    expect(areaSelect().value).toBe(otherArea);
    expect((within(card("F1-01")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Rascunho de outra área preservado");
    expect(within(card("F1-01")).getByRole("button", { name: "NC" }).className).toContain("result-nc");
    expectAreaState(otherArea, "pending", 0, 1, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(completedOrder);
    expect(mutateAsync).toHaveBeenCalledTimes(2);
  });

  it("marca áreas com zero ou parte dos pontos guardados como pendentes e conserva os valores originais", () => {
    const [first, second, third] = weeklyChecklistItemsForFactory(1)[0].areas;
    const progress = progressFor(1, [slot("F1-01", first), slot("F1-02", first), slot("F1-01", second), slot("F1-01", third)]);
    progress.completed = [{ itemId: "F1-01", area: first, result: "C", notes: null }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    mount();
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", first, second, third]);
    expectAreaState(first, "pending", 1, 2);
    expectAreaState(second, "pending", 0, 1);
    expectAreaState(third, "pending", 0, 1);
    setArea(second);
    expect(areaSelect().value).toBe(second);
    expectAreaState(second, "pending", 0, 1);
    expectAreaState(first, "pending", 1, 2);
  });

  it("todos os C/NC/N/A guardados tornam a área verde/concluída, mesmo com NC, sem concluir outra área", () => {
    const [area, otherArea] = weeklyChecklistItemsForFactory(1)[0].areas;
    const progress = progressFor(1, ["F1-01", "F1-02", "F1-05"].map(id => slot(id, area)).concat(slot("F1-01", otherArea)));
    progress.completed = [
      { itemId: "F1-01", area, result: "C", notes: null },
      { itemId: "F1-02", area, result: "NC", notes: "NC não impede a conclusão da área" },
      { itemId: "F1-05", area, result: "N/A", notes: null },
    ];
    progress.completedCount = 3;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    expectAreaState(area, "completed", 3, 3, 1);
    expectAreaState(otherArea, "pending", 0, 1);
    expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy();
    expect(screen.getByText("Verde: área concluída")).toBeTruthy();
    expect(screen.getByText("Âmbar: área pendente")).toBeTruthy();
    expect(visibleCards()).toHaveLength(3);
    expectAreaState(area, "completed", 3, 3, 1);
    setArea(otherArea);
    expectAreaState(otherArea, "pending", 0, 1);
    expectAreaState(area, "completed", 3, 3, 1);
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("rascunhos C/NC/N/A não contam como guardados nem reduzem o total da área", () => {
    const [area, otherArea] = weeklyChecklistItemsForFactory(1)[0].areas;
    const progress = progressFor(1, ["F1-01", "F1-02", "F1-05", "F1-06"].map(id => slot(id, area)).concat(slot("F1-01", otherArea)));
    progress.completed = [{ itemId: "F1-01", area, result: "NC", notes: "NC guardado" }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    const { mutateAsync } = mount();
    expectAreaState(area, "pending", 1, 4, 1);
    choose("F1-02", "C");
    choose("F1-05", "NC", "NC apenas em rascunho");
    choose("F1-06", "N/A");
    expect((screen.getByRole("button", { name: "Guardar área" }) as HTMLButtonElement).disabled).toBe(false);
    expectAreaState(area, "pending", 1, 4, 2);
    expect(visibleCards()).toHaveLength(4);
    expectAreaState(area, "pending", 1, 4, 2);
    expectAreaState(otherArea, "pending", 0, 1);
    setArea(otherArea);
    expectAreaState(otherArea, "pending", 0, 1);
    expect(visibleCards()).toHaveLength(1);
    setArea(area);
    expectAreaState(area, "pending", 1, 4, 2);
    expect((within(card("F1-05")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("NC apenas em rascunho");
    expect(mutateAsync).not.toHaveBeenCalled();
  });

  it("guardar retoma uma área parcial e atualiza a cor persistida sem transportar conclusão entre fábricas ou snapshots", async () => {
    const area = "Armazém de Expedição";
    const otherArea = weeklyChecklistItemsForFactory(1)[0].areas[0];
    const progress = progressFor(1, [slot("F1-01", area), slot("F1-05", area), slot("F1-01", otherArea)]);
    progress.completed = [{ itemId: "F1-01", area, result: "C", notes: null }];
    progress.completedCount = 1;
    mocks.progress.set(1, progress);
    mocks.progress.set(2, progressFor(2, [slot("F2-01", area)]));
    const { mutateAsync } = mount();
    setArea(area);
    expectAreaState(area, "pending", 1, 2);
    choose("F1-05", "NC", "NC guardado ao retomar");
    expectAreaState(area, "pending", 1, 2, 1);
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expectAreaState(area, "completed", 2, 2, 1));
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({ factoryId: 1, plannedTaskId: 701, area, result: "NC", payload: { weeklyChecklistItemId: "F1-05" } });
    expectAreaState(otherArea, "pending", 0, 1);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    expectAreaState(area, "pending", 0, 1);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", area]);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "1" } });
    // Returning after scope reset exercises persisted mock data, not drafts.
    expectAreaState(area, "completed", 2, 2, 1);
    await act(async () => {
      mocks.progress.set(1, {
        ...progressFor(1, ["F1-01", "F1-02", "F1-05"].map(id => slot(id, area))),
        taskId: 1701,
        completed: [
          { itemId: "F1-01", area, result: "N/A", notes: null },
          { itemId: "F1-06", area, result: "NC", notes: "Fora do snapshot e da matriz aplicável" },
          { itemId: "F2-01", area, result: "NC", notes: "Ponto de outra fábrica" },
          { itemId: "F1-01", area: otherArea, result: "NC", notes: "Área fora da nova tarefa" },
        ],
        completedCount: 4,
      });
      publish();
    });
    expectAreaState(area, "pending", 1, 3);
    expect(Array.from(areaSelect().options).map(option => option.value)).toEqual(["", area]);
    expect(within(card("F1-01")).getByText("N/A")).toBeTruthy();
    expect((within(card("F1-05")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByText(/NC guardado ao retomar/)).toBeNull();
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });
});

describe("Controlo Semanal — preenchimento por pontos das três fábricas", () => {
  it("mostra três cartões com slots do snapshot e percentagem, contando C/NC/N/A guardados sem duplicar ou contar células não aplicáveis", () => {
    const [first, partial, pending] = weeklyChecklistItemsForFactory(1)[0].areas;
    const factory1 = progressFor(1, [
      ...["F1-01", "F1-02", "F1-05"].map(id => slot(id, first)),
      slot("F1-01", partial), slot("F1-05", partial), slot("F1-01", pending),
      // Duplicate/foreign/black cells must not manufacture areas or completion.
      slot("F1-01", first), slot("F2-01", "Produção SG (inc. estufa)"), slot("F1-02", partial),
    ]);
    factory1.completed = [
      { itemId: "F1-01", area: first, result: "C", notes: null },
      { itemId: "F1-02", area: first, result: "NC", notes: "NC guardado também conclui a área" },
      { itemId: "F1-05", area: first, result: "N/A", notes: null },
      { itemId: "F1-01", area: partial, result: "NC", notes: "Área apenas parcialmente guardada" },
      { itemId: "F1-01", area: first, result: "C", notes: "Duplicado" },
      { itemId: "F2-01", area: "Produção SG (inc. estufa)", result: "NC", notes: "Outra fábrica" },
      { itemId: "F1-02", area: partial, result: "C", notes: "Célula preta" },
      { itemId: "F1-07", area: "Geral", result: "C", notes: "Fora do plano" },
    ];
    // The API counts unique persisted slots in the valid planned coverage, not raw entry rows.
    factory1.expected = 6;
    factory1.completedCount = 4;
    mocks.progress.set(1, factory1);
    const factory2 = progressFor(2);
    factory2.completed = weeklyChecklistItemsForFactory(2).flatMap(item => item.areas.map((area, index) => ({
      itemId: item.id, area, result: (["C", "NC", "N/A"] as const)[index % 3], notes: "Ponto guardado de teste",
    })));
    factory2.completedCount = factory2.completed.length;
    mocks.progress.set(2, factory2);
    const [thirdFirst, thirdPending] = weeklyChecklistItemsForFactory(3)[0].areas;
    mocks.progress.set(3, {
      ...progressFor(3, [slot("F3-01", thirdFirst), slot("F3-01", thirdPending)]),
      completed: [{ itemId: "F3-01", area: thirdFirst, result: "N/A", notes: null }], completedCount: 1,
    });
    mount();
    expect(screen.getByRole("heading", { name: "Preenchimento por fábrica" })).toBeTruthy();
    expect(screen.queryByText("Áreas por fábrica")).toBeNull();
    expect(screen.getAllByRole("group", { name: /^Preenchimento da Fábrica/ })).toHaveLength(3);
    expectFactoryFilling(1, 6, 4, 2);
    const factory2Slots = weeklyChecklistItemsForFactory(2).reduce((count, item) => count + item.areas.length, 0);
    expectFactoryFilling(2, factory2Slots, factory2Slots, 0);
    expectFactoryFilling(3, 2, 1, 1);
    fireEvent.change(screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }), { target: { value: "2" } });
    expect((screen.getByRole("combobox", { name: "Fábrica do Controlo Semanal" }) as HTMLSelectElement).value).toBe("2");
    expectFactoryFilling(1, 6, 4, 2);
    expectFactoryFilling(2, factory2Slots, factory2Slots, 0);
    expectFactoryFilling(3, 2, 1, 1);
  });

  it("rascunhos não alteram os cartões; sucessos locais e retoma de falha parcial atualizam só a fábrica selecionada", async () => {
    const [completeArea, area, untouchedArea] = weeklyChecklistItemsForFactory(1)[0].areas;
    mocks.progress.set(1, {
      ...progressFor(1, [slot("F1-01", completeArea), ...["F1-01", "F1-05", "F1-06"].map(id => slot(id, area)), slot("F1-01", untouchedArea)]),
      completed: [{ itemId: "F1-01", area: completeArea, result: "NC", notes: "Área anteriormente concluída" }], completedCount: 1,
    });
    const factory2Area = weeklyChecklistItemsForFactory(2)[0].areas[0];
    mocks.progress.set(2, progressFor(2, [slot("F2-01", factory2Area)]));
    const factory3Area = weeklyChecklistItemsForFactory(3)[0].areas[0];
    mocks.progress.set(3, {
      ...progressFor(3, [slot("F3-01", factory3Area)]),
      completed: [{ itemId: "F3-01", area: factory3Area, result: "N/A", notes: null }], completedCount: 1,
    });
    const firstSave = deferred();
    const failedSave = deferred();
    const finalRefresh = deferred();
    // Intentionally leave the server and dashboard snapshots stale: confirmed
    // successes must appear immediately via the component's local saved map.
    const mutateAsync = vi.fn()
      .mockImplementationOnce(async () => { await firstSave.promise; })
      .mockImplementationOnce(async () => { await failedSave.promise; })
      .mockResolvedValue({});
    mocks.invalidate.mockImplementationOnce(async () => { publish(); })
      .mockImplementationOnce(async () => { await finalRefresh.promise; publish(); });
    mount(1, mutateAsync);
    const expectUnchangedFactories = () => {
      expectFactoryFilling(2, 1, 0, 1);
      expectFactoryFilling(3, 1, 1, 0);
    };
    expectFactoryFilling(1, 5, 1, 4);
    expectUnchangedFactories();
    setArea(area);
    choose("F1-01", "C"); choose("F1-05", "NC", "NC a guardar"); choose("F1-06", "N/A");
    expectFactoryFilling(1, 5, 1, 4);
    expect(visibleCards()).toHaveLength(3);
    expectFactoryFilling(1, 5, 1, 4);
    expectUnchangedFactories();
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await act(async () => { firstSave.resolve(); });
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expectAreaState(area, "pending", 1, 3, 1);
    expectFactoryFilling(1, 5, 2, 3);
    expectUnchangedFactories();
    await act(async () => { failedSave.reject(new Error("Falha parcial de teste")); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Os pontos já guardados não serão reenviados"));
    expectFactoryFilling(1, 5, 2, 3);
    expectUnchangedFactories();
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expectFactoryFilling(1, 5, 4, 1));
    expect(mocks.invalidate).toHaveBeenCalledTimes(2);
    expect(mocks.progress.get(1)!.completedCount).toBe(1);
    expect(mutateAsync.mock.calls.map(([input]) => [input.payload.weeklyChecklistItemId, input.result])).toEqual([
      ["F1-01", "C"], ["F1-05", "NC"], ["F1-05", "NC"], ["F1-06", "N/A"],
    ]);
    expectAreaState(area, "completed", 3, 3, 1);
    expectAreaState(untouchedArea, "pending", 0, 1);
    expectUnchangedFactories();
    await act(async () => { finalRefresh.resolve(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expectFactoryFilling(1, 5, 4, 1);
    expectUnchangedFactories();
  });

  it("sem plano mostra zero; loading, erro e resumo ausente não inventam contagens, mesmo com dados anteriores", async () => {
    const area = weeklyChecklistItemsForFactory(1)[0].areas[0];
    mocks.progress.set(1, { ...progressFor(1, [slot("F1-01", area)]), taskId: null });
    mocks.progress.set(2, progressFor(2, []));
    const thirdArea = weeklyChecklistItemsForFactory(3)[0].areas[0];
    mocks.progress.set(3, progressFor(3, [slot("F3-01", thirdArea)]));
    mount();
    for (const id of [1, 2]) {
      expect(within(factoryFillingCard(id)).getByText("Sem plano semanal nesta data")).toBeTruthy();
      expectFactoryFilling(id, 0, 0, 0);
    }
    expectFactoryFilling(3, 1, 0, 1);
    await act(async () => {
      mocks.summaryOverride = { isLoading: true };
      mocks.progressLoading = true;
      publish();
    });
    for (const id of [1, 2, 3]) expectNoFactoryFilling(id, /carregar/i);
    await act(async () => {
      mocks.summaryOverride = { isError: true };
      mocks.progressLoading = false;
      mocks.progressError = new Error("Não foi possível consultar o progresso");
      publish();
    });
    for (const id of [1, 2, 3]) expectNoFactoryFilling(id, /não foi possível|erro/i);
    await act(async () => {
      mocks.summaryOverride = { byFactory: {} };
      mocks.progressLoading = true;
      mocks.progressError = null;
      publish();
    });
    for (const id of [1, 2, 3]) expectNoFactoryFilling(id, /indisponível|carregar/i);
    await act(async () => {
      mocks.progressLoading = false;
      mocks.progressError = new Error("Não foi possível consultar o progresso");
      publish();
    });
    for (const id of [1, 2, 3]) expectNoFactoryFilling(id, /indisponível|não foi possível|erro/i);
    await act(async () => {
      mocks.progressError = null;
      publish();
    });
    // A successful selected-factory query is authoritative even when the
    // dashboard summary is missing; absent data is not evidence of no plan.
    expectFactoryFilling(1, 0, 0, 0);
    for (const id of [2, 3]) expectNoFactoryFilling(id, /indisponível/i);
    await act(async () => {
      mocks.progress.delete(1);
      publish();
    });
    for (const id of [1, 2, 3]) expectNoFactoryFilling(id, /indisponível/i);
    await act(async () => {
      mocks.progress.set(1, { ...progressFor(1, [slot("F1-01", area)]), taskId: null });
      mocks.summaryOverride = {};
      publish();
    });
    expectFactoryFilling(1, 0, 0, 0);
    expectFactoryFilling(2, 0, 0, 0);
    expectFactoryFilling(3, 1, 0, 1);
  });
});
