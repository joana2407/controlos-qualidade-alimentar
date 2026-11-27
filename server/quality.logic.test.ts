import { describe, expect, it } from "vitest";
import { businessDayAfter, calculateConformityRate, calculateDispatchConformity, calculateSensoryScore, fragileInspectionDelayDays, fragileInspectionDueDate, isBusinessDay, isFragileInspectionPending, isPortuguesePublicHoliday, nextBusinessDay, shouldCreateCriticalMetalAlert } from "./quality.logic";
import { fragileInspectionCycleAt, fragileInspectionCycleReference } from "../shared/fragile-cycle";
import { lisbonCalendarDateToUtc, lisbonDateInputValue } from "../shared/lisbon-time";

describe("quality calculations", () => {
  it("applies the fixed sensory weights and converts the result to percentage", () => {
    const result = calculateSensoryScore({ aspeto: 5, fimDeBoca: 4, cor: 3, cheiro: 4, textura: 5, sabor: 2 });
    expect(result).toEqual({ scoreOnFive: 3.25, percentage: 65 });
  });

  it("calculates conformity only from applicable C and NC results", () => {
    expect(calculateConformityRate(["C", "NC", "N/A", "C"])).toBe(66.7);
    expect(calculateConformityRate(["N/A"])).toBe(0);
  });

  it("creates a critical alert only for non-conforming metal detector controls", () => {
    expect(shouldCreateCriticalMetalAlert("metal_detectors", "NC")).toBe(true);
    expect(shouldCreateCriticalMetalAlert("bphf", "NC")).toBe(false);
    expect(shouldCreateCriticalMetalAlert("metal_detectors", "C")).toBe(false);
  });

  it("considera apenas segunda a sexta-feira no calendário operacional", () => {
    const friday = new Date(2026, 7, 14, 10, 0, 0);
    const saturday = new Date(2026, 7, 15, 10, 0, 0);
    expect(isBusinessDay(friday)).toBe(true);
    expect(isBusinessDay(saturday)).toBe(false);
    expect(nextBusinessDay(saturday)).toMatchObject(new Date(2026, 7, 17, 0, 0, 0));
    expect(businessDayAfter(friday)).toMatchObject(new Date(2026, 7, 17, 0, 0, 0));
  });

  it("exclui feriados nacionais portugueses e avança para o próximo dia operacional", () => {
    const goodFriday = new Date(2026, 3, 3, 10, 0, 0);
    const freedomDay = new Date(2026, 3, 25, 10, 0, 0);
    expect(isPortuguesePublicHoliday(goodFriday)).toBe(true);
    expect(isBusinessDay(goodFriday)).toBe(false);
    expect(isBusinessDay(freedomDay)).toBe(false);
    expect(nextBusinessDay(goodFriday)).toMatchObject(new Date(2026, 3, 6, 0, 0, 0));
    expect(businessDayAfter(new Date(2026, 3, 2, 10, 0, 0))).toMatchObject(new Date(2026, 3, 6, 0, 0, 0));
  });

  it("agenda pendências diárias em dias úteis e as restantes periodicidades à sexta-feira", () => {
    const thursday = new Date(2026, 7, 13, 10, 0, 0);
    const friday = new Date(2026, 7, 14, 10, 0, 0);
    expect(isFragileInspectionPending("D", new Date(2026, 7, 13, 8, 0, 0), thursday)).toBe(false);
    expect(isFragileInspectionPending("D", new Date(2026, 7, 12, 16, 0, 0), thursday)).toBe(true);
    expect(isFragileInspectionPending("S", null, thursday)).toBe(false);
    expect(isFragileInspectionPending("Q", null, thursday)).toBe(false);
    expect(isFragileInspectionPending("M", null, thursday)).toBe(false);
    expect(isFragileInspectionPending("S", new Date(2026, 7, 7, 9, 0, 0), friday)).toBe(true);
    expect(isFragileInspectionPending("Q", new Date(2026, 6, 31, 10, 0, 0), friday)).toBe(true);
    expect(isFragileInspectionPending("M", new Date(2026, 6, 31, 8, 0, 0), friday)).toBe(false);
    expect(isFragileInspectionPending("M", null, friday)).toBe(true);
    expect(fragileInspectionDelayDays("S", new Date(2026, 7, 7, 9, 0, 0), new Date(2026, 7, 21, 10, 0, 0))).toBe(7);
  });

  it("calcula a periodicidade mensal a partir da última inspeção e aguarda a sexta-feira seguinte ao vencimento", () => {
    const lastInspection = new Date(2026, 7, 28, 10, 0, 0);
    const dueDate = fragileInspectionDueDate("M", lastInspection);

    expect(lisbonDateInputValue(dueDate)).toBe("2026-10-02");
    expect(isFragileInspectionPending("M", lastInspection, new Date(2026, 8, 25, 10, 0, 0))).toBe(false);
    expect(isFragileInspectionPending("M", lastInspection, new Date(2026, 8, 28, 10, 0, 0))).toBe(false);
    expect(isFragileInspectionPending("M", lastInspection, new Date(2026, 9, 2, 10, 0, 0))).toBe(true);
    expect(lisbonDateInputValue(fragileInspectionDueDate("M", new Date(2026, 0, 31, 10, 0, 0)))).toBe("2026-03-06");
  });

  it("antecipa Quebráveis para quinta-feira quando sexta-feira é feriado e mantém o atraso no próximo dia útil", () => {
    const thursday = new Date(2026, 3, 2, 10, 0, 0);
    const goodFriday = new Date(2026, 3, 3, 10, 0, 0);
    const monday = new Date(2026, 3, 6, 10, 0, 0);
    expect(lisbonDateInputValue(fragileInspectionDueDate("S", new Date(2026, 2, 27, 9, 0, 0)))).toBe("2026-04-02");
    expect(isFragileInspectionPending("S", new Date(2026, 2, 27, 9, 0, 0), thursday)).toBe(true);
    expect(isFragileInspectionPending("S", new Date(2026, 2, 27, 9, 0, 0), goodFriday)).toBe(false);
    expect(isFragileInspectionPending("S", new Date(2026, 2, 27, 9, 0, 0), monday)).toBe(true);
  });

  it("calcula C para a expedição apenas quando os cinco critérios estão conformes", () => {
    expect(calculateDispatchConformity({ orderedBoxes: 24, dispatchedBoxes: 24, productLabelResult: "C", boxLabelResult: "C", productTemperature: 24.7, vehicleTemperature: 25, productTemperatureLimit: 25, vehicleTemperatureLimit: 25 })).toEqual({ result: "C", quantityResult: "C", productTemperatureResult: "C", vehicleTemperatureResult: "C" });
  });

  it("calcula NC para temperaturas acima do limite e para divergências de quantidade ou rótulo", () => {
    expect(calculateDispatchConformity({ orderedBoxes: 24, dispatchedBoxes: 24, productLabelResult: "C", boxLabelResult: "C", productTemperature: -17.9, vehicleTemperature: -18, productTemperatureLimit: -18, vehicleTemperatureLimit: -18 })).toMatchObject({ result: "NC", productTemperatureResult: "NC", vehicleTemperatureResult: "C" });
    expect(calculateDispatchConformity({ orderedBoxes: 25, dispatchedBoxes: 24, productLabelResult: "NC", boxLabelResult: "C", productTemperature: 12, vehicleTemperature: 10, productTemperatureLimit: 25, vehicleTemperatureLimit: 25 })).toMatchObject({ result: "NC", quantityResult: "NC" });
  });
});

