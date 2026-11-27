// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  publish: vi.fn(),
  coverageRefetch: vi.fn(),
  upload: vi.fn(),
  referenceUpload: vi.fn(),
  queryInput: undefined as unknown,
  role: "manager" as "manager" | "technician" | "viewer",
  canOperate: true,
  canRegister: true,
  coverage: {} as any,
}));
vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({
    activeProfile: { id: 1, name: "Ana", title: "Qualidade", role: mocks.role },
    canManage: mocks.role === "manager",
    canOperate: mocks.canOperate,
    canRegister: mocks.canRegister,
  }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ quality: { invalidate: mocks.invalidate } }),
    quality: {
      metadata: {
        useQuery: () => ({
          data: {
            factories: [{ id: 1, name: "Fábrica 1" }],
            collaborators: [
              { id: 1, name: "Ana", title: "RQ", role: "manager" },
              { id: 2, name: "Bruno", title: "Técnico", role: "technician" },
              {
                id: 3,
                name: "Perfil de consulta",
                title: "Consulta",
                role: "viewer",
              },
            ],
          },
        }),
      },
      fragileRoutineCoverage: {
        useQuery: (input: unknown) => {
          mocks.queryInput = input;
          return { ...mocks.coverage, refetch: mocks.coverageRefetch };
        },
      },
      publishFragileRoutineBatch: {
        useMutation: () => ({ mutate: mocks.publish, isPending: false }),
      },
      listFragileItems: {
        useQuery: () => ({
          data: [
            {
              id: 9,
              name: "Proteção acrílica",
              location: "Embalamento",
              factoryId: 1,
              periodicity: "S",
              itemType: "Plástico rígido",
              status: "active",
              referenceImageUrl: "/manus-storage/existing-reference.png",
            },
            {
              id: 10,
              name: "Janela adicional",
              location: "Produção",
              factoryId: 1,
              periodicity: "M",
              itemType: "Vidro",
              status: "active",
            },
            {
              id: 11,
              name: "Ponto de outra fábrica",
              location: "Expedição",
              factoryId: 2,
              periodicity: "D",
              itemType: "Vidro",
              status: "active",
            },
            {
              id: 12,
              name: "Ponto inativo",
              location: "Produção",
              factoryId: 1,
              periodicity: "S",
              itemType: "Vidro",
              status: "inactive",
            },
          ],
          isLoading: false,
        }),
      },
      fragileInspectionHistory: {
        useQuery: () => ({
          data: [
            {
              id: 77,
              state: "Íntegro",
              result: "C",
              notes: "Verificação em atraso preservada",
              inspectionKind: "routine",
              routineDueDate: "2026-10-30",
              periodStart: "2026-10-01",
              periodEnd: "2026-10-31",
              actualVerificationDate: "2026-11-02",
              completedAt: new Date("2026-11-02T09:15:00Z"),
              registeredByName: "Bruno",
            },
            {
              id: 78,
              state: "Íntegro",
              result: "C",
              inspectionKind: "additional",
              actualVerificationDate: "2026-11-03",
              completedAt: new Date("2026-11-03T09:15:00Z"),
            },
          ],
          isLoading: false,
        }),
      },
      uploadFragileInspectionEvidence: {
        useMutation: () => ({ isPending: false, mutateAsync: mocks.upload }),
      },
      uploadFragileReferenceImage: {
        useMutation: () => ({ isPending: false, mutateAsync: mocks.referenceUpload }),
      },
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
  FragileRoutineCoverage,
  fragileTodayKey,
  canInspectFragileRoutine,
  type FragileRoutineRow,
} from "../client/src/components/quality/FragileRoutineCoverage";
import { FragileOperationsPanel } from "../client/src/components/quality/FragileOperationsPanel";
import { createControlEntryInput } from "./control-entry.input";

