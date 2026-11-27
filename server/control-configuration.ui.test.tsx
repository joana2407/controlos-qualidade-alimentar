// @vitest-environment jsdom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIGURABLE_CONTROL_MODULES,
  CONTROL_CONFIGURATION_GUIDES,
  type ConfigurableControlModule,
  type ControlCatalog,
} from "../shared/control-catalog";

const mocks = vi.hoisted(() => ({
  canManage: true,
  catalogQuery: vi.fn(),
  historyQuery: vi.fn(),
  metadataQuery: vi.fn(),
  mutate: vi.fn(),
  invalidate: vi.fn(),
  setData: vi.fn(),
  refetch: vi.fn(),
  success: vi.fn(),
  errorToast: vi.fn(),
  catalogLoading: false,
  metadataLoading: false,
  historyLoading: false,
  pending: false,
  catalogError: null as { message: string } | null,
  metadataError: null as { message: string } | null,
  historyError: null as { message: string } | null,
  factories: [
    { id: 1, name: "Fábrica 1" },
    { id: 2, name: "Fábrica 2" },
  ],
  history: [] as unknown[],
  catalogs: {} as Record<string, unknown>,
  saveOptions: null as {
    onSuccess: (catalog: unknown) => Promise<void>;
    onError: (error: { message: string; data?: { code: string } }) => void;
  } | null,
}));
vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({ canManage: mocks.canManage }),
}));
vi.mock("sonner", () => ({
  toast: { success: mocks.success, error: mocks.errorToast },
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      invalidate: mocks.invalidate,
      controlConfiguration: { catalog: { setData: mocks.setData } },
    }),
    quality: {
      metadata: {
        useQuery: () => {
          mocks.metadataQuery();
          return {
            data: { factories: mocks.factories },
            isLoading: mocks.metadataLoading,
            error: mocks.metadataError,
            refetch: mocks.refetch,
          };
        },
      },
    },
    controlConfiguration: {
      catalog: {
        useQuery: (input: { module: string }) => {
          mocks.catalogQuery(input);
          return {
            data: mocks.catalogs[input.module],
            isLoading: mocks.catalogLoading,
            error: mocks.catalogError,
            refetch: mocks.refetch,
          };
        },
      },
      history: {
        useQuery: (input: { module: string }) => {
          mocks.historyQuery(input);
          return {
            data: mocks.history,
            isLoading: mocks.historyLoading,
            error: mocks.historyError,
            refetch: mocks.refetch,
          };
        },
      },
      save: {
        useMutation: (options: typeof mocks.saveOptions) => {
          mocks.saveOptions = options;
          return { mutate: mocks.mutate, isPending: mocks.pending };
        },
      },
    },
  },
}));

import ControlConfigurationPanel, {
  controlConfigurationErrors,
  controlConfigurationPreview,
} from "../client/src/components/quality/ControlConfigurationPanel";

