import { describe, expect, it } from "vitest";
import {
  weeklyChecklistAreaCounts,
  weeklyChecklistAreaProgress,
  weeklyChecklistItemsForFactory,
} from "../shared/weekly-checklist";

const slot = (itemId: string, area: string) => JSON.stringify(["weekly", itemId, area]);
const slotsFor = (factoryId: number) => weeklyChecklistItemsForFactory(factoryId)
  .flatMap(item => item.areas.map(area => slot(item.id, area)));
const areasFor = (factoryId: number) => Array.from(new Set(
  weeklyChecklistItemsForFactory(factoryId).flatMap(item => item.areas),
));
const slotsForArea = (factoryId: number, area: string) => weeklyChecklistItemsForFactory(factoryId)
  .filter(item => item.areas.includes(area)).map(item => slot(item.id, area));

function* once(slots: string[]) {
  yield* slots;
}

describe.each([1, 2, 3])("progresso de áreas da checklist semanal — fábrica %i", factoryId => {
  const items = weeklyChecklistItemsForFactory(factoryId);
  const areas = areasFor(factoryId);
  const allSlots = slotsFor(factoryId);
  const firstArea = areas[0]!;
  const firstAreaSlots = slotsForArea(factoryId, firstArea);

  it("deriva totais do catálogo, pela sua ordem, com todas as áreas pendentes", () => {
    const expected = areas.map(area => ({
      area,
      total: slotsForArea(factoryId, area).length,
      completed: 0,
      done: false,
    }));
    expect(weeklyChecklistAreaProgress(factoryId, [...allSlots].reverse(), [])).toEqual(expected);
    expect(weeklyChecklistAreaCounts(factoryId, allSlots, [])).toEqual({
      total: areas.length, completed: 0, pending: areas.length,
    });
  });

  it("usa apenas os pontos do snapshot parcial no total da área e ignora áreas fora dele", () => {
    expect(firstAreaSlots.length).toBeGreaterThan(2);
    const snapshot = firstAreaSlots.slice(0, 2);
    expect(weeklyChecklistAreaProgress(factoryId, snapshot, allSlots)).toEqual([
      { area: firstArea, total: snapshot.length, completed: snapshot.length, done: true },
    ]);
    expect(weeklyChecklistAreaCounts(factoryId, snapshot, allSlots)).toEqual({
      total: 1, completed: 1, pending: 0,
    });
  });

  it("mantém uma área pendente até todos os seus pontos esperados estarem persistidos", () => {
    const snapshot = firstAreaSlots.slice(0, 2);
    expect(weeklyChecklistAreaProgress(factoryId, snapshot, [snapshot[0]!])).toEqual([
      { area: firstArea, total: snapshot.length, completed: 1, done: false },
    ]);
    expect(weeklyChecklistAreaCounts(factoryId, snapshot, [snapshot[0]!])).toEqual({
      total: 1, completed: 0, pending: 1,
    });
    expect(weeklyChecklistAreaProgress(factoryId, snapshot, snapshot)).toEqual([
      { area: firstArea, total: snapshot.length, completed: snapshot.length, done: true },
    ]);
  });

  it("conta áreas concluídas, não pontos, e conclui todas quando todos os slots estão salvos", () => {
    const partial = weeklyChecklistAreaProgress(factoryId, allSlots, firstAreaSlots);
    expect(partial.find(area => area.area === firstArea)?.done).toBe(true);
    expect(partial.filter(area => area.done)).toHaveLength(1);
    expect(weeklyChecklistAreaCounts(factoryId, allSlots, firstAreaSlots)).toEqual({
      total: areas.length, completed: 1, pending: areas.length - 1,
    });
    expect(weeklyChecklistAreaProgress(factoryId, allSlots, allSlots)).toEqual(areas.map(area => ({
      area,
      total: slotsForArea(factoryId, area).length,
      completed: slotsForArea(factoryId, area).length,
      done: true,
    })));
    expect(weeklyChecklistAreaCounts(factoryId, allSlots, allSlots)).toEqual({
      total: areas.length, completed: areas.length, pending: 0,
    });
  });

  it("deduplica expectedSlots e completedSlots e aceita sets e iteráveis de passagem única", () => {
    const snapshot = firstAreaSlots.slice(0, 2);
    const repeatedSnapshot = [...snapshot, ...snapshot, snapshot[0]!];
    const repeatedCompleted = [snapshot[0]!, snapshot[0]!, snapshot[0]!];
    const expected = [{ area: firstArea, total: snapshot.length, completed: 1, done: false }];
    expect(weeklyChecklistAreaProgress(factoryId, repeatedSnapshot, repeatedCompleted)).toEqual(expected);
    expect(weeklyChecklistAreaProgress(factoryId, new Set(repeatedSnapshot), new Set(repeatedCompleted))).toEqual(expected);
    expect(weeklyChecklistAreaProgress(factoryId, once(repeatedSnapshot), once(repeatedCompleted))).toEqual(expected);
    expect(weeklyChecklistAreaCounts(factoryId, once(repeatedSnapshot), once(repeatedCompleted))).toEqual({
      total: 1, completed: 0, pending: 1,
    });
  });

  it("ignora slots inválidos, de outra fábrica e células pretas mesmo presentes nos dois inputs", () => {
    const otherFactory = [1, 2, 3].find(id => id !== factoryId)!;
    const blackItem = items.find(item => areas.some(area => !item.areas.includes(area)))!;
    const blackArea = areas.find(area => !blackItem.areas.includes(area))!;
    expect(blackItem).toBeTruthy();
    expect(blackArea).toBeTruthy();
    const rejected = [
      ...slotsFor(otherFactory),
      slot(blackItem.id, blackArea),
      "not-json",
      "null",
      "[]",
      JSON.stringify({ type: "weekly", itemId: items[0]!.id, area: firstArea }),
      JSON.stringify(["daily", items[0]!.id, firstArea]),
      JSON.stringify(["weekly", items[0]!.id]),
      JSON.stringify(["weekly", items[0]!.id, firstArea, "extra"]),
      JSON.stringify(["weekly", factoryId, firstArea]),
      slot("missing-item", firstArea),
      slot(items[0]!.id, "Área inexistente"),
    ];
    const snapshot = firstAreaSlots.slice(0, 2);
    const expected = [{ area: firstArea, total: snapshot.length, completed: 1, done: false }];
    expect(weeklyChecklistAreaProgress(factoryId, [...snapshot, ...rejected], [snapshot[0]!, ...rejected])).toEqual(expected);
    expect(weeklyChecklistAreaCounts(factoryId, [...snapshot, ...rejected], [snapshot[0]!, ...rejected])).toEqual({
      total: 1, completed: 0, pending: 1,
    });
    expect(weeklyChecklistAreaProgress(factoryId, rejected, rejected)).toEqual([]);
    expect(weeklyChecklistAreaCounts(factoryId, rejected, rejected)).toEqual({ total: 0, completed: 0, pending: 0 });
  });

  it("mantém a ordem global das áreas mesmo com snapshots de pontos posteriores", () => {
    // A primeira área reaparece num ponto posterior; não deve mudar de ordem
    // só porque o seu ponto mais antigo ficou fora do snapshot.
    const laterFirstAreaSlot = firstAreaSlots.at(-1)!;
    const secondArea = areas[1]!;
    const secondAreaSlot = slotsForArea(factoryId, secondArea)[0]!;
    const snapshot = [secondAreaSlot, laterFirstAreaSlot];
    expect(weeklyChecklistAreaProgress(factoryId, snapshot, []).map(area => area.area)).toEqual([
      firstArea, secondArea,
    ]);
  });

  it("não inclui áreas nem completude quando o snapshot está vazio", () => {
    expect(weeklyChecklistAreaProgress(factoryId, [], allSlots)).toEqual([]);
    expect(weeklyChecklistAreaCounts(factoryId, [], allSlots)).toEqual({ total: 0, completed: 0, pending: 0 });
  });
});

describe("fábricas inválidas na checklist semanal", () => {
  it.each([0, -1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("não devolve áreas para %s", factoryId => {
    const slots = [1, 2, 3].flatMap(slotsFor);
    expect(weeklyChecklistAreaProgress(factoryId, slots, slots)).toEqual([]);
    expect(weeklyChecklistAreaCounts(factoryId, slots, slots)).toEqual({ total: 0, completed: 0, pending: 0 });
  });
});
