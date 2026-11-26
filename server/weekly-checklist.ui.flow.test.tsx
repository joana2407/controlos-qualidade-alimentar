// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { weeklyChecklistItemsForFactory } from "../shared/weekly-checklist";

type Result = "C" | "NC" | "N/A";
type Point = { itemId: string; area: string; result: Result | null; notes: string | null };
type Progress = { taskId: number | null; expectedSlots: string[]; completed: Point[]; expected: number; completedCount: number };
const mocks = vi.hoisted(() => ({
  progress: new Map<number, Progress>(),
  listeners: new Set<() => void>(),
  version: 0,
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
  function SelectItem({ children, value }: { children: React.ReactNode; value: string }) {
    return <option value={value}>{children}</option>;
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
    quality: { weeklyChecklistProgress: { useQuery: (input: { factoryId: number; plannedTaskId?: number }, options: { enabled: boolean }) => {
      React.useSyncExternalStore(listener => {
        mocks.listeners.add(listener);
        return () => { mocks.listeners.delete(listener); };
      }, () => mocks.version);
      mocks.query(input, options);
      return { data: options.enabled ? mocks.progress.get(input.factoryId) : undefined, isLoading: false, error: null, refetch: mocks.refetch };
    } } },
  } };
});
import { ControlFactoryContext, WeeklyChecklist } from "../client/src/pages/ModuleControl";

const slot = (itemId: string, area: string) => JSON.stringify(["weekly", itemId, area]);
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
function Harness({ factory = "1", plannedTaskId, mutateAsync }: { factory?: string; plannedTaskId?: number; mutateAsync: ReturnType<typeof vi.fn> }) {
  const [factoryId, setFactoryId] = React.useState(factory);
  return <ControlFactoryContext.Provider value={{
    factories: [1, 2, 3].map(id => ({ id, name: `Fábrica ${id} (teste)` })), factoryId, setFactoryId,
  }}>
    <WeeklyChecklist plannedTaskId={plannedTaskId} createEntry={{ isPending: false, mutateAsync }} />
  </ControlFactoryContext.Provider>;
}
function mount(factoryId = 1, mutateAsync = vi.fn(async input => { persist(input); }), plannedTaskId?: number) {
  return { mutateAsync, ...render(<Harness factory={String(factoryId)} plannedTaskId={plannedTaskId} mutateAsync={mutateAsync} />) };
}
function setArea(area: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Área / zona" }), { target: { value: area } });
}
function card(itemId: string) {
  const item = [1, 2, 3].flatMap(weeklyChecklistItemsForFactory).find(item => item.id === itemId)!;
  return screen.getByRole("group", { name: item.label });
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
  [1, 2, 3].forEach(id => mocks.progress.set(id, progressFor(id)));
  mocks.version = 0;
  mocks.query.mockClear();
  mocks.success.mockClear();
  mocks.error.mockClear();
  mocks.invalidate.mockReset().mockImplementation(async () => { publish(); });
  mocks.refetch.mockReset().mockImplementation(async () => { publish(); return { error: null }; });
});
afterEach(() => { cleanup(); mocks.listeners.clear(); });

describe("Controlo Semanal — fluxo UI por ponto/área", () => {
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
    choose("F1-01", "C"); choose("F1-02", "NC", "Nota NC parcial"); choose("F1-05", "N/A");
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
    await act(async () => { second.reject(new Error("Falha simulada no segundo ponto")); });
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert").textContent).toContain("Os pontos já guardados não serão reenviados");
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Cobertura total da fábrica: 1 de 4/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Guardar área" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Área já guardada" })).toBeTruthy());
    expect(mutateAsync.mock.calls.map(([input]) => input.payload.weeklyChecklistItemId)).toEqual(["F1-01", "F1-02", "F1-02", "F1-05"]);
    expect(mutateAsync.mock.calls[2][0]).toMatchObject({ result: "NC", notes: "Nota NC parcial" });
    expect(screen.getByText(/Cobertura total da fábrica: 3 de 4/)).toBeTruthy();
    expect(screen.getByText(/Cobertura da área: 3 de 3/)).toBeTruthy();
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
