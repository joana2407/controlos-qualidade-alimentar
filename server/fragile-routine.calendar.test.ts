import { describe, expect, it } from "vitest";
import {
  DEFAULT_FRAGILE_ROUTINE_ANCHOR_DATE,
  FRAGILE_ROUTINE_POLICY_START,
  fragileRoutineCalendarDateKey,
  fragileRoutineEntryDueDate,
  getFragileRoutinePeriod,
  isFragileRoutineBusinessDay,
  isFragileRoutineEntry,
  isFragileRoutinePublicHoliday,
  listFragileRoutinePeriods,
  type FragileRoutinePeriodicity,
  type FragileRoutineSettings,
} from "../shared/fragile-routine";
import { fragileInspectionCycleReference } from "../shared/fragile-cycle";
import {
  lisbonCalendarDateToUtc,
  lisbonDateInputValue,
} from "../shared/lisbon-time";

const date = lisbonCalendarDateToUtc;
const period = (
  periodicity: FragileRoutinePeriodicity,
  reference: string,
  settings: Partial<FragileRoutineSettings> = {}
) => getFragileRoutinePeriod({ ...settings, periodicity }, reference);
const legacy = (actualVerificationDate: string) => ({
  completedAt: date(actualVerificationDate),
  payload: { actualVerificationDate },
});

