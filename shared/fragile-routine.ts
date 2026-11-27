import { lisbonDateInputValue } from "./lisbon-time";

export const FRAGILE_ROUTINE_POLICY_START = "2026-11-27";
/** Sexta nominal estável; configurar a referência RQ não depende do histórico. */
export const DEFAULT_FRAGILE_ROUTINE_ANCHOR_DATE = "1970-01-09";
export const MAX_FRAGILE_ROUTINE_HORIZON_DAYS = 3660;

export type FragileRoutinePeriodicity = "D" | "S" | "Q" | "M";
export type FragileRoutineSettings = {
  periodicity: FragileRoutinePeriodicity;
  routineAnchorDate?: string | null;
  routineEffectiveFrom?: Date | string | null;
  createdAt?: Date | string | null;
  anticipationBusinessDays?: number | null;
  responsibleProfileId?: number | null;
  substituteProfileId?: number | null;
};
export type FragileRoutinePeriod = {
  key: string;
  startDate: string;
  endDate: string;
  dueDate: string;
  windowStartDate: string;
};
export type FragileRoutineEntry = {
  completedAt?: Date | string | null;
  payload?: unknown;
  inspectionKind?: unknown;
  routineDueDate?: unknown;
  plannedTaskId?: unknown;
  plannedDate?: unknown;
  actualVerificationDate?: unknown;
};

const DAY_MS = 86_400_000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
function dateNumber(key: string): number {
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime() / DAY_MS;
}
function numberDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}
function validDateKey(value: string): boolean {
  return DATE_PATTERN.test(value) && numberDate(dateNumber(value)) === value;
}
/** Dias civis ou instantes com offset explícito; nunca interpreta no TZ do host. */
export function fragileRoutineCalendarDateKey(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime())
      ? lisbonDateInputValue(value)
      : null;
  }
  if (typeof value !== "string") return null;
  if (DATE_PATTERN.test(value)) return validDateKey(value) ? value : null;
  // Não aceitar normalização silenciosa de 30/02 nem timestamps sem fuso.
  if (
    !/^\d{4}-\d{2}-\d{2}T/.test(value) ||
    !/(Z|[+-]\d{2}:?\d{2})$/i.test(value) ||
    !validDateKey(value.slice(0, 10))
  )
    return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? lisbonDateInputValue(parsed)
    : null;
}
function requireDate(value: Date | string): string {
  const key = fragileRoutineCalendarDateKey(value);
  if (!key) throw new RangeError("Data de calendário de Lisboa inválida.");
  return key;
}
function addDays(key: string, days: number): string {
  return numberDate(dateNumber(key) + days);
}
function weekday(key: string): number {
  return new Date(dateNumber(key) * DAY_MS).getUTCDay();
}
function mondayOfWeek(key: string): string {
  return addDays(key, -((weekday(key) + 6) % 7));
}
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
/** Feriados nacionais existentes, incluindo os móveis Sexta Santa/Corpo de Deus. */
export function isFragileRoutinePublicHoliday(value: Date | string): boolean {
  const key = requireDate(value);
  const fixed = [
    "01-01",
    "04-25",
    "05-01",
    "06-10",
    "08-15",
    "10-05",
    "11-01",
    "12-01",
    "12-08",
    "12-25",
  ];
  if (fixed.includes(key.slice(5))) return true;
  const easter = easterSunday(Number(key.slice(0, 4)));
  return key === addDays(easter, -2) || key === addDays(easter, 60);
}
export function isFragileRoutineBusinessDay(value: Date | string): boolean {
  const key = requireDate(value);
  return (
    weekday(key) !== 0 &&
    weekday(key) !== 6 &&
    !isFragileRoutinePublicHoliday(key)
  );
}
function previousBusinessDay(key: string): string {
  let result = key;
  while (!isFragileRoutineBusinessDay(result)) result = addDays(result, -1);
  return result;
}
function anticipationDays(settings: FragileRoutineSettings): number {
  const value = settings.anticipationBusinessDays ?? 0;
  if (!Number.isInteger(value) || value < 0 || value > 10) {
    throw new RangeError(
      "A antecipação autorizada deve ser entre 0 e 10 dias úteis."
    );
  }
  return value;
}
function effectiveFrom(settings: FragileRoutineSettings): string | null {
  const value = settings.routineEffectiveFrom ?? settings.createdAt;
  return value == null ? null : requireDate(value);
}

