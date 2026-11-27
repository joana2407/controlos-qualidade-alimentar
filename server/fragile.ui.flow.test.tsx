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
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  renameArea: vi.fn(),
  mergeAreas: vi.fn(),
  createArea: vi.fn(),
  deleteArea: vi.fn(),
  uploadReference: vi.fn(),
  uploadDamage: vi.fn(),
  publish: vi.fn(),
  invalidate: vi.fn(),
  coverageRefetch: vi.fn(),
  coverageInput: undefined as unknown,
  itemsInput: undefined as unknown,
  historyInput: undefined as unknown,
  canManage: true,
  coverage: {} as any,
}));

const catalog = [
  {
    id: 9,
    name: "Proteção acrílica",
    location: "Embalamento",
    factoryId: 1,
    periodicity: "S",
    itemType: "Plástico rígido",
    status: "active",
    referenceImageUrl: "/manus-storage/protecao-acrilica.png",
  },
  {
    id: 11,
    name: "Janela de produção",
    location: "Produção",
    factoryId: 1,
    periodicity: "D",
    itemType: "Vidro",
    status: "active",
    referenceImageUrl: null,
  },
  {
    id: 10,
    name: "Janelas exterior",
    location: "Expedição",
    factoryId: 2,
    periodicity: "M",
    itemType: "Vidro",
    status: "active",
    referenceImageUrl: null,
  },
  {
    id: 12,
    name: "Ponto inativo",
    location: "Produção",
    factoryId: 1,
    periodicity: "S",
    itemType: "Vidro",
    status: "inactive",
    referenceImageUrl: null,
  },
];

vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({
    activeProfile: {
      id: 1,
      name: mocks.canManage
        ? "Responsável de Qualidade"
        : "Técnico de Qualidade",
      title: mocks.canManage ? "RQ" : "Tec. Qualidade",
      role: mocks.canManage ? "manager" : "technician",
    },
    canManage: mocks.canManage,
    canOperate: true,
  }),
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      quality: {
        invalidate: mocks.invalidate,
        listFragileItems: { invalidate: mocks.invalidate },
        listFragileAreas: { invalidate: mocks.invalidate },
        fragileInspectionHistory: { invalidate: mocks.invalidate },
      },
    }),
    quality: {
      metadata: {
        useQuery: () => ({
          data: {
            factories: [
              { id: 1, name: "Fábrica 1 (Fatiado)" },
              { id: 2, name: "Fábrica 2 (granel)" },
            ],
            collaborators: [
              { id: 1, name: "Ana", title: "RQ", role: "manager" },
              {
                id: 2,
                name: "Sabrina Esteves",
                title: "Tec. Qualidade",
                role: "technician",
              },
            ],
          },
        }),
      },
      listFragileItems: {
        useQuery: (input?: { factoryId: number }) => {
          mocks.itemsInput = input;
          return {
            data: catalog.filter(
              item => !input || item.factoryId === input.factoryId
            ),
            isLoading: false,
          };
        },
      },
      listFragileAreas: {
        useQuery: () => ({
          data: [
            { id: 1, factoryId: 1, name: "Embalamento", active: "true" },
            { id: 2, factoryId: 1, name: "Produção", active: "true" },
            { id: 3, factoryId: 2, name: "Expedição", active: "true" },
          ],
        }),
      },
      fragileRoutineCoverage: {
        useQuery: (input: unknown) => {
          mocks.coverageInput = input;
          return { ...mocks.coverage, refetch: mocks.coverageRefetch };
        },
      },
      publishFragileRoutineBatch: {
        useMutation: () => ({ isPending: false, mutate: mocks.publish }),
      },
      fragileInspectionHistory: {
        useQuery: (input: unknown) => {
          mocks.historyInput = input;
          return {
            isLoading: false,
            data: [
              {
                id: 77,
                state: "Íntegro",
                result: "C",
                notes: "Sem alterações na verificação anterior.",
                inspectionKind: "routine",
                routineDueDate: "2026-08-28",
                periodStart: "2026-08-24",
                periodEnd: "2026-08-30",
                actualVerificationDate: "2026-08-31",
                completedAt: new Date("2026-09-01T09:15:00Z"),
                registeredByName: "Sabrina Esteves",
                registeredByTitle: "Tec. Qualidade",
                evidencePhotos: [],
              },
              {
                id: 78,
                state: "Íntegro",
                result: "C",
                inspectionKind: "additional",
                actualVerificationDate: "2026-09-02",
                completedAt: new Date("2026-09-03T10:00:00Z"),
                evidencePhotos: [],
              },
            ],
          };
        },
      },
      addFragileItem: {
        useMutation: (options?: { onSuccess?: () => void }) => ({
          isPending: false,
          mutate: (input: unknown) => {
            mocks.add(input);
            options?.onSuccess?.();
          },
        }),
      },
      updateFragileItem: {
        useMutation: (options?: { onSuccess?: () => void }) => ({
          isPending: false,
          mutate: (
            input: unknown,
            mutationOptions?: { onSuccess?: () => void }
          ) => {
            mocks.update(input);
            options?.onSuccess?.();
            mutationOptions?.onSuccess?.();
          },
        }),
      },
      deleteFragileItem: {
        useMutation: () => ({ isPending: false, mutate: mocks.remove }),
      },
      renameFragileArea: {
        useMutation: () => ({ isPending: false, mutate: mocks.renameArea }),
      },
      mergeFragileAreas: {
        useMutation: () => ({ isPending: false, mutate: mocks.mergeAreas }),
      },
      createFragileArea: {
        useMutation: () => ({ isPending: false, mutate: mocks.createArea }),
      },
      deleteFragileArea: {
        useMutation: () => ({ isPending: false, mutate: mocks.deleteArea }),
      },
      uploadFragileReferenceImage: {
        useMutation: () => ({
          isPending: false,
          mutate: (
            input: unknown,
            options?: { onSuccess?: (result: { url: string }) => void }
          ) => {
            mocks.uploadReference(input);
            options?.onSuccess?.({ url: "/manus-storage/referencia.png" });
          },
        }),
      },
      uploadFragileInspectionEvidence: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: mocks.uploadDamage,
        }),
      },
    },
  },
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FragileInspectionV2 } from "../client/src/pages/ModuleControl";
import { FragileOperationsPanel } from "../client/src/components/quality/FragileOperationsPanel";
import {
  fragileTodayKey,
  type FragileRoutineRow,
} from "../client/src/components/quality/FragileRoutineCoverage";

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
    dueDate: fragileTodayKey(),
    windowStartDate: fragileTodayKey(),
    status: "planned",
    plannedTaskId: 42,
    responsibleProfileId: 1,
    responsibleName: "Ana",
    substituteProfileId: 2,
    substituteName: "Sabrina Esteves",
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

function expectNoCatalogMutations() {
  for (const mutation of [
    mocks.add,
    mocks.update,
    mocks.remove,
    mocks.renameArea,
    mocks.mergeAreas,
    mocks.createArea,
    mocks.deleteArea,
    mocks.uploadReference,
  ]) {
    expect(mutation).not.toHaveBeenCalled();
  }
}

function expectGlobalCounts(expected: {
  planned: number;
  unplanned: number;
  completed: number;
  overdue: number;
}) {
  const counts = screen.getByLabelText("Contagens de todo o horizonte");
  const definitions = within(counts).getAllByRole("definition");
  expect(definitions.map(value => value.textContent)).toEqual([
    String(expected.unplanned),
    String(expected.planned),
    String(expected.completed),
    String(expected.overdue),
  ]);
}

async function choose(label: string, option: string | RegExp) {
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(label));
  await user.click(screen.getByRole("option", { name: option }));
}