describe("motor puro de calendário de rotinas de Quebráveis", () => {
  it("exporta uma data de ativação de política e âncora Q fixa", () => {
    expect(FRAGILE_ROUTINE_POLICY_START).toBe("2026-11-27");
    expect(DEFAULT_FRAGILE_ROUTINE_ANCHOR_DATE).toBe("1970-01-09");
  });

  it("liga segunda-feira à sexta-feira da MESMA semana e conserva o período até domingo", () => {
    const expected = {
      key: "S:2026-11-23",
      startDate: "2026-11-23",
      endDate: "2026-11-29",
      dueDate: "2026-11-27",
      windowStartDate: "2026-11-27",
    };
    expect(period("S", "2026-11-23")).toEqual(expected);
    expect(period("S", "2026-11-29")).toEqual(expected);
    expect(period("S", "2026-11-30").dueDate).toBe("2026-12-04");
  });

  it.each([
    ["2026-08-28", "2026-08-31"],
    ["2026-09-28", "2026-09-30"],
    ["2026-02-01", "2026-02-27"],
    ["2028-02-15", "2028-02-29"],
    ["2026-05-31", "2026-05-29"],
    ["2026-12-24", "2026-12-31"],
  ])(
    "M %s vence no último útil do próprio mês %s, nunca à sexta do mês seguinte",
    (reference, due) => {
      expect(period("M", reference).dueDate).toBe(due);
    }
  );

  it("Q usa referência RQ fixa, inclui a primeira semana e atravessa anos", () => {
    const settings = { routineAnchorDate: "2026-11-27" };
    expect(period("Q", "2026-11-16", settings)).toEqual({
      key: "Q:2026-11-16",
      startDate: "2026-11-16",
      endDate: "2026-11-29",
      dueDate: "2026-11-27",
      windowStartDate: "2026-11-27",
    });
    expect(period("Q", "2026-11-23", settings).dueDate).toBe("2026-11-27");
    expect(period("Q", "2026-11-30", settings).dueDate).toBe("2026-12-11");
    expect(period("Q", "2026-12-21", settings).dueDate).toBe("2026-12-24");
    expect(period("Q", "2026-12-28", settings).dueDate).toBe("2027-01-08");
    expect(period("Q", "2026-11-15", settings).dueDate).toBe("2026-11-13");
    expect(
      period("Q", "2026-11-23", { routineAnchorDate: "2026-12-04" }).dueDate
    ).toBe("2026-12-04");
  });

  it("feriados nacionais antecipam o fecho mas não deslocam o próximo ciclo", () => {
    expect(period("S", "2026-04-03").dueDate).toBe("2026-04-02");
    expect(period("S", "2026-04-06").dueDate).toBe("2026-04-10");
    expect(
      period("Q", "2026-12-25", { routineAnchorDate: "2026-12-25" }).dueDate
    ).toBe("2026-12-24");
    expect(
      period("Q", "2026-12-28", { routineAnchorDate: "2026-12-25" }).dueDate
    ).toBe("2027-01-08");
    expect(period("M", "2027-12-01").dueDate).toBe("2027-12-31");
    expect(isFragileRoutinePublicHoliday("2026-04-03")).toBe(true);
    expect(isFragileRoutinePublicHoliday("2026-06-04")).toBe(true);
    expect(isFragileRoutinePublicHoliday("2026-06-10")).toBe(true);
    expect(isFragileRoutineBusinessDay("2026-04-06")).toBe(true);
  });

  it("D mantém apenas dias úteis e devolve próximo dia útil em feriados/fins de semana", () => {
    expect(period("D", "2026-11-27")).toEqual({
      key: "D:2026-11-27",
      startDate: "2026-11-27",
      endDate: "2026-11-27",
      dueDate: "2026-11-27",
      windowStartDate: "2026-11-27",
    });
    expect(period("D", "2026-11-28").dueDate).toBe("2026-11-30");
    expect(period("D", "2026-04-03").dueDate).toBe("2026-04-06");
    expect(
      listFragileRoutinePeriods(
        { periodicity: "D" },
        "2026-04-02",
        "2026-04-06"
      ).map(row => row.dueDate)
    ).toEqual(["2026-04-02", "2026-04-06"]);
    expect(
      listFragileRoutinePeriods(
        { periodicity: "D" },
        "2026-11-28",
        "2026-11-29"
      )
    ).toEqual([]);
  });

  it("conta antecipação em dias úteis, exclui feriados e limita ao início do período", () => {
    expect(
      period("S", "2026-11-23", { anticipationBusinessDays: 4 }).windowStartDate
    ).toBe("2026-11-23");
    expect(
      period("S", "2026-11-23", { anticipationBusinessDays: 10 })
        .windowStartDate
    ).toBe("2026-11-23");
    expect(
      period("Q", "2026-11-23", {
        routineAnchorDate: "2026-11-27",
        anticipationBusinessDays: 10,
      }).windowStartDate
    ).toBe("2026-11-16");
    expect(
      period("M", "2026-12-01", { anticipationBusinessDays: 5 }).windowStartDate
    ).toBe("2026-12-23");
    expect(
      period("S", "2026-04-02", { anticipationBusinessDays: 3 }).windowStartDate
    ).toBe("2026-03-30");
    expect(
      period("D", "2026-11-27", { anticipationBusinessDays: 10 })
        .windowStartDate
    ).toBe("2026-11-27");
    for (const invalid of [-1, 11, 1.5, NaN])
      expect(() =>
        period("S", "2026-11-27", { anticipationBusinessDays: invalid })
      ).toThrow(RangeError);
  });

  it("lista inclusivamente períodos sobrepostos sem duplicações ou perda silenciosa de atrasos", () => {
    const rows = listFragileRoutinePeriods(
      { periodicity: "S" },
      "2026-11-27",
      "2026-12-05"
    );
    expect(rows.map(row => row.key)).toEqual(["S:2026-11-23", "S:2026-11-30"]);
    expect(new Set(rows.map(row => row.key)).size).toBe(rows.length);
    expect(
      listFragileRoutinePeriods(
        { periodicity: "M" },
        "2026-12-31",
        "2027-01-01"
      ).map(row => row.dueDate)
    ).toEqual(["2026-12-31", "2027-01-29"]);
    expect(
      listFragileRoutinePeriods(
        { periodicity: "S" },
        "2026-12-01",
        "2026-11-27"
      )
    ).toEqual([]);
    expect(() =>
      listFragileRoutinePeriods(
        { periodicity: "M" },
        "2000-01-01",
        "2026-11-27"
      )
    ).toThrow(/pagine/);
  });

  it("não gera atrasos anteriores à regra/existência do ponto", () => {
    expect(
      listFragileRoutinePeriods(
        { periodicity: "S", routineEffectiveFrom: "2026-11-28" },
        "2026-01-01",
        "2026-12-05"
      ).map(row => row.dueDate)
    ).toEqual(["2026-12-04"]);
    expect(
      listFragileRoutinePeriods(
        { periodicity: "M", createdAt: "2026-11-01" },
        "2026-01-01",
        "2026-12-31"
      ).map(row => row.dueDate)
    ).toEqual(["2026-11-30", "2026-12-31"]);
    expect(
      period("S", "2026-11-23", {
        anticipationBusinessDays: 4,
        routineEffectiveFrom: "2026-11-25",
      }).windowStartDate
    ).toBe("2026-11-25");
  });

  it("usa Lisboa em limites de verão/DST e rejeita datas impossíveis ou sem fuso", () => {
    expect(
      fragileRoutineCalendarDateKey(new Date("2026-07-09T23:00:00Z"))
    ).toBe("2026-07-10");
    expect(fragileRoutineCalendarDateKey("2026-07-09T23:00:00Z")).toBe(
      "2026-07-10"
    );
    expect(period("D", "2026-07-09T23:00:00Z").dueDate).toBe("2026-07-10");
    expect(period("S", "2026-10-25T00:30:00Z").key).toBe(
      period("S", "2026-10-25T01:30:00Z").key
    );
    for (const value of [
      "2026-02-30",
      "2026-02-30T12:00:00Z",
      "2026-11-27T12:00:00",
      "inválida",
      new Date(NaN),
    ]) {
      expect(fragileRoutineCalendarDateKey(value)).toBeNull();
      expect(() =>
        getFragileRoutinePeriod({ periodicity: "S" }, value)
      ).toThrow(RangeError);
    }
    expect(() =>
      period("Q", "2026-11-27", { routineAnchorDate: "2026-02-30" })
    ).toThrow(RangeError);
  });
});

