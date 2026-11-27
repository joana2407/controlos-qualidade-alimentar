// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QualityModule } from "../client/src/lib/quality";

type AnalyticsInput = {
  period: "custom";
  startDate: Date;
  endDate: Date;
  module?: QualityModule;
  factoryId?: number;
};

if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false;
if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => undefined;
if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => undefined;
if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => undefined;

const analyticsInputs = vi.hoisted(() => [] as AnalyticsInput[]);
const catalog = vi.hoisted(() => [
  { id: 1, name: "Fábrica 1 (Fatiado)" },
  { id: 2, name: "Fábrica 2 (granel)" },
  { id: 3, name: "Fabrica 3 (Sem Gluten)" },
]);

vi.mock("recharts", () => {
  const Container = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  const Chart = ({ children, data }: { children?: React.ReactNode; data?: unknown }) => <div data-testid="analytics-chart" data-chart-input={JSON.stringify(data)}>{children}</div>;
  const Decoration = () => null;
  return {
    ResponsiveContainer: Container, BarChart: Chart, PieChart: Container, Pie: Chart,
    Bar: Decoration, CartesianGrid: Decoration, Cell: Decoration, Legend: Decoration,
    Tooltip: Decoration, XAxis: Decoration, YAxis: Decoration,
  };
});

vi.mock("@/lib/trpc", () => ({
  trpc: { quality: { operationalAnalytics: { useQuery: (input: AnalyticsInput) => {
    analyticsInputs.push(input);
    const empty = input.factoryId === 3 && input.module === "sensory";
    const allResults = [
      ...catalog.map(factory => ({ factoryId: factory.id, label: factory.name, total: factory.id * 3, conforming: factory.id, nonconforming: factory.id, notApplicable: factory.id, conformity: 50 })),
      { factoryId: null, label: "Sem fábrica atribuída", total: 3, conforming: 1, nonconforming: 1, notApplicable: 1, conformity: 50 },
    ];
    const resultsByFactory = allResults.filter(factory => input.factoryId === undefined || factory.factoryId === input.factoryId)
      .map(factory => empty ? { ...factory, total: 0, conforming: 0, nonconforming: 0, notApplicable: 0, conformity: 0 } : factory);
    const totals = resultsByFactory.reduce((sum, factory) => ({
      total: sum.total + factory.total, conforming: sum.conforming + factory.conforming,
      nonconforming: sum.nonconforming + factory.nonconforming, notApplicable: sum.notApplicable + factory.notApplicable,
    }), { total: 0, conforming: 0, nonconforming: 0, notApplicable: 0 });
    const completed = totals.conforming;
    const pending = totals.nonconforming;
    const completion = { total: completed + pending, completed, pending, rate: completed ? 50 : 0 };
    const completionByFactory = resultsByFactory.map(factory => ({ factoryId: factory.factoryId, label: factory.label, total: factory.conforming + factory.nonconforming, completed: factory.conforming, pending: factory.nonconforming, rate: factory.total ? 50 : 0 }));
    return { isLoading: false, error: null, data: {
      factories: catalog, period: input.period, periodStart: input.startDate, periodEnd: new Date(input.endDate.getTime() + 86_400_000),
      completion, completionByFactory,
      completionByControl: empty ? [] : [{ module: input.module ?? "bphf", ...completion, ...totals, registrations: totals.total }],
      results: { ...totals, conformity: totals.total ? 50 : 0 }, resultsByFactory,
      incidences: {
        total: totals.nonconforming,
        byTreatment: [{ status: "in_progress", total: totals.nonconforming }],
        byDecision: [{ status: "nc_generated", total: totals.nonconforming }],
        nonconformities: { total: totals.nonconforming, byStatus: [{ status: "open", total: totals.nonconforming }], bySeverity: [{ severity: "high", total: totals.nonconforming }] },
      },
      activityByTechnician: empty ? [] : resultsByFactory.map(factory => ({ profileId: factory.factoryId, name: `Técnica ${factory.label}`, title: "Tec. Qualidade", total: factory.total, conforming: factory.conforming, incidences: factory.nonconforming, generatedNonconformities: factory.nonconforming, conformity: 50 })),
      activityTrend: [{ label: "01/09", registrations: totals.total, incidences: totals.nonconforming, generatedNonconformities: totals.nonconforming, completedTasks: completed, plannedTasks: completed + pending }],
    } };
  } } } },
}));

