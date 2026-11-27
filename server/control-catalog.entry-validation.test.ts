import { describe, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import type { CatalogPoint, ConfigurableControlModule, ControlCatalog } from "../shared/control-catalog";
import { normalizeCatalogEntry, type CatalogEntryInput } from "./control-catalog.entry-validation";

function fixture(module: ConfigurableControlModule, params: Partial<CatalogPoint> = {}): ControlCatalog {
  return {
    module,
    revision: 2,
    areas: [
      { id: "a1", name: "Produção", factoryIds: [1], active: true },
      { id: "a2", name: "Expedição", factoryIds: [2], active: true },
      { id: "a3", name: "Embalagem", factoryIds: [1], active: true },
    ],
    points: [
      { id: "p1", label: "Ponto aprovado", section: "Produção", areaIds: ["a1"], factoryIds: [1], active: true, ...params },
      { id: "p2", label: "Ponto de outra fábrica", section: "Expedição", areaIds: ["a2"], factoryIds: [2], active: true, ...params },
      { id: "disabled", label: "Ponto desativado", section: "Produção", areaIds: ["a1"], factoryIds: [1], active: false, ...params },
    ],
  };
}
function entry(module: ConfigurableControlModule, payload: Record<string, unknown> = {}, extra: Partial<CatalogEntryInput> = {}): CatalogEntryInput {
  return { catalog: fixture(module), factoryId: 1, area: "Produção", payload, result: "C", title: "Título enviado pelo cliente", ...extra };
}
function sensory(scores: Record<string, unknown> = { p1: 3 }, extra: Partial<CatalogEntryInput> = {}) {
  return entry("sensory", { product: " Pão ", lot: " L1 ", validity: "2026-12-20", scores }, { catalog: fixture("sensory", { weight: 100 }), ...extra });
}
function temperature(row: Record<string, unknown> = { id: "p1", temperature: -19 }, extra: Partial<CatalogEntryInput> = {}) {
  return entry("temperature_controls", { equipment: [row] }, { catalog: fixture("temperature_controls", { limit: -18 }), ...extra });
}
const sample = (extra: Record<string, unknown> = {}) => ({ product: "Produto", client: "Cliente", lot: "L1", result: "negative", ...extra });
function analysis(payload: Record<string, unknown> = { testIds: ["p1"], samples: [sample()] }, extra: Partial<CatalogEntryInput> = {}) {
  return entry("internal_analysis", payload, { factoryId: null, catalog: fixture("internal_analysis", { method: "rapid" }), ...extra });
}
function expectBad(input: CatalogEntryInput, match?: RegExp) {
  try {
    normalizeCatalogEntry(input);
    throw new Error("A entrada inválida foi aceite.");
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: "BAD_REQUEST" });
    if (match) expect((error as TRPCError).message).toMatch(match);
  }
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

