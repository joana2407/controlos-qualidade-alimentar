import {
  getLisbonCalendarParts,
  lisbonCalendarDateToUtc,
  lisbonDateInputValue,
  lisbonDayBoundsUtc,
} from "../shared/lisbon-time";
import {
  fragileRoutineCalendarDateKey,
  fragileRoutineEntryDueDate,
  getFragileRoutinePeriod,
  isFragileRoutineBusinessDay,
  isFragileRoutinePublicHoliday,
  type FragileRoutineSettings,
} from "../shared/fragile-routine";

export const SENSORY_WEIGHTS = {
  Aspeto: 0.1,
  "Fim de boca": 0.15,
  Cor: 0.15,
  Cheiro: 0.1,
  Textura: 0.1,
  Sabor: 0.4,
} as const;

export type SensoryScores = {
  aspeto: number;
  fimDeBoca: number;
  cor: number;
  cheiro: number;
  textura: number;
  sabor: number;
};

export function calculateSensoryScore(scores: SensoryScores) {
  const weightedScore =
    scores.aspeto * SENSORY_WEIGHTS.Aspeto +
    scores.fimDeBoca * SENSORY_WEIGHTS["Fim de boca"] +
    scores.cor * SENSORY_WEIGHTS.Cor +
    scores.cheiro * SENSORY_WEIGHTS.Cheiro +
    scores.textura * SENSORY_WEIGHTS.Textura +
    scores.sabor * SENSORY_WEIGHTS.Sabor;

  return {
    scoreOnFive: Number(weightedScore.toFixed(2)),
    percentage: Number((weightedScore * 20).toFixed(1)),
  };
}

export function calculateConformityRate(
  results: Array<"C" | "NC" | "N/A" | null | undefined>
) {
  const applicable = results.filter(
    result => result === "C" || result === "NC"
  );
  if (applicable.length === 0) return 0;
  return Number(
    (
      (applicable.filter(result => result === "C").length / applicable.length) *
      100
    ).toFixed(1)
  );
}

export function shouldCreateCriticalMetalAlert(
  module: string,
  result: string | null | undefined
) {
  return module === "metal_detectors" && result === "NC";
}

/** Calendário operacional de Lisboa, independente do fuso do servidor. */
export function isPortuguesePublicHoliday(date: Date) {
  return isFragileRoutinePublicHoliday(date);
}

export function isBusinessDay(date: Date) {
  return isFragileRoutineBusinessDay(date);
}

