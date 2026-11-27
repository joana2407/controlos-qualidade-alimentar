import { describe, expect, it } from "vitest";
import {
  businessDayAfter,
  calculateConformityRate,
  calculateDispatchConformity,
  calculateSensoryScore,
  fragileInspectionDelayDays,
  fragileInspectionDueDate,
  isBusinessDay,
  isFragileInspectionPending,
  isPortuguesePublicHoliday,
  nextBusinessDay,
  shouldCreateCriticalMetalAlert,
} from "./quality.logic";
import {
  fragileInspectionCycleAt,
  fragileInspectionCycleReference,
} from "../shared/fragile-cycle";
import {
  lisbonCalendarDateToUtc,
  lisbonDateInputValue,
} from "../shared/lisbon-time";
import type { FragileRoutineSettings } from "../shared/fragile-routine";

const date = lisbonCalendarDateToUtc;
const dueKey = (
  periodicity: "D" | "S" | "Q" | "M",
  last: string | null,
  reference = "2026-11-27",
  settings?: Partial<FragileRoutineSettings>
) =>
  lisbonDateInputValue(
    fragileInspectionDueDate(
      periodicity,
      last ? date(last) : null,
      date(reference),
      settings
    )
  );

describe("quality calculations", () => {
  it("applies the fixed sensory weights and converts the result to percentage", () => {
    expect(
      calculateSensoryScore({
        aspeto: 5,
        fimDeBoca: 4,
        cor: 3,
        cheiro: 4,
        textura: 5,
        sabor: 2,
      })
    ).toEqual({ scoreOnFive: 3.25, percentage: 65 });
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
  it("considera apenas dias úteis portugueses no calendário operacional de Lisboa", () => {
    expect(isBusinessDay(date("2026-08-14"))).toBe(true);
    expect(isBusinessDay(date("2026-08-15"))).toBe(false);
    expect(lisbonDateInputValue(nextBusinessDay(date("2026-08-15")))).toBe(
      "2026-08-17"
    );
    expect(lisbonDateInputValue(businessDayAfter(date("2026-08-14")))).toBe(
      "2026-08-17"
    );
    expect(isPortuguesePublicHoliday(date("2026-04-03"))).toBe(true);
    expect(isBusinessDay(date("2026-04-25"))).toBe(false);
    expect(lisbonDateInputValue(nextBusinessDay(date("2026-04-03")))).toBe(
      "2026-04-06"
    );
    expect(lisbonDateInputValue(businessDayAfter(date("2026-04-02")))).toBe(
      "2026-04-06"
    );
    expect(nextBusinessDay(date("2026-07-10")).toISOString()).toBe(
      "2026-07-09T23:00:00.000Z"
    );
  });
  it("calcula C para a expedição apenas quando os cinco critérios estão conformes", () => {
    expect(
      calculateDispatchConformity({
        orderedBoxes: 24,
        dispatchedBoxes: 24,
        productLabelResult: "C",
        boxLabelResult: "C",
        productTemperature: 24.7,
        vehicleTemperature: 25,
        productTemperatureLimit: 25,
        vehicleTemperatureLimit: 25,
      })
    ).toEqual({
      result: "C",
      quantityResult: "C",
      productTemperatureResult: "C",
      vehicleTemperatureResult: "C",
    });
  });
  it("calcula NC para temperaturas acima do limite e divergências de quantidade ou rótulo", () => {
    expect(
      calculateDispatchConformity({
        orderedBoxes: 24,
        dispatchedBoxes: 24,
        productLabelResult: "C",
        boxLabelResult: "C",
        productTemperature: -17.9,
        vehicleTemperature: -18,
        productTemperatureLimit: -18,
        vehicleTemperatureLimit: -18,
      })
    ).toMatchObject({
      result: "NC",
      productTemperatureResult: "NC",
      vehicleTemperatureResult: "C",
    });
    expect(
      calculateDispatchConformity({
        orderedBoxes: 25,
        dispatchedBoxes: 24,
        productLabelResult: "NC",
        boxLabelResult: "C",
        productTemperature: 12,
        vehicleTemperature: 10,
        productTemperatureLimit: 25,
        vehicleTemperatureLimit: 25,
      })
    ).toMatchObject({ result: "NC", quantityResult: "NC" });
  });
});

describe("fragile inspection calendar cycles", () => {
  it("segunda semanal não suprime sexta da mesma semana; sexta cumprida passa à seguinte", () => {
    expect(dueKey("S", "2026-11-23")).toBe("2026-11-27");
    expect(dueKey("S", "2026-11-26")).toBe("2026-11-27");
    expect(dueKey("S", "2026-11-27")).toBe("2026-12-04");
    expect(dueKey("S", null, "2026-11-23")).toBe("2026-11-27");
    expect(
      isFragileInspectionPending("S", date("2026-11-23"), date("2026-11-27"))
    ).toBe(true);
    expect(
      isFragileInspectionPending("S", date("2026-11-27"), date("2026-11-27"))
    ).toBe(false);
    expect(
      dueKey("S", "2026-11-23", "2026-11-27", { anticipationBusinessDays: 4 })
    ).toBe("2026-12-04");
  });

  it("calcula mensal dia28 como último útil do mês seguinte, nunca sexta após o mês", () => {
    expect(dueKey("M", "2026-08-28")).toBe("2026-09-30");
    expect(dueKey("M", "2026-01-31")).toBe("2026-02-27");
    expect(dueKey("M", "2026-10-23")).toBe("2026-11-30");
    expect(dueKey("M", null, "2026-08-14")).toBe("2026-08-31");
    expect(
      isFragileInspectionPending("M", date("2026-08-28"), date("2026-09-28"))
    ).toBe(false);
    expect(
      isFragileInspectionPending("M", date("2026-08-28"), date("2026-09-30"))
    ).toBe(true);
    expect(
      isFragileInspectionPending("M", date("2026-08-28"), date("2026-10-02"))
    ).toBe(true);
  });

  it("Q usa referência RQ fixa independentemente da última inspeção extra", () => {
    const settings = { routineAnchorDate: "2026-11-27" };
    expect(dueKey("Q", "2026-11-20", "2026-11-27", settings)).toBe(
      "2026-11-27"
    );
    expect(dueKey("Q", "2026-11-23", "2026-11-27", settings)).toBe(
      "2026-11-27"
    );
    expect(dueKey("Q", "2026-11-27", "2026-12-01", settings)).toBe(
      "2026-12-11"
    );
    expect(dueKey("Q", "2026-11-13", "2026-11-27", settings)).toBe(
      "2026-11-27"
    );
    expect(dueKey("Q", null, "2026-11-16", settings)).toBe("2026-11-27");
    expect(dueKey("Q", "2026-11-13", "2026-12-15", settings)).toBe(
      "2026-11-27"
    );
  });

  it("não fabrica atrasos anteriores à configuração ou existência do ponto", () => {
    const settings = { routineEffectiveFrom: "2026-11-28" };
    expect(dueKey("S", "2026-10-02", "2026-11-27", settings)).toBe(
      "2026-12-04"
    );
    expect(
      isFragileInspectionPending(
        "S",
        date("2026-10-02"),
        date("2026-11-27"),
        settings
      )
    ).toBe(false);
    expect(dueKey("M", null, "2026-10-01", { createdAt: "2026-11-01" })).toBe(
      "2026-11-30"
    );
  });

  it("antecipa fecho por feriado mas mantém o atraso em feriado/fim de semana", () => {
    const last = date("2026-03-27");
    expect(dueKey("S", "2026-03-27", "2026-04-02")).toBe("2026-04-02");
    expect(isFragileInspectionPending("S", last, date("2026-04-02"))).toBe(
      true
    );
    expect(isFragileInspectionPending("S", last, date("2026-04-03"))).toBe(
      true
    );
    expect(isFragileInspectionPending("S", last, date("2026-04-04"))).toBe(
      true
    );
    expect(isFragileInspectionPending("S", last, date("2026-04-06"))).toBe(
      true
    );
    expect(
      isFragileInspectionPending("S", date("2026-11-20"), date("2026-11-28"))
    ).toBe(true);
    expect(dueKey("S", null, "2026-11-28")).toBe("2026-11-27");
  });

  it("não deixa feriados deslocar os ciclos seguintes e M não usa Natal como fecho", () => {
    expect(dueKey("S", "2026-12-18", "2026-12-24")).toBe("2026-12-24");
    expect(dueKey("S", "2026-12-24", "2026-12-28")).toBe("2026-12-31");
    expect(
      dueKey("Q", "2026-12-24", "2026-12-28", {
        routineAnchorDate: "2026-12-25",
      })
    ).toBe("2027-01-08");
    expect(dueKey("M", "2026-11-20", "2026-12-24")).toBe("2026-12-31");
    expect(dueKey("M", "2026-12-24", "2027-01-01")).toBe("2027-01-29");
    expect(dueKey("S", "2026-04-02", "2026-04-06")).toBe("2026-04-10");
  });

  it("mantém data planeada de 20/11 quando registada em 23/11 sem apagar data real", () => {
    const entry = {
      completedAt: date("2026-11-23"),
      payload: {
        plannedDate: "2026-11-20T12:00:00.000Z",
        actualVerificationDate: "2026-11-23",
        retroactiveJustification: { code: "verified_not_registered" },
      },
    };
    const cycleAt = fragileInspectionCycleReference(entry);
    expect(lisbonDateInputValue(cycleAt)).toBe("2026-11-20");
    expect(fragileInspectionCycleAt(entry)).toEqual(cycleAt);
    expect(
      lisbonDateInputValue(
        fragileInspectionDueDate("S", cycleAt, date("2026-11-27"))
      )
    ).toBe("2026-11-27");
    expect(isFragileInspectionPending("S", cycleAt, date("2026-11-26"))).toBe(
      false
    );
    expect(isFragileInspectionPending("S", cycleAt, date("2026-11-27"))).toBe(
      true
    );
    expect(fragileInspectionDelayDays("S", cycleAt, date("2026-11-27"))).toBe(
      0
    );
    expect(entry.payload.actualVerificationDate).toBe("2026-11-23");
    expect(entry.completedAt).toEqual(date("2026-11-23"));
  });

  it("mantém associação original mesmo quando antecipada ou por indisponibilidade técnica", () => {
    const early = {
      completedAt: date("2026-11-18"),
      payload: {
        plannedDate: "2026-11-20",
        actualVerificationDate: "2026-11-18",
        registeredAheadOfPlannedDate: true,
      },
    };
    const late = {
      completedAt: date("2026-11-23"),
      payload: {
        plannedDate: "2026-11-20",
        actualVerificationDate: "2026-11-23",
        retroactiveJustification: { code: "technical_unavailability" },
      },
    };
    expect(lisbonDateInputValue(fragileInspectionCycleReference(early))).toBe(
      "2026-11-20"
    );
    expect(lisbonDateInputValue(fragileInspectionCycleReference(late))).toBe(
      "2026-11-20"
    );
  });

  it("recorre à data efetiva/conclusão para legados sem plano válido", () => {
    expect(
      lisbonDateInputValue(
        fragileInspectionCycleReference({
          completedAt: date("2026-11-23"),
          payload: { actualVerificationDate: "2026-11-20" },
        })
      )
    ).toBe("2026-11-20");
    expect(
      lisbonDateInputValue(
        fragileInspectionCycleReference({
          completedAt: date("2026-11-23"),
          payload: {
            plannedDate: "2026-02-30",
            actualVerificationDate: "2026-11-20",
          },
        })
      )
    ).toBe("2026-11-20");
    expect(
      lisbonDateInputValue(
        fragileInspectionCycleReference({
          completedAt: date("2026-11-23"),
          payload: {
            plannedDate: "inválida",
            actualVerificationDate: "2026-02-30",
          },
        })
      )
    ).toBe("2026-11-23");
    expect(
      lisbonDateInputValue(
        fragileInspectionCycleReference({
          completedAt: date("2026-11-23"),
          payload: [],
        })
      )
    ).toBe("2026-11-23");
  });

  it("interpreta plano como dia Lisboa à meia-noite de verão", () => {
    const cycleAt = fragileInspectionCycleReference({
      completedAt: date("2026-07-06"),
      payload: {
        plannedDate: "2026-07-02T23:00:00.000Z",
        actualVerificationDate: "2026-07-06",
      },
    });
    expect(lisbonDateInputValue(cycleAt)).toBe("2026-07-03");
    expect(
      lisbonDateInputValue(
        fragileInspectionDueDate("S", cycleAt, date("2026-07-09"))
      )
    ).toBe("2026-07-10");
  });

  it("marca pendência à meia-noite de Lisboa mesmo em UTC quinta-feira", () => {
    const last = date("2026-07-03");
    expect(
      fragileInspectionDueDate("S", last, date("2026-07-10")).toISOString()
    ).toBe("2026-07-09T23:00:00.000Z");
    expect(
      isFragileInspectionPending(
        "S",
        last,
        new Date("2026-07-09T22:59:59.999Z")
      )
    ).toBe(false);
    expect(
      isFragileInspectionPending(
        "S",
        last,
        new Date("2026-07-09T23:00:00.000Z")
      )
    ).toBe(true);
  });

  it("mantém D útil usando dia Lisboa, sem gerar rotina no sábado", () => {
    const last = date("2026-07-09");
    expect(
      isFragileInspectionPending(
        "D",
        last,
        new Date("2026-07-09T23:00:00.000Z")
      )
    ).toBe(true);
    expect(
      isFragileInspectionPending(
        "D",
        date("2026-07-10"),
        new Date("2026-07-10T11:00:00.000Z")
      )
    ).toBe(false);
    expect(isFragileInspectionPending("D", last, date("2026-07-11"))).toBe(
      false
    );
  });

  it("conta atraso em dias civis nas mudanças DST", () => {
    expect(
      fragileInspectionDelayDays(
        "S",
        date("2026-03-20"),
        new Date("2026-03-29T23:00:00.000Z")
      )
    ).toBe(3);
    expect(
      fragileInspectionDelayDays(
        "S",
        date("2026-10-16"),
        new Date("2026-10-26T00:00:00.000Z")
      )
    ).toBe(3);
    expect(
      fragileInspectionDelayDays("S", date("2026-12-18"), date("2026-12-28"))
    ).toBe(4);
  });
});
