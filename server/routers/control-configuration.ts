import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import { controlCatalogVersions, controlTasks } from "../../drizzle/schema";
import {
  CONFIGURABLE_CONTROL_MODULES,
  type CatalogPoint,
  type ControlCatalog,
} from "../../shared/control-catalog";
import {
  lisbonDateInputValue,
  lisbonDayBoundsUtc,
} from "../../shared/lisbon-time";
import {
  BPHF_CATALOG_CRITERIA,
  controlCatalogSchema,
  getControlCatalog,
  saveControlCatalog,
  snapshotForTask,
} from "../control-catalog.service";
import { getDb } from "../db";
import {
  qualityManagerProcedure,
  qualitySessionProcedure,
  router,
} from "../_core/trpc";

/** A rendering alias must never replace the immutable point ID in a write. */
export type OperationalControlCatalog = Omit<ControlCatalog, "points"> & {
  points: (CatalogPoint & { sourcePointId?: string })[];
};

type PlannedCatalogTask = Pick<
  typeof controlTasks.$inferSelect,
  | "id"
  | "module"
  | "area"
  | "factoryId"
  | "dueAt"
  | "status"
  | "parentTaskId"
  | "bphfCriteria"
  | "catalogSnapshot"
>;

async function requireDb() {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "A base de dados não está disponível. Tente novamente mais tarde.",
    });
  return db;
}

function invalidSnapshot(): never {
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message:
      "O snapshot desta tarefa não corresponde ao módulo ou está inválido. Contacte a Responsável de Qualidade.",
  });
}

function validSnapshot(
  snapshot: unknown,
  module: ControlCatalog["module"]
): ControlCatalog {
  const parsed = controlCatalogSchema.safeParse(snapshot);
  if (!parsed.success || parsed.data.module !== module)
    return invalidSnapshot();
  const catalog = parsed.data;
  const areaIds = new Set(catalog.areas.map(area => area.id));
  if (
    areaIds.size !== catalog.areas.length ||
    new Set(catalog.points.map(point => point.id)).size !==
      catalog.points.length ||
    catalog.points.some(point => point.areaIds.some(id => !areaIds.has(id)))
  )
    return invalidSnapshot();
  // Validation must not trim or otherwise rewrite historical designations.
  return snapshotForTask(snapshot as ControlCatalog);
}

function plannedDate(task: PlannedCatalogTask): string | null {
  const date = new Date(task.dueAt);
  return Number.isNaN(date.getTime()) ? null : lisbonDateInputValue(date);
}

/** Same scope is necessary, but never sufficient: every parent link must reach the same root. */
function bphfFamily(
  task: PlannedCatalogTask,
  candidates: PlannedCatalogTask[]
) {
  const date = plannedDate(task);
  if (
    !date ||
    !task.factoryId ||
    task.area !== "Plano do Dia" ||
    task.status === "cancelled"
  )
    throw new TRPCError({
      code: "NOT_FOUND",
      message:
        "Esta tarefa não pertence a um Plano do Dia BPHF publicado e ativo.",
    });
  const scoped = candidates.filter(
    candidate =>
      candidate.module === "bphf" &&
      candidate.area === "Plano do Dia" &&
      candidate.factoryId === task.factoryId &&
      candidate.status !== "cancelled" &&
      plannedDate(candidate) === date
  );
  const byId = new Map(scoped.map(candidate => [candidate.id, candidate]));
  const ancestry = (candidate: PlannedCatalogTask) => {
    let current = candidate;
    let depth = 0;
    const visited = new Set<number>();
    while (true) {
      if (visited.has(current.id)) return null;
      visited.add(current.id);
      if (current.parentTaskId == null) return { rootId: current.id, depth };
      const parent = byId.get(current.parentTaskId);
      if (!parent) return null;
      current = parent;
      depth++;
    }
  };
  const selected = byId.get(task.id);
  const selectedAncestry = selected && ancestry(selected);
  if (!selectedAncestry) return invalidSnapshot();
  return scoped
    .flatMap(candidate => {
      const family = ancestry(candidate);
      return family?.rootId === selectedAncestry.rootId
        ? [{ task: candidate, depth: family.depth }]
        : [];
    })
    .sort(
      (left, right) => left.depth - right.depth || left.task.id - right.task.id
    )
    .map(item => item.task);
}