describe("fragile inspection calendar cycles", () => {
  const calendarDate = lisbonCalendarDateToUtc;
  const dueKey = (periodicity: "D" | "S" | "Q" | "M", last: string | null, reference = "2026-11-27") =>
    lisbonDateInputValue(fragileInspectionDueDate(periodicity, last ? calendarDate(last) : null, calendarDate(reference)));

  it("mantém 27/11 como próximo ciclo semanal quando o plano de 20/11 é registado em 23/11", () => {
    const entry = {
      completedAt: calendarDate("2026-11-23"),
      payload: {
        plannedDate: "2026-11-20T12:00:00.000Z",
        actualVerificationDate: "2026-11-23",
        retroactiveJustification: { code: "verified_not_registered" },
      },
    };
    const cycleAt = fragileInspectionCycleReference(entry);
    expect(lisbonDateInputValue(cycleAt)).toBe("2026-11-20");
    expect(fragileInspectionCycleAt(entry)).toEqual(cycleAt);
    expect(lisbonDateInputValue(fragileInspectionDueDate("S", cycleAt))).toBe("2026-11-27");
    expect(isFragileInspectionPending("S", cycleAt, calendarDate("2026-11-26"))).toBe(false);
    expect(isFragileInspectionPending("S", cycleAt, calendarDate("2026-11-27"))).toBe(true);
    expect(fragileInspectionDelayDays("S", cycleAt, calendarDate("2026-11-27"))).toBe(0);
    expect(entry.payload.actualVerificationDate).toBe("2026-11-23");
    expect(entry.completedAt).toEqual(calendarDate("2026-11-23"));
  });

  it("não reinicia o ciclo quinzenal nem mensal a partir do lançamento tardio", () => {
    const entry = {
      completedAt: calendarDate("2026-11-23"),
      payload: { plannedDate: "2026-10-23", actualVerificationDate: "2026-11-23" },
    };
    const cycleAt = fragileInspectionCycleReference(entry);
    expect(lisbonDateInputValue(fragileInspectionDueDate("Q", cycleAt))).toBe("2026-11-06");
    expect(lisbonDateInputValue(fragileInspectionDueDate("M", cycleAt))).toBe("2026-11-27");
    expect(isFragileInspectionPending("M", cycleAt, calendarDate("2026-11-27"))).toBe(true);
  });

  it("mantém o ciclo original também numa antecipação ou indisponibilidade técnica", () => {
    const early = { completedAt: calendarDate("2026-11-18"), payload: { plannedDate: "2026-11-20", actualVerificationDate: "2026-11-18", registeredAheadOfPlannedDate: true } };
    const late = { completedAt: calendarDate("2026-11-23"), payload: { plannedDate: "2026-11-20", actualVerificationDate: "2026-11-23", retroactiveJustification: { code: "technical_unavailability" } } };
    expect(lisbonDateInputValue(fragileInspectionCycleReference(early))).toBe("2026-11-20");
    expect(lisbonDateInputValue(fragileInspectionCycleReference(late))).toBe("2026-11-20");
  });

  it("conserva S/Q/M e o mês de calendário em vez de quatro semanas", () => {
    expect(dueKey("S", "2026-11-20")).toBe("2026-11-27");
    expect(dueKey("Q", "2026-11-13")).toBe("2026-11-27");
    expect(dueKey("M", "2026-08-28")).toBe("2026-10-02");
    expect(dueKey("M", "2026-01-31")).toBe("2026-03-06");
  });

  it.each(["S", "Q", "M"] as const)("antecipa %s para 24/12 quando sexta-feira é Natal", periodicity => {
    const previous = periodicity === "S" ? "2026-12-18" : periodicity === "Q" ? "2026-12-11" : "2026-11-20";
    expect(dueKey(periodicity, previous, "2026-12-24")).toBe("2026-12-24");
    expect(isFragileInspectionPending(periodicity, calendarDate(previous), calendarDate("2026-12-23"))).toBe(false);
    expect(isFragileInspectionPending(periodicity, calendarDate(previous), calendarDate("2026-12-24"))).toBe(true);
    expect(isFragileInspectionPending(periodicity, calendarDate(previous), calendarDate("2026-12-25"))).toBe(false);
    expect(fragileInspectionDelayDays(periodicity, calendarDate(previous), calendarDate("2026-12-28"))).toBe(4);
  });

  it("oferece pontos sem histórico no último dia útil da semana de Natal", () => {
    expect(dueKey("S", null, "2026-12-24")).toBe("2026-12-24");
    expect(isFragileInspectionPending("Q", null, calendarDate("2026-12-24"))).toBe(true);
    expect(isFragileInspectionPending("M", null, calendarDate("2026-12-24"))).toBe(true);
  });

  it("não deixa a antecipação por feriado deslocar os ciclos seguintes", () => {
    expect(dueKey("S", "2026-12-24")).toBe("2026-12-31");
    expect(dueKey("Q", "2026-12-24")).toBe("2027-01-08");
    expect(dueKey("M", "2026-12-24")).toBe("2027-01-29");
    expect(dueKey("S", "2026-04-02")).toBe("2026-04-10");
  });

  it("recorre à data efetiva e à conclusão apenas para dados legados sem plano válido", () => {
    expect(lisbonDateInputValue(fragileInspectionCycleReference({ completedAt: calendarDate("2026-11-23"), payload: { actualVerificationDate: "2026-11-20" } }))).toBe("2026-11-20");
    expect(lisbonDateInputValue(fragileInspectionCycleReference({ completedAt: calendarDate("2026-11-23"), payload: { plannedDate: "2026-02-30", actualVerificationDate: "2026-11-20" } }))).toBe("2026-11-20");
    expect(lisbonDateInputValue(fragileInspectionCycleReference({ completedAt: calendarDate("2026-11-23"), payload: { plannedDate: "inválida", actualVerificationDate: "2026-02-30" } }))).toBe("2026-11-23");
    expect(lisbonDateInputValue(fragileInspectionCycleReference({ completedAt: calendarDate("2026-11-23"), payload: [] }))).toBe("2026-11-23");
  });

  it("interpreta o plano como dia de Lisboa na meia-noite de verão", () => {
    const cycleAt = fragileInspectionCycleReference({ completedAt: calendarDate("2026-07-06"), payload: { plannedDate: "2026-07-02T23:00:00.000Z", actualVerificationDate: "2026-07-06" } });
    expect(lisbonDateInputValue(cycleAt)).toBe("2026-07-03");
    expect(lisbonDateInputValue(fragileInspectionDueDate("S", cycleAt))).toBe("2026-07-10");
  });

  it("marca a pendência à meia-noite de Lisboa mesmo quando em UTC ainda é quinta-feira", () => {
    const last = calendarDate("2026-07-03");
    expect(fragileInspectionDueDate("S", last).toISOString()).toBe("2026-07-09T23:00:00.000Z");
    expect(isFragileInspectionPending("S", last, new Date("2026-07-09T22:59:59.999Z"))).toBe(false);
    expect(isFragileInspectionPending("S", last, new Date("2026-07-09T23:00:00.000Z"))).toBe(true);
  });

  it("mantém D em dias úteis usando o dia de Lisboa, não o dia de registo", () => {
    const last = calendarDate("2026-07-09");
    expect(isFragileInspectionPending("D", last, new Date("2026-07-09T23:00:00.000Z"))).toBe(true);
    expect(isFragileInspectionPending("D", calendarDate("2026-07-10"), new Date("2026-07-10T11:00:00.000Z"))).toBe(false);
    expect(isFragileInspectionPending("D", last, calendarDate("2026-07-11"))).toBe(false);
  });

  it("conta os dias em atraso sem perder um dia nas mudanças DST", () => {
    expect(fragileInspectionDelayDays("S", calendarDate("2026-03-20"), new Date("2026-03-29T23:00:00.000Z"))).toBe(3);
    expect(fragileInspectionDelayDays("S", calendarDate("2026-10-16"), new Date("2026-10-26T00:00:00.000Z"))).toBe(3);
  });
});
