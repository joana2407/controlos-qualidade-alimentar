import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { controlTasks } from "../drizzle/schema";
import type {
  CatalogArea,
  CatalogPoint,
  ControlCatalog,
} from "../shared/control-catalog";
import { catalogPointsForFactory } from "../shared/control-catalog";
import type { TrpcContext } from "./_core/context";
import { BPHF_CATALOG_CRITERIA, getControlCatalog } from "./control-catalog.service";
import { getDb } from "./db";
import { controlConfigurationRouter } from "./routers/control-configuration";

vi.mock("./db", () => ({ getDb: vi.fn() }));
vi.mock("./control-catalog.service", async importOriginal => ({
  ...(await importOriginal<typeof import("./control-catalog.service")>()),
  getControlCatalog: vi.fn(),
}));

type Task = Pick<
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
const area = (
  id = "area-root",
  name = "Zona histórica",
  factoryIds = [1]
): CatalogArea => ({ id, name, factoryIds, active: true });
const point = (
  id = "criterion-root",
  label = "Higiene histórica",
  areaIds = ["area-root"],
  factoryIds = [1]
): CatalogPoint => ({
  id,
  label,
  section: "BPHF",
  areaIds,
  factoryIds,
  active: true,
});
const catalog = (
  points = [point()],
  areas = [area()],
  revision = 1
): ControlCatalog => ({ module: "bphf", revision, points, areas });
const task = (id = 10, overrides: Partial<Task> = {}): Task => ({
  id,
  module: "bphf",
  area: "Plano do Dia",
  factoryId: 1,
  dueAt: new Date("2026-11-27T12:00:00Z"),
  status: "pending",
  parentTaskId: null,
  bphfCriteria: ["Higiene histórica"],
  catalogSnapshot: catalog(),
  ...overrides,
});
const addendum = (id = 11, overrides: Partial<Task> = {}): Task =>
  task(id, {
    parentTaskId: 10,
    bphfCriteria: ["Novo critério"],
    catalogSnapshot: catalog(
      [
        point("criterion-root", "Higiene renomeada", ["area-new"]),
        point("criterion-new", "Novo critério", ["area-new"]),
        point("criterion-unplanned", "Nunca publicado", ["area-new"]),
      ],
      [area("area-new", "Zona nova")],
      2
    ),
    ...overrides,
  });
function ctx(
  role: "manager" | "technician" | "viewer" | null = "technician"
): TrpcContext {
  return {
    user: null,
    operatorProfile: role
      ? { id: 9, name: "Joana", title: "Qualidade", role }
      : null,
    req: {} as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

// Deliberately do not apply the scope WHERE: the router must also reject
// unrelated/corrupt parent links in memory. The selected ID query is honoured.
let mockDb: ReturnType<typeof fakeDatabase>;
function fakeDatabase(rows: Task[]) {
  const stored = structuredClone(rows);
  const dialect = new MySqlDialect();
  const writes = {
    insert: vi.fn(() => {
      throw new Error("Unexpected database write");
    }),
    update: vi.fn(() => {
      throw new Error("Unexpected database write");
    }),
    delete: vi.fn(() => {
      throw new Error("Unexpected database write");
    }),
    transaction: vi.fn(() => {
      throw new Error("Unexpected transaction");
    }),
  };
  const select = vi.fn((selection?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      if (table !== controlTasks) throw new Error("Unexpected table read");
      let filtered = stored;
      let limit = Infinity;
      const query = {
        where: (predicate: SQL) => {
          const compiled = dialect.sqlToQuery(predicate);
          if (
            compiled.params.length === 1 &&
            /`control_tasks`\.`id` = \?/.test(compiled.sql)
          )
            filtered = stored.filter(row => row.id === compiled.params[0]);
          return query;
        },
        limit: (count: number) => {
          limit = count;
          return query;
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject?: (error: unknown) => unknown
        ) => {
          const results = structuredClone(filtered.slice(0, limit));
          const projected = selection
            ? results.map(row =>
                Object.fromEntries(
                  Object.keys(selection).map(key => [
                    key,
                    row[key as keyof Task],
                  ])
                )
              )
            : results;
          return Promise.resolve(projected).then(resolve, reject);
        },
      };
      return query;
    },
  }));
  return { db: { select, ...writes }, stored, writes };
}
function useTasks(rows: Task[]) {
  mockDb = fakeDatabase(rows);
  vi.mocked(getDb).mockResolvedValue(
    mockDb.db as unknown as NonNullable<Awaited<ReturnType<typeof getDb>>>
  );
  return mockDb;
}
function read(
  plannedTaskId = 10,
  role: "manager" | "technician" | "viewer" = "technician"
) {
  return controlConfigurationRouter
    .createCaller(ctx(role))
    .catalog({ module: "bphf", plannedTaskId });
}

