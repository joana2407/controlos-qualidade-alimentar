import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { CatalogPoint, ControlCatalog } from "../shared/control-catalog";
import { FOOD_DEFENSE_RISK_GUIDANCE } from "../client/src/lib/foodDefenseCatalog";

export type CatalogEntryInput = {
  catalog: ControlCatalog;
  factoryId: number | null;
  area: string;
  payload: Record<string, unknown>;
  result: "C" | "NC" | "N/A" | null;
  notes?: string | null;
  title: string;
};
export type NormalizedCatalogEntry = Pick<CatalogEntryInput, "payload" | "result" | "title" | "area">;

const invalid = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message });
};
const parse = <T>(schema: z.ZodType<T>, value: unknown, message: string): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return invalid(message);
  return parsed.data;
};
const recordSchema = z.record(z.string(), z.unknown());
const record = (value: unknown, message: string) => parse(recordSchema, value, message);
const name = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-PT");
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const supplied = (value: unknown) => value !== undefined && value !== null;
const idSchema = z.string().trim().min(1);
const finite = z.number().finite();
const resultSchema = z.enum(["C", "NC", "N/A"]);
const titleFor = (value: string) => value.slice(0, 180);
const areaFor = (value: string) => value.slice(0, 120);

/**
 * Pure write-boundary validation. The caller supplies the live catalogue or the
 * task's immutable snapshot, and remains responsible for authorisation,
 * coverage, duplicate detection, collaborators and database operations.
 * No client-supplied descriptive snapshot, limit, weight or calculation is trusted.
 */
