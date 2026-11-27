import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { qualityModuleValues } from "../drizzle/schema";
import {
  WEEKLY_CHECKLIST_ITEMS,
  weeklyChecklistEntryFields,
  type WeeklyChecklistItem,
} from "../shared/weekly-checklist";
import { weeklyChecklistSaveErrorMessage } from "../client/src/lib/weeklyChecklistErrors";
import { createControlEntryInput } from "./control-entry.input";

type EntryInput = z.input<typeof createControlEntryInput>;
const longItems = WEEKLY_CHECKLIST_ITEMS.filter(item => item.label.length > 180);
const point = WEEKLY_CHECKLIST_ITEMS.find(item => item.id === "F1-13")!;
const titleLimitMessage = "O título do registo não pode ultrapassar 180 caracteres.";

function weeklyInput(item: WeeklyChecklistItem, overrides: Partial<EntryInput> = {}): EntryInput {
  return {
    module: "weekly_checklist",
    factoryId: item.factoryId,
    title: item.label,
    area: item.areas[0]!,
    result: "C",
    payload: { weeklyChecklistItemId: item.id },
    ...overrides,
  };
}

function expectInvalidField(input: unknown, field: string) {
  const parsed = createControlEntryInput.safeParse(input);
  expect(parsed.success, `O campo ${field} deve ser rejeitado`).toBe(false);
  if (parsed.success) throw new Error(`O campo ${field} foi aceite indevidamente`);
  expect(parsed.error.issues.some(issue => issue.path[0] === field)).toBe(true);
  return parsed.error.issues;
}