function fixture(module: ConfigurableControlModule = "bphf"): ControlCatalog {
  return {
    module,
    revision: 7,
    areas: [
      { id: "area-1", name: "Produção", factoryIds: [1], active: true },
      { id: "area-2", name: "Embalagem", factoryIds: [2], active: true },
      {
        id: "area-old",
        name: "Armazém antigo",
        factoryIds: [1],
        active: false,
      },
    ],
    points: [
      {
        id: "Higienização das mãos dos manipuladores",
        label: "Higiene das mãos",
        section: "BPHF",
        areaIds: ["area-1"],
        factoryIds: [1],
        active: true,
      },
      {
        id: "point-2",
        label: "Verificar embalagem",
        section: "Embalagem",
        areaIds: ["area-2"],
        factoryIds: [2],
        active: true,
      },
      {
        id: "point-old",
        label: "Ponto antigo",
        section: "Arquivo",
        areaIds: ["area-old"],
        factoryIds: [1],
        active: false,
        implementedControls: "Preservar campo existente",
        limit: -18,
      },
    ],
  };
}
function chooseModule(module: ConfigurableControlModule) {
  fireEvent.change(screen.getByLabelText("Módulo"), {
    target: { value: module },
  });
}
function editPoint(label = "Higiene das mãos") {
  fireEvent.click(
    screen.getByRole("button", { name: `Editar ponto ${label}` })
  );
  return screen.getByRole("dialog");
}
function apply() {
  fireEvent.click(screen.getByRole("button", { name: "Aplicar ao rascunho" }));
}
function saveDraft() {
  fireEvent.change(screen.getByLabelText("Motivo da alteração (obrigatório)"), {
    target: { value: "Nova especificação aprovada" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Guardar configuração" }));
}
function scopedFixture(
  module: ConfigurableControlModule,
  parameters: object = {}
): ControlCatalog {
  return {
    module,
    revision: 4,
    areas: [{ id: "a", name: "Categoria A", factoryIds: [1, 2], active: true }],
    points: [
      {
        id: "stable-point",
        label: "Critério existente",
        section: "Categoria A",
        areaIds: ["a"],
        factoryIds: [1, 2],
        active: true,
        ...parameters,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canManage = true;
  mocks.catalogLoading = false;
  mocks.metadataLoading = false;
  mocks.historyLoading = false;
  mocks.pending = false;
  mocks.catalogError = null;
  mocks.metadataError = null;
  mocks.historyError = null;
  mocks.history = [];
  mocks.saveOptions = null;
  mocks.factories = [
    { id: 1, name: "Fábrica 1" },
    { id: 2, name: "Fábrica 2" },
  ];
  mocks.catalogs = Object.fromEntries(
    CONFIGURABLE_CONTROL_MODULES.map(module => [module, fixture(module)])
  );
  mocks.invalidate.mockResolvedValue(undefined);
  mocks.refetch.mockResolvedValue({});
  window.history.replaceState({}, "", "/configuration");
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("painel RQ de configuração de controlos", () => {
  it("bloqueia técnicos e consultas sem montar quaisquer hooks de dados", () => {
    mocks.canManage = false;
    render(<ControlConfigurationPanel />);
    expect(
      screen.getByText(/reservada à Responsável de Qualidade/)
    ).toBeTruthy();
    expect(mocks.metadataQuery).not.toHaveBeenCalled();
    expect(mocks.catalogQuery).not.toHaveBeenCalled();
    expect(mocks.historyQuery).not.toHaveBeenCalled();
  });

  it("consulta só o módulo selecionado e apresenta os 12 módulos e o atalho local de Processos", () => {
    render(<ControlConfigurationPanel />);
    expect(
      new Set(mocks.catalogQuery.mock.calls.map(([input]) => input.module))
    ).toEqual(new Set(["bphf"]));
    expect(
      screen.getByLabelText("Módulo").querySelectorAll("option")
    ).toHaveLength(12);
    const shortcut = screen.getByRole("link", {
      name: "Gerir produtos, fases e pontos",
    });
    expect(shortcut.getAttribute("href")).toBe(
      "/checklist-processos?configure=1"
    );
    expect(
      screen.getByText(/guardados localmente neste navegador/)
    ).toBeTruthy();
    expect(screen.getByText(/apenas a novos planos/)).toBeTruthy();
    expect(
      screen.getByText(CONTROL_CONFIGURATION_GUIDES.bphf.suggestions[0])
    ).toBeTruthy();
    chooseModule("temperature_controls");
    expect(mocks.catalogQuery.mock.lastCall?.[0]).toEqual({
      module: "temperature_controls",
    });
    expect(
      mocks.catalogQuery.mock.calls.some(
        ([input]) => input.module === "sensory"
      )
    ).toBe(false);
  });

  it("abre o módulo indicado por control= sem consultar outros catálogos", () => {
    window.history.replaceState({}, "", "/configuration?control=food_defense");
    render(<ControlConfigurationPanel />);
    expect((screen.getByLabelText("Módulo") as HTMLSelectElement).value).toBe(
      "food_defense"
    );
    expect(
      new Set(mocks.catalogQuery.mock.calls.map(([input]) => input.module))
    ).toEqual(new Set(["food_defense"]));
  });

  it("filtra por fábrica, ativos/inativos e pesquisa", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.change(screen.getByLabelText("Fábrica"), {
      target: { value: "1" },
    });
    expect(
      screen.queryByRole("article", { name: "Ponto Verificar embalagem" })
    ).toBeNull();
    expect(
      screen.getByRole("article", { name: "Ponto Higiene das mãos" })
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Estado"), {
      target: { value: "inactive" },
    });
    expect(
      screen.getByRole("article", { name: "Ponto Ponto antigo" })
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Pesquisar áreas ou pontos"), {
      target: { value: "sem resultado" },
    });
    expect(
      screen.getByText("Nenhum ponto corresponde aos filtros.")
    ).toBeTruthy();
  });

  it("desativa e reativa logicamente preservando todo o catálogo e os campos antigos", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Higiene das mãos" })
    );
    fireEvent.change(screen.getByLabelText("Estado"), {
      target: { value: "inactive" },
    });
    expect(
      screen.getByRole("button", { name: "Reativar ponto Higiene das mãos" })
    ).toBeTruthy();
    saveDraft();
    const payload = mocks.mutate.mock.lastCall?.[0];
    expect(payload.expectedRevision).toBe(7);
    expect(payload.reason).toBe("Nova especificação aprovada");
    expect(payload.catalog.points).toHaveLength(3);
    expect(payload.catalog.areas).toHaveLength(3);
    expect(payload.catalog.points[0].active).toBe(false);
    expect(payload.catalog.points[2]).toEqual(fixture().points[2]);
    fireEvent.click(
      screen.getByRole("button", { name: "Reativar ponto Higiene das mãos" })
    );
    saveDraft();
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points[0].active).toBe(true);
    expect(fixture().points[0].active).toBe(true);
  });

  it("mantém ID BPHF readonly e exige motivo antes de enviar o rascunho integral", () => {
    render(<ControlConfigurationPanel />);
    const dialog = editPoint();
    const id = within(dialog).getByLabelText(
      "ID (só de leitura)"
    ) as HTMLInputElement;
    expect(id.readOnly).toBe(true);
    expect(id.value).toBe("Higienização das mãos dos manipuladores");
    fireEvent.change(within(dialog).getByLabelText("Designação do ponto"), {
      target: { value: "Higiene das mãos atualizada" },
    });
    apply();
    const button = screen.getByRole("button", {
      name: "Guardar configuração",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.mutate).not.toHaveBeenCalled();
    saveDraft();
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points[0]).toMatchObject({
      id: "Higienização das mãos dos manipuladores",
      label: "Higiene das mãos atualizada",
      section: "BPHF",
      areaIds: ["area-1"],
      factoryIds: [1],
    });
  });

  it("cria área e ponto com new-UUID e atribuições explícitas, nunca IDs novos para objetos antigos", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.change(screen.getByLabelText("Fábrica"), {
      target: { value: "1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Criar área" }));
    const areaDialog = screen.getByRole("dialog");
    const areaId = (
      within(areaDialog).getByLabelText(
        "ID (só de leitura)"
      ) as HTMLInputElement
    ).value;
    expect(areaId).toMatch(/^new-[0-9a-f-]{36}$/);
    fireEvent.change(within(areaDialog).getByLabelText("Nome da área"), {
      target: { value: "Linha nova" },
    });
    apply();
    fireEvent.click(screen.getByRole("button", { name: "Criar ponto" }));
    const dialog = screen.getByRole("dialog");
    expect(
      (within(dialog).getByLabelText("ID (só de leitura)") as HTMLInputElement)
        .value
    ).toMatch(/^new-[0-9a-f-]{36}$/);
    fireEvent.change(within(dialog).getByLabelText("Designação do ponto"), {
      target: { value: "Verificação nova" },
    });
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: /Linha nova/ })
    );
    apply();
    saveDraft();
    const catalog = mocks.mutate.mock.lastCall?.[0].catalog as ControlCatalog;
    expect(catalog.areas.find(area => area.id === areaId)).toMatchObject({
      name: "Linha nova",
      factoryIds: [1],
      active: true,
    });
    expect(
      catalog.points.find(point => point.label === "Verificação nova")
    ).toMatchObject({ areaIds: [areaId], factoryIds: [1], active: true });
    expect(catalog.points[0].id).toBe(fixture().points[0].id);
    expect(catalog.points[2]).toEqual(fixture().points[2]);
  });

  it("impede designações repetidas na mesma fábrica incluindo um ponto inativo", () => {
    render(<ControlConfigurationPanel />);
    const dialog = editPoint();
    fireEvent.change(within(dialog).getByLabelText("Designação do ponto"), {
      target: { value: " Ponto   antigo " },
    });
    apply();
    expect(within(dialog).getByRole("alert").textContent).toMatch(
      /repetida na mesma fábrica/
    );
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("pede confirmação para trocar de módulo ou fábrica com alterações por guardar", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Higiene das mãos" })
    );
    vi.mocked(window.confirm).mockReturnValue(false);
    chooseModule("weekly_checklist");
    expect((screen.getByLabelText("Módulo") as HTMLSelectElement).value).toBe(
      "bphf"
    );
    expect(
      mocks.catalogQuery.mock.calls.some(
        ([input]) => input.module === "weekly_checklist"
      )
    ).toBe(false);
    fireEvent.change(screen.getByLabelText("Fábrica"), {
      target: { value: "2" },
    });
    expect((screen.getByLabelText("Fábrica") as HTMLSelectElement).value).toBe(
      "0"
    );
    vi.mocked(window.confirm).mockReturnValue(true);
    chooseModule("weekly_checklist");
    expect((screen.getByLabelText("Módulo") as HTMLSelectElement).value).toBe(
      "weekly_checklist"
    );
    expect(
      screen.getByText("Sem alterações no catálogo por guardar.")
    ).toBeTruthy();
  });

  it("conserva o rascunho num conflito de revisão e permite recarregamento explícito", async () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Higiene das mãos" })
    );
    saveDraft();
    mocks.mutate.mockImplementationOnce(() => {});
    await waitFor(() => expect(mocks.saveOptions).not.toBeNull());
    const { act } = await import("@testing-library/react");
    act(() =>
      mocks.saveOptions?.onError({
        message: "Catálogo alterado por outra pessoa",
        data: { code: "CONFLICT" },
      })
    );
    expect(screen.getByText(/Conflito de revisão:/)).toBeTruthy();
    expect(
      screen.getByText("Existem alterações no rascunho por guardar.")
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Recarregar catálogo" })
    );
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalled());
    expect(window.confirm).toHaveBeenCalledWith(
      expect.stringContaining("Descartar todas")
    );
  });

  it("atualiza a revisão devolvida e invalida todas as consultas operacionais após gravar", async () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Higiene das mãos" })
    );
    saveDraft();
    const saved = { ...mocks.mutate.mock.lastCall?.[0].catalog, revision: 8 };
    const { act } = await import("@testing-library/react");
    await act(async () => {
      mocks.catalogs.bphf = saved;
      await mocks.saveOptions?.onSuccess(saved);
    });
    expect(mocks.setData).toHaveBeenCalledWith({ module: "bphf" }, saved);
    expect(mocks.invalidate).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Revisão 8")).toBeTruthy();
    expect(
      screen.getByText("Sem alterações no catálogo por guardar.")
    ).toBeTruthy();
    expect(mocks.success).toHaveBeenCalledWith(
      expect.stringContaining("histórico foi preservado")
    );
  });

  it("mostra motivo, autor changedByName e createdAt do histórico", () => {
    mocks.history = [
      {
        revision: 6,
        reason: "Equipamento retirado de serviço",
        changedByName: "Joana",
        createdAt: new Date("2026-11-27T10:00:00Z"),
      },
    ];
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Histórico de revisões" })
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Revisão 6")).toBeTruthy();
    expect(
      within(dialog).getByText("Equipamento retirado de serviço")
    ).toBeTruthy();
    expect(within(dialog).getByText(/Joana/)).toBeTruthy();
    expect(dialog.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-11-27T10:00:00.000Z"
    );
  });

  it("pré-visualiza somente combinações aplicáveis sem publicar", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Pré-visualizar novo plano" })
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("2 combinações aplicáveis")).toBeTruthy();
    expect(
      within(dialog).getByRole("table").querySelectorAll("tbody tr")
    ).toHaveLength(2);
    expect(within(dialog).queryByText("Ponto antigo")).toBeNull();
    expect(within(dialog).getByText(/não publica um plano/)).toBeTruthy();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("abre e fecha o diálogo por teclado mantendo foco utilizável", async () => {
    render(<ControlConfigurationPanel />);
    const user = userEvent.setup();
    const button = screen.getByRole("button", {
      name: "Editar ponto Higiene das mãos",
    });
    button.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each([
    ["sensory", { weight: 100 }, "Peso do critério (%)", "25", "weight", 25],
    [
      "temperature_controls",
      { limit: -18 },
      "Limite máximo de temperatura (°C)",
      "-20",
      "limit",
      -20,
    ],
    [
      "dispatch_control",
      { limit: 25, vehicleLimit: 25 },
      "Limite máximo do veículo (°C)",
      "12",
      "vehicleLimit",
      12,
    ],
    [
      "fragile_items",
      { periodicity: "M", riskLevel: 1, itemType: "Vidro" },
      "Nível de risco",
      "3",
      "riskLevel",
      3,
    ],
    [
      "food_defense",
      { implementedControls: "Acesso limitado" },
      "Controlos implementados",
      "Acesso autorizado e registado",
      "implementedControls",
      "Acesso autorizado e registado",
    ],
  ] as const)(
    "edita os parâmetros de %s sem atributos arbitrários",
    (module, parameters, label, value, field, expected) => {
      mocks.catalogs[module] = scopedFixture(module, parameters);
      if (module === "fragile_items") {
        const catalog = mocks.catalogs[module] as ControlCatalog;
        catalog.areas[0].factoryIds = [1];
        catalog.points[0].factoryIds = [1];
      }
      window.history.replaceState({}, "", `/configuration?control=${module}`);
      render(<ControlConfigurationPanel />);
      const dialog = editPoint("Critério existente");
      fireEvent.change(within(dialog).getByLabelText(label), {
        target: { value },
      });
      apply();
      if (module === "sensory") {
        expect(screen.getAllByText(/totalizam 25%/)).toHaveLength(2);
        const secondDialog = editPoint("Critério existente");
        expect(
          (within(secondDialog).getByLabelText(label) as HTMLInputElement).value
        ).toBe("25");
        fireEvent.change(within(secondDialog).getByLabelText(label), {
          target: { value: "100" },
        });
        apply();
      }
      saveDraft();
      const point = mocks.mutate.mock.lastCall?.[0].catalog.points[0];
      expect(point[field]).toBe(module === "sensory" ? 100 : expected);
      expect(point.id).toBe("stable-point");
      expect(point.attributes).toBeUndefined();
      expect(point.areaIds).toEqual(["a"]);
      expect(point.factoryIds).toEqual(
        module === "fragile_items" ? [1] : [1, 2]
      );
    }
  );

  it("liga uma análise à categoria e define section com o seu nome; renomear categoria acompanha os testes", () => {
    const catalog = scopedFixture("internal_analysis", { method: "rapid" });
    catalog.areas.push({
      id: "new-cat",
      name: "Novo alergénio",
      active: true,
      factoryIds: [1, 2],
    });
    mocks.catalogs.internal_analysis = catalog;
    window.history.replaceState(
      {},
      "",
      "/configuration?control=internal_analysis"
    );
    render(<ControlConfigurationPanel />);
    let dialog = editPoint("Critério existente");
    fireEvent.change(within(dialog).getByLabelText("Categoria"), {
      target: { value: "new-cat" },
    });
    expect(
      (
        within(dialog).getByLabelText(
          "Secção (definida pela categoria)"
        ) as HTMLInputElement
      ).readOnly
    ).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Método de análise"), {
      target: { value: "elisa" },
    });
    apply();
    fireEvent.click(
      screen.getByRole("button", { name: "Editar área Novo alergénio" })
    );
    dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nome da área"), {
      target: { value: "Categoria aprovada" },
    });
    apply();
    saveDraft();
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points[0]).toMatchObject({
      section: "Categoria aprovada",
      areaIds: ["new-cat"],
      method: "elisa",
    });
    expect(
      Array.from(
        screen.getByLabelText("Módulo").querySelectorAll("option")
      ).every(option => Boolean(option.value))
    ).toBe(true);
  });

  it("sincroniza uma linha de metais com a área correspondente sem apagar objetos", () => {
    mocks.catalogs.metal_detectors = {
      module: "metal_detectors",
      revision: 2,
      areas: [{ id: "11", name: "Linha A", factoryIds: [1], active: true }],
      points: [
        {
          id: "11",
          label: "Linha A",
          section: "Detetores de metais",
          areaIds: ["11"],
          factoryIds: [1],
          active: true,
        },
      ],
    };
    window.history.replaceState(
      {},
      "",
      "/configuration?control=metal_detectors"
    );
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Editar ponto Linha A" })
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nome da área"), {
      target: { value: "Linha B" },
    });
    apply();
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Linha B" })
    );
    saveDraft();
    const catalog = mocks.mutate.mock.lastCall?.[0].catalog;
    expect(catalog.points[0]).toMatchObject({
      id: "11",
      label: "Linha B",
      active: false,
      areaIds: ["11"],
    });
    expect(catalog.areas[0]).toMatchObject({
      id: "11",
      name: "Linha B",
      active: false,
    });
  });
});