const today = fragileTodayKey();
function row(overrides: Partial<FragileRoutineRow> = {}): FragileRoutineRow {
  return {
    id: "1:9:current",
    itemId: 9,
    factoryId: 1,
    name: "Proteção acrílica",
    location: "Embalamento",
    periodicity: "S",
    periodKey: "S-current",
    periodStart: "2026-11-23",
    periodEnd: "2026-11-29",
    dueDate: today,
    windowStartDate: today,
    status: "planned",
    plannedTaskId: 42,
    responsibleProfileId: 1,
    responsibleName: "Ana",
    substituteProfileId: 2,
    substituteName: "Bruno",
    canInspect: true,
    ...overrides,
  };
}
function setRows(rows: FragileRoutineRow[]) {
  const counts = rows.reduce(
    (result, value) => {
      result[value.status]++;
      return result;
    },
    { total: rows.length, planned: 0, unplanned: 0, completed: 0, overdue: 0 }
  );
  mocks.coverage = {
    data: { rows, counts, catalogRevision: 7 },
    isLoading: false,
    isError: false,
    isFetching: false,
  };
}
async function choose(label: string, option: string | RegExp) {
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(label));
  await user.click(screen.getByRole("option", { name: option }));
}
async function preview() {
  fireEvent.click(
    screen.getByRole("checkbox", { name: /Selecionar Proteção/i })
  );
  fireEvent.click(
    screen.getByRole("button", { name: /Pré-visualizar publicação/ })
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = "manager";
  mocks.canOperate = true;
  mocks.canRegister = true;
  mocks.queryInput = undefined;
  setRows([row()]);
  mocks.upload.mockResolvedValue({
    url: "/manus-storage/damage.png",
    key: "evidence",
    fileName: "dano.png",
    mimeType: "image/png",
  });
  for (const key of [
    "hasPointerCapture",
    "setPointerCapture",
    "releasePointerCapture",
    "scrollIntoView",
  ])
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      value: key === "hasPointerCapture" ? () => false : () => undefined,
    });
});
afterEach(cleanup);