async function bphfOperationalCatalog(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  task: PlannedCatalogTask
): Promise<OperationalControlCatalog> {
  // Bound the read to the same Lisbon operational day and factory; recheck in
  // memory as well, including every ancestor, rather than grouping by date alone.
  if (
    !plannedDate(task) ||
    !task.factoryId ||
    task.area !== "Plano do Dia" ||
    task.status === "cancelled"
  )
    throw new TRPCError({
      code: "NOT_FOUND",
      message:
        "Esta tarefa não pertence a um Plano do Dia BPHF publicado e ativo.",
    });
  const bounds = lisbonDayBoundsUtc(new Date(task.dueAt));
  const candidates = await db
    .select()
    .from(controlTasks)
    .where(
      and(
        eq(controlTasks.module, "bphf"),
        eq(controlTasks.area, "Plano do Dia"),
        eq(controlTasks.factoryId, task.factoryId),
        gte(controlTasks.dueAt, bounds.start),
        lt(controlTasks.dueAt, bounds.end)
      )
    );
  const family = bphfFamily(task, candidates);
  let legacyCatalog: ControlCatalog | undefined;
  const frozen: { task: PlannedCatalogTask; catalog: ControlCatalog }[] = [];
  for (const relative of family) {
    // Only a genuine absent snapshot can use the live catalogue. Malformed
    // snapshots (including false/empty JSON) must never activate that fallback.
    const catalog =
      relative.catalogSnapshot == null
        ? (legacyCatalog ??= validSnapshot(
            await getControlCatalog(db, "bphf"),
            "bphf"
          ))
        : validSnapshot(relative.catalogSnapshot, "bphf");
    frozen.push({ task: relative, catalog });
  }
  const result: OperationalControlCatalog = {
    module: "bphf",
    revision: Math.max(...frozen.map(item => item.catalog.revision)),
    areas: [],
    points: [],
  };
  const pointIds = new Set(
    frozen.flatMap(item => item.catalog.points.map(point => point.id))
  );
  const areaIds = new Set(
    frozen.flatMap(item => item.catalog.areas.map(area => area.id))
  );
  const alias = (
    kind: "point" | "area",
    taskId: number,
    reserved: Set<string>
  ) => {
    let suffix = 1;
    let id = `bphf-${kind}:${taskId}:${suffix}`;
    while (reserved.has(id)) id = `bphf-${kind}:${taskId}:${++suffix}`;
    reserved.add(id);
    return id;
  };
  const selectedIdentities = new Set<string>();
  for (const { task: relative, catalog } of frozen) {
    if (
      relative.bphfCriteria != null &&
      (!Array.isArray(relative.bphfCriteria) ||
        relative.bphfCriteria.some(criterion => typeof criterion !== "string"))
    )
      return invalidSnapshot();
    // Legacy NULL means the original four checks, never every newly configured
    // point. An explicit empty array remains an empty selection.
    const criteria = new Set(relative.bphfCriteria ?? BPHF_CATALOG_CRITERIA.filter(
      label => catalog.points.some(point => point.label === label)
    ));
    const selected = new Set<CatalogPoint>();
    for (const criterion of Array.from(criteria)) {
      const applicable = catalog.points.filter(point =>
        point.factoryIds.includes(task.factoryId!)
      );
      const point =
        applicable.find(point => point.label === criterion) ??
        applicable.find(point => point.id === criterion);
      if (!point) return invalidSnapshot();
      selected.add(point);
    }
    for (const point of catalog.points.filter(point => selected.has(point))) {
      const identity = JSON.stringify([point.id, point.label]);
      if (selectedIdentities.has(identity)) continue; // Root/earlier snapshot wins.
      selectedIdentities.add(identity);
      const operationalPoint: OperationalControlCatalog["points"][number] =
        structuredClone(point);
      if (result.points.some(existing => existing.id === point.id)) {
        // A renamed ID can represent two separately published labels. Keep the
        // root's ID, distinguish the other card, and expose its original write ID.
        operationalPoint.id = alias("point", relative.id, pointIds);
        operationalPoint.sourcePointId = point.id;
      }
      operationalPoint.areaIds = point.areaIds.map(id => {
        const area = catalog.areas.find(candidate => candidate.id === id)!;
        const existing = result.areas.find(candidate => candidate.id === id);
        if (!existing) {
          result.areas.push(structuredClone(area));
          return id;
        }
        if (
          existing.name === area.name &&
          existing.active === area.active &&
          existing.factoryIds.length === area.factoryIds.length &&
          existing.factoryIds.every(factoryId =>
            area.factoryIds.includes(factoryId)
          )
        )
          return existing.id;
        // Preserve each selected point's historical area name too: submitting
        // an adenda must validate against that adenda's own frozen assignments.
        const renamed = result.areas.find(
          candidate =>
            candidate.name === area.name &&
            candidate.factoryIds.length === area.factoryIds.length &&
            candidate.factoryIds.every(factoryId =>
              area.factoryIds.includes(factoryId)
            ) &&
            candidate.active === area.active
        );
        if (renamed) return renamed.id;
        const areaId = alias("area", relative.id, areaIds);
        result.areas.push({ ...structuredClone(area), id: areaId });
        return areaId;
      });
      result.points.push(operationalPoint);
    }
  }
  return result;
}