describe("estados e validações da configuração", () => {
  it("bloqueia seletores e operações de escrita durante a gravação", () => {
    mocks.pending = true;
    render(<ControlConfigurationPanel />);
    expect(
      (screen.getByLabelText("Módulo") as HTMLSelectElement).disabled
    ).toBe(true);
    expect(
      (screen.getByLabelText("Fábrica") as HTMLSelectElement).disabled
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Criar área" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Desativar ponto Higiene das mãos",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(screen.getByRole("button", { name: "A guardar…" })).toBeTruthy();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it("mantém critérios BPHF sem atribuições legadas sem inventar áreas", () => {
    const catalog = fixture();
    catalog.areas = [];
    catalog.points = [
      { ...catalog.points[0], areaIds: [], factoryIds: [1, 2] },
    ];
    expect(controlConfigurationErrors(catalog, mocks.factories)).toEqual([]);
    expect(controlConfigurationPreview(catalog, mocks.factories)).toEqual([]);
  });
  it("desativar uma área conserva objetos e exige resolver pontos ativos ainda atribuídos", () => {
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar área Produção" })
    );
    expect(
      screen.getByText(
        /O ponto ativo «Higiene das mãos» está atribuído a uma área inativa/
      )
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Guardar configuração",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Desativar ponto Higiene das mãos" })
    );
    saveDraft();
    expect(mocks.mutate.mock.lastCall?.[0].catalog.areas).toHaveLength(3);
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points).toHaveLength(3);
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points[0].areaIds).toEqual([
      "area-1",
    ]);
  });
  it("usa BPHF para um módulo URL inválido sem consultar catálogos inexistentes", () => {
    window.history.replaceState({}, "", "/configuration?control=not-a-module");
    render(<ControlConfigurationPanel />);
    expect((screen.getByLabelText("Módulo") as HTMLSelectElement).value).toBe(
      "bphf"
    );
    expect(mocks.catalogQuery.mock.lastCall?.[0]).toEqual({ module: "bphf" });
  });
  it.each(["metadataLoading", "catalogLoading"] as const)(
    "apresenta loading de %s",
    flag => {
      mocks[flag] = true;
      render(<ControlConfigurationPanel />);
      expect(screen.getByRole("status").textContent).toMatch(/A carregar/);
      expect(
        screen.queryByRole("button", { name: "Guardar configuração" })
      ).toBeNull();
    }
  );
  it.each(["metadataError", "catalogError"] as const)(
    "apresenta erro recuperável de %s",
    flag => {
      mocks[flag] = { message: "Ligação indisponível" };
      render(<ControlConfigurationPanel />);
      expect(screen.getByRole("alert").textContent).toContain(
        "Ligação indisponível"
      );
      fireEvent.click(screen.getByRole("button", { name: /Tentar/ }));
      expect(mocks.refetch).toHaveBeenCalled();
    }
  );
  it("não consulta catálogos quando não existem fábricas", () => {
    mocks.factories = [];
    render(<ControlConfigurationPanel />);
    expect(screen.getByText(/Não existem fábricas disponíveis/)).toBeTruthy();
    expect(mocks.catalogQuery).not.toHaveBeenCalled();
  });
  it("permite iniciar um catálogo vazio pelas áreas e explica preview sem combinações", () => {
    mocks.catalogs.bphf = {
      module: "bphf",
      revision: 0,
      areas: [],
      points: [],
    };
    render(<ControlConfigurationPanel />);
    expect(screen.getByText(/Ainda não existem áreas/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Criar ponto" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Pré-visualizar novo plano" })
    );
    expect(screen.getByText(/Nenhuma combinação aplicável/)).toBeTruthy();
  });
  it("mostra erro e vazio do histórico sem impedir edição do catálogo", () => {
    mocks.historyError = { message: "Histórico indisponível" };
    const { unmount } = render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Histórico de revisões" })
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Histórico indisponível"
    );
    unmount();
    mocks.historyError = null;
    render(<ControlConfigurationPanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "Histórico de revisões" })
    );
    expect(
      screen.getByText("Não existem revisões guardadas para este módulo.")
    ).toBeTruthy();
  });
  it("exclui interseções inválidas, áreas inativas e pontos inativos do preview", () => {
    const catalog = fixture();
    catalog.points.push({
      id: "cross",
      label: "Não aplicável",
      section: "",
      active: true,
      factoryIds: [1],
      areaIds: ["area-2"],
    });
    const rows = controlConfigurationPreview(catalog, mocks.factories);
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.point.label)).not.toContain("Não aplicável");
    expect(
      controlConfigurationPreview(catalog, mocks.factories, 2)
    ).toHaveLength(1);
  });
  it("verifica total sensorial de todas as fábricas mesmo quando uma está filtrada e aceita zero pontos ativos", () => {
    const catalog = scopedFixture("sensory", { weight: 90 });
    expect(controlConfigurationErrors(catalog, mocks.factories)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Fábrica 1"),
        expect.stringContaining("Fábrica 2"),
      ])
    );
    catalog.points[0].active = false;
    expect(controlConfigurationErrors(catalog, mocks.factories)).toEqual([]);
    expect(controlConfigurationPreview(catalog, mocks.factories)).toHaveLength(
      0
    );
  });
});

