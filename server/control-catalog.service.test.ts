import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL } from "drizzle-orm";
import {
  areas,
  factories,
  checklistAreas,
  checklistItems,
  checklistItemAreas,
  checklistItemFactories,
  controlTasks,
  controlCatalogVersions,
  fragileAreas,
  fragileItems,
  qualityPinProfiles,
} from "../drizzle/schema";
import type { ControlCatalog } from "../shared/control-catalog";
import { WEEKLY_CHECKLIST_ITEMS } from "../shared/weekly-checklist";
import { FOOD_DEFENSE_CRITERIA } from "../client/src/lib/foodDefenseCatalog";
import {
  CONTROL_CATALOG_NC_DEFAULTS,
  defaultControlCatalog,
  getControlCatalog,
  loadControlCatalogs,
  saveControlCatalog,
  snapshotForTask,
  validateControlCatalog,
  type ControlCatalogDatabase,
} from "./control-catalog.service";
import { controlConfigurationRouter } from "./routers/control-configuration";
import { getDb } from "./db";
import type { TrpcContext } from "./_core/context";

vi.mock("./db", () => ({ getDb: vi.fn() }));

type Row = Record<string, unknown>;
type Table = Parameters<typeof getTableName>[0];
function fakeDatabase(
  initial: Record<string, Row[]> = {},
  failVersion = false
) {
  const tables: Record<string, Row[]> = structuredClone(initial);
  tables[getTableName(factories)] ??= [1, 2, 3].map(id => ({ id }));
  const writes: { kind: string; table: string; value: Row; predicate?: SQL }[] =
    [];
  const select = (selection?: Record<string, unknown>) => ({
    from: (table: Table) => {
      let limit = Number.POSITIVE_INFINITY;
      const source = () => {
        let rows = [...(tables[getTableName(table)] ?? [])];
        if (table === controlCatalogVersions)
          rows.sort((a, b) => Number(b.revision) - Number(a.revision));
        rows = rows.slice(0, limit);
        if (selection)
          rows = rows.map(row =>
            Object.fromEntries(
              Object.keys(selection).map(key => [key, row[key]])
            )
          );
        return rows;
      };
      const query = {
        where: (_predicate: SQL) => query,
        orderBy: (..._columns: unknown[]) => query,
        limit: (count: number) => {
          limit = count;
          return query;
        },
        then: (
          resolve: (rows: Row[]) => unknown,
          reject?: (error: unknown) => unknown
        ) => Promise.resolve(source()).then(resolve, reject),
      };
      return query;
    },
  });
  const insert = (table: Table) => ({
    values: (value: Row | Row[]) => {
      const name = getTableName(table);
      if (table === controlCatalogVersions && failVersion)
        throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
      const values = Array.isArray(value) ? value : [value];
      const inserted = values.map(row => {
        const id =
          row.id ??
          (tables[name]?.reduce(
            (max, row) => Math.max(max, Number(row.id)),
            0
          ) ?? 0) + 1;
        const result = { ...structuredClone(row), id };
        (tables[name] ??= []).push(result);
        writes.push({ kind: "insert", table: name, value: result });
        return { id };
      });
      return {
        $returningId: async () => inserted,
        then: (resolve: (rows: unknown[]) => unknown) =>
          Promise.resolve(inserted).then(resolve),
      };
    },
  });
  const update = (table: Table) => ({
    set: (value: Row) => ({
      where: async (predicate: SQL) => {
        const name = getTableName(table);
        writes.push({
          kind: "update",
          table: name,
          value: structuredClone(value),
          predicate,
        });
        // For these unit fixtures each native table has one row; preserve reference media.
        if (table !== controlTasks)
          tables[name] = (tables[name] ?? []).map(row => ({
            ...row,
            ...structuredClone(value),
          }));
        return {};
      },
    }),
  });
  const remove = (table: Table) => ({
    where: async (_predicate: SQL) => {
      writes.push({ kind: "delete", table: getTableName(table), value: {} });
      return {};
    },
  });
  const db = {
    select,
    insert,
    update,
    delete: remove,
    transaction: async <T>(callback: (tx: unknown) => Promise<T>) => {
      const before = structuredClone(tables);
      const writesLength = writes.length;
      try {
        return await callback(db);
      } catch (error) {
        Object.keys(tables).forEach(key => delete tables[key]);
        Object.assign(tables, before);
        writes.splice(writesLength);
        throw error;
      }
    },
  };
  return { db: db as unknown as ControlCatalogDatabase, tables, writes };
}
function ctx(role: "manager" | "technician" | "viewer" | null): TrpcContext {
  return {
    user: null,
    operatorProfile: role
      ? { id: 9, name: "Joana", title: "Qualidade", role }
      : null,
    req: {} as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}
const actor = { profileId: 9, name: "Joana", openId: "quality-pin-9" };
const simple = (): ControlCatalog => ({
  module: "weekly_checklist",
  revision: 0,
  areas: [{ id: "area-a", name: "Área A", active: true, factoryIds: [1] }],
  points: [
    {
      id: "point-a",
      label: "Ponto A",
      section: "Higiene",
      active: true,
      factoryIds: [1],
      areaIds: ["area-a"],
    },
  ],
});

beforeEach(() => vi.clearAllMocks());

describe("defaults fiéis aos controlos existentes", () => {
  it("mantém 4 critérios BPHF e os IDs/números do semanal e Food Defense", () => {
    expect(defaultControlCatalog("bphf").points).toHaveLength(4);
    const weekly = defaultControlCatalog("weekly_checklist");
    expect(weekly.points).toHaveLength(61);
    expect(weekly.points.map(point => point.id)).toEqual(
      WEEKLY_CHECKLIST_ITEMS.map(point => point.id)
    );
    for (const factoryId of [1, 2, 3])
      expect(
        weekly.points
          .filter(point => point.factoryIds.includes(factoryId))
          .reduce((sum, point) => sum + point.areaIds.length, 0)
      ).toBe({ 1: 66, 2: 40, 3: 50 }[factoryId]);
    const fd = defaultControlCatalog("food_defense");
    expect(fd.points).toHaveLength(131);
    expect(fd.points[0].id).toBe("fd-1");
    expect(fd.points[130].id).toBe("fd-131");
    expect(fd.points[0].implementedControls).toBe(
      FOOD_DEFENSE_CRITERIA[0].implementedControls
    );
  });
  it("mantém 6 pesos, 7 caixas, 8 categorias/15 testes e 4 equipamentos", () => {
    const sensory = defaultControlCatalog("sensory");
    expect(sensory.points.map(point => point.id)).toEqual([
      "aspeto",
      "fimDeBoca",
      "cor",
      "cheiro",
      "textura",
      "sabor",
    ]);
    expect(sensory.points.map(point => point.weight)).toEqual([
      10, 15, 15, 10, 10, 40,
    ]);
    expect(defaultControlCatalog("suggestion_boxes").points).toHaveLength(7);
    const analysis = defaultControlCatalog("internal_analysis");
    expect(analysis.areas).toHaveLength(8);
    expect(analysis.points).toHaveLength(15);
    expect(
      analysis.points.filter(point => point.method === "elisa")
    ).toHaveLength(3);
    expect(
      defaultControlCatalog("temperature_controls").points.map(point => [
        point.id,
        point.limit,
      ])
    ).toEqual([
      ["f1-freezer-1", -18],
      ["f1-freezer-2", -18],
      ["f2-cold-room", 10],
      ["f2-dispatch-freezer", -18],
    ]);
    expect(
      defaultControlCatalog("dispatch_control").points.map(point => [
        point.id,
        point.limit,
        point.vehicleLimit,
      ])
    ).toEqual([
      ["ambiente", 25, 25],
      ["congelado", -18, -18],
    ]);
  });
  it("não partilha referências e não cria seed nativo", () => {
    const catalog = defaultControlCatalog("sensory");
    const frozen = snapshotForTask(catalog);
    catalog.points[0].label = "Alterado";
    expect(frozen.points[0].label).toBe("Aspeto");
    expect(defaultControlCatalog("fragile_items").points).toEqual([]);
    expect(CONTROL_CATALOG_NC_DEFAULTS.shelf_life.requiredOnNC).toContain(
      "reason"
    );
  });
});

describe("validação de catálogo", () => {
  it.each([
    "sensory",
    "weekly_checklist",
    "temperature_controls",
    "food_defense",
    "suggestion_boxes",
    "dispatch_control",
    "internal_analysis",
    "shelf_life",
  ] as const)("aceita o default %s", module => {
    expect(validateControlCatalog(defaultControlCatalog(module)).module).toBe(
      module
    );
  });
  it("rejeita IDs duplicados, áreas inexistentes e fábricas incompatíveis", () => {
    const duplicate = simple();
    duplicate.points.push({ ...duplicate.points[0] });
    expect(() => validateControlCatalog(duplicate)).toThrow(/IDs/);
    const missing = simple();
    missing.points[0].areaIds = ["missing"];
    expect(() => validateControlCatalog(missing)).toThrow(/inexistente/);
    const wrongFactory = simple();
    wrongFactory.points[0].factoryIds = [2];
    expect(() => validateControlCatalog(wrongFactory)).toThrow(/fábricas/);
    const unknown = simple();
    unknown.points[0].factoryIds = [99];
    expect(() => validateControlCatalog(unknown)).toThrow(/inexistente/);
  });
  it("rejeita duplicação de nomes ativos mas aceita o mesmo nome noutra fábrica", () => {
    const catalog = simple();
    catalog.points.push({
      ...catalog.points[0],
      id: "point-b",
      label: "  PONTO A  ",
    });
    expect(() => validateControlCatalog(catalog)).toThrow(/duplicadas/);
    catalog.areas.push({
      id: "area-b",
      name: "Área A",
      active: true,
      factoryIds: [2],
    });
    catalog.points[1].factoryIds = [2];
    catalog.points[1].areaIds = ["area-b"];
    expect(() => validateControlCatalog(catalog)).not.toThrow();
  });
  it("exige pesos 100% por fábrica com critérios ativos e permite desativar o último ponto", () => {
    const sensory = defaultControlCatalog("sensory");
    sensory.points[0].weight = 20;
    expect(() => validateControlCatalog(sensory)).toThrow(/100%/);
    const catalog = simple();
    catalog.points[0].active = false;
    expect(() => validateControlCatalog(catalog)).not.toThrow();
  });
  it("exige limites seguros e comprimentos nativos sem permitir alterar regras NC", () => {
    const temp = defaultControlCatalog("temperature_controls");
    temp.points[0].limit = Number.NaN;
    expect(() => validateControlCatalog(temp)).toThrow(/inválida/);
    const catalog = simple();
    catalog.areas[0].name = "x".repeat(121);
    expect(() => validateControlCatalog(catalog)).toThrow(/inválida/);
    const monthly = simple();
    monthly.module = "monthly_checklist";
    monthly.areas[0].factoryIds = [1, 2, 3];
    monthly.points[0].label = "x".repeat(501);
    expect(() => validateControlCatalog(monthly)).toThrow(/500/);
    expect(() =>
      validateControlCatalog({
        ...simple(),
        ncRequired: false,
      } as unknown as ControlCatalog)
    ).toThrow(/inválida/);
  });
});

describe("leitura sem seed e sem versões nativas stale", () => {
  it("devolve JSON mais recente para módulos estáticos, sem qualquer escrita", async () => {
    const catalog = simple();
    catalog.revision = 3;
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: [
        { id: 1, module: catalog.module, revision: 3, catalog },
      ],
    });
    expect(await getControlCatalog(fake.db, catalog.module)).toEqual(catalog);
    expect(fake.writes).toEqual([]);
  });
  it("reconstrói metais correntes ignorando versão JSON antiga", async () => {
    const stale: ControlCatalog = {
      module: "metal_detectors",
      revision: 4,
      areas: [],
      points: [],
    };
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: [
        { id: 1, module: stale.module, revision: 4, catalog: stale },
      ],
      [getTableName(areas)]: [
        {
          id: 42,
          name: "Linha DB atual",
          factoryId: 2,
          group: "metal",
          active: "true",
        },
      ],
    });
    const result = await getControlCatalog(fake.db, "metal_detectors");
    expect(result.revision).toBe(4);
    expect(result.areas[0].id).toBe("42");
    expect(result.points[0].label).toBe("Linha DB atual");
    expect(fake.writes).toEqual([]);
  });
  it("acrescenta áreas BPHF criadas no CRUD nativo sem reutilizar áreas JSON stale", async () => {
    const old = defaultControlCatalog("bphf");
    old.areas = [
      { id: "12", name: "Nome antigo", factoryIds: [1], active: true },
    ];
    old.points = old.points.map(point => ({ ...point, areaIds: ["12"] }));
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: [
        { module: "bphf", revision: 5, catalog: old },
      ],
      [getTableName(areas)]: [
        {
          id: 12,
          name: "Nome DB atual",
          factoryId: 1,
          group: "bphf",
          active: "true",
        },
        {
          id: 13,
          name: "Nova zona DB",
          factoryId: 2,
          group: "bphf",
          active: "true",
        },
      ],
    });
    const result = await getControlCatalog(fake.db, "bphf");
    expect(result.revision).toBe(5);
    expect(result.areas.map(area => area.name)).toEqual([
      "Nome DB atual",
      "Nova zona DB",
    ]);
    expect(result.points[0].areaIds).toEqual(["12", "13"]);
    expect(fake.writes).toEqual([]);
  });
  it("reconstrói as relações mensais e os parâmetros quebráveis", async () => {
    const fake = fakeDatabase({
      [getTableName(checklistAreas)]: [
        { id: 12, name: "Produção", active: "true" },
      ],
      [getTableName(checklistItems)]: [
        {
          id: 23,
          label: "Limpeza",
          area: "Produção",
          factoryId: 1,
          active: "true",
        },
      ],
      [getTableName(checklistItemFactories)]: [
        { checklistItemId: 23, factoryId: 2 },
      ],
      [getTableName(checklistItemAreas)]: [
        { checklistItemId: 23, checklistAreaId: 12 },
      ],
      [getTableName(fragileAreas)]: [
        { id: 13, name: "Embalagem", factoryId: 3, active: "true" },
      ],
      [getTableName(fragileItems)]: [
        {
          id: 51,
          name: "Vidro",
          location: "Embalagem",
          factoryId: 3,
          status: "active",
          periodicity: "S",
          riskLevel: "3",
          itemType: "Vidro",
        },
      ],
    });
    expect(
      (await getControlCatalog(fake.db, "monthly_checklist")).points[0]
    ).toMatchObject({ id: "23", areaIds: ["12"], factoryIds: [2] });
    expect(
      (await getControlCatalog(fake.db, "fragile_items")).points[0]
    ).toMatchObject({
      id: "51",
      areaIds: ["13"],
      periodicity: "S",
      riskLevel: 3,
    });
    expect(Object.keys(await loadControlCatalogs(fake.db))).toHaveLength(12);
    expect(fake.writes).toEqual([]);
  });
});