describe("título e descrição integral da checklist semanal — contrato real, sem BD", () => {
  it("mantém os 61 pontos íntegros no payload e todos os títulos dentro dos 180 caracteres", () => {
    expect(WEEKLY_CHECKLIST_ITEMS).toHaveLength(61);
    for (const item of WEEKLY_CHECKLIST_ITEMS) {
      const fields = weeklyChecklistEntryFields(item);
      const expectedTitle = item.label.length > 180
        ? `Controlo Semanal · ${item.id} — ${item.section}`
        : item.label;
      expect(fields, item.id).toEqual({ title: expectedTitle, weeklyChecklistLabel: item.label });
      expect(fields.title.length, item.id).toBeLessThanOrEqual(180);
      const input = weeklyInput(item, {
        title: fields.title,
        payload: {
          weeklyChecklistItemId: item.id,
          weeklyChecklistLabel: fields.weeklyChecklistLabel,
          weeklyChecklistSection: item.section,
          weeklyFactoryId: item.factoryId,
          sourceRow: item.sourceRow,
          applicableAreas: [...item.areas],
        },
      });
      expect(createControlEntryInput.parse(input), item.id).toEqual({
        ...input,
        createNonconformity: false,
        severity: "medium",
      });
    }
  });

  it("aceita as seis descrições legadas longas sem label no payload e normaliza sem truncar", () => {
    expect(longItems.map(item => [item.id, item.label.length])).toEqual([
      ["F1-13", 196], ["F1-15", 186],
      ["F2-13", 196], ["F2-15", 186],
      ["F3-13", 196], ["F3-15", 186],
    ]);
    for (const item of longItems) {
      const input = weeklyInput(item);
      expect(input.payload).not.toHaveProperty("weeklyChecklistLabel");
      const parsed = createControlEntryInput.parse(input);
      expect(parsed.title).toBe(`Controlo Semanal · ${item.id} — ${item.section}`);
      expect(parsed.title.length).toBeLessThanOrEqual(180);
      expect(parsed.payload).toEqual({
        weeklyChecklistItemId: item.id,
        weeklyChecklistLabel: item.label,
      });
      expect(parsed.area).toBe(input.area);
      expect(parsed.factoryId).toBe(item.factoryId);
      expect(parsed.result).toBe("C");
    }
  });

  it("aceita os títulos novos e substitui texto adulterado pelo label canónico sem alterar o pedido", () => {
    for (const item of longItems) {
      const fields = weeklyChecklistEntryFields(item);
      const frontendInput = weeklyInput(item, {
        title: fields.title,
        payload: { weeklyChecklistItemId: item.id, weeklyChecklistLabel: fields.weeklyChecklistLabel },
      });
      expect(createControlEntryInput.parse(frontendInput).title).toBe(fields.title);
      for (const title of [fields.title, "Título adulterado pelo cliente"]) {
        const input = weeklyInput(item, {
          title,
          payload: {
            weeklyChecklistItemId: item.id,
            weeklyChecklistLabel: "Texto falso que não pertence ao catálogo",
            evidencePhotos: ["evidencia-local.png"],
            metadata: { inspector: "Ana", confirmed: true },
          },
        });
        const before = structuredClone(input);
        const parsed = createControlEntryInput.parse(input);
        expect(parsed.title).toBe(fields.title);
        expect(parsed.payload).toEqual({ ...input.payload, weeklyChecklistLabel: item.label });
        expect(input).toEqual(before);
      }
    }
  });

  it("normaliza apenas título/label e preserva observações, resultados, datas e demais campos", () => {
    for (const result of ["C", "NC", "N/A"] as const) {
      const input = weeklyInput(point, {
        result,
        notes: "  Observação completa, com acentos e espaços preservados.  ",
        performedAt: "2026-11-26",
        retroactiveReason: "technical_unavailability",
        retroactiveJustification: "Justificação completa",
        plannedTaskId: 713,
        createNonconformity: true,
        severity: "high",
        payload: {
          weeklyChecklistItemId: point.id,
          weeklyChecklistSection: point.section,
          weeklyFactoryId: point.factoryId,
          actualVerificationDate: "2026-11-26",
          evidencePhotos: ["foto-1.png", "foto-2.png"],
          measurements: { temperature: 4.5, reviewed: true },
        },
      });
      expect(createControlEntryInput.parse(input)).toEqual({
        ...input,
        title: `Controlo Semanal · ${point.id} — ${point.section}`,
        payload: { ...input.payload, weeklyChecklistLabel: point.label },
      });
    }
  });

  it("mantém 180 como limite de todos os outros módulos mesmo com um ID semanal conhecido", () => {
    for (const module of qualityModuleValues.filter(module => module !== "weekly_checklist")) {
      const input = weeklyInput(point, { module, title: "x".repeat(180) });
      expect(createControlEntryInput.parse(input).title).toBe(input.title);
      expect(createControlEntryInput.parse(input).payload).toEqual(input.payload);
      expect(expectInvalidField({ ...input, title: "x".repeat(181) }, "title")).toContainEqual({
        code: "custom", path: ["title"], message: titleLimitMessage,
      });
    }
  });

  it("rejeita títulos semanais acima de 180 com ponto desconhecido, de outra fábrica ou sem fábrica/ID", () => {
    const invalidIdentities: Partial<EntryInput>[] = [
      { payload: { weeklyChecklistItemId: "F1-99" } },
      { payload: { weeklyChecklistItemId: "F2-13" } },
      { factoryId: undefined },
      { factoryId: 4 },
      { payload: {} },
      { payload: undefined },
      { payload: { weeklyChecklistItemId: 13 } },
    ];
    for (const identity of invalidIdentities) {
      const input = weeklyInput(point, { ...identity, title: "x".repeat(181) });
      expect(expectInvalidField(input, "title")).toContainEqual({
        code: "custom", path: ["title"], message: titleLimitMessage,
      });
      // O schema não substitui os guards de identidade/área/cobertura da mutation.
      const shortInput = { ...input, title: "x".repeat(180) };
      const parsed = createControlEntryInput.parse(shortInput);
      expect(parsed.title).toBe(shortInput.title);
      expect(parsed.payload).toEqual(shortInput.payload ?? {});
    }
  });

  it("aceita no máximo 3000 caracteres para um ponto conhecido antes da normalização", () => {
    const input = weeklyInput(point, { title: "x".repeat(3000) });
    const parsed = createControlEntryInput.parse(input);
    expect(parsed.title).toBe(`Controlo Semanal · ${point.id} — ${point.section}`);
    expect(parsed.payload.weeklyChecklistLabel).toBe(point.label);
    expect(expectInvalidField({ ...input, title: "x".repeat(3001) }, "title")).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "too_big", maximum: 3000, path: ["title"] })]),
    );
  });
});