function inspect(
  name: string | RegExp = /Inspecionar rotina Proteção acrílica,/
) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function createEntryMock() {
  return {
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue({ id: 123 }),
  };
}

describe("fluxo de interface de pontos de controlo de quebráveis", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canManage = true;
    mocks.coverageInput = undefined;
    mocks.itemsInput = undefined;
    mocks.historyInput = undefined;
    setRows([row()]);
    mocks.uploadDamage.mockResolvedValue({
      key: "fragile-evidence/9/1/dano.png",
      url: "/manus-storage/dano.png",
      fileName: "dano.png",
      mimeType: "image/png",
    });
    Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", {
      configurable: true,
      value: () => false,
    });
    Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
      configurable: true,
      value: () => undefined,
    });
    Object.defineProperty(HTMLElement.prototype, "releasePointerCapture", {
      configurable: true,
      value: () => undefined,
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: () => undefined,
    });
  });
  afterEach(cleanup);

  it("permite criar, editar e carregar uma imagem de referência", async () => {
    const user = userEvent.setup();
    render(
      <FragileInspectionV2
        createEntry={{ mutate: vi.fn(), isPending: false }}
        factoryId="1"
      />
    );

    await user.click(screen.getByRole("button", { name: /adicionar ponto/i }));
    await user.type(
      screen.getByPlaceholderText("Ex.: Proteção acrílica da fatiadora"),
      "Proteção da balança"
    );
    await user.click(
      screen
        .getByText("Área")
        .parentElement?.querySelector('[role="combobox"]')!
    );
    await user.click(screen.getByRole("option", { name: "Embalamento" }));
    await user.click(
      screen.getByRole("button", { name: /criar ponto de controlo/i })
    );
    expect(mocks.add).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Proteção da balança",
        location: "Embalamento",
        factoryId: 1,
      })
    );

    await user.click(
      screen.getByRole("button", { name: /editar proteção acrílica/i })
    );
    const editorName = screen.getByDisplayValue("Proteção acrílica");
    await user.clear(editorName);
    await user.type(editorName, "Proteção acrílica revista");
    await user.click(
      screen.getByRole("button", { name: /guardar alterações/i })
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 9,
        name: "Proteção acrílica revista",
        location: "Embalamento",
        factoryId: 1,
      })
    );

    await user.click(
      screen.getByRole("button", { name: /editar proteção acrílica/i })
    );
    const file = new File(["imagem de teste"], "referencia.png", {
      type: "image/png",
    });
    const input = document.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(mocks.uploadReference).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 9,
          fileName: "referencia.png",
          mimeType: "image/png",
        })
      )
    );
  }, 10_000);

  // Risco, periodicidade e operações sobre áreas são agora configurados no painel central,
  // cuja persistência é coberta por control-configuration.ui.test.tsx, não por um gestor duplicado.
  it("encaminha o RQ para configurar risco e rotinas no painel central sem editor duplicado", () => {
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );

    expect(
      screen
        .getByRole("link", { name: "Configurar rotinas e pontos" })
        .getAttribute("href")
    ).toBe("/configuracao");
    expect(
      screen.getByText(
        /A configuração dos pontos e das rotinas encontra-se na Configuração central/
      )
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /gerir pontos|adicionar ponto|editar ponto/i,
      })
    ).toBeNull();
    expect(screen.queryByText("Nível de risco")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Gerir pontos de controlo" })
    ).toBeNull();
    expectNoCatalogMutations();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("consulta a fábrica e a data operacional selecionadas nos horizontes semana e mês", async () => {
    const createEntry = createEntryMock();
    const rendered = render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        referenceDate="2026-09-08"
      />
    );
    expect(mocks.coverageInput).toEqual({
      factoryId: 1,
      referenceDate: new Date("2026-09-08"),
      horizon: "week",
    });
    expect(mocks.itemsInput).toEqual({ factoryId: 1 });
    await choose("Horizonte", "Mês");
    expect(mocks.coverageInput).toEqual({
      factoryId: 1,
      referenceDate: new Date("2026-09-08"),
      horizon: "month",
    });

    setRows([
      row({
        id: "2:10:month",
        itemId: 10,
        factoryId: 2,
        name: "Janelas exterior",
        location: "Expedição",
        periodicity: "M",
      }),
    ]);
    rendered.rerender(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="2"
        referenceDate="2026-10-01"
      />
    );
    expect(mocks.coverageInput).toEqual({
      factoryId: 2,
      referenceDate: new Date("2026-10-01"),
      horizon: "month",
    });
    expect(mocks.itemsInput).toEqual({ factoryId: 2 });
    expect(screen.getByText("Janelas exterior")).toBeTruthy();
    expectNoCatalogMutations();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("inspeciona a linha selecionada preservando metadados imutáveis do plano publicado", async () => {
    const published = Object.freeze(
      row({
        id: "1:9:M-2026-10",
        name: "Proteção acrílica publicada",
        location: "Embalamento publicado",
        periodicity: "M",
        periodKey: "M-2026-10",
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
        dueDate: "2026-10-30",
        windowStartDate: "2026-10-30",
        status: "overdue",
        plannedTaskId: 91,
        legacyPlan: true,
      })
    );
    setRows([row(), published]);
    const createEntry = createEntryMock();
    render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        referenceDate="2026-11-27"
        plannedTaskId={555}
      />
    );

    inspect(
      "Inspecionar rotina Proteção acrílica publicada, vencimento 30/10/2026"
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(
      "Verificação de rotina de Proteção acrílica publicada."
    );
    expect(dialog.textContent).toContain("Período: 01/10/2026 – 31/10/2026");
    expect(dialog.textContent).toContain("Vencimento: 30/10/2026 · Plano #91");
    expect(within(dialog).getByText("Embalamento publicado")).toBeTruthy();
    expect(within(dialog).getByText("M — Mensal")).toBeTruthy();
    expect(
      within(dialog).queryByLabelText("Ponto ativo da fábrica")
    ).toBeNull();
    expect(mocks.historyInput).toEqual({ itemId: 9 });

    await choose(
      "Motivo da realização em atraso",
      "Falta de disponibilidade técnica na data prevista"
    );
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() =>
      expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1)
    );
    expect(createEntry.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryId: 1,
        plannedTaskId: 91,
        area: "Embalamento publicado",
        title: "Quebrável — Proteção acrílica publicada",
        performedAt: fragileTodayKey(),
        retroactiveReason: "technical_unavailability",
        payload: expect.objectContaining({
          fragileItemId: 9,
          periodicity: "M",
          inspectionKind: "routine",
          plannedTaskId: 91,
          routineDueDate: "2026-10-30",
          plannedDate: "2026-10-30",
          periodKey: "M-2026-10",
          periodStart: "2026-10-01",
          periodEnd: "2026-10-31",
          actualVerificationDate: fragileTodayKey(),
        }),
      })
    );
    expect(published.plannedTaskId).toBe(91);
    expect(published.dueDate).toBe("2026-10-30");
    expectNoCatalogMutations();
  });

  it("amplia a imagem de referência dentro do diálogo sem perder a inspeção selecionada", async () => {
    const user = userEvent.setup();
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    inspect();
    expect(
      screen
        .getByRole("img", { name: "Referência de Proteção acrílica" })
        .getAttribute("src")
    ).toBe("/manus-storage/protecao-acrilica.png");
    await user.click(
      screen.getByRole("button", {
        name: "Ampliar imagem de referência do ponto Proteção acrílica",
      })
    );
    expect(
      screen.getByRole("heading", { name: "Imagem de referência" })
    ).toBeTruthy();
    expect(
      screen
        .getByRole("img", {
          name: "Imagem de referência ampliada do ponto Proteção acrílica",
        })
        .getAttribute("src")
    ).toBe("/manus-storage/protecao-acrilica.png");
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("heading", { name: "Imagem de referência" })
    ).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Registar inspeção" })
    ).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain("Plano #42");
    expectNoCatalogMutations();
  });

  it("permite ao técnico com canOperate inspecionar sem link de configuração nem mutações nativas", async () => {
    mocks.canManage = false;
    const createEntry = createEntryMock();
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="1" />);

    expect(
      screen.queryByRole("link", { name: "Configurar rotinas e pontos" })
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: /gerir pontos|adicionar ponto|editar|eliminar|publicação/i,
      })
    ).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    inspect();
    expect(
      screen.getByText("Sem alterações na verificação anterior.")
    ).toBeTruthy();
    expect(
      screen
        .getByRole("img", { name: "Referência de Proteção acrílica" })
        .getAttribute("src")
    ).toBe("/manus-storage/protecao-acrilica.png");
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1);
    expect(createEntry.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        module: "fragile_items",
        result: "C",
        plannedTaskId: 42,
        payload: expect.objectContaining({
          fragileItemId: 9,
          state: "Íntegro",
          inspectionKind: "routine",
          evidencePhotos: [],
        }),
      })
    );
    expectNoCatalogMutations();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
  });

  it("pesquisa a cobertura por nome, área ou responsável sem alterar o horizonte", async () => {
    const user = userEvent.setup();
    setRows([
      row(),
      row({
        id: "daily",
        itemId: 11,
        name: "Janela de produção",
        location: "Produção",
        periodicity: "D",
        responsibleName: "Bruno",
        substituteName: null,
      }),
    ]);
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    await choose("Horizonte", "Mês");
    const search = screen.getByLabelText("Pesquisar cobertura");
    for (const term of ["proteção", "embalamento", "sabrina"]) {
      await user.clear(search);
      await user.type(search, term);
      expect(screen.getByText("Proteção acrílica")).toBeTruthy();
      expect(screen.queryByText("Janela de produção")).toBeNull();
      expect(screen.getByText("1 de 2 pontos/períodos visíveis")).toBeTruthy();
    }
    await user.clear(search);
    await user.type(search, "inexistente");
    expect(
      screen.getByText("Não existem pontos/períodos com estes filtros.")
    ).toBeTruthy();
    expect(screen.getByLabelText("Horizonte").textContent).toBe("Mês");
    expect(mocks.coverageInput).toEqual({
      factoryId: 1,
      referenceDate: undefined,
      horizon: "month",
    });
    expectGlobalCounts({ planned: 2, unplanned: 0, completed: 0, overdue: 0 });
  });

  it("filtra diretamente por área mantendo as contagens globais do horizonte", async () => {
    setRows([
      row(),
      row({
        id: "daily",
        itemId: 11,
        name: "Janela de produção",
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
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    await choose("Área", "Embalamento");

    expect(screen.getAllByText("Proteção acrílica")).toHaveLength(2);
    expect(screen.queryByText("Janela de produção")).toBeNull();
    expect(screen.getByText("2 de 3 pontos/períodos visíveis")).toBeTruthy();
    expectGlobalCounts({ planned: 1, unplanned: 0, completed: 1, overdue: 1 });
    await choose("Área", "Produção");
    expect(screen.getByText("Janela de produção")).toBeTruthy();
    expect(screen.queryByText("Proteção acrílica")).toBeNull();
    expect(screen.getByText("1 de 3 pontos/períodos visíveis")).toBeTruthy();
    expectGlobalCounts({ planned: 1, unplanned: 0, completed: 1, overdue: 1 });
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("permite ao técnico carregar evidência de dano mas exige ação de contenção antes de gravar", async () => {
    mocks.canManage = false;
    const user = userEvent.setup();
    const createEntry = createEntryMock();
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="1" />);
    inspect();
    await choose("Estado da inspeção", "Danificado");
    const photo = new File(["imagem do dano"], "dano.png", {
      type: "image/png",
    });
    fireEvent.change(screen.getByLabelText("Fotografia do dano"), {
      target: { files: [photo] },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("img", { name: "Evidência de dano: dano.png" })
      ).toBeTruthy()
    );
    expect(mocks.uploadDamage).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 9,
        fileName: "dano.png",
        mimeType: "image/png",
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
      })
    );

    const notes = screen.getByLabelText(
      "Ação de contenção / observações"
    ) as HTMLTextAreaElement;
    expect(notes.required).toBe(true);
    fireEvent.submit(
      screen.getByRole("button", { name: "Registar inspeção" }).closest("form")!
    );
    expect(createEntry.mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(
      "A ação de contenção é obrigatória"
    );
    await user.type(notes, "Ponto isolado para substituição.");
    await user.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1);
    expect(createEntry.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        result: "NC",
        notes: "Ponto isolado para substituição.",
        payload: expect.objectContaining({
          state: "Danificado",
          containmentAction: "Ponto isolado para substituição.",
          evidencePhotos: [
            expect.objectContaining({
              url: "/manus-storage/dano.png",
              fileName: "dano.png",
            }),
          ],
        }),
      })
    );
    expectNoCatalogMutations();
  });

  it("mantém fábrica, horizonte, área, estado e pesquisa após registar uma inspeção", async () => {
    const user = userEvent.setup();
    const createEntry = createEntryMock();
    render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        referenceDate="2026-11-27"
      />
    );
    await choose("Horizonte", "Mês");
    await choose("Área", "Embalamento");
    await choose("Estado da cobertura", "Planeados");
    await user.type(screen.getByLabelText("Pesquisar cobertura"), "proteção");
    await act(async () => {
      inspect();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(screen.getByDisplayValue("proteção")).toBeTruthy();
    expect(screen.getByLabelText("Horizonte").textContent).toBe("Mês");
    expect(screen.getByLabelText("Área").textContent).toBe("Embalamento");
    expect(screen.getByLabelText("Estado da cobertura").textContent).toBe(
      "Planeados"
    );
    expect(mocks.coverageInput).toEqual({
      factoryId: 1,
      referenceDate: new Date("2026-11-27"),
      horizon: "month",
    });
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
    expectNoCatalogMutations();
  });

  it("mantém edição, eliminação e gestão de áreas exclusivas da configuração central mesmo para RQ", () => {
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    expect(
      screen
        .getByRole("link", { name: "Configurar rotinas e pontos" })
        .getAttribute("href")
    ).toBe("/configuracao");
    for (const name of [
      /editar proteção acrílica/i,
      /eliminar proteção acrílica/i,
      /^Editar áreas$/,
      /^Fundir áreas$/,
      /^Criar área$/,
      /^Eliminar área$/,
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    inspect();
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).queryByRole("button", {
        name: /guardar alterações|eliminar ponto|guardar área/i,
      })
    ).toBeNull();
    expectNoCatalogMutations();
  });

  it("preserva no histórico tipo, período, vencimento, data real e data de registo distintos", () => {
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    inspect();
    const history = screen.getByRole("region", {
      name: "Histórico de verificações anteriores",
    });
    const entries = within(history).getAllByRole("article");
    expect(within(entries[0]).getByText("Íntegro · Rotina")).toBeTruthy();
    expect(within(entries[0]).getByText("Data real: 31/08/2026")).toBeTruthy();
    expect(entries[0].textContent).toContain(
      "Período: 24/08/2026 – 30/08/2026 · Vencimento: 28/08/2026"
    );
    const registered = within(entries[0]).getByText(/Registado em/);
    expect(registered.textContent).toContain("01/09/2026");
    expect(registered.textContent).toContain(
      "por Sabrina Esteves · Tec. Qualidade"
    );
    expect(
      within(entries[0]).getByText("Sem alterações na verificação anterior.")
    ).toBeTruthy();
    expect(within(entries[1]).getByText("Íntegro · Adicional")).toBeTruthy();
    expect(within(entries[1]).getByText("Data real: 02/09/2026")).toBeTruthy();
    expect(entries[1].textContent).toContain(
      "Sem período de rotina cumprido por esta inspeção."
    );
    expect(within(entries[1]).getByText(/Registado em/).textContent).toContain(
      "03/09/2026"
    );
  });

  it("regista adicional sem fechar o período nem associar o plano aberto ou a rotina pendente", async () => {
    mocks.canManage = false;
    const pendingRow = Object.freeze(row());
    setRows([pendingRow]);
    const createEntry = createEntryMock();
    render(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        referenceDate="2026-09-08"
        plannedTaskId={555}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspeção adicional" }));
    await choose("Ponto ativo da fábrica", /Proteção acrílica · Embalamento/);
    expect(
      screen.getByText(/não fecha, não dispensa nem desloca a rotina/)
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const input = createEntry.mutateAsync.mock.calls[0][0];
    expect(input.plannedTaskId).toBeUndefined();
    expect(input.retroactiveReason).toBeUndefined();
    expect(input.performedAt).toBe(fragileTodayKey());
    expect(input.payload).toEqual(
      expect.objectContaining({
        fragileItemId: 9,
        inspectionKind: "additional",
        routineDueDate: null,
        plannedTaskId: null,
        plannedDate: null,
        actualVerificationDate: fragileTodayKey(),
      })
    );
    expect(input.payload.periodKey).toBeUndefined();
    expect(input.payload.periodStart).toBeUndefined();
    expect(input.payload.periodEnd).toBeUndefined();
    expect(pendingRow.status).toBe("planned");
    expect(pendingRow.plannedTaskId).toBe(42);
    expectGlobalCounts({ planned: 1, unplanned: 0, completed: 0, overdue: 0 });
    expect(
      screen.getByRole("button", {
        name: /Inspecionar rotina Proteção acrílica,/,
      })
    ).toBeTruthy();
    expectNoCatalogMutations();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("sem fábrica não cria pontos ou áreas nem permite iniciar uma inspeção", () => {
    setRows([]);
    const createEntry = createEntryMock();
    render(<FragileOperationsPanel createEntry={createEntry} factoryId="" />);
    expect(
      screen.getByText(
        "Selecione uma fábrica ou linha no topo para consultar a cobertura."
      )
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Inspeção adicional",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      screen
        .getByRole("link", { name: "Configurar rotinas e pontos" })
        .getAttribute("href")
    ).toBe("/configuracao");
    fireEvent.click(screen.getByRole("button", { name: "Inspeção adicional" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(createEntry.mutateAsync).not.toHaveBeenCalled();
    expectNoCatalogMutations();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("restringe a inspeção adicional aos pontos ativos da fábrica sem um catálogo gestor duplicado", async () => {
    const user = userEvent.setup();
    const createEntry = createEntryMock();
    const rendered = render(
      <FragileOperationsPanel createEntry={createEntry} factoryId="1" />
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspeção adicional" }));
    await user.click(screen.getByLabelText("Ponto ativo da fábrica"));
    expect(
      screen.getByRole("option", { name: /Proteção acrílica/ })
    ).toBeTruthy();
    expect(
      screen.getByRole("option", { name: /Janela de produção/ })
    ).toBeTruthy();
    expect(
      screen.queryByRole("option", { name: /Janelas exterior|Ponto inativo/ })
    ).toBeNull();
    await user.click(
      screen.getByRole("option", { name: /Janela de produção/ })
    );
    expect(mocks.historyInput).toEqual({ itemId: 11 });

    setRows([
      row({
        id: "2:10:month",
        factoryId: 2,
        itemId: 10,
        name: "Janelas exterior",
        location: "Expedição",
      }),
    ]);
    rendered.rerender(
      <FragileOperationsPanel createEntry={createEntry} factoryId="2" />
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.itemsInput).toEqual({ factoryId: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Inspeção adicional" }));
    await user.click(screen.getByLabelText("Ponto ativo da fábrica"));
    expect(
      screen.getByRole("option", { name: /Janelas exterior/ })
    ).toBeTruthy();
    expect(
      screen.queryByRole("option", {
        name: /Proteção acrílica|Janela de produção|Ponto inativo/,
      })
    ).toBeNull();
    await user.click(screen.getByRole("option", { name: /Janelas exterior/ }));
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createEntry.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        factoryId: 2,
        payload: expect.objectContaining({
          fragileItemId: 10,
          inspectionKind: "additional",
        }),
      })
    );
    expectNoCatalogMutations();
  });

  it("mantém um único cabeçalho e a descrição correta do calendário mensal sem texto legado duplicado", () => {
    const createEntry = createEntryMock();
    const rendered = render(
      <FragileOperationsPanel createEntry={createEntry} factoryId="1" />
    );
    expect(screen.getAllByRole("heading", { name: "Quebráveis" })).toHaveLength(
      1
    );
    expect(
      screen.getByRole("heading", { name: "Quebráveis" }).closest("header")
        ?.className
    ).toContain("flex");
    expect(
      screen.getAllByRole("heading", { name: "Cobertura de rotinas" })
    ).toHaveLength(1);
    expect(
      screen.getByText(
        "Pontos diários vencem em dias úteis; S no último dia útil da semana, Q no fecho do ciclo fixo de 14 dias e M no último dia útil do mês."
      )
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Inspeções pendentes e cobertura dos períodos de rotina. Inspeções adicionais não dispensam a rotina."
      )
    ).toBeTruthy();
    expect(
      screen.queryByText(
        "Pontos diários vencem em dias úteis; pontos S, Q e M são verificados à sexta-feira."
      )
    ).toBeNull();
    expect(screen.queryByText("Pendências e catálogo")).toBeNull();
    expect(screen.queryByText("Código de risco:")).toBeNull();

    rendered.rerender(
      <FragileOperationsPanel
        createEntry={createEntry}
        factoryId="1"
        showHeader={false}
      />
    );
    expect(screen.queryByRole("heading", { name: "Quebráveis" })).toBeNull();
    expect(
      screen.getAllByRole("heading", { name: "Cobertura de rotinas" })
    ).toHaveLength(1);
  });

  it("filtra por estado da cobertura em vez dos antigos filtros de risco sem reduzir contagens globais", async () => {
    setRows([
      row(),
      row({
        id: "unplanned",
        itemId: 11,
        name: "Janela por planear",
        location: "Produção",
        status: "unplanned",
        plannedTaskId: undefined,
      }),
      row({ id: "completed", name: "Proteção concluída", status: "completed" }),
      row({
        id: "overdue",
        name: "Proteção em atraso",
        status: "overdue",
        dueDate: "2026-10-30",
        legacyPlan: true,
      }),
    ]);
    render(
      <FragileOperationsPanel createEntry={createEntryMock()} factoryId="1" />
    );
    expect(
      screen.queryByRole("button", { name: /^(Moderado|Elevado)$/ })
    ).toBeNull();
    for (const [status, name] of [
      ["Planeados", "Proteção acrílica"],
      ["Por planear", "Janela por planear"],
      ["Concluídos", "Proteção concluída"],
      ["Em atraso", "Proteção em atraso"],
    ]) {
      await choose("Estado da cobertura", status);
      const list = screen.getByRole("list", {
        name: "Pontos e períodos de rotina",
      });
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      expect(within(list).getByRole("heading", { name })).toBeTruthy();
      expect(screen.getByText("1 de 4 pontos/períodos visíveis")).toBeTruthy();
      expectGlobalCounts({
        planned: 1,
        unplanned: 1,
        completed: 1,
        overdue: 1,
      });
    }
    expect(screen.getByText("Plano anterior")).toBeTruthy();
    expect(mocks.publish).not.toHaveBeenCalled();
    expectNoCatalogMutations();
  });
});