describe("qualificação de rotinas sem apagar histórico", () => {
  it("segunda-feira semanal sem plano é extra implícito, não fecha sexta; janela RQ autoriza antecipação", () => {
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-23"), { periodicity: "S" })
    ).toBeNull();
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-23"), {
        periodicity: "S",
        anticipationBusinessDays: 4,
      })
    ).toBe("2026-11-27");
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-27"), { periodicity: "S" })
    ).toBe("2026-11-27");
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-28"), { periodicity: "S" })
    ).toBeNull();
  });

  it("Q sem plano cumpre apenas no fecho/janela configurada, nunca na primeira sexta", () => {
    const settings = {
      periodicity: "Q" as const,
      routineAnchorDate: "2026-11-27",
    };
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-20"), settings)
    ).toBeNull();
    expect(fragileRoutineEntryDueDate(legacy("2026-11-27"), settings)).toBe(
      "2026-11-27"
    );
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-25"), {
        ...settings,
        anticipationBusinessDays: 2,
      })
    ).toBe("2026-11-27");
  });

  it("M histórico dia28 conta o mês civil, mas additional explícito nunca conta", () => {
    expect(
      fragileRoutineEntryDueDate(legacy("2026-08-28"), { periodicity: "M" })
    ).toBe("2026-08-31");
    expect(
      fragileRoutineEntryDueDate(legacy("2026-01-31"), { periodicity: "M" })
    ).toBe("2026-01-30");
    const additional = {
      ...legacy("2026-08-28"),
      payload: {
        inspectionKind: "additional",
        routineDueDate: "2026-08-31",
        plannedDate: "2026-08-31",
        plannedTaskId: 19,
      },
    };
    expect(isFragileRoutineEntry(additional)).toBe(false);
    expect(
      fragileRoutineEntryDueDate(additional, { periodicity: "M" })
    ).toBeNull();
  });

  it.each(["2026-11-16", "2026-12-01"])(
    "plano legado é cumprido exatamente em 20/11 mesmo realizado em %s",
    actual => {
      const entry = {
        completedAt: date(actual),
        payload: {
          actualVerificationDate: actual,
          plannedTaskId: 50,
          plannedDate: "2026-11-20",
        },
      };
      expect(isFragileRoutineEntry(entry)).toBe(true);
      expect(
        fragileRoutineEntryDueDate(entry, {
          periodicity: "Q",
          routineAnchorDate: "2026-11-27",
          routineEffectiveFrom: "2026-11-27",
        })
      ).toBe("2026-11-20");
      expect(lisbonDateInputValue(fragileInspectionCycleReference(entry))).toBe(
        "2026-11-20"
      );
    }
  );

  it("rotina explícita usa vencimento canónico validado sem remapear cedo/tarde ou âncora atual", () => {
    const entry = {
      completedAt: date("2026-12-07"),
      payload: {
        inspectionKind: "routine",
        routineDueDate: "2026-11-27",
        plannedDate: "2026-12-04",
        actualVerificationDate: "2026-12-07",
      },
    };
    expect(isFragileRoutineEntry(entry)).toBe(true);
    expect(
      fragileRoutineEntryDueDate(entry, {
        periodicity: "Q",
        routineAnchorDate: "2026-12-04",
      })
    ).toBe("2026-11-27");
    expect(lisbonDateInputValue(fragileInspectionCycleReference(entry))).toBe(
      "2026-11-27"
    );
    expect(
      isFragileRoutineEntry({
        payload: { inspectionKind: "routine", routineDueDate: "2026-02-30" },
      })
    ).toBe(false);
  });

  it("seguimento só cumpre por associação explícita a tarefa de rotina, sem apagar associação à incidência", () => {
    const unbound = {
      completedAt: date("2026-11-27"),
      payload: {
        inspectionKind: "followup",
        sourceEntryId: 90,
        actualVerificationDate: "2026-11-27",
      },
    };
    expect(isFragileRoutineEntry(unbound)).toBe(false);
    expect(
      fragileRoutineEntryDueDate(unbound, { periodicity: "S" })
    ).toBeNull();
    const bound = {
      ...unbound,
      payload: {
        ...unbound.payload,
        plannedTaskId: 50,
        routineDueDate: "2026-11-27",
      },
    };
    expect(isFragileRoutineEntry(bound)).toBe(true);
    expect(fragileRoutineEntryDueDate(bound, { periodicity: "S" })).toBe(
      "2026-11-27"
    );
    expect(bound.payload.sourceEntryId).toBe(90);
    expect(
      isFragileRoutineEntry({
        ...bound,
        payload: { ...bound.payload, plannedTaskId: 0 },
      })
    ).toBe(false);
  });

  it("não conta registos apagados, tipos desconhecidos ou payloads inválidos", () => {
    expect(
      isFragileRoutineEntry({
        completedAt: date("2026-11-27"),
        payload: { recordLifecycle: { status: "deleted" } },
      })
    ).toBe(false);
    expect(
      isFragileRoutineEntry({
        completedAt: date("2026-11-27"),
        payload: { inspectionKind: "unknown" },
      })
    ).toBe(false);
    expect(isFragileRoutineEntry({ payload: [] })).toBe(false);
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-27"), {
        periodicity: "S",
        routineEffectiveFrom: "2026-12-01",
      })
    ).toBeNull();
  });

  it("D usa o dia real útil; M legado pode conservar mês histórico anterior à ativação", () => {
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-27"), { periodicity: "D" })
    ).toBe("2026-11-27");
    expect(
      fragileRoutineEntryDueDate(legacy("2026-11-28"), { periodicity: "D" })
    ).toBeNull();
    expect(
      fragileRoutineEntryDueDate(legacy("2026-08-28"), {
        periodicity: "M",
        routineEffectiveFrom: FRAGILE_ROUTINE_POLICY_START,
      })
    ).toBe("2026-08-31");
  });
});