describe("normalizeCatalogEntry: controlo sensorial", () => {
  it("recalcula os pesos, snapshot e resultado ignorando valores forjados", () => {
    const input = sensory({ p1: 2 });
    Object.assign(input.payload, { weights: { "Ponto aprovado": "0%" }, calculation: { percentage: 100, scoreOnFive: 5 }, conformityThreshold: 0, criteria: [{ id: "inventado", label: "Forjado", weight: 100, score: 5 }], collaboratorId: 71, collaboratorName: "Maria", evidencePhotos: [{ url: "foto" }], plannedTaskId: 9 });
    input.notes = "Aroma anormal";
    const output = normalizeCatalogEntry(input);
    expect(output.result).toBe("NC");
    expect(output.title).toBe("Controlo sensorial — Pão");
    expect(output.payload).toMatchObject({ product: "Pão", lot: "L1", weights: { "Ponto aprovado": "100%" }, calculation: { scoreOnFive: 2, percentage: 40 }, conformityThreshold: 50, criteria: [{ id: "p1", label: "Ponto aprovado", weight: 100, score: 2 }], collaboratorId: 71, collaboratorName: "Maria", evidencePhotos: [{ url: "foto" }], plannedTaskId: 9 });
  });
  it("aceita IDs dinâmicos e o limiar de exatamente 50%", () => {
    const catalog = fixture("sensory", { weight: 50 });
    catalog.points.push({ ...catalog.points[0]!, id: "aroma-novo", label: "Aroma", weight: 50 });
    const output = normalizeCatalogEntry(sensory({ p1: 2, "aroma-novo": 3 }, { catalog }));
    expect(output.result).toBe("C");
    expect(output.payload.calculation).toEqual({ scoreOnFive: 2.5, percentage: 50 });
    expect(output.payload.weights).toEqual({ "Ponto aprovado": "50%", Aroma: "50%" });
  });
  it.each([{ p1: 0 }, { p1: 6 }, { p1: 2.5 }, { p1: "3" }, { p1: Number.NaN }, { p1: Number.POSITIVE_INFINITY }, {}, { p1: 3, extra: 5 }, { p2: 3 }, { disabled: 3 }])("rejeita pontuações incompletas, desconhecidas ou inválidas: %j", scores => {
    expectBad(sensory(scores));
  });
  it("exige produto, lote e validade mesmo com resultado C", () => {
    for (const field of ["product", "lot", "validity"]) {
      const input = sensory();
      input.payload[field] = " ";
      expectBad(input, /obrigatório/);
    }
  });
  it("exige observações quando o resultado recalculado é NC", () => {
    expectBad(sensory({ p1: 1 }, { notes: "   " }), /observações/);
  });
  it("rejeita áreas externas e configurações cujos pesos não somam 100", () => {
    expectBad(sensory({ p1: 3 }, { area: "Expedição" }), /área/);
    expectBad(sensory({ p1: 3 }, { catalog: fixture("sensory", { weight: 10 }) }), /100%/);
    expectBad(sensory({ p1: 3 }, { factoryId: null }), /fábrica/);
  });
  it("preserva apenas o formato histórico sem campos dinâmicos em revisão zero", () => {
    const catalog = fixture("sensory", { weight: 100 });
    catalog.revision = 0;
    const input = entry("sensory", { product: "Registo antigo", collaboratorId: 7 }, { catalog, area: "Controlo sensorial" });
    expect(normalizeCatalogEntry(input)).toEqual({ payload: input.payload, result: "C", title: input.title, area: input.area });
    expectBad({ ...input, catalog: { ...catalog, revision: 1 } });
    expectBad({ ...input, payload: { ...input.payload, scores: {} } });
    expectBad({ ...input, payload: { ...input.payload, weights: { Forjado: "100%" } } });
  });
});

describe("normalizeCatalogEntry: temperaturas", () => {
  it("substitui limites e nomes forjados e determina NC pelo limite aprovado", () => {
    const output = normalizeCatalogEntry(temperature({ id: "p1", name: "Forjado", limit: 200, temperature: -17, result: "C", notes: "Ajustar" }));
    expect(output.result).toBe("NC");
    expect(output.area).toBe("Produção");
    expect(output.payload.equipment).toEqual([{ id: "p1", name: "Ponto aprovado", area: "Produção", limit: -18, temperature: -17, result: "NC", notes: "Ajustar" }]);
    expect(output.payload.catalogPointId).toBe("p1");
  });
  it("considera conforme a temperatura exatamente igual ao limite", () => {
    expect(normalizeCatalogEntry(temperature({ id: "p1", temperature: -18, result: "NC" })).result).toBe("C");
  });
  it.each([undefined, null, "", "-19", Number.NaN, Number.POSITIVE_INFINITY])("rejeita temperatura ausente ou não numérica/finita: %s", value => {
    expectBad(temperature({ id: "p1", temperature: value }));
  });
  it.each(["p2", "disabled", "inexistente"])("rejeita equipamento fora da fábrica/ativo: %s", id => {
    expectBad(temperature({ id, temperature: -19 }));
  });
  it("exige equipamento, área atribuída e observação em NC", () => {
    expectBad(temperature(undefined, { payload: { equipment: [] } }));
    expectBad(temperature({ id: "p1", temperature: -17 }));
    expectBad(temperature({ id: "p1", temperature: -19, area: "Embalagem" }));
    expectBad(temperature({ id: "p1", temperature: -19 }, { area: "Embalagem" }));
  });
  it("rejeita equipamento duplicado e catalogPointId que não corresponde à leitura", () => {
    const catalog = fixture("temperature_controls", { limit: -18 });
    catalog.points.push({ ...catalog.points[0]!, id: "p3", label: "Outro equipamento" });
    expectBad(temperature(undefined, { catalog, payload: { equipment: [{ id: "p1", temperature: -19 }, { id: "p1", temperature: -19 }] } }));
    expectBad(temperature(undefined, { catalog, payload: { catalogPointId: "p3", equipment: [{ id: "p1", temperature: -19 }] } }));
  });
  it("resolve equipamento legado por nome mas nunca permite omitir a leitura", () => {
    const catalog = fixture("temperature_controls", { limit: -18 });
    catalog.revision = 0;
    const output = normalizeCatalogEntry(temperature({ name: "ponto aprovado", temperature: -19 }, { catalog }));
    expect(output.payload.catalogPointId).toBe("p1");
    expectBad(temperature({ name: "ponto aprovado" }, { catalog }));
    expectBad(temperature({ name: "Ponto inventado", temperature: -19 }, { catalog }));
  });
  it("aceita vários equipamentos e calcula o resultado agregado", () => {
    const catalog = fixture("temperature_controls", { limit: -18 });
    catalog.points.push({ ...catalog.points[0]!, id: "p3", label: "Equipamento 3" });
    const output = normalizeCatalogEntry(temperature(undefined, { catalog, payload: { equipment: [{ id: "p1", temperature: -19 }, { id: "p3", temperature: -15, notes: "Manutenção" }] } }));
    expect(output.result).toBe("NC");
    expect(output.payload.catalogPointId).toBeUndefined();
    expect(output.payload.equipment).toHaveLength(2);
  });
});