describe("cobertura de rotina — contrato efetivo UI/API", () => {
  it("consulta semana/mês e data de referência sem escrever nem publicar automaticamente", async () => {
    render(
      <FragileRoutineCoverage
        factoryId="1"
        referenceDate="2026-11-27"
        onInspect={vi.fn()}
      />
    );
    expect(mocks.queryInput).toEqual({
      factoryId: 1,
      referenceDate: new Date("2026-11-27"),
      horizon: "week",
    });
    await choose("Horizonte", "Mês");
    expect(mocks.queryInput).toEqual({
      factoryId: 1,
      referenceDate: new Date("2026-11-27"),
      horizon: "month",
    });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(screen.getByText(/M no último dia útil do mês/)).toBeTruthy();
  });

  it("filtra pesquisa, área e estado sem falsificar contagens globais", async () => {
    setRows([
      row(),
      row({
        id: "other",
        itemId: 10,
        name: "Janela",
        location: "Produção",
        status: "completed",
      }),
      row({
        id: "old",
        status: "overdue",
        dueDate: "2026-10-30",
        legacyPlan: true,
      }),
    ]);
    render(<FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />);
    expect(screen.getAllByRole("definition")).toHaveLength(4);
    fireEvent.change(screen.getByLabelText("Pesquisar cobertura"), {
      target: { value: "bruno" },
    });
    await choose("Área", "Embalamento");
    await choose("Estado da cobertura", "Em atraso");
    expect(screen.getByText("1 de 3 pontos/períodos visíveis")).toBeTruthy();
    const countList = screen.getByLabelText("Contagens de todo o horizonte");
    expect(countList.textContent).toContain("Planeados1");
    expect(countList.textContent).toContain("Concluídos1");
    expect(countList.textContent).toContain("Em atraso1");
    expect(screen.getByText("Plano anterior")).toBeTruthy();
    expect(
      screen.getByText(/Responsável: Ana · Substituto: Bruno/)
    ).toBeTruthy();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("RQ pré-visualiza, confirma uma vez, mantém loading e invalida o router inteiro só após sucesso", async () => {
    setRows([row({ status: "unplanned", plannedTaskId: undefined })]);
    render(<FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />);
    await preview();
    expect(screen.getByRole("dialog").textContent).toContain("Vencimento:");
    expect(mocks.publish).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Confirmar e publicar lote" })
    );
    fireEvent.click(screen.getByRole("button", { name: "A publicar…" }));
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.publish.mock.calls[0][0]).toEqual({
      factoryId: 1,
      referenceDate: undefined,
      horizon: "week",
      rowIds: ["1:9:current"],
      assigneeProfileIds: [],
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    act(() =>
      mocks.publish.mock.calls[0][1].onSuccess({
        created: 1,
        skipped: 0,
        taskIds: [101],
      })
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("exige um perfil ativo de recurso quando falta atribuição e mantém erros de publicação", async () => {
    setRows([
      row({
        status: "unplanned",
        plannedTaskId: undefined,
        responsibleProfileId: null,
        substituteProfileId: null,
        responsibleName: null,
        substituteName: null,
      }),
    ]);
    render(<FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />);
    await preview();
    expect(
      (
        screen.getByRole("button", {
          name: "Confirmar e publicar lote",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      screen.queryByRole("checkbox", {
        name: "Técnico de recurso Perfil de consulta",
      })
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Técnico de recurso Bruno" })
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirmar e publicar lote" })
    );
    expect(mocks.publish.mock.calls[0][0].assigneeProfileIds).toEqual([2]);
    act(() =>
      mocks.publish.mock.calls[0][1].onError(
        new Error("Conflito de publicação")
      )
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Conflito de publicação"
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("bloqueia a confirmação se a revisão ou cobertura mudou depois da pré-visualização", async () => {
    setRows([row({ status: "unplanned", plannedTaskId: undefined })]);
    const rendered = render(
      <FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />
    );
    await preview();
    mocks.coverage.data.catalogRevision = 8;
    rendered.rerender(
      <FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "A cobertura ou a revisão mudou"
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Confirmar e publicar lote",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("técnico consulta e inspeciona mas não seleciona, publica nem configura catálogo", () => {
    mocks.role = "technician";
    const onInspect = vi.fn();
    render(<FragileRoutineCoverage factoryId="1" onInspect={onInspect} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /publicação/ })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    expect(onInspect).toHaveBeenCalledWith(
      expect.objectContaining({ plannedTaskId: 42, dueDate: today })
    );
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("canInspect, janela e tarefa publicada são barreiras independentes; atrasos continuam inspecionáveis", () => {
    setRows([
      row({ id: "blocked", name: "Sem autorização", canInspect: false }),
      row({
        id: "future",
        name: "Fora da janela",
        windowStartDate: "2099-01-01",
        dueDate: "2099-01-01",
      }),
      row({
        id: "unplanned",
        name: "Sem plano",
        status: "unplanned",
        plannedTaskId: undefined,
      }),
      row({
        id: "old",
        name: "Atraso antigo",
        status: "overdue",
        dueDate: "2026-10-30",
        windowStartDate: "2026-10-30",
      }),
    ]);
    const onInspect = vi.fn();
    render(<FragileRoutineCoverage factoryId="1" onInspect={onInspect} />);
    for (const name of ["Sem autorização", "Fora da janela", "Sem plano"])
      expect(
        (
          screen.getByRole("button", {
            name: new RegExp(`Inspecionar rotina ${name}`),
          }) as HTMLButtonElement
        ).disabled
      ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Atraso antigo/ })
    );
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(canInspectFragileRoutine(row({ status: "completed" }))).toBe(false);
  });

  it("apresenta loading, falha com retry, lista vazia e aviso de limite sem criar planos", () => {
    mocks.coverage = { isLoading: true };
    const rendered = render(
      <FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />
    );
    expect(screen.getByText("A calcular cobertura…")).toBeTruthy();
    mocks.coverage = { isError: true, error: new Error("Sem ligação") };
    rendered.rerender(
      <FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />
    );
    expect(screen.getByRole("alert").textContent).toContain("Sem ligação");
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(mocks.coverageRefetch).toHaveBeenCalledTimes(1);
    setRows([]);
    mocks.coverage.data.truncated = true;
    rendered.rerender(
      <FragileRoutineCoverage factoryId="1" onInspect={vi.fn()} />
    );
    expect(
      screen.getByText("Não existem pontos/períodos com estes filtros.")
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "não representa a cobertura completa"
    );
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});

describe("diálogo real de inspeção — sem associação implícita ao plano aberto", () => {
  it("preserva tarefa e vencimento da rotina antiga, exige motivo e envia data real, não a referência", async () => {
    mocks.role = "technician";
    setRows([
      row({
        status: "overdue",
        dueDate: "2026-10-30",
        windowStartDate: "2026-10-30",
        plannedTaskId: 91,
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
        periodKey: "M-2026-10",
        legacyPlan: true,
      }),
    ]);
    const pending = deferred<any>();
    const createEntry = {
      isPending: false,
      mutateAsync: vi.fn((_input: unknown) => pending.promise),
    };
    render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        referenceDate="2026-11-27"
        plannedTaskId={555}
      />
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    expect(screen.getByRole("dialog").textContent).toContain("Plano #91");
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    expect(createEntry.mutateAsync).not.toHaveBeenCalled();
    await choose(
      "Motivo da realização em atraso",
      "Falta de disponibilidade técnica na data prevista"
    );
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1);
    const input = createEntry.mutateAsync.mock.calls[0][0] as any;
    expect(input).toEqual(
      expect.objectContaining({
        factoryId: 1,
        plannedTaskId: 91,
        performedAt: today,
        retroactiveReason: "technical_unavailability",
        payload: expect.objectContaining({
          inspectionKind: "routine",
          routineDueDate: "2026-10-30",
          plannedTaskId: 91,
          actualVerificationDate: today,
          periodKey: "M-2026-10",
        }),
      })
    );
    expect(createControlEntryInput.safeParse(input).success).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "A registar…" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    await act(async () => pending.resolve({ id: 123 }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("abre adicional para qualquer ponto ativo da fábrica, nunca o plano aberto nem a rotina", async () => {
    mocks.role = "technician";
    setRows([row({ status: "completed" })]);
    const pending = deferred<any>();
    const createEntry = {
      isPending: false,
      mutateAsync: vi.fn((_input: unknown) => pending.promise),
    };
    render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        plannedTaskId={555}
        referenceDate="2026-10-01"
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspeção adicional" }));
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Ponto ativo da fábrica"));
    expect(
      screen.getByRole("option", { name: /Janela adicional/ })
    ).toBeTruthy();
    expect(screen.queryByRole("option", { name: /outra fábrica/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /inativo/ })).toBeNull();
    await user.click(screen.getByRole("option", { name: /Janela adicional/ }));
    expect(
      screen.getByText(/não fecha, não dispensa nem desloca a rotina/)
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    const input = createEntry.mutateAsync.mock.calls[0][0] as any;
    expect(input.plannedTaskId).toBeUndefined();
    expect(input.retroactiveReason).toBeUndefined();
    expect(input.performedAt).toBe(today);
    expect(input.payload).toEqual(
      expect.objectContaining({
        fragileItemId: 10,
        inspectionKind: "additional",
        routineDueDate: null,
        plannedTaskId: null,
        plannedDate: null,
        actualVerificationDate: today,
      })
    );
    expect(input.payload.periodKey).toBeUndefined();
    expect(createControlEntryInput.safeParse(input).success).toBe(true);
    await act(async () => pending.resolve({ id: 123 }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("erro não fecha o diálogo nem apaga observações e permite tentar novamente", async () => {
    const createEntry = {
      isPending: false,
      mutateAsync: vi
        .fn()
        .mockRejectedValueOnce(new Error("Janela revogada pelo servidor"))
        .mockResolvedValueOnce({ id: 124 }),
    };
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="1" />);
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    fireEvent.change(screen.getByLabelText("Ação de contenção / observações"), {
      target: { value: "Observação a preservar" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Janela revogada")
    );
    expect(screen.getByDisplayValue("Observação a preservar")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createEntry.mutateAsync).toHaveBeenCalledTimes(2);
  });

  it("mantém histórico com tipo, período, vencimento, data real e timestamp de registo", () => {
    render(
      <FragileOperationsPanel
        createEntry={{ mutateAsync: vi.fn() }}
        factoryId="1"
      />
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    const history = screen.getByRole("region", {
      name: "Histórico de verificações anteriores",
    });
    expect(within(history).getByText("Íntegro · Rotina")).toBeTruthy();
    expect(within(history).getByText("Íntegro · Adicional")).toBeTruthy();
    expect(within(history).getByText("Data real: 02/11/2026")).toBeTruthy();
    expect(history.textContent).toContain(
      "01/10/2026 – 31/10/2026 · Vencimento: 30/10/2026"
    );
    expect(history.textContent).toContain("Registado em");
    expect(history.textContent).toContain("por Bruno");
  });

  it("perfil de consulta vê cobertura mas não pode registar nem publicar", () => {
    mocks.role = "viewer";
    mocks.canRegister = false;
    render(
      <FragileOperationsPanel
        createEntry={{ mutateAsync: vi.fn() }}
        factoryId="1"
      />
    );
    expect(
      screen.getByRole("heading", { name: "Cobertura de rotinas" })
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Inspeção adicional",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: /Inspecionar rotina Proteção/,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("módulo com registo permitido mas autorização do plano aberto bloqueada mantém adicional disponível", () => {
    mocks.role = "technician";
    mocks.canOperate = false;
    mocks.canRegister = true;
    setRows([row({ canInspect: false })]);
    render(
      <FragileOperationsPanel
        createEntry={{ mutateAsync: vi.fn() }}
        factoryId="1"
      />
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Inspeção adicional",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(false);
    expect(
      (
        screen.getByRole("button", {
          name: /Inspecionar rotina Proteção/,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });

  it("usa callback de sucesso quando recebe o adaptador mutate sem mutateAsync", async () => {
    const createEntry = { isPending: false, mutate: vi.fn() };
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="1" />);
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(createEntry.mutate).toHaveBeenCalledTimes(1);
    act(() =>
      createEntry.mutate.mock.calls[0][1].onError(new Error("Sem ligação"))
    );
    expect(screen.getByRole("alert").textContent).toContain("Sem ligação");
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    act(() => createEntry.mutate.mock.calls[1][1].onSuccess({ id: 124 }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("mantém a fotografia de dano, exige contenção e não grava duas vezes", async () => {
    const pending = deferred<any>();
    const createEntry = {
      isPending: false,
      mutateAsync: vi.fn((_input: unknown) => pending.promise),
    };
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="1" />);
    fireEvent.click(
      screen.getByRole("button", { name: /Inspecionar rotina Proteção/ })
    );
    await choose("Estado da inspeção", "Danificado");
    const file = new File(["evidence"], "dano.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Fotografia do dano"), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("img", { name: "Evidência de dano: dano.png" })
      ).toBeTruthy()
    );
    expect(mocks.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 9,
        mimeType: "image/png",
        fileName: "dano.png",
      })
    );
    fireEvent.change(screen.getByLabelText("Ação de contenção / observações"), {
      target: { value: "Área isolada e peça substituída." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    fireEvent.submit(
      screen.getByRole("button", { name: "A registar…" }).closest("form")!
    );
    expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1);
    expect(createEntry.mutateAsync.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        result: "NC",
        payload: expect.objectContaining({
          state: "Danificado",
          evidencePhotos: [expect.objectContaining({ fileName: "dano.png" })],
        }),
      })
    );
    await act(async () => pending.resolve({ id: 125 }));
  });

  it("centraliza catálogo sem criar um segundo editor no operacional; layout é mobile-first", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    render(
      <FragileOperationsPanel
        createEntry={{ mutateAsync: vi.fn() }}
        factoryId="1"
      />
    );
    expect(
      screen.queryByRole("button", {
        name: /Gerir pontos|Adicionar ponto|Editar ponto/,
      })
    ).toBeNull();
    expect(screen.getByText(/Configuração central/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.getByRole("list", { name: "Pontos e períodos de rotina" })
        .className
    ).toContain("space-y-3");
    expect(
      screen.getByRole("button", { name: "Inspeção adicional" }).className
    ).toContain("w-full");
  });
});
