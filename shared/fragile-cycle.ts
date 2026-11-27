import { lisbonCalendarDateToUtc } from "./lisbon-time";
import {
  fragileRoutineCalendarDateKey,
  isFragileRoutineEntry,
} from "./fragile-routine";

export type FragileInspectionCycleEntry = {
  completedAt: Date;
  payload?: unknown;
};

/**
 * Referência do ciclo cumprido, distinta da data efetiva da inspeção.
 * Rotinas novas usam a data canónica validada; planos legados conservam a data
 * original, mesmo cedo/tarde. Para mapas de cumprimento, filtrar primeiro com
 * isFragileRoutineEntry/fragileRoutineEntryDueDate: um adicional não é rotina.
 */
export function fragileInspectionCycleReference(
  entry: FragileInspectionCycleEntry
): Date {
  const payload =
    entry.payload &&
    typeof entry.payload === "object" &&
    !Array.isArray(entry.payload)
      ? (entry.payload as Record<string, unknown>)
      : {};
  const routineDueDate = isFragileRoutineEntry(entry)
    ? fragileRoutineCalendarDateKey(payload.routineDueDate)
    : null;
  const key =
    routineDueDate ??
    fragileRoutineCalendarDateKey(payload.plannedDate) ??
    fragileRoutineCalendarDateKey(payload.actualVerificationDate) ??
    fragileRoutineCalendarDateKey(entry.completedAt);
  if (!key)
    throw new RangeError("A inspeção não contém uma data válida de Lisboa.");
  return lisbonCalendarDateToUtc(key);
}

/** Nome curto para mapas de agendamento; não usar como data real no histórico. */
export const fragileInspectionCycleAt = fragileInspectionCycleReference;