export function normalizeCatalogEntry(input: CatalogEntryInput): NormalizedCatalogEntry {
  const { catalog, factoryId } = input;
  const payload = { ...input.payload };
  let result = input.result;
  let title = input.title;
  let area = input.area;
  const legacy = catalog.revision === 0;
  const finish = (): NormalizedCatalogEntry => ({ payload, result, title, area });
  // These modules already have dedicated operational validation in the router.
  if (["weekly_checklist", "monthly_checklist", "fragile_items", "dispatch_control"].includes(catalog.module)) return finish();

  if (factoryId !== null && (!Number.isInteger(factoryId) || factoryId <= 0)) invalid("Selecione uma fábrica válida.");
  const points = catalog.points.filter(point => point.active && (factoryId === null || point.factoryIds.includes(factoryId)));
  const areas = catalog.areas.filter(item => item.active && (factoryId === null || item.factoryIds.includes(factoryId)));
  const pointAreas = (point: CatalogPoint) => areas.filter(item => point.areaIds.includes(item.id));
  const requireFactory = () => {
    if (factoryId === null) invalid("Selecione a fábrica deste controlo.");
  };
  const requireResult = (onlyConformity = false) => {
    const value = parse(resultSchema, result, "Selecione explicitamente C, NC ou N/A antes de guardar.");
    if (onlyConformity && value === "N/A") invalid("Selecione C ou NC neste controlo.");
    return value;
  };
  const requiredText = (value: unknown, field: string) => parse(z.string().trim().min(1), value, `O campo ${field} é obrigatório.`);
  const requireNCNotes = (value: unknown = input.notes) => {
    if (!text(value)) invalid("Indique as observações da não conformidade antes de guardar.");
  };
  const pointById = (value: unknown): CatalogPoint => {
    const id = parse(idSchema, value, "O identificador do ponto é inválido.");
    const point = points.find(item => item.id === id);
    return point ?? invalid("O ponto selecionado não pertence ao catálogo ativo desta fábrica.");
  };
  const pointByLabel = (value: unknown): CatalogPoint => {
    const label = requiredText(value, "ponto");
    const matches = points.filter(point => name(point.label) === name(label) || point.id === label);
    if (matches.length !== 1) return invalid("Selecione um ponto válido e inequívoco do catálogo desta fábrica.");
    return matches[0]!;
  };
  const resolvePoint = (ids: unknown[], label?: unknown, defaultSingle = false): CatalogPoint => {
    const selected = ids.filter(supplied).map(pointById);
    if (selected.length) {
      if (selected.some(point => point.id !== selected[0]!.id)) invalid("Os identificadores do ponto selecionado são incompatíveis.");
      return selected[0]!;
    }
    if (text(label)) return pointByLabel(label);
    if (defaultSingle && points.length === 1) return points[0]!;
    return invalid("Selecione um ponto do catálogo antes de guardar.");
  };
  const validateArea = (point?: CatalogPoint, value: unknown = area): string => {
    const candidate = requiredText(value, "área");
    const applicable = point ? pointAreas(point) : areas;
    const match = applicable.find(item => name(item.name) === name(candidate));
    if (match) return match.name;
    // The historic BPHF fallback has no area records until native areas are read.
    if (legacy && catalog.module === "bphf" && !catalog.areas.length && !point?.areaIds.length) return candidate;
    return invalid("A área selecionada não está atribuída a este ponto e fábrica.");
  };

  switch (catalog.module) {
    case "sensory": {
      // Only the historic, pre-scoring shape is tolerated. Empty/invalid scores,
      // supplied weights or calculations never activate this compatibility path.
      const dynamicFields = ["scores", "criteria", "weights", "calculation", "conformityThreshold", "catalogPointId"];
      if (legacy && dynamicFields.every(key => payload[key] === undefined)) return finish();
      requireFactory();
      area = validateArea();
      if (!points.length) invalid("Configure pelo menos um critério sensorial para esta fábrica.");
      const weights = points.map(point => parse(finite.min(0).max(100), point.weight, "O catálogo tem um peso sensorial inválido."));
      if (Math.abs(weights.reduce((sum, weight) => sum + weight, 0) - 100) > 0.000001) invalid("Os pesos dos critérios sensoriais desta fábrica devem totalizar 100%.");
      const rawScores = record(payload.scores, "Indique as pontuações de todos os critérios sensoriais.");
      if (Object.keys(rawScores).length !== points.length || Object.keys(rawScores).some(id => !points.some(point => point.id === id))) invalid("As pontuações devem corresponder exatamente aos critérios ativos desta fábrica.");
      const scores = Object.fromEntries(points.map(point => [point.id, parse(finite.int().min(1).max(5), rawScores[point.id], "Cada pontuação sensorial deve ser um número inteiro entre 1 e 5.")]));
      const weightedScore = points.reduce((sum, point, index) => sum + scores[point.id]! * weights[index]! / 100, 0);
      const calculation = { scoreOnFive: Number(weightedScore.toFixed(2)), percentage: Number((weightedScore * 20).toFixed(1)) };
      result = calculation.percentage >= 50 ? "C" : "NC";
      payload.product = requiredText(payload.product, "produto");
      payload.lot = requiredText(payload.lot, "lote");
      payload.validity = requiredText(payload.validity ?? payload.expiry, "validade");
      if (result === "NC") requireNCNotes();
      payload.scores = scores;
      payload.weights = Object.fromEntries(points.map((point, index) => [point.label, `${weights[index]}%`]));
      payload.criteria = points.map((point, index) => ({ id: point.id, label: point.label, weight: weights[index]!, score: scores[point.id]! }));
      payload.calculation = calculation;
      payload.conformityThreshold = 50;
      title = titleFor(`Controlo sensorial — ${payload.product}`);
      return finish();
    }
    case "temperature_controls": {
      requireFactory();
      const rows = parse(z.array(recordSchema).min(1), payload.equipment, "Registe pelo menos um equipamento com a temperatura medida.");
      const usedIds = new Set<string>();
      const equipment = rows.map(row => {
        const point = supplied(row.id) ? pointById(row.id) : legacy ? pointByLabel(row.name) : invalid("Selecione o identificador do equipamento.");
        if (usedIds.has(point.id)) invalid("Não repita um equipamento no mesmo registo.");
        usedIds.add(point.id);
        const limit = parse(finite, point.limit, "O catálogo tem um limite de temperatura inválido.");
        const temperature = parse(finite, row.temperature, "Indique uma temperatura numérica e finita em todos os equipamentos.");
        const equipmentArea = validateArea(point, supplied(row.area) ? row.area : rows.length === 1 ? area : pointAreas(point)[0]?.name);
        const equipmentResult = temperature <= limit ? "C" : "NC";
        const notes = text(row.notes) || (rows.length === 1 ? text(input.notes) : "");
        if (equipmentResult === "NC") requireNCNotes(notes);
        return { ...row, id: point.id, name: point.label, area: equipmentArea, limit, temperature, result: equipmentResult, notes: notes || null };
      });
      if (supplied(payload.catalogPointId) && !equipment.some(item => item.id === pointById(payload.catalogPointId).id)) invalid("O ponto selecionado não corresponde ao equipamento registado.");
      const selectedAreas = Array.from(new Set(equipment.map(item => item.area)));
      if (!selectedAreas.some(value => name(value) === name(area))) invalid("A área do registo não corresponde aos equipamentos selecionados.");
      area = areaFor(selectedAreas.join(", "));
      result = equipment.some(item => item.result === "NC") ? "NC" : "C";
      payload.equipment = equipment;
      if (equipment.length === 1) payload.catalogPointId = equipment[0]!.id;
      else delete payload.catalogPointId;
      title = titleFor(`Controlo de Temperatura — ${equipment.map(item => item.name).join(", ")}`);
      return finish();
    }
    case "bphf": {
      const ids = [payload.bphfCriterionId, payload.criterionId, payload.catalogPointId];
      if (legacy && ids.every(value => !supplied(value)) && !text(payload.criterion) && !text(payload.criterionLabel)) return finish();
      requireFactory();
      let label = payload.criterion ?? payload.criterionLabel;
      // Recognised short labels used by the old forms, never arbitrary free text.
      if (legacy && ids.every(value => !supplied(value))) {
        const aliases: Record<string, string> = {
          fardamento: "Estado de limpeza e conservação do fardamento",
          "higienização das mãos": "Higienização das mãos dos manipuladores",
          "higiene das mãos": "Higienização das mãos dos manipuladores",
          bphf: "Cumprimento geral das regras de BPHF",
          cacifos: "Estado de limpeza e organização dos cacifos do pessoal e de trabalho",
          "estado de limpeza e organização dos cacifos": "Estado de limpeza e organização dos cacifos do pessoal e de trabalho",
        };
        label = aliases[name(text(label))] ?? label;
      }
      const point = resolvePoint(ids, label);
      area = validateArea(point);
      requireResult();
      if (result === "NC") requireNCNotes();
      Object.assign(payload, { criterion: point.label, criterionLabel: point.label, criterionId: point.id, bphfCriterionId: point.id, catalogPointId: point.id });
      title = titleFor(point.label);
      return finish();
    }
    case "metal_detectors": {
      // Native revision-zero catalogues can be empty before historic lines are loaded.
      if (legacy && !catalog.points.length && !supplied(payload.catalogPointId)) return finish();
      requireFactory();
      const point = resolvePoint([payload.catalogPointId], area || payload.line);
      if (name(area) !== name(point.label)) invalid("Selecione uma linha de detetor configurada para esta fábrica.");
      area = areaFor(point.label);
      requireResult(true);
      payload.product = requiredText(payload.product, "produto");
      if (result === "NC") requireNCNotes();
      payload.catalogPointId = point.id;
      payload.line = point.label;
      payload.productValidation = result;
      title = titleFor(`Detetor de metais — ${point.label} · ${payload.product}`);
      return finish();
    }
    case "suggestion_boxes": {
      requireFactory();
      const point = resolvePoint([payload.suggestionLocationId, payload.catalogPointId], payload.location ?? area);
      // This module's operational area is the box's label, not a category or section.
      area = areaFor(point.label);
      payload.count = parse(finite.min(0), payload.count === undefined ? 0 : payload.count, "O número de sugestões deve ser um número finito maior ou igual a zero.");
      payload.triage = payload.triage === undefined ? "Por triagem" : requiredText(payload.triage, "triagem");
      Object.assign(payload, { suggestionLocationId: point.id, catalogPointId: point.id, suggestionLocationLabel: point.label, location: point.label });
      title = titleFor(`Caixa de sugestões — ${point.label}`);
      // A count or triage state is never converted into an automatic NC.
      return finish();
    }
    case "shelf_life": {
      requireFactory();
      const point = resolvePoint([payload.shelfLifePointId, payload.catalogPointId], undefined, true);
      area = validateArea(point);
      requireResult(true);
      if (result === "NC") {
        payload.product = requiredText(payload.product, "produto");
        payload.lot = requiredText(payload.lot, "lote");
        payload.validity = requiredText(payload.validity ?? payload.expiry, "validade");
        payload.reason = requiredText(payload.reason, "motivo da incidência");
      }
      Object.assign(payload, { shelfLifePointId: point.id, catalogPointId: point.id, shelfLifePointLabel: point.label, observationResult: result, dailyIncidenceGenerated: result === "NC" });
      title = titleFor(result === "NC" ? `Incidência shelf-life — ${payload.product}` : "Shelf-life — Conforme");
      return finish();
    }
    case "food_defense": {
      const ids = [payload.foodDefenseCriterionId, payload.catalogPointId];
      if (legacy && ids.every(value => !supplied(value)) && payload.criteria === undefined && !text(payload.foodDefenseCriterion)) return finish();
      requireFactory();
      requireResult();
      const rawCriteria = payload.criteria === undefined ? [{}] : parse(z.array(recordSchema).min(1), payload.criteria, "Selecione pelo menos um critério Food Defense.");
      if (rawCriteria.length !== 1 && (ids.some(supplied) || !legacy)) invalid("Registe um critério Food Defense de cada vez.");
      const seen = new Set<string>();
      const criteria = rawCriteria.map(row => {
        const point = resolvePoint(rawCriteria.length === 1 ? [...ids, row.id] : [row.id], row.criterion ?? payload.foodDefenseCriterion);
        if (seen.has(point.id)) invalid("Não repita um critério Food Defense no mesmo registo.");
        seen.add(point.id);
        const criterionResult = rawCriteria.length === 1 ? result! : parse(resultSchema, row.result, "Selecione o resultado de todos os critérios Food Defense.");
        const numericRisk = (value: unknown) => {
          const candidate = typeof value === "string" && value.trim() ? Number(value) : value;
          return parse(finite.int().min(1).max(3), candidate, "A probabilidade e a severidade devem ser inteiros entre 1 e 3.");
        };
        const hasProbability = supplied(row.probability) && row.probability !== "";
        const hasSeverity = supplied(row.severity) && row.severity !== "";
        if (hasProbability !== hasSeverity || (criterionResult === "NC" && !hasProbability)) invalid("Em NC indique probabilidade e severidade para calcular a vulnerabilidade.");
        const probability = hasProbability ? numericRisk(row.probability) : null;
        const severity = hasSeverity ? numericRisk(row.severity) : null;
        const vulnerability = probability === null || severity === null ? null : probability * severity;
        const guidance = vulnerability === null ? null : FOOD_DEFENSE_RISK_GUIDANCE.find(item => vulnerability >= item.min)!;
        const section = point.section || pointAreas(point)[0]?.name || "Food Defense";
        if (rawCriteria.length === 1 && name(area) !== name(section) && !pointAreas(point).some(item => name(item.name) === name(area))) invalid("A área/secção selecionada não pertence a este critério Food Defense.");
        return { ...row, id: point.id, criterion: point.label, section, implementedControls: point.implementedControls ?? "", result: criterionResult, probability, severity, vulnerability, riskLevel: guidance?.label ?? null, recommendedAction: guidance?.action ?? null };
      });
      const first = criteria[0]!;
      payload.criteria = criteria;
      if (criteria.length === 1) Object.assign(payload, { foodDefenseCriterionId: first.id, catalogPointId: first.id, foodDefenseCriterion: first.criterion, section: first.section, implementedControls: first.implementedControls });
      else {
        delete payload.foodDefenseCriterionId;
        delete payload.catalogPointId;
        result = criteria.some(row => row.result === "NC") ? "NC" : criteria.every(row => row.result === "N/A") ? "N/A" : "C";
      }
      payload.riskMatrix = "V = Probabilidade × Severidade";
      area = areaFor(Array.from(new Set(criteria.map(row => row.section))).join(", "));
      title = titleFor(criteria.length === 1 ? `Food Defense · ${first.id}` : "Food Defense — Avaliação de critérios");
      return finish();
    }
    case "internal_analysis": {
      const idList = (value: unknown, message: string) => parse(z.array(idSchema).min(1), value, message).map(pointById);
      const analysisRows = payload.analyses === undefined ? [] : parse(z.array(recordSchema).min(1), payload.analyses, "Selecione pelo menos uma análise válida.");
      const rowsWithIds = analysisRows.filter(row => supplied(row.id));
      if (rowsWithIds.length && rowsWithIds.length !== analysisRows.length) invalid("Indique o identificador de todas as análises selecionadas.");
      const selections: CatalogPoint[][] = [];
      if (payload.testIds !== undefined) selections.push(idList(payload.testIds, "Selecione pelo menos um teste analítico válido."));
      if (rowsWithIds.length) selections.push(rowsWithIds.map(row => pointById(row.id)));
      if (!selections.length) {
        // Map legacy labels to known catalogue IDs; unknown/free-text tests are rejected.
        if (payload.tests !== undefined) selections.push(parse(z.array(idSchema).min(1), payload.tests, "Selecione pelo menos um teste analítico.").map(pointByLabel));
        if (analysisRows.length) selections.push(analysisRows.map(row => pointByLabel(row.test)));
        if (!selections.length && supplied(payload.testId)) selections.push([pointById(payload.testId)]);
        if (!selections.length && text(payload.test)) selections.push([pointByLabel(payload.test)]);
      }
      if (!selections.length) invalid("Selecione pelo menos um teste do catálogo de análises internas.");
      const selected = selections[0]!;
      for (const selection of selections) {
        if (new Set(selection.map(point => point.id)).size !== selection.length) invalid("Não repita testes analíticos no mesmo registo.");
        if (selection.length !== selected.length || selection.some(point => !selected.some(item => item.id === point.id))) invalid("Os testes selecionados não correspondem aos identificadores das análises.");
      }
      if (supplied(payload.testId) && pointById(payload.testId).id !== selected[0]!.id) invalid("O primeiro teste não corresponde às análises selecionadas.");
      const analyses = selected.map(point => ({ id: point.id, test: point.label, category: point.section || pointAreas(point)[0]?.name || "Análises internas", method: point.method ?? "rapid" }));
      const elisa = analyses.some(item => item.method === "elisa");
      const rawSamples = parse(z.array(recordSchema).min(1), payload.samples, "Registe pelo menos uma amostra para análise.");
      const sampleResults = {
        negative: { label: "Negativo", controlResult: "C" },
        positive: { label: "Positivo", controlResult: "NC" },
        conform: { label: "Conforme", controlResult: "C" },
        nonconform: { label: "Não Conforme", controlResult: "NC" },
      } as const;
      const samples = rawSamples.map(sample => {
        const sampleResult = parse(z.enum(["negative", "positive", "conform", "nonconform"]), sample.result, "Selecione um resultado válido em cada amostra.");
        let ppm: number | "<L.Q." | null = null;
        if (elisa) {
          if (typeof sample.ppm === "string" && sample.ppm.trim().toLocaleUpperCase("pt-PT") === "<L.Q.") ppm = "<L.Q.";
          else {
            const value = typeof sample.ppm === "string" && sample.ppm.trim() ? Number(sample.ppm) : sample.ppm;
            ppm = parse(finite.min(0), value, "Em análises ELISA indique um valor finito em ppm maior ou igual a zero ou <L.Q. em todas as amostras.");
          }
        }
        return { ...sample, product: requiredText(sample.product, "produto"), client: requiredText(sample.client, "cliente"), lot: requiredText(sample.lot, "lote"), result: sampleResult, ...sampleResults[sampleResult], ppm };
      });
      const category = Array.from(new Set(analyses.map(item => item.category))).join(", ");
      Object.assign(payload, { category, test: analyses[0]!.test, testId: analyses[0]!.id, tests: analyses.map(item => item.test), testIds: analyses.map(item => item.id), analyses, samples });
      area = areaFor(category);
      title = titleFor(analyses.length === 1 ? analyses[0]!.test : `${analyses.length} análises internas`);
      result = samples.some(sample => sample.controlResult === "NC") ? "NC" : "C";
      return finish();
    }
    default:
      return finish();
  }
}
