// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODULES, type QualityModule } from "../client/src/lib/quality";

type AnalyticsInput = {
  period: string;
  startDate: Date;
  endDate: Date;
  module?: QualityModule;
};

if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false;
if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => undefined;
if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => undefined;
if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => undefined;

const analyticsInputs = vi.hoisted(() => [] as AnalyticsInput[]);
const responseState = vi.hoisted(() => ({ emptyResults: false, onlyNotApplicable: false }));

// Keep chart inputs observable without relying on jsdom's zero-sized layout.
vi.mock("recharts", () => {
  const Container = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  const Chart = ({ children, data }: { children?: React.ReactNode; data?: unknown }) => <div data-testid="analytics-chart" data-chart-input={JSON.stringify(data)}>{children}</div>;
  const Decoration = () => null;
  return {
    ResponsiveContainer: Container,
    BarChart: Chart,
    PieChart: Container,
    Pie: Chart,
    Bar: Decoration,
    CartesianGrid: Decoration,
    Cell: Decoration,
    Legend: Decoration,
    Tooltip: Decoration,
    XAxis: Decoration,
    YAxis: Decoration,
  };
});

vi.mock("@/lib/trpc", () => ({
  trpc: {
    quality: {
      operationalAnalytics: {
        useQuery: (input: AnalyticsInput) => {
          analyticsInputs.push(input);
          const filtered = input.module !== undefined;
          const factoryResults = responseState.emptyResults ? [] : responseState.onlyNotApplicable ? [
            { factoryId: 3, label: "Fábrica 3 (Sem Gluten)", total: 2, conforming: 0, nonconforming: 0, notApplicable: 2, conformity: 0 },
          ] : filtered ? [
            { factoryId: 1, label: "Fábrica 1 (Fatiado)", total: 5, conforming: 3, nonconforming: 1, notApplicable: 1, conformity: 75 },
            { factoryId: 2, label: "Fábrica 2 (Granel)", total: 3, conforming: 1, nonconforming: 0, notApplicable: 2, conformity: 100 },
            { factoryId: null, label: "Sem fábrica", total: 1, conforming: 0, nonconforming: 0, notApplicable: 1, conformity: 0 },
          ] : [
            { factoryId: 1, label: "Fábrica 1 (Fatiado)", total: 10, conforming: 8, nonconforming: 1, notApplicable: 1, conformity: 88.9 },
            { factoryId: 2, label: "Fábrica 2 (Granel)", total: 8, conforming: 7, nonconforming: 1, notApplicable: 0, conformity: 87.5 },
          ];
          const results = factoryResults.reduce((sum, factory) => ({
            total: sum.total + factory.total,
            conforming: sum.conforming + factory.conforming,
            nonconforming: sum.nonconforming + factory.nonconforming,
            notApplicable: sum.notApplicable + factory.notApplicable,
            conformity: 0,
          }), { total: 0, conforming: 0, nonconforming: 0, notApplicable: 0, conformity: 0 });
          const applicable = results.conforming + results.nonconforming;
          results.conformity = applicable ? Math.round(results.conforming / applicable * 1000) / 10 : 0;
          return {
            isLoading: false,
            error: null,
            data: {
              module: input.module ?? null,
              periodStart: input.startDate,
              periodEnd: new Date(input.endDate.getTime() + 86_400_000),
              completion: filtered ? { total: 0, completed: 0, pending: 0, rate: 0 } : { total: 8, completed: 6, pending: 2, rate: 75 },
              completionByFactory: filtered ? [] : [{ factoryId: 1, label: "Fábrica 1 (Fatiado)", total: 8, completed: 6, pending: 2, rate: 75 }],
              completionByControl: filtered ? [] : [
                { module: "bphf", total: 8, completed: 6, pending: 2, rate: 75, conforming: 15, nonconforming: 2, notApplicable: 1 },
              ],
              results,
              resultsByFactory: factoryResults,
              incidences: {
                total: results.nonconforming,
                byTreatment: [{ status: "pending", total: results.nonconforming }],
                byDecision: [{ status: "pending", total: results.nonconforming }],
                nonconformities: {
                  total: filtered ? 0 : 1,
                  byStatus: [{ status: "open", total: filtered ? 0 : 1 }],
                  bySeverity: [{ severity: "high", total: filtered ? 0 : 1 }],
                },
              },
              activityByTechnician: results.total ? [{
                profileId: 1,
                name: filtered ? "Técnica sensorial" : "Equipa geral",
                title: "Técnica de qualidade",
                total: results.total,
                conforming: results.conforming,
                incidences: results.nonconforming,
                generatedNonconformities: filtered ? 0 : 1,
                conformity: results.conformity,
              }] : [],
              activityTrend: results.total ? [{ label: "01/09", registrations: results.total, completedTasks: filtered ? 0 : 6, incidences: results.nonconforming, generatedNonconformities: filtered ? 0 : 1 }] : [],
            },
          };
        },
      },
    },
  },
}));