function addLisbonCalendarDays(key: string, days: number) {
  const date = lisbonCalendarDateToUtc(key);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** O próprio dia útil ou o seguinte, devolvido à meia-noite de Lisboa. */
export function nextBusinessDay(date: Date) {
  let key = lisbonDateInputValue(date);
  while (!isFragileRoutineBusinessDay(key)) key = addLisbonCalendarDays(key, 1);
  return lisbonDayBoundsUtc(lisbonCalendarDateToUtc(key)).start;
}

export function businessDayAfter(date: Date) {
  return nextBusinessDay(
    lisbonCalendarDateToUtc(
      addLisbonCalendarDays(lisbonDateInputValue(date), 1)
    )
  );
}

export type DispatchControlInput = {
  orderedBoxes: number;
  dispatchedBoxes: number;
  productLabelResult: "C" | "NC";
  boxLabelResult: "C" | "NC";
  productTemperature: number;
  vehicleTemperature: number;
  productTemperatureLimit: number;
  vehicleTemperatureLimit: number;
};

/** Calcula os cinco critérios e a conformidade global do registo de expedição. */
export function calculateDispatchConformity(input: DispatchControlInput) {
  const quantityResult =
    input.orderedBoxes === input.dispatchedBoxes ? "C" : "NC";
  const productTemperatureResult =
    input.productTemperature <= input.productTemperatureLimit ? "C" : "NC";
  const vehicleTemperatureResult =
    input.vehicleTemperature <= input.vehicleTemperatureLimit ? "C" : "NC";
  const result = [
    quantityResult,
    input.productLabelResult,
    input.boxLabelResult,
    productTemperatureResult,
    vehicleTemperatureResult,
  ].every(item => item === "C")
    ? "C"
    : "NC";
  return {
    result,
    quantityResult,
    productTemperatureResult,
    vehicleTemperatureResult,
  } as const;
}

export type FragilePeriodicity = "D" | "S" | "Q" | "M";

/**
 * Vencimento civil fixo. A data histórica mensal conta o mês; S/Q só contam
 * na janela autorizada. Assim uma segunda extra não dispensa a sexta-feira.
 * Associações publicadas devem ser resolvidas com fragileRoutineEntryDueDate,
 * que preserva o vencimento exato independentemente da realização cedo/tarde.
 */
export function fragileInspectionDueDate(
  periodicity: FragilePeriodicity,
  lastInspectionAt: Date | null | undefined,
  referenceDate = new Date(),
  settings?: Partial<FragileRoutineSettings>
) {
  const config: FragileRoutineSettings = { ...settings, periodicity };
  const effectiveValue = config.routineEffectiveFrom ?? config.createdAt;
  const effective =
    effectiveValue == null
      ? null
      : fragileRoutineCalendarDateKey(effectiveValue);
  if (effectiveValue != null && !effective)
    throw new RangeError("Início da rotina inválido.");
  let period = getFragileRoutinePeriod(config, referenceDate);
  if (
    periodicity !== "D" &&
    lastInspectionAt &&
    (!effective || lisbonDateInputValue(lastInspectionAt) >= effective)
  ) {
    const lastPeriod = getFragileRoutinePeriod(config, lastInspectionAt);
    const fulfilled = fragileRoutineEntryDueDate(
      { completedAt: lastInspectionAt },
      config
    );
    period = fulfilled
      ? getFragileRoutinePeriod(
          config,
          addLisbonCalendarDays(lastPeriod.endDate, 1)
        )
      : lastPeriod;
  }
  // Nunca inventar um ciclo vencido antes do ponto/regra existir.
  if (effective && period.dueDate < effective) {
    period = getFragileRoutinePeriod(config, effective);
    if (period.dueDate < effective)
      period = getFragileRoutinePeriod(
        config,
        addLisbonCalendarDays(period.endDate, 1)
      );
  }
  return lisbonDayBoundsUtc(lisbonCalendarDateToUtc(period.dueDate)).start;
}

/** Uma rotina vencida não desaparece em fins de semana ou feriados. */
export function isFragileInspectionPending(
  periodicity: FragilePeriodicity,
  lastInspectionAt: Date | null | undefined,
  referenceDate = new Date(),
  settings?: Partial<FragileRoutineSettings>
) {
  const referenceKey = lisbonDateInputValue(referenceDate);
  const dueKey = lisbonDateInputValue(
    fragileInspectionDueDate(
      periodicity,
      lastInspectionAt,
      referenceDate,
      settings
    )
  );
  if (periodicity === "D") {
    return (
      referenceKey >= dueKey &&
      (!lastInspectionAt ||
        lisbonDateInputValue(lastInspectionAt) < referenceKey)
    );
  }
  return referenceKey >= dueKey;
}

export function fragileInspectionDelayDays(
  periodicity: FragilePeriodicity,
  lastInspectionAt: Date | null | undefined,
  referenceDate = new Date(),
  settings?: Partial<FragileRoutineSettings>
) {
  const due = fragileInspectionDueDate(
    periodicity,
    lastInspectionAt,
    referenceDate,
    settings
  );
  // Dias de calendário, não intervalos de 24h: uma mudança DST não perde um dia.
  const calendarDayNumber = (date: Date) => {
    const { year, month, day } = getLisbonCalendarParts(date);
    return Date.UTC(year, month - 1, day) / (24 * 60 * 60 * 1000);
  };
  return Math.max(0, calendarDayNumber(referenceDate) - calendarDayNumber(due));
}