describe("normalizeCatalogEntry: BPHF e detetores", () => {
  it("normaliza rótulos BPHF e preserva colaborador, evidência e histórico suplementar", () => {
    const input = entry("bphf", { criterion: "  PONTO   aprovado ", collaboratorId: 9, collaboratorName: "Ana", editHistory: [{ revision: 1 }], evidencePhotos: [{ url: "foto" }] });
    const output = normalizeCatalogEntry(input);
    expect(output.title).toBe("Ponto aprovado");
    expect(output.payload).toMatchObject({ criterion: "Ponto aprovado", criterionId: "p1", bphfCriterionId: "p1", catalogPointId: "p1", criterionLabel: "Ponto aprovado", collaboratorId: 9, collaboratorName: "Ana", editHistory: [{ revision: 1 }], evidencePhotos: [{ url: "foto" }] });
  });
  it("ignora rótulo BPHF forjado quando recebe um ID válido", () => {
    expect(normalizeCatalogEntry(entry("bphf", { bphfCriterionId: "p1", criterion: "Inventado" })).payload.criterion).toBe("Ponto aprovado");
  });
  it("rejeita IDs BPHF inválidos, divergentes e área não atribuída", () => {
    expectBad(entry("bphf", { bphfCriterionId: "p2" }));
    expectBad(entry("bphf", { bphfCriterionId: "disabled" }));
    expectBad(entry("bphf", { bphfCriterionId: "p1", catalogPointId: "p2" }));
    expectBad(entry("bphf", { criterion: "Ponto aprovado" }, { area: "Embalagem" }));
    expectBad(entry("bphf", { criterion: "Inventado" }));
    expectBad(entry("bphf", { criterion: "Ponto aprovado" }, { result: "NC", notes: " " }));
  });
  it("permite vazio BPHF apenas no formato histórico de revisão zero", () => {
    const catalog = fixture("bphf");
    catalog.revision = 0;
    expect(normalizeCatalogEntry(entry("bphf", {}, { catalog })).payload).toEqual({});
    expectBad(entry("bphf", {}, { catalog: { ...catalog, revision: 1 } }));
    expectBad(entry("bphf", { bphfCriterionId: "forjado" }, { catalog }));
  });
  it("resolve a linha de metais por nome e guarda o identificador canónico", () => {
    const output = normalizeCatalogEntry(entry("metal_detectors", { product: "Produto", line: "Inventada", productValidation: "NC" }, { area: "ponto aprovado" }));
    expect(output.area).toBe("Ponto aprovado");
    expect(output.payload).toMatchObject({ catalogPointId: "p1", line: "Ponto aprovado", productValidation: "C" });
  });
  it("rejeita linha inexistente, incompatível com ID, fábrica errada e NC sem notas", () => {
    expectBad(entry("metal_detectors", { product: "Produto" }, { area: "Linha inventada" }));
    expectBad(entry("metal_detectors", { product: "Produto", catalogPointId: "p2" }, { area: "Ponto de outra fábrica" }));
    expectBad(entry("metal_detectors", { product: "Produto", catalogPointId: "p1" }, { area: "Outra linha" }));
    expectBad(entry("metal_detectors", { product: "Produto" }, { area: "Ponto aprovado", result: "NC" }));
  });
});