describe("gravação atómica e imutabilidade", () => {
  it("grava uma revisão imutável e congela apenas snapshots null", async () => {
    const current = defaultControlCatalog("sensory");
    const fake = fakeDatabase();
    const changed = structuredClone(current);
    changed.points[0].label = "Aspeto visual";
    const result = await saveControlCatalog(
      fake.db,
      { catalog: changed, expectedRevision: 0, reason: "  Revisão aprovada  " },
      actor
    );
    expect(result.revision).toBe(1);
    const snapshotWrite = fake.writes.find(
      write => write.table === getTableName(controlTasks)
    );
    expect(Object.keys(snapshotWrite!.value)).toEqual(["catalogSnapshot"]);
    expect(snapshotWrite!.value.catalogSnapshot).toEqual(current);
    const versionWrite = fake.writes.find(
      write => write.table === getTableName(controlCatalogVersions)
    );
    expect(versionWrite).toMatchObject({
      kind: "insert",
      value: {
        revision: 1,
        reason: "Revisão aprovada",
        changedByName: "Joana",
        changedByProfileId: 9,
      },
    });
    expect(
      fake.writes.some(
        write =>
          write.kind === "update" &&
          write.table === getTableName(controlCatalogVersions)
      )
    ).toBe(false);
  });
  it("rejeita revisão stale sem escrever e transforma duplicate key em conflito com rollback", async () => {
    const catalog = defaultControlCatalog("sensory");
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: [
        {
          module: "sensory",
          revision: 2,
          catalog: { ...catalog, revision: 2 },
        },
      ],
    });
    await expect(
      saveControlCatalog(
        fake.db,
        { catalog, expectedRevision: 0, reason: "Alteração" },
        actor
      )
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fake.writes).toEqual([]);
    const collision = fakeDatabase({}, true);
    await expect(
      saveControlCatalog(
        collision.db,
        { catalog, expectedRevision: 0, reason: "Alteração" },
        actor
      )
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(collision.writes).toEqual([]);
    expect(
      collision.tables[getTableName(controlCatalogVersions)]
    ).toBeUndefined();
  });
  it("não perde pontos omitidos: desativa logicamente e preserva ID", async () => {
    const catalog = defaultControlCatalog("shelf_life");
    catalog.points.push({
      ...catalog.points[0],
      id: "shelf-old",
      label: "Ponto obsoleto",
    });
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: [
        {
          module: catalog.module,
          revision: 1,
          catalog: { ...catalog, revision: 1 },
        },
      ],
    });
    const changed = structuredClone(catalog);
    changed.revision = 1;
    changed.points.pop();
    const result = await saveControlCatalog(
      fake.db,
      { catalog: changed, expectedRevision: 1, reason: "Desativação" },
      actor
    );
    expect(result.points.find(point => point.id === "shelf-old")?.active).toBe(
      false
    );
    expect(fake.writes.some(write => write.kind === "delete")).toBe(false);
  });
  it("preserva campos de imagem, materializa IDs novos e congela antes das alterações nativas", async () => {
    const initialItem = {
      id: 51,
      name: "Vidro",
      location: "Embalagem",
      factoryId: 3,
      status: "active",
      periodicity: "S",
      riskLevel: "3",
      itemType: "Vidro",
      referenceImageKey: "ref/key",
      referenceImageUrl: "https://example.test/img",
      referenceImageName: "img.jpg",
      sourceSheet: "Sheet original",
    };
    const fake = fakeDatabase({
      [getTableName(fragileAreas)]: [
        { id: 13, name: "Embalagem", factoryId: 3, active: "true" },
      ],
      [getTableName(fragileItems)]: [initialItem],
    });
    const current = await getControlCatalog(fake.db, "fragile_items");
    current.points[0].label = "Vidro atualizado";
    const result = await saveControlCatalog(
      fake.db,
      { catalog: current, expectedRevision: 0, reason: "Atualização" },
      actor
    );
    expect(result.points[0].id).toBe("51");
    expect(fake.tables[getTableName(fragileItems)][0]).toMatchObject({
      referenceImageKey: "ref/key",
      referenceImageName: "img.jpg",
      sourceSheet: "Sheet original",
    });
    expect(fake.writes[0].table).toBe(getTableName(controlTasks));
    expect(
      fake.writes
        .filter(write => write.table === getTableName(fragileItems))
        .every(write => !("referenceImageUrl" in write.value))
    ).toBe(true);
    const fresh = fakeDatabase();
    const metal: ControlCatalog = {
      module: "metal_detectors",
      revision: 0,
      areas: [
        { id: "new-area", name: "Linha nova", factoryIds: [1], active: true },
      ],
      points: [
        {
          id: "new-point",
          label: "Linha nova",
          areaIds: ["new-area"],
          factoryIds: [1],
          active: true,
          section: "Metais",
        },
      ],
    };
    const materialized = await saveControlCatalog(
      fresh.db,
      { catalog: metal, expectedRevision: 0, reason: "Nova linha" },
      actor
    );
    expect(materialized.areas[0].id).toMatch(/^\d+$/);
    expect(materialized.points[0].areaIds).toEqual([materialized.areas[0].id]);
    expect(materialized.points[0].id).toBe(materialized.areas[0].id);
  });
  it("bloqueia IDs nativos desconhecidos antes de congelar ou escrever", async () => {
    const fake = fakeDatabase();
    const native: ControlCatalog = {
      module: "metal_detectors",
      revision: 0,
      areas: [
        {
          id: "987",
          name: "Linha desconhecida",
          factoryIds: [1],
          active: true,
        },
      ],
      points: [
        {
          id: "987",
          label: "Linha desconhecida",
          areaIds: ["987"],
          factoryIds: [1],
          active: true,
          section: "Metais",
        },
      ],
    };
    await expect(
      saveControlCatalog(
        fake.db,
        { catalog: native, expectedRevision: 0, reason: "Alteração" },
        actor
      )
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringMatching(/desconhecido/),
    });
    expect(fake.writes).toEqual([]);
  });
  it("desativa uma linha omitida sem eliminar a área e reverte writes nativas no conflito", async () => {
    const original = {
      id: 42,
      name: "Linha antiga",
      factoryId: 1,
      group: "metal",
      active: "true",
    };
    const fake = fakeDatabase({ [getTableName(areas)]: [original] });
    const empty: ControlCatalog = {
      module: "metal_detectors",
      revision: 0,
      areas: [],
      points: [],
    };
    const result = await saveControlCatalog(
      fake.db,
      {
        catalog: empty,
        expectedRevision: 0,
        reason: "Linha removida de serviço",
      },
      actor
    );
    expect(result.areas[0]).toMatchObject({ id: "42", active: false });
    expect(result.points[0]).toMatchObject({ id: "42", active: false });
    expect(
      fake.writes.find(write => write.table === getTableName(areas))?.value
        .active
    ).toBe("false");
    expect(fake.writes.some(write => write.kind === "delete")).toBe(false);
    const collision = fakeDatabase({ [getTableName(areas)]: [original] }, true);
    await expect(
      saveControlCatalog(
        collision.db,
        { catalog: empty, expectedRevision: 0, reason: "Linha removida" },
        actor
      )
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(collision.writes).toEqual([]);
    expect(collision.tables[getTableName(areas)][0].active).toBe("true");
  });
});