import OperationalAnalytics from "../client/src/pages/OperationalAnalytics";

async function selectFilter(user: ReturnType<typeof userEvent.setup>, name: string, option: string) {
  await user.click(screen.getByRole("combobox", { name }));
  await user.click(screen.getByRole("option", { name: option }));
}

function summaryValue(label: string) {
  const summary = screen.getByLabelText("Resumo dos resultados do controlo");
  return within(summary).getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
}

function chartInputs() {
  return screen.getAllByTestId("analytics-chart").map(chart => JSON.parse(chart.getAttribute("data-chart-input")!));
}

describe("painel analítico — filtro de fábrica", () => {
  afterEach(() => { cleanup(); analyticsInputs.length = 0; });

  it("oferece Todas as fábricas e o catálogo completo com os nomes nativos", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    expect(analyticsInputs.at(-1)).not.toHaveProperty("factoryId");
    await user.click(screen.getByRole("combobox", { name: "Filtrar por fábrica" }));
    expect(screen.getByRole("option", { name: "Todas as fábricas" })).toBeTruthy();
    for (const factory of catalog) expect(screen.getByRole("option", { name: factory.name })).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(catalog.length + 1);
  });

  it("seleciona cada fábrica e atualiza KPIs, resultados, plano, incidências, NC, técnicos e evolução", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    for (const factory of catalog) {
      await selectFilter(user, "Filtrar por fábrica", factory.name);
      expect(analyticsInputs.at(-1)).toMatchObject({ period: "custom", factoryId: factory.id });
      expect(summaryValue("Registos")).toBe(String(factory.id * 3));
      expect(summaryValue("Conformes (C)")).toBe(String(factory.id));
      expect(summaryValue("Não conformes (NC)")).toBe(String(factory.id));
      expect(summaryValue("Não aplicáveis (N/A)")).toBe(String(factory.id));
      expect(screen.getByText(`${factory.id} registos conformes no período`)).toBeTruthy();
      expect(screen.getByText(`${factory.id} de ${factory.id * 2} controlos previstos concluídos`)).toBeTruthy();
      expect(screen.getByText(`${factory.id} continuam abertas`)).toBeTruthy();
      expect(screen.getAllByRole("article")).toHaveLength(1);
      expect(screen.getByRole("article", { name: `Resultados de ${factory.name}` })).toBeTruthy();
      expect(screen.queryByRole("article", { name: "Resultados de Sem fábrica atribuída" })).toBeNull();
      expect(screen.getByText(`Técnica ${factory.name}`)).toBeTruthy();
      for (const other of catalog.filter(item => item.id !== factory.id)) expect(screen.queryByText(`Técnica ${other.name}`)).toBeNull();
      const charts = chartInputs();
      expect(charts).toContainEqual([{ label: "Concluídos", total: factory.id, color: "#10b981" }, { label: "Por concluir", total: factory.id, color: "#f59e0b" }]);
      expect(charts).toContainEqual([expect.objectContaining({ registrations: factory.id * 3, conforming: factory.id, nonconforming: factory.id, notApplicable: factory.id })]);
      expect(charts).toContainEqual([{ status: "in_progress", total: factory.id, label: "Em tratamento", color: "#2563eb" }]);
      expect(charts).toContainEqual([expect.objectContaining({ name: `Técnica ${factory.name}`, total: factory.id * 3, incidences: factory.id, generatedNonconformities: factory.id })]);
      expect(charts).toContainEqual([expect.objectContaining({ registrations: factory.id * 3, completedTasks: factory.id, plannedTasks: factory.id * 2, incidences: factory.id, generatedNonconformities: factory.id })]);
    }
    await selectFilter(user, "Filtrar por fábrica", "Todas as fábricas");
    expect(analyticsInputs.at(-1)).not.toHaveProperty("factoryId");
    expect(summaryValue("Registos")).toBe("21");
    expect(screen.getAllByRole("article")).toHaveLength(4);
    expect(screen.getByRole("article", { name: "Resultados de Sem fábrica atribuída" })).toBeTruthy();
    expect(screen.getByText("Técnica Sem fábrica atribuída")).toBeTruthy();
  });

  it("combina e retém as datas, o controlo e a fábrica independentemente ao alterar ou limpar filtros", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    fireEvent.change(screen.getByLabelText("Data inicial da análise"), { target: { value: "2026-08-20" } });
    fireEvent.change(screen.getByLabelText("Data final da análise"), { target: { value: "2026-08-31" } });
    await selectFilter(user, "Filtrar por fábrica", catalog[0].name);
    await selectFilter(user, "Filtrar por controlo", "Controlo sensorial de produto acabado");
    const combined = analyticsInputs.at(-1)!;
    expect(combined).toEqual({ period: "custom", factoryId: 1, module: "sensory", startDate: new Date("2026-08-20T12:00:00.000Z"), endDate: new Date("2026-08-31T12:00:00.000Z") });
    expect(combined).not.toHaveProperty("referenceDate");
    await selectFilter(user, "Filtrar por fábrica", catalog[1].name);
    expect(analyticsInputs.at(-1)).toEqual({ ...combined, factoryId: 2 });
    fireEvent.change(screen.getByLabelText("Data final da análise"), { target: { value: "2026-09-03" } });
    const newDates = { ...combined, factoryId: 2, endDate: new Date("2026-09-03T12:00:00.000Z") };
    expect(analyticsInputs.at(-1)).toEqual(newDates);
    await selectFilter(user, "Filtrar por controlo", "Controlos de Temperatura");
    expect(analyticsInputs.at(-1)).toEqual({ ...newDates, module: "temperature_controls" });
    await selectFilter(user, "Filtrar por controlo", "Todos os controlos");
    const { module: _module, ...withoutModule } = newDates;
    expect(analyticsInputs.at(-1)).toEqual(withoutModule);
    await selectFilter(user, "Filtrar por controlo", "Controlo sensorial de produto acabado");
    await selectFilter(user, "Filtrar por fábrica", "Todas as fábricas");
    const { factoryId: _factory, ...withoutFactory } = newDates;
    expect(analyticsInputs.at(-1)).toEqual(withoutFactory);
    expect((screen.getByLabelText("Data inicial da análise") as HTMLInputElement).value).toBe("2026-08-20");
    expect((screen.getByLabelText("Data final da análise") as HTMLInputElement).value).toBe("2026-09-03");
  });

  it("mantém toda a lista disponível e mostra zeros sem misturar fábricas quando a combinação não tem resultados", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    await selectFilter(user, "Filtrar por controlo", "Controlo sensorial de produto acabado");
    await selectFilter(user, "Filtrar por fábrica", catalog[2].name);
    expect(analyticsInputs.at(-1)).toMatchObject({ module: "sensory", factoryId: 3 });
    expect(summaryValue("Registos")).toBe("0");
    expect(screen.getByText("0 registos conformes no período")).toBeTruthy();
    expect(screen.getByText("0 de 0 controlos previstos concluídos")).toBeTruthy();
    expect(screen.getByText("0 continuam abertas")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByText("Sem resultados aplicáveis")).toBeTruthy();
    expect(screen.getByText("Não foram registadas incidências no período selecionado.")).toBeTruthy();
    expect(screen.getByText("Ainda não há atividade de equipa neste período.")).toBeTruthy();
    expect(chartInputs()).toContainEqual([expect.objectContaining({ registrations: 0, completedTasks: 0, incidences: 0, generatedNonconformities: 0 })]);
    await user.click(screen.getByRole("combobox", { name: "Filtrar por fábrica" }));
    expect(screen.getAllByRole("option")).toHaveLength(catalog.length + 1);
    for (const factory of catalog) expect(screen.getByRole("option", { name: factory.name })).toBeTruthy();
  });

  it("mantém apenas duas datas antes dos seletores num cabeçalho adaptável a 390 px", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    render(<OperationalAnalytics />);
    const start = screen.getByLabelText("Data inicial da análise");
    const end = screen.getByLabelText("Data final da análise");
    const factory = screen.getByRole("combobox", { name: "Filtrar por fábrica" });
    const control = screen.getByRole("combobox", { name: "Filtrar por controlo" });
    expect(document.querySelectorAll('input[type="date"]')).toHaveLength(2);
    expect(screen.getAllByRole("combobox")).toHaveLength(2);
    expect(start.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(end.compareDocumentPosition(factory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(factory.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(start.className).toContain("min-w-0");
    expect(factory.className).toContain("w-full");
    expect(factory.parentElement?.parentElement?.className).toContain("sm:grid-cols-2");
    expect(screen.queryByLabelText("Data de referência da análise")).toBeNull();
  });
});