describe("normalizeCatalogEntry: sugestões e shelf-life", () => {
  it("canonicaliza caixa, mantém resultado null e aplica valores de triagem históricos", () => {
    const output = normalizeCatalogEntry(entry("suggestion_boxes", { suggestionLocationId: "p1", suggestionLocationLabel: "Forjado" }, { result: null, area: "Área fornecida" }));
    expect(output.area).toBe("Ponto aprovado");
    expect(output.result).toBeNull();
    expect(output.payload).toMatchObject({ catalogPointId: "p1", suggestionLocationId: "p1", suggestionLocationLabel: "Ponto aprovado", location: "Ponto aprovado", count: 0, triage: "Por triagem" });
  });
  it("resolve caixa por nome legado e não infere NC pela triagem", () => {
    const output = normalizeCatalogEntry(entry("suggestion_boxes", { location: "ponto aprovado", count: 6, triage: "Não conforme" }, { result: "C" }));
    expect(output.result).toBe("C");
    expect(output.payload.suggestionLocationId).toBe("p1");
  });
  it("rejeita caixa de outra fábrica, IDs divergentes e contagem negativa/infinita", () => {
    expectBad(entry("suggestion_boxes", { suggestionLocationId: "p2" }));
    expectBad(entry("suggestion_boxes", { suggestionLocationId: "p1", catalogPointId: "disabled" }));
    for (const count of [-1, Number.POSITIVE_INFINITY, "3"]) expectBad(entry("suggestion_boxes", { suggestionLocationId: "p1", count }));
  });
  it("resolve automaticamente shelf-life com um único ponto da fábrica", () => {
    const output = normalizeCatalogEntry(entry("shelf_life"));
    expect(output.payload).toMatchObject({ shelfLifePointId: "p1", catalogPointId: "p1", shelfLifePointLabel: "Ponto aprovado", observationResult: "C", dailyIncidenceGenerated: false });
  });
  it("exige o ponto quando existem várias opções shelf-life", () => {
    const catalog = fixture("shelf_life");
    catalog.points.push({ ...catalog.points[0]!, id: "p3" });
    expectBad(entry("shelf_life", {}, { catalog }));
    expect(normalizeCatalogEntry(entry("shelf_life", { shelfLifePointId: "p1" }, { catalog })).payload.catalogPointId).toBe("p1");
  });
  it("exige produto, lote, validade e motivo em NC shelf-life", () => {
    const payload = { shelfLifePointId: "p1", product: "Pão", lot: "L1", validity: "2026-12-20", reason: "Bolor" };
    expect(normalizeCatalogEntry(entry("shelf_life", payload, { result: "NC" })).payload.dailyIncidenceGenerated).toBe(true);
    for (const field of ["product", "lot", "validity", "reason"]) expectBad(entry("shelf_life", { ...payload, [field]: " " }, { result: "NC" }));
    expectBad(entry("shelf_life", { shelfLifePointId: "p2" }));
    expectBad(entry("shelf_life", { shelfLifePointId: "p1" }, { area: "Embalagem" }));
    expectBad(entry("shelf_life", { shelfLifePointId: "p1" }, { result: "N/A" }));
  });
});