describe("router de configuração / auth PIN", () => {
  it("não deixa entrar sem perfil PIN nem gravar/ver histórico como técnica/viewer", async () => {
    const input = { catalog: simple(), expectedRevision: 0, reason: "Motivo" };
    await expect(
      controlConfigurationRouter
        .createCaller(ctx(null))
        .catalog({ module: "weekly_checklist" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const role of ["technician", "viewer"] as const) {
      await expect(
        controlConfigurationRouter.createCaller(ctx(role)).save(input)
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        controlConfigurationRouter
          .createCaller(ctx(role))
          .history({ module: "weekly_checklist" })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(getDb).not.toHaveBeenCalled();
  });
  it("serve snapshot da task à técnica e recusa tarefa de outro módulo", async () => {
    const snapshot = simple();
    snapshot.revision = 1;
    snapshot.points[0].label = "Histórico";
    const fake = fakeDatabase({
      [getTableName(controlTasks)]: [
        { id: 8, module: snapshot.module, catalogSnapshot: snapshot },
      ],
    });
    vi.mocked(getDb).mockResolvedValue(fake.db);
    expect(
      await controlConfigurationRouter
        .createCaller(ctx("technician"))
        .catalog({ module: "weekly_checklist", plannedTaskId: 8 })
    ).toEqual(snapshot);
    await expect(
      controlConfigurationRouter
        .createCaller(ctx("viewer"))
        .catalog({ module: "sensory", plannedTaskId: 8 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(fake.writes).toEqual([]);
  });
  it("recusa tarefa inexistente ou snapshot inválido e usa current apenas numa tarefa válida sem snapshot", async () => {
    const absent = fakeDatabase();
    vi.mocked(getDb).mockResolvedValue(absent.db);
    await expect(
      controlConfigurationRouter
        .createCaller(ctx("manager"))
        .catalog({ module: "sensory", plannedTaskId: 8 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const broken = fakeDatabase({
      [getTableName(controlTasks)]: [
        { id: 8, module: "sensory", catalogSnapshot: simple() },
      ],
    });
    vi.mocked(getDb).mockResolvedValue(broken.db);
    await expect(
      controlConfigurationRouter
        .createCaller(ctx("manager"))
        .catalog({ module: "sensory", plannedTaskId: 8 })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const legacy = fakeDatabase({
      [getTableName(controlTasks)]: [
        { id: 8, module: "sensory", catalogSnapshot: null },
      ],
    });
    vi.mocked(getDb).mockResolvedValue(legacy.db);
    expect(
      await controlConfigurationRouter
        .createCaller(ctx("manager"))
        .catalog({ module: "sensory", plannedTaskId: 8 })
    ).toEqual(defaultControlCatalog("sensory"));
  });
  it("mensagem clara sem BD e rejeição de inputs inválidos", async () => {
    vi.mocked(getDb).mockResolvedValue(null);
    await expect(
      controlConfigurationRouter
        .createCaller(ctx("manager"))
        .catalog({ module: "sensory" })
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: expect.stringMatching(/base de dados/),
    });
    await expect(
      controlConfigurationRouter
        .createCaller(ctx("manager"))
        .save({ catalog: simple(), expectedRevision: 0, reason: " " })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("history é limitado às últimas 20 revisões sem expor conteúdo de planos", async () => {
    const versions = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      module: "sensory",
      revision: i + 1,
      reason: "Revisão",
      changedByProfileId: 9,
      changedByName: "Joana",
      changedBy: "pin",
      createdAt: new Date(),
      catalog: defaultControlCatalog("sensory"),
    }));
    const fake = fakeDatabase({
      [getTableName(controlCatalogVersions)]: versions,
    });
    vi.mocked(getDb).mockResolvedValue(fake.db);
    const result = await controlConfigurationRouter
      .createCaller(ctx("manager"))
      .history({ module: "sensory" });
    expect(result).toHaveLength(20);
    expect(result[0].revision).toBe(25);
    expect(result[0].changedByName).toBe("Joana");
    expect(result[0]).not.toHaveProperty("catalog");
  });
  it("permite à manager gravar e audita a identidade PIN mesmo sem OAuth", async () => {
    const fake = fakeDatabase();
    vi.mocked(getDb).mockResolvedValue(fake.db);
    const catalog = defaultControlCatalog("sensory");
    const result = await controlConfigurationRouter
      .createCaller(ctx("manager"))
      .save({ catalog, expectedRevision: 0, reason: "Revisão aprovada" });
    expect(result.revision).toBe(1);
    expect(
      fake.writes.find(
        write => write.table === getTableName(controlCatalogVersions)
      )?.value
    ).toMatchObject({
      changedBy: "quality-pin-9",
      changedByName: "Joana",
      changedByProfileId: 9,
    });
  });
});

describe("configuração versionada de rotinas de quebráveis", () => {
  function routineFixture() {
    return fakeDatabase({
      [getTableName(fragileAreas)]: [
        { id: 13, name: "Embalagem", factoryId: 3, active: "true" },
      ],
      [getTableName(fragileItems)]: [
        {
          id: 51,
          name: "Vidro",
          location: "Embalagem",
          factoryId: 3,
          status: "active",
          periodicity: "Q",
          riskLevel: "2",
          itemType: "Vidro",
          routineAnchorDate: "2026-11-27",
          routineEffectiveFrom: "2026-11-27",
          anticipationBusinessDays: 0,
          responsibleProfileId: 9,
          substituteProfileId: 10,
          referenceImageUrl: "https://example.test/ref.jpg",
        },
      ],
      [getTableName(qualityPinProfiles)]: [
        { id: 9, name: "Joana", role: "manager", active: "true" },
        { id: 10, name: "Técnica", role: "technician", active: "true" },
      ],
    });
  }
  it("guarda a janela e responsáveis numa revisão sem perder referência, imagem ou versão anterior", async () => {
    const fake = routineFixture();
    const current = await getControlCatalog(fake.db, "fragile_items");
    const frozen = snapshotForTask(current);
    current.points[0].anticipationBusinessDays = 2;
    const next = await saveControlCatalog(
      fake.db,
      {
        catalog: current,
        expectedRevision: 0,
        reason: "Antecipação autorizada pela RQ",
      },
      actor
    );
    expect(next.revision).toBe(1);
    expect(next.points[0]).toMatchObject({
      routineAnchorDate: "2026-11-27",
      responsibleProfileId: 9,
      substituteProfileId: 10,
      anticipationBusinessDays: 2,
    });
    expect(frozen.points[0].anticipationBusinessDays).toBe(0);
    expect(fake.tables[getTableName(fragileItems)][0]).toMatchObject({
      anticipationBusinessDays: 2,
      responsibleProfileId: 9,
      substituteProfileId: 10,
      referenceImageUrl: "https://example.test/ref.jpg",
    });
    expect(fake.tables[getTableName(controlCatalogVersions)][0]).toMatchObject({
      reason: "Antecipação autorizada pela RQ",
      changedByName: "Joana",
    });
    expect(
      fake.writes.some(
        write =>
          write.kind === "delete" && write.table === getTableName(fragileItems)
      )
    ).toBe(false);
  });
  it.each(["2026-02-30", "2026-13-01", "27/11/2026"])(
    "rejeita data impossível %s",
    async value => {
      const fake = routineFixture();
      const current = await getControlCatalog(fake.db, "fragile_items");
      current.points[0].routineAnchorDate = value;
      expect(() => validateControlCatalog(current, [1, 2, 3])).toThrow();
    }
  );
  it.each([-1, 11, 1.5])("rejeita antecipação inválida %s", async value => {
    const fake = routineFixture();
    const current = await getControlCatalog(fake.db, "fragile_items");
    current.points[0].anticipationBusinessDays = value;
    expect(() => validateControlCatalog(current, [1, 2, 3])).toThrow();
  });
  it("impede atribuir responsável e substituto à mesma pessoa", async () => {
    const fake = routineFixture();
    const current = await getControlCatalog(fake.db, "fragile_items");
    current.points[0].substituteProfileId = 9;
    await expect(
      saveControlCatalog(
        fake.db,
        { catalog: current, expectedRevision: 0, reason: "Rotina" },
        actor
      )
    ).rejects.toThrow(/diferentes/);
    expect(fake.writes).toHaveLength(0);
  });
  it.each(["inactive", "viewer", "missing"])(
    "rejeita responsável indisponível %s sem escrita",
    async mode => {
      const fake = routineFixture();
      if (mode === "missing")
        fake.tables[getTableName(qualityPinProfiles)] = [];
      if (mode === "inactive")
        fake.tables[getTableName(qualityPinProfiles)][0].active = "false";
      if (mode === "viewer")
        fake.tables[getTableName(qualityPinProfiles)][0].role = "viewer";
      const current = await getControlCatalog(fake.db, "fragile_items");
      await expect(
        saveControlCatalog(
          fake.db,
          { catalog: current, expectedRevision: 0, reason: "Rotina" },
          actor
        )
      ).rejects.toThrow(/ativos/);
      expect(fake.writes).toHaveLength(0);
    }
  );
});