describe("restantes limites e defaults do createControlEntryInput", () => {
  const ordinaryInput: EntryInput = { module: "monthly_checklist", title: "OK", area: "AA" };

  it("conserva defaults e campos opcionais sem introduzir valores de resultado ou data", () => {
    expect(createControlEntryInput.parse(ordinaryInput)).toEqual({
      ...ordinaryInput, payload: {}, createNonconformity: false, severity: "medium",
    });
    const weekly = createControlEntryInput.parse(weeklyInput(point, { result: undefined }));
    expect(weekly.createNonconformity).toBe(false);
    expect(weekly.severity).toBe("medium");
    expect(weekly.result).toBeUndefined();
    expect(weekly.performedAt).toBeUndefined();
  });

  it("aceita os limites inclusivos de título/área/notas e preserva severidade, resultado e data", () => {
    for (const severity of ["critical", "high", "medium", "low"] as const) {
      const input: EntryInput = {
        ...ordinaryInput,
        title: "x".repeat(180),
        area: "a".repeat(120),
        notes: "n".repeat(3000),
        result: "N/A",
        performedAt: "2026-11-26",
        severity,
        createNonconformity: true,
        factoryId: 2,
        plannedTaskId: 42,
        retroactiveReason: "other",
        retroactiveJustification: "  Justificação manual  ",
        payload: { untouched: [1, "texto", { ok: true }] },
      };
      expect(createControlEntryInput.parse(input)).toEqual({
        ...input, retroactiveJustification: "Justificação manual",
      });
    }
    expect(createControlEntryInput.parse({ ...ordinaryInput, notes: "" }).notes).toBe("");
  });

  it("não relaxa mínimos, máximos, enums nem o formato ISO da data", () => {
    const invalidCases: Array<{ field: string; value: unknown }> = [
      { field: "title", value: "x" },
      { field: "area", value: "a" },
      { field: "area", value: "a".repeat(121) },
      { field: "notes", value: "n".repeat(3001) },
      { field: "result", value: "OK" },
      { field: "performedAt", value: "26/11/2026" },
      { field: "performedAt", value: "2026-1-26" },
      { field: "severity", value: "urgent" },
      { field: "module", value: "unknown_module" },
      { field: "factoryId", value: 1.5 },
      { field: "plannedTaskId", value: 1.5 },
      { field: "retroactiveReason", value: "unknown_reason" },
      { field: "retroactiveJustification", value: "x".repeat(1501) },
      { field: "createNonconformity", value: "true" },
    ];
    for (const { field, value } of invalidCases) {
      expectInvalidField({ ...ordinaryInput, [field]: value }, field);
    }
  });
});

describe("erros de gravação semanal apresentados em português", () => {
  it("converte o JSON Zod do título mostrado no erro e o erro real do contrato em texto humano", () => {
    const screenshotError = JSON.stringify([{
      origin: "string",
      code: "too_big",
      maximum: 180,
      inclusive: true,
      path: ["title"],
      message: "Too big: expected string to have <=180 characters",
    }], null, 2);
    const rejected = createControlEntryInput.safeParse({
      module: "monthly_checklist", title: "x".repeat(181), area: "Geral",
    });
    expect(rejected.success).toBe(false);
    if (rejected.success) throw new Error("O título inválido foi aceite");
    for (const raw of [screenshotError, rejected.error.message]) {
      const message = weeklyChecklistSaveErrorMessage(new Error(raw));
      expect(message).toBe("Não foi possível validar o título deste ponto semanal. Atualize a página e retome os pontos por guardar.");
      expect(message).not.toBe(raw);
      expect(message).not.toMatch(/too_big|\"path\"|\"code\"|Too big|^\s*[\[{]/);
    }
  });

  it("traduz outros erros Zod sem expor JSON técnico", () => {
    const rejected = createControlEntryInput.safeParse(weeklyInput(point, { notes: "n".repeat(3001) }));
    expect(rejected.success).toBe(false);
    if (rejected.success) throw new Error("As observações inválidas foram aceites");
    expect(weeklyChecklistSaveErrorMessage(rejected.error)).toBe(
      "Não foi possível validar os dados deste ponto semanal. Confirme o resultado e as observações e retome os pontos por guardar.",
    );
  });

  it("mantém intactos os erros operacionais e não confunde JSON arbitrário com erros Zod", () => {
    for (const message of [
      "A ligação ao servidor foi interrompida. Tente novamente.",
      "Este ponto/área já foi registado nesta tarefa semanal. Utilize a edição do registo existente.",
      '{"message":"Falha operacional"}',
      "[]",
    ]) {
      expect(weeklyChecklistSaveErrorMessage(new Error(message))).toBe(message);
    }
    expect(weeklyChecklistSaveErrorMessage(undefined)).toBe("Não foi possível guardar a área.");
  });
});

describe("ligação do contrato à mutation real", () => {
  it("usa createControlEntryInput como input de qualityRouter.createEntry", () => {
    const routerSource = readFileSync(new URL("./routers/quality.ts", import.meta.url), "utf8");
    expect(routerSource).toMatch(/createEntry:\s*qualityOperatorProcedure\s*\.input\(createControlEntryInput\)/);
  });
});
