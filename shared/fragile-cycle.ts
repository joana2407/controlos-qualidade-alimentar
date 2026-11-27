import { lisbonCalendarDateToUtc, lisbonDateInputValue } from "./lisbon-time";

export type FragileInspectionCycleEntry = {
  completedAt: Date;
  payload?: unknown;
};

/** Aceita dias de calendário ou instantes, sempre no calendário de Lisboa. */
function calendarDateKey(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T12:00:00.000Z`);
    // Date normaliza silenciosamente dias impossíveis, como 30/02.
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
      ? value
      : null;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : lisbonDateInputValue(parsed);
}

/**
 * Referência do ciclo cumprido, distinta da data efetiva da inspeção.
 * Um registo tardio ou antecipado pertence à data da tarefa original e não
 * reinicia o calendário. Só os registos legados sem data planeada recorrem
 * à data efetiva, ou, em último recurso, à data de conclusão.
 * A hora neutra devolvida preserva o dia em Lisboa, incluindo mudanças DST.
 */
export function fragileInspectionCycleReference(entry: FragileInspectionCycleEntry): Date {
  const payload = entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
    ? entry.payload as Record<string, unknown>
    : {};
  const key = calendarDateKey(payload.plannedDate)
    ?? calendarDateKey(payload.actualVerificationDate)
    ?? lisbonDateInputValue(entry.completedAt);
  return lisbonCalendarDateToUtc(key);
}

/** Nome curto para mapas de agendamento; não usar como data real no histórico. */
export const fragileInspectionCycleAt = fragileInspectionCycleReference;