describe("normalizeCatalogEntry: Food Defense", () => {
  it("substitui critério, secção, controlos e matriz de risco pelos valores canónicos", () => {
    const catalog = fixture("food_defense", { implementedControls: "Porta controlada" });
    const output = normalizeCatalogEntry(entry("food_defense", { foodDefenseCriterionId: "p1", criteria: [{ id: "p1", criterion: "Forjado", section: "Forjada", implementedControls: "Forjados", probability: "3", severity: "2", vulnerability: 1, riskLevel: "baixo", newMeasures: "Fechar acesso", owner: "Ana" }] }, { catalog, result: "NC" }));
    expect(output.result).toBe("NC");
    expect(output.area).toBe("Produção");
    expect(output.payload).toMatchObject({ catalogPointId: "p1", foodDefenseCriterionId: "p1", foodDefenseCriterion: "Ponto aprovado", implementedControls: "Porta controlada", criteria: [{ id: "p1", criterion: "Ponto aprovado", section: "Produção", implementedControls: "Porta controlada", probability: 3, severity: 2, vulnerability: 6, riskLevel: "Vulnerabilidade alta", recommendedAction: "Implementação imediata das medidas de controlo, no prazo máximo de 30 dias.", newMeasures: "Fechar acesso", owner: "Ana" }] });
  });
  it.each([[1, 2, "Vulnerabilidade baixa"], [1, 3, "Vulnerabilidade média"], [3, 3, "Vulnerabilidade alta"]])("mantém as regras P×S de três pontos (%s×%s)", (probability, severity, riskLevel) => {
    const output = normalizeCatalogEntry(entry("food_defense", { foodDefenseCriterionId: "p1", criteria: [{ probability, severity }] }, { result: "NC" }));
    expect((output.payload.criteria as Record<string, unknown>[])[0]!.riskLevel).toBe(riskLevel);
  });
  it("rejeita fábrica errada, área errada, IDs conflitantes e critérios múltiplos modernos", () => {
    expectBad(entry("food_defense", { foodDefenseCriterionId: "p2" }));
    expectBad(entry("food_defense", { foodDefenseCriterionId: "p1" }, { area: "Embalagem" }));
    expectBad(entry("food_defense", { foodDefenseCriterionId: "p1", criteria: [{ id: "p2" }] }));
    expectBad(entry("food_defense", { criteria: [{ id: "p1" }, { id: "p1" }] }));
  });
  it("exige P/S válidos em NC e não aceita vulnerabilidade forjada", () => {
    expectBad(entry("food_defense", { foodDefenseCriterionId: "p1" }, { result: "NC" }));
    for (const probability of [0, 4, 1.5, " ", Number.NaN]) expectBad(entry("food_defense", { foodDefenseCriterionId: "p1", criteria: [{ probability, severity: 2, vulnerability: 6 }] }, { result: "NC" }));
    const output = normalizeCatalogEntry(entry("food_defense", { foodDefenseCriterionId: "p1", criteria: [{ probability: "", severity: "", vulnerability: 9 }] }, { result: "N/A" }));
    expect((output.payload.criteria as Record<string, unknown>[])[0]!.vulnerability).toBeNull();
  });
});