beforeEach(() => {
  vi.clearAllMocks();
  useTasks([]);
  vi.mocked(getControlCatalog).mockResolvedValue(
    catalog(
      [
        point("criterion-root", "Higiene histórica", ["area-live"]),
        point("criterion-new", "Novo critério", ["area-live"]),
        point("criterion-unplanned", "Não planeado", ["area-live"]),
      ],
      [area("area-live", "Zona atual")],
      8
    )
  );
});
afterEach(() => {
  for (const write of Object.values(mockDb.writes))
    expect(write).not.toHaveBeenCalled();
});

describe("catálogo operacional BPHF / família de Plano do Dia", () => {
  it.each(["manager", "technician", "viewer"] as const)(
    "mantém a leitura por sessão %s e devolve a raiz congelada",
    async role => {
      const root = task();
      const fake = useTasks([root]);
      const result = await read(10, role);
      expect(result).toEqual(root.catalogSnapshot);
      expect(getControlCatalog).not.toHaveBeenCalled();
      result.points[0].label = "Mutação do consumidor";
      result.points[0].areaIds.push("outra-área");
      expect(fake.stored[0].catalogSnapshot).toEqual(root.catalogSnapshot);
    }
  );

  it("adiciona o critério novo da adenda sem introduzir critérios não publicados", async () => {
    const root = task(10, {
      catalogSnapshot: catalog(
        [point(), point("root-unplanned", "Extra da raiz")],
        [area(), area("unused", "Área sem ponto selecionado")]
      ),
    });
    useTasks([addendum(), root]);
    const result = await read();
    expect(result.revision).toBe(2);
    expect(result.points.map(item => [item.id, item.label])).toEqual([
      ["criterion-root", "Higiene histórica"],
      ["criterion-new", "Novo critério"],
    ]);
    expect(result.areas.map(item => item.name)).toEqual([
      "Zona histórica",
      "Zona nova",
    ]);
    expect(catalogPointsForFactory(result, 1).map(item => item.areas)).toEqual([
      ["Zona histórica"],
      ["Zona nova"],
    ]);
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("abrir uma adenda devolve a mesma união, incluindo raiz e irmãos", async () => {
    useTasks([
      addendum(),
      task(),
      addendum(12, {
        bphfCriteria: ["Terceiro critério"],
        catalogSnapshot: catalog([point("third", "Terceiro critério")]),
      }),
    ]);
    expect(await read(11)).toEqual(await read(10));
    expect((await read(11)).points.map(item => item.label)).toEqual([
      "Higiene histórica",
      "Novo critério",
      "Terceiro critério",
    ]);
  });

  it("segue cadeias parentTaskId e dá precedência à raiz mesmo com ordem de leitura inversa", async () => {
    useTasks([
      addendum(12, {
        parentTaskId: 11,
        bphfCriteria: ["Higiene histórica", "Neto"],
        catalogSnapshot: catalog(
          [
            point("criterion-root", "Higiene histórica", ["area-descendant"]),
            point("grandchild", "Neto", ["area-descendant"]),
          ],
          [area("area-descendant", "Zona do neto")],
          3
        ),
      }),
      addendum(),
      task(),
    ]);
    const result = await read(12);
    expect(result.points.map(item => item.label)).toEqual([
      "Higiene histórica",
      "Novo critério",
      "Neto",
    ]);
    expect(result.points[0].areaIds).toEqual(["area-root"]);
    expect(result.revision).toBe(3);
  });

  it("representa designações publicadas distintas do mesmo ID sem sobrescrever a raiz", async () => {
    useTasks([
      task(),
      addendum(11, {
        bphfCriteria: ["Higiene renomeada"],
        catalogSnapshot: catalog(
          [point("criterion-root", "Higiene renomeada", ["area-root"])],
          [area("area-root", "Zona renomeada")],
          2
        ),
      }),
    ]);
    const result = await read();
    expect(result.points).toHaveLength(2);
    expect(result.points[0]).toMatchObject({
      id: "criterion-root",
      label: "Higiene histórica",
    });
    expect(result.points[1]).toMatchObject({
      label: "Higiene renomeada",
      sourcePointId: "criterion-root",
    });
    expect(result.points[1].id).not.toBe("criterion-root");
    expect(new Set(result.points.map(item => item.id)).size).toBe(2);
    expect(catalogPointsForFactory(result, 1).map(item => item.areas)).toEqual([
      ["Zona histórica"],
      ["Zona renomeada"],
    ]);
    expect(await read(11)).toEqual(result);
  });

  it("conserva IDs sem colisão com IDs reais que parecem aliases operacionais", async () => {
    useTasks([
      task(),
      addendum(11, {
        bphfCriteria: ["Higiene renomeada", "Alias real"],
        catalogSnapshot: catalog([
          point("criterion-root", "Higiene renomeada"),
          point("bphf-point:11:1", "Alias real"),
        ]),
      }),
    ]);
    const result = await read();
    expect(new Set(result.points.map(item => item.id)).size).toBe(3);
    expect(result.points.find(item => item.label === "Alias real")?.id).toBe(
      "bphf-point:11:1"
    );
  });

  it("aceita critérios identificados pelo ID estável, preservando a designação congelada", async () => {
    useTasks([task(10, { bphfCriteria: ["criterion-root"] })]);
    expect((await read()).points).toEqual([point()]);
  });

  it("exclui outra fábrica, dia, módulo, tarefas canceladas, raiz independente e filhos desses grupos", async () => {
    const excluded = [
      addendum(20, { factoryId: 2 }),
      addendum(21, { dueAt: new Date("2026-11-28T12:00:00Z") }),
      addendum(22, { status: "cancelled" }),
      addendum(23, { module: "sensory" }),
      addendum(24, { area: "Outra área" }),
      addendum(25, { parentTaskId: null }),
      addendum(26, { parentTaskId: 20 }),
      addendum(27, { parentTaskId: 22 }),
      addendum(28, { parentTaskId: 25 }),
      addendum(29, { parentTaskId: 404 }),
    ].map(row => ({
      ...row,
      catalogSnapshot: {
        module: "bphf",
        broken: true,
      } as unknown as ControlCatalog,
    }));
    useTasks([...excluded, addendum(), task()]);
    expect((await read()).points.map(item => item.label)).toEqual([
      "Higiene histórica",
      "Novo critério",
    ]);
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("usa o dia de Lisboa e não exige igualdade de instante UTC", async () => {
    useTasks([
      task(10, { dueAt: new Date("2026-07-01T23:15:00Z") }),
      addendum(11, { dueAt: new Date("2026-07-02T12:00:00Z") }),
    ]);
    expect((await read()).points).toHaveLength(2);
  });

  it("inclui tarefas completed não canceladas para manter os controlos históricos", async () => {
    useTasks([
      task(10, { status: "completed" }),
      addendum(11, { status: "completed" }),
    ]);
    expect((await read()).points).toHaveLength(2);
  });

  it("uma tarefa legacy sem snapshot usa current apenas para os seus critérios publicados", async () => {
    useTasks([task(10, { catalogSnapshot: null })]);
    const result = await read();
    expect(result.revision).toBe(8);
    expect(result.points.map(item => item.label)).toEqual([
      "Higiene histórica",
    ]);
    expect(result.areas.map(item => item.name)).toEqual(["Zona atual"]);
    expect(getControlCatalog).toHaveBeenCalledTimes(1);
  });

  it("legacy na adenda não altera áreas e designações congeladas da raiz", async () => {
    useTasks([task(), addendum(11, { catalogSnapshot: null })]);
    const result = await read();
    expect(result.points[0]).toEqual(point());
    expect(catalogPointsForFactory(result, 1).map(item => item.areas)).toEqual([
      ["Zona histórica"],
      ["Zona atual"],
    ]);
  });

  it("partilha uma só leitura current entre tarefas legacy e restringe cada uma", async () => {
    useTasks([
      task(10, { catalogSnapshot: null }),
      addendum(11, { catalogSnapshot: null }),
    ]);
    expect((await read()).points.map(item => item.label)).toEqual([
      "Higiene histórica",
      "Novo critério",
    ]);
    expect(getControlCatalog).toHaveBeenCalledTimes(1);
  });

  it.each([null, []])(
    "critérios %j nunca implicam inclusão automática do catálogo inteiro",
    async bphfCriteria => {
      useTasks([task(10, { bphfCriteria, catalogSnapshot: null })]);
      expect((await read()).points).toEqual([]);
      expect((await read()).areas).toEqual([]);
    }
  );

  it("preserva os quatro critérios implícitos de um plano BPHF antigo sem incluir critérios novos", async () => {
    const legacyPoints = BPHF_CATALOG_CRITERIA.map((label, index) => point(`legacy-${index}`, label));
    vi.mocked(getControlCatalog).mockResolvedValue(catalog([...legacyPoints, point("new", "Ponto criado depois")], [area()], 3));
    useTasks([task(10, { bphfCriteria: null, catalogSnapshot: null })]);
    expect((await read()).points.map(item => item.label)).toEqual([...BPHF_CATALOG_CRITERIA]);
  });

  it("não usa current para inventar um critério ausente do snapshot congelado", async () => {
    useTasks([task(10, { bphfCriteria: ["Novo critério"] })]);
    await expect(read()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it.each([
    ["raiz cancelada", { status: "cancelled" }],
    ["fora do Plano do Dia", { area: "Seguimento" }],
    ["sem fábrica", { factoryId: null }],
  ] as const)(
    "não abre %s nem usa current",
    async (_description, overrides) => {
      useTasks([task(10, overrides)]);
      await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(getControlCatalog).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["pai inexistente", 404],
    ["pai noutra fábrica", 20],
    ["pai cancelado", 21],
    ["pai noutra data", 22],
    ["pai noutro módulo", 23],
  ])("fecha acesso a uma adenda com %s", async (_description, parentId) => {
    useTasks([
      task(20, { factoryId: 2 }),
      task(21, { status: "cancelled" }),
      task(22, { dueAt: new Date("2026-11-28T12:00:00Z") }),
      task(23, { module: "sensory" }),
      addendum(11, { parentTaskId: Number(parentId) }),
    ]);
    await expect(read(11)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("fecha ciclos parentais em vez de agregar tarefas sem raiz", async () => {
    useTasks([task(10, { parentTaskId: 11 }), addendum()]);
    await expect(read()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it.each([
    { module: "sensory", revision: 1, areas: [], points: [] },
    { module: "bphf", revision: 1, areas: {}, points: [] },
    { module: "bphf", revision: 1, areas: [], points: [{ id: "bad" }] },
    catalog([point("a", "Inválido", ["missing"])]),
    catalog([point(), point()]),
    false,
  ])("recusa snapshot inválido sem fallback current: %j", async snapshot => {
    useTasks([
      task(10, { catalogSnapshot: snapshot as unknown as ControlCatalog }),
    ]);
    await expect(read()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("uma adenda da mesma família com snapshot inválido também falha fechada", async () => {
    useTasks([
      task(),
      addendum(11, {
        catalogSnapshot: {
          module: "sensory",
          revision: 1,
          points: [],
          areas: [],
        },
      }),
    ]);
    await expect(read()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });
});

describe("catálogo / fronteiras do endpoint", () => {
  it("não consulta a base de dados sem sessão PIN", async () => {
    await expect(
      controlConfigurationRouter
        .createCaller(ctx(null))
        .catalog({ module: "bphf", plannedTaskId: 10 })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(getDb).not.toHaveBeenCalled();
  });

  it("tarefa desconhecida ou de outro módulo nunca resolve para current", async () => {
    useTasks([task(20, { module: "sensory", catalogSnapshot: null })]);
    await expect(read(404)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(read(20)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("sem plannedTaskId mantém o catálogo corrente completo", async () => {
    const result = await controlConfigurationRouter
      .createCaller(ctx())
      .catalog({ module: "bphf" });
    expect(result.points).toHaveLength(3);
    expect(getControlCatalog).toHaveBeenCalledTimes(1);
    expect(mockDb.db.select).not.toHaveBeenCalled();
  });

  it("outros módulos mantêm o snapshot integral sem agregar tarefas", async () => {
    const snapshot = {
      ...catalog([point(), point("unplanned", "Outro ponto")]),
      module: "sensory" as const,
    };
    useTasks([
      task(10, {
        module: "sensory",
        catalogSnapshot: snapshot,
        status: "cancelled",
      }),
      task(11),
    ]);
    expect(
      await controlConfigurationRouter
        .createCaller(ctx())
        .catalog({ module: "sensory", plannedTaskId: 10 })
    ).toEqual(snapshot);
    expect(mockDb.db.select).toHaveBeenCalledTimes(1);
    expect(getControlCatalog).not.toHaveBeenCalled();
  });

  it("outro módulo só pode usar current se a tarefa válida não tiver snapshot", async () => {
    useTasks([task(10, { module: "sensory", catalogSnapshot: null })]);
    const current = { ...catalog(), module: "sensory" as const };
    vi.mocked(getControlCatalog).mockResolvedValue(current);
    expect(
      await controlConfigurationRouter
        .createCaller(ctx())
        .catalog({ module: "sensory", plannedTaskId: 10 })
    ).toEqual(current);
    expect(getControlCatalog).toHaveBeenCalledWith(mockDb.db, "sensory");
  });

  it("outro módulo também fecha snapshot malformado sem fallback", async () => {
    useTasks([
      task(10, {
        module: "sensory",
        catalogSnapshot: {
          module: "sensory",
          revision: 1,
          areas: [],
          points: [{ id: "broken" }],
        } as unknown as ControlCatalog,
      }),
    ]);
    await expect(
      controlConfigurationRouter
        .createCaller(ctx())
        .catalog({ module: "sensory", plannedTaskId: 10 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(getControlCatalog).not.toHaveBeenCalled();
  });
});