/** Período civil fixo; feriados alteram o vencimento, nunca a âncora seguinte. */
export function getFragileRoutinePeriod(
  settings: FragileRoutineSettings,
  reference: Date | string
): FragileRoutinePeriod {
  const referenceKey = requireDate(reference);
  const anticipation = anticipationDays(settings);
  let startDate: string;
  let endDate: string;
  let nominalDue: string;
  switch (settings.periodicity) {
    case "D": {
      let day = referenceKey;
      while (!isFragileRoutineBusinessDay(day)) day = addDays(day, 1);
      startDate = endDate = nominalDue = day;
      break;
    }
    case "S":
      startDate = mondayOfWeek(referenceKey);
      endDate = addDays(startDate, 6);
      nominalDue = addDays(startDate, 4);
      break;
    case "Q": {
      const anchor = requireDate(
        settings.routineAnchorDate ?? DEFAULT_FRAGILE_ROUTINE_ANCHOR_DATE
      );
      const anchorStart = addDays(mondayOfWeek(anchor), -7);
      const index = Math.floor(
        (dateNumber(referenceKey) - dateNumber(anchorStart)) / 14
      );
      startDate = addDays(anchorStart, index * 14);
      endDate = addDays(startDate, 13);
      nominalDue = addDays(startDate, 11);
      break;
    }
    case "M": {
      startDate = `${referenceKey.slice(0, 7)}-01`;
      const [year, month] = startDate.split("-").map(Number);
      const next = new Date(0);
      next.setUTCFullYear(year, month, 1);
      next.setUTCHours(0, 0, 0, 0);
      endDate = numberDate(next.getTime() / DAY_MS - 1);
      nominalDue = endDate;
      break;
    }
    default:
      throw new RangeError("Periodicidade de rotina inválida.");
  }
  const dueDate = previousBusinessDay(nominalDue);
  let windowStartDate = dueDate;
  for (let i = 0; i < anticipation; i++)
    windowStartDate = previousBusinessDay(addDays(windowStartDate, -1));
  if (windowStartDate < startDate) windowStartDate = startDate;
  const effective = effectiveFrom(settings);
  if (effective && effective > windowStartDate && effective <= dueDate)
    windowStartDate = effective;
  return {
    key: `${settings.periodicity}:${startDate}`,
    startDate,
    endDate,
    dueDate,
    windowStartDate,
  };
}

/** Sem truncagem silenciosa: excesso de horizonte exige paginação no chamador. */
export function listFragileRoutinePeriods(
  settings: FragileRoutineSettings,
  from: Date | string,
  to: Date | string
): FragileRoutinePeriod[] {
  const fromKey = requireDate(from);
  const toKey = requireDate(to);
  if (fromKey > toKey) return [];
  if (
    dateNumber(toKey) - dateNumber(fromKey) + 1 >
    MAX_FRAGILE_ROUTINE_HORIZON_DAYS
  ) {
    throw new RangeError(
      `O horizonte de rotina excede ${MAX_FRAGILE_ROUTINE_HORIZON_DAYS} dias; pagine sem perder os atrasos.`
    );
  }
  const effective = effectiveFrom(settings);
  const periods: FragileRoutinePeriod[] = [];
  let cursor = fromKey;
  while (cursor <= toKey) {
    const period = getFragileRoutinePeriod(settings, cursor);
    if (period.startDate > toKey) break;
    if (
      (!effective || period.dueDate >= effective) &&
      period.endDate >= fromKey
    )
      periods.push(period);
    cursor = addDays(period.endDate, 1);
  }
  return periods;
}

function entryFields(entry: FragileRoutineEntry): Record<string, unknown> {
  const payload = entry.payload;
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? { ...entry, ...(payload as Record<string, unknown>) }
    : { ...entry };
}
function entryActualDate(
  entry: FragileRoutineEntry,
  fields: Record<string, unknown>
): string | null {
  return (
    fragileRoutineCalendarDateKey(fields.actualVerificationDate) ??
    fragileRoutineCalendarDateKey(entry.completedAt)
  );
}
function isDeleted(fields: Record<string, unknown>): boolean {
  const lifecycle = fields.recordLifecycle;
  return (
    !!lifecycle &&
    typeof lifecycle === "object" &&
    (lifecycle as Record<string, unknown>).status === "deleted"
  );
}
/** Filtro preliminar; para qualificar um ciclo usar também entryDueDate. */
export function isFragileRoutineEntry(entry: FragileRoutineEntry): boolean {
  const fields = entryFields(entry);
  if (isDeleted(fields) || fields.inspectionKind === "additional") return false;
  if (fields.inspectionKind === "followup") {
    // O backend valida que a tarefa indicada é de rotina (não tarefa da incidência).
    return (
      typeof fields.plannedTaskId === "number" &&
      Number.isInteger(fields.plannedTaskId) &&
      fields.plannedTaskId > 0 &&
      !!(
        fragileRoutineCalendarDateKey(fields.routineDueDate) ??
        fragileRoutineCalendarDateKey(fields.plannedDate)
      )
    );
  }
  if (fields.inspectionKind === "routine")
    return !!fragileRoutineCalendarDateKey(fields.routineDueDate);
  if (fields.inspectionKind != null) return false;
  return !!(
    fragileRoutineCalendarDateKey(fields.plannedDate) ??
    entryActualDate(entry, fields)
  );
}

/** Data cumprida distinta da realização. Nunca remapeia um plano já publicado. */
export function fragileRoutineEntryDueDate(
  entry: FragileRoutineEntry,
  settings: FragileRoutineSettings
): string | null {
  if (!isFragileRoutineEntry(entry)) return null;
  const fields = entryFields(entry);
  const explicitDue = fragileRoutineCalendarDateKey(fields.routineDueDate);
  // Datas de rotina explícitas são atribuídas/validadas pelo backend, não pelo cliente.
  if (fields.inspectionKind === "routine") return explicitDue;
  const plannedDate = fragileRoutineCalendarDateKey(fields.plannedDate);
  if (fields.inspectionKind === "followup") return explicitDue ?? plannedDate;
  if (plannedDate) return plannedDate;
  const actual = entryActualDate(entry, fields);
  if (
    !actual ||
    (!isFragileRoutineBusinessDay(actual) && settings.periodicity !== "M")
  )
    return null;
  const period = getFragileRoutinePeriod(settings, actual);
  // M histórico conta o mês civil mesmo antes da nova janela, sem fabricar atrasos.
  if (settings.periodicity === "M") return period.dueDate;
  const effective = effectiveFrom(settings);
  if (effective && actual < effective) return null;
  if (actual < period.windowStartDate || actual > period.dueDate) return null;
  return period.dueDate;
}