describe("normalizeCatalogEntry: análises internas", () => {
  it("normaliza IDs, testes, métodos, categorias e resultados de amostras", () => {
    const output = normalizeCatalogEntry(analysis({ testIds: ["p1"], analyses: [{ id: "p1", test: "Forjado", category: "Forjada", method: "elisa" }], samples: [sample({ result: "positive", label: "Negativo", controlResult: "C", ppm: 200 })] }));
    expect(output.result).toBe("NC");
    expect(output.area).toBe("Produção");
    expect(output.title).toBe("Ponto aprovado");
    expect(output.payload).toMatchObject({ category: "Produção", test: "Ponto aprovado", testId: "p1", tests: ["Ponto aprovado"], testIds: ["p1"], analyses: [{ id: "p1", test: "Ponto aprovado", category: "Produção", method: "rapid" }], samples: [{ result: "positive", controlResult: "NC", label: "Positivo", ppm: null }] });
  });
  it("preserva integralmente categorias extensas mas limita a área a 120 caracteres", () => {
    const catalog = fixture("internal_analysis", { method: "rapid" });
    catalog.points[0]!.section = "A".repeat(100);
    catalog.points[1]!.section = "B".repeat(100);
    const output = normalizeCatalogEntry(analysis({ testIds: ["p1", "p2"], samples: [sample()] }, { catalog }));
    expect(output.area).toHaveLength(120);
    expect(output.payload.category).toBe(`${"A".repeat(100)}, ${"B".repeat(100)}`);
    expect(output.title).toBe("2 análises internas");
  });
  it("resolve testes conhecidos por nomes históricos e recusa texto livre desconhecido", () => {
    const catalog = fixture("internal_analysis", { method: "rapid" });
    catalog.revision = 0;
    const output = normalizeCatalogEntry(analysis({ test: "Ponto aprovado", tests: ["ponto aprovado"], analyses: [{ test: "Ponto aprovado", category: "Antiga" }], samples: [sample()] }, { catalog }));
    expect(output.payload.testIds).toEqual(["p1"]);
    expectBad(analysis({ tests: ["Teste livre inventado"], samples: [sample()] }, { catalog }));
  });
  it("rejeita IDs desconhecidos/inativos, atribuições de fábrica e seleções divergentes", () => {
    expectBad(analysis({ testIds: ["inexistente"], samples: [sample()] }));
    expectBad(analysis({ testIds: ["disabled"], samples: [sample()] }));
    expectBad(analysis({ testIds: ["p2"], samples: [sample()] }, { factoryId: 1 }));
    expectBad(analysis({ testIds: ["p1"], analyses: [{ id: "p2" }], samples: [sample()] }));
    expectBad(analysis({ testIds: ["p1", "p1"], samples: [sample()] }));
    expectBad(analysis({ testIds: [], samples: [sample()] }));
  });
  it("exige produto, cliente, lote, resultado e pelo menos uma amostra", () => {
    for (const field of ["product", "client", "lot", "result"]) expectBad(analysis({ testIds: ["p1"], samples: [sample({ [field]: " " })] }));
    expectBad(analysis({ testIds: ["p1"], samples: [] }));
    expectBad(analysis({ testIds: ["p1"] }));
  });
  it.each([0, 2.3, "0", "2.3", " <l.q. "])("aceita ppm numéricos >=0 ou <L.Q. em ELISA: %s", ppm => {
    const output = normalizeCatalogEntry(analysis({ testIds: ["p1"], samples: [sample({ ppm })] }, { catalog: fixture("internal_analysis", { method: "elisa" }) }));
    expect((output.payload.samples as Record<string, unknown>[])[0]!.ppm).toBe(typeof ppm === "string" && ppm.includes("l.q.") ? "<L.Q." : Number(ppm));
  });
  it.each([undefined, null, "", " ", -1, "-2", Number.NaN, Number.POSITIVE_INFINITY, "inválido", true])("exige ppm válidos para todas as amostras quando existe ELISA: %s", ppm => {
    expectBad(analysis({ testIds: ["p1"], samples: [sample({ ppm })] }, { catalog: fixture("internal_analysis", { method: "elisa" }) }));
  });
  it("uma seleção mista não permite falsificar o método ELISA como rápido", () => {
    const catalog = fixture("internal_analysis", { method: "rapid" });
    catalog.points[1]!.method = "elisa";
    expectBad(analysis({ testIds: ["p1", "p2"], analyses: [{ id: "p1", method: "rapid" }, { id: "p2", method: "rapid" }], samples: [sample()] }, { catalog }));
    const output = normalizeCatalogEntry(analysis({ testIds: ["p1", "p2"], samples: [sample({ ppm: "<L.Q." }), sample({ ppm: "1.2" })] }, { catalog }));
    expect(output.payload.analyses).toEqual([{ id: "p1", test: "Ponto aprovado", category: "Produção", method: "rapid" }, { id: "p2", test: "Ponto de outra fábrica", category: "Expedição", method: "elisa" }]);
  });
});

describe("contrato puro e módulos com validação própria", () => {
  it("não altera os argumentos congelados nem o snapshot do catálogo", () => {
    const input = deepFreeze(sensory({ p1: 3 }));
    const before = JSON.stringify(input);
    expect(normalizeCatalogEntry(input).result).toBe("C");
    expect(JSON.stringify(input)).toBe(before);
    expect(normalizeCatalogEntry(input).payload).not.toBe(input.payload);
  });
  it.each(["weekly_checklist", "monthly_checklist", "fragile_items", "dispatch_control"] as const)("não substitui as regras próprias de %s", module => {
    const input = deepFreeze(entry(module, { custom: "preservado", equipment: "histórico" }, { result: "N/A", area: "Área histórica" }));
    expect(normalizeCatalogEntry(input)).toEqual({ payload: input.payload, result: input.result, title: input.title, area: input.area });
  });
  it("mantém o snapshot da tarefa independente do catálogo que foi editado depois", () => {
    const snapshot = fixture("temperature_controls", { limit: -18 });
    const current = structuredClone(snapshot);
    current.points[0]!.limit = 10;
    const payload = { id: "p1", temperature: -16, notes: "Corrigir" };
    expect(normalizeCatalogEntry(temperature(payload, { catalog: snapshot })).result).toBe("NC");
    expect(normalizeCatalogEntry(temperature(payload, { catalog: current })).result).toBe("C");
  });
});