import OperationalAnalytics from "../client/src/pages/OperationalAnalytics";

async function selectControl(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("combobox", { name: "Filtrar por controlo" }));
  await user.click(screen.getByRole("option", { name: label }));
}

function resultValue(container: HTMLElement, label: string) {
  const term = within(container).getByText(label, { selector: "dt" });
  return term.nextElementSibling?.textContent;
}

describe("painel analítico — filtro e análise por controlo", () => {
  afterEach(() => {
    cleanup();
    analyticsInputs.length = 0;
    responseState.emptyResults = false;
    responseState.onlyNotApplicable = false;
  });

  it("oferece Todos os controlos e todo o catálogo MODULES", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    expect(analyticsInputs.at(-1)).not.toHaveProperty("module");

    await user.click(screen.getByRole("combobox", { name: "Filtrar por controlo" }));
    expect(screen.getByRole("option", { name: "Todos os controlos" })).toBeTruthy();
    for (const module of MODULES) {
      expect(screen.getByRole("option", { name: module.label })).toBeTruthy();
    }
    expect(screen.getAllByRole("option")).toHaveLength(MODULES.length + 1);
  });

  it("envia o controlo selecionado na consulta e limpa-o sem perder o intervalo", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    fireEvent.change(screen.getByLabelText("Data inicial da análise"), { target: { value: "2026-08-31" } });
    fireEvent.change(screen.getByLabelText("Data final da análise"), { target: { value: "2026-09-06" } });
    const previousInput = analyticsInputs.at(-1)!;

    await selectControl(user, "Controlo sensorial de produto acabado");
    expect(analyticsInputs.at(-1)).toEqual({ ...previousInput, module: "sensory" });
    expect(screen.getByText("Técnica sensorial")).toBeTruthy();
    expect(screen.queryByText("Equipa geral")).toBeNull();
    expect(screen.getByText("4 registos conformes no período")).toBeTruthy();
    expect(screen.getByText("0 de 0 controlos previstos concluídos")).toBeTruthy();
    const filteredCharts = screen.getAllByTestId("analytics-chart").map(chart => JSON.parse(chart.getAttribute("data-chart-input")!));
    expect(filteredCharts).toContainEqual([{ status: "pending", total: 1, label: "Pendente", color: "#f59e0b" }]);
    expect(filteredCharts).toContainEqual([expect.objectContaining({ name: "Técnica sensorial", total: 9 })]);
    expect(filteredCharts).toContainEqual([expect.objectContaining({ registrations: 9, completedTasks: 0, incidences: 1, generatedNonconformities: 0 })]);

    await selectControl(user, "Todos os controlos");
    expect(analyticsInputs.at(-1)).toEqual(previousInput);
    expect(analyticsInputs.at(-1)).not.toHaveProperty("module");
    expect(screen.getByText("Equipa geral")).toBeTruthy();
    expect(screen.queryByText("Técnica sensorial")).toBeNull();
    expect(screen.getByText("15 registos conformes no período")).toBeTruthy();
    expect(screen.getByText("Intervalo personalizado")).toBeTruthy();
    expect(analyticsInputs.at(-1)).toMatchObject({ period: "custom" });
    expect(analyticsInputs.at(-1)).not.toHaveProperty("referenceDate");
  });

  it("apresenta C, NC e N/A por fábrica mesmo sem tarefas planeadas", async () => {
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    await selectControl(user, "Controlo sensorial de produto acabado");

    const analysis = screen.getByRole("region", { name: "Análise do controlo selecionado" });
    expect(within(analysis).getByText(/incluindo registos sem tarefa planeada associada/)).toBeTruthy();
    expect(within(analysis).getByText(/não uma NC formal gerada/)).toBeTruthy();
    const summary = within(analysis).getByLabelText("Resumo dos resultados do controlo");
    expect(resultValue(summary, "Registos")).toBe("9");
    expect(resultValue(summary, "Conformes (C)")).toBe("4");
    expect(resultValue(summary, "Não conformes (NC)")).toBe("1");
    expect(resultValue(summary, "Não aplicáveis (N/A)")).toBe("4");

    const firstFactory = within(analysis).getByRole("article", { name: "Resultados de Fábrica 1 (Fatiado)" });
    expect(resultValue(firstFactory, "Registos")).toBe("5");
    expect(resultValue(firstFactory, "C")).toBe("3");
    expect(resultValue(firstFactory, "NC")).toBe("1");
    expect(resultValue(firstFactory, "N/A")).toBe("1");
    expect(within(firstFactory).getByText("75% de conformidade")).toBeTruthy();

    const secondFactory = within(analysis).getByRole("article", { name: "Resultados de Fábrica 2 (Granel)" });
    expect(resultValue(secondFactory, "Registos")).toBe("3");
    expect(resultValue(secondFactory, "C")).toBe("1");
    expect(resultValue(secondFactory, "NC")).toBe("0");
    expect(resultValue(secondFactory, "N/A")).toBe("2");
    expect(within(secondFactory).getByText("100% de conformidade")).toBeTruthy();
    const shared = within(analysis).getByRole("article", { name: "Resultados de Sem fábrica" });
    expect(resultValue(shared, "N/A")).toBe("1");
    expect(within(shared).getByText("Sem resultados aplicáveis")).toBeTruthy();
    expect(screen.getAllByText("Não existem controlos planeados neste período.")).toHaveLength(2);
  });

  it("mantém o controlo selecionado ao alterar as datas e mostra o estado sem resultados", async () => {
    responseState.emptyResults = true;
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    await selectControl(user, "Controlos de Temperatura");
    fireEvent.change(screen.getByLabelText("Data inicial da análise"), { target: { value: "2026-08-20" } });
    fireEvent.change(screen.getByLabelText("Data final da análise"), { target: { value: "2026-08-31" } });

    expect(analyticsInputs.at(-1)).toMatchObject({ period: "custom", module: "temperature_controls" });
    expect(analyticsInputs.at(-1)?.startDate.toISOString()).toBe("2026-08-20T12:00:00.000Z");
    expect(analyticsInputs.at(-1)?.endDate.toISOString()).toBe("2026-08-31T12:00:00.000Z");
    const analysis = screen.getByRole("region", { name: "Análise do controlo selecionado" });
    expect(within(analysis).getByText("Não existem resultados registados para o controlo e período selecionados.")).toBeTruthy();
    expect(within(analysis).queryByRole("article")).toBeNull();
    expect(resultValue(within(analysis).getByLabelText("Resumo dos resultados do controlo"), "Registos")).toBe("0");
  });

  it("não apresenta conformidade artificial numa fábrica apenas com N/A", async () => {
    responseState.onlyNotApplicable = true;
    const user = userEvent.setup();
    render(<OperationalAnalytics />);
    await selectControl(user, "Controlo sensorial de produto acabado");

    const factory = screen.getByRole("article", { name: "Resultados de Fábrica 3 (Sem Gluten)" });
    expect(resultValue(factory, "Registos")).toBe("2");
    expect(resultValue(factory, "C")).toBe("0");
    expect(resultValue(factory, "NC")).toBe("0");
    expect(resultValue(factory, "N/A")).toBe("2");
    expect(within(factory).getByText("Sem resultados aplicáveis")).toBeTruthy();
    expect(within(factory).queryByText("0% de conformidade")).toBeNull();
  });
});