describe("campos de rotina fixa no painel central RQ", () => {
  it("edita referência quinzenal, início e antecipação sem mudar o ID estável", () => {
    const catalog = scopedFixture("fragile_items", {
      periodicity: "Q",
      riskLevel: 2,
      itemType: "Vidro",
    });
    catalog.areas[0].factoryIds = [1];
    catalog.points[0].factoryIds = [1];
    mocks.catalogs.fragile_items = catalog;
    window.history.replaceState({}, "", "/configuration?control=fragile_items");
    render(<ControlConfigurationPanel />);
    const dialog = editPoint("Critério existente");
    fireEvent.change(
      within(dialog).getByLabelText("Referência do fecho quinzenal"),
      { target: { value: "2026-11-27" } }
    );
    fireEvent.change(
      within(dialog).getByLabelText("Início das novas rotinas"),
      { target: { value: "2026-11-27" } }
    );
    fireEvent.change(
      within(dialog).getByLabelText("Antecipação autorizada (dias úteis)"),
      { target: { value: "2" } }
    );
    expect(
      within(dialog).getByLabelText("Responsável pela rotina")
    ).toBeTruthy();
    expect(within(dialog).getByLabelText("Substituto")).toBeTruthy();
    apply();
    saveDraft();
    expect(mocks.mutate.mock.lastCall?.[0].catalog.points[0]).toMatchObject({
      id: "stable-point",
      routineAnchorDate: "2026-11-27",
      routineEffectiveFrom: "2026-11-27",
      anticipationBusinessDays: 2,
    });
  });
  it("avisa de datas inválidas, antecipação fora de limite e substituto igual ao responsável", () => {
    const catalog = scopedFixture("fragile_items", {
      periodicity: "M",
      riskLevel: 2,
      itemType: "Vidro",
    });
    catalog.areas[0].factoryIds = [1];
    catalog.points[0].factoryIds = [1];
    Object.assign(catalog.points[0], {
      routineAnchorDate: "2026-02-30",
      anticipationBusinessDays: 11,
      responsibleProfileId: 9,
      substituteProfileId: 9,
    });
    const errors = controlConfigurationErrors(catalog, mocks.factories);
    expect(errors.some(error => /data de rotina válida/.test(error))).toBe(
      true
    );
    expect(errors.some(error => /entre 0 e 10/.test(error))).toBe(true);
    expect(errors.some(error => /devem ser diferentes/.test(error))).toBe(true);
  });
});