export const controlConfigurationRouter = router({
  catalog: qualitySessionProcedure
    .input(
      z.object({
        module: z.enum(CONFIGURABLE_CONTROL_MODULES),
        plannedTaskId: z.number().int().positive().optional(),
      })
    )
    .query(async ({ input }): Promise<OperationalControlCatalog> => {
      const db = await requireDb();
      if (input.plannedTaskId) {
        const task = (
          await db
            .select({
              id: controlTasks.id,
              module: controlTasks.module,
              area: controlTasks.area,
              factoryId: controlTasks.factoryId,
              dueAt: controlTasks.dueAt,
              status: controlTasks.status,
              parentTaskId: controlTasks.parentTaskId,
              bphfCriteria: controlTasks.bphfCriteria,
              catalogSnapshot: controlTasks.catalogSnapshot,
            })
            .from(controlTasks)
            .where(eq(controlTasks.id, input.plannedTaskId))
            .limit(1)
        )[0];
        if (!task || task.module !== input.module)
          throw new TRPCError({
            code: "NOT_FOUND",
            message:
              "A tarefa planeada não existe ou não pertence ao módulo selecionado.",
          });
        if (input.module === "bphf") return bphfOperationalCatalog(db, task);
        if (task.catalogSnapshot != null)
          return validSnapshot(task.catalogSnapshot, input.module);
      }
      return getControlCatalog(db, input.module);
    }),

  save: qualityManagerProcedure
    .input(
      z
        .object({
          catalog: controlCatalogSchema,
          expectedRevision: z.number().int().min(0).max(2_147_483_646),
          reason: z
            .string()
            .trim()
            .min(1, "Indique o motivo da alteração.")
            .max(500),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }): Promise<ControlCatalog> => {
      const db = await requireDb();
      return saveControlCatalog(db, input, {
        profileId: ctx.operatorProfile.id,
        name: ctx.operatorProfile.name,
        openId: ctx.user!.openId,
      });
    }),

  history: qualityManagerProcedure
    .input(z.object({ module: z.enum(CONFIGURABLE_CONTROL_MODULES) }))
    .query(async ({ input }) => {
      const db = await requireDb();
      return db
        .select({
          id: controlCatalogVersions.id,
          module: controlCatalogVersions.module,
          revision: controlCatalogVersions.revision,
          reason: controlCatalogVersions.reason,
          changedByProfileId: controlCatalogVersions.changedByProfileId,
          changedByName: controlCatalogVersions.changedByName,
          changedBy: controlCatalogVersions.changedBy,
          createdAt: controlCatalogVersions.createdAt,
        })
        .from(controlCatalogVersions)
        .where(eq(controlCatalogVersions.module, input.module))
        .orderBy(desc(controlCatalogVersions.revision))
        .limit(20);
    }),
});
