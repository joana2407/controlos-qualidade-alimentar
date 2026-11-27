import { beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { controlEntries } from "../drizzle/schema";
import type { TrpcContext } from "./_core/context";
import { getDb } from "./db";
import { qualityRouter } from "./routers/quality";

vi.mock("./db", () => ({ getDb: vi.fn() }));
vi.mock("./storage", () => ({ storagePut: vi.fn(), storageGetSignedUrl: vi.fn() }));
vi.mock("./_core/llm", () => ({ invokeLLM: vi.fn() }));

type Row = {
  id: number; module: string; factoryId: number; area: string;
  result: string | null; notes: string | null; completedAt: Date; payload: unknown;
};
function entry(id: number, payload: Record<string, unknown> = {}, overrides: Partial<Row> = {}): Row {
  return { id, module: "monthly_checklist", factoryId: 1, area: "Geral", result: "C",
    notes: null, completedAt: new Date("2026-11-08T12:00:00Z"),
    payload: { checklistItemId: id, plannedDate: "2026-11-03T12:00:00Z", ...payload }, ...overrides };
}
function context(role: "manager" | "technician" | "viewer" | null = "technician"): TrpcContext {
  return { user: null, operatorProfile: role ? { id: 1, name: "Perfil mensal", title: "Qualidade", role } : null,
    req: {} as TrpcContext["req"], res: {} as TrpcContext["res"] };
}

// Real Drizzle compilation and row decoding, with ONLY the MySQL transport mocked.
// Every SQL statement must be the narrow SELECT; writes/other tables fail immediately.
function database(rows: Row[], jsonAsString = true) {
  const query = vi.fn(async (options: { sql: string; rowsAsArray?: boolean }, params: unknown[]) => {
    const text = options.sql;
    expect(text).toMatch(/^select /i);
    expect(text).toMatch(/ from `control_entries` where /);
    expect(text).not.toMatch(/\bjoin\b|control_tasks|nonconformities|\bupdate\b|\binsert\b|\bdelete\b/i);
    const where = text.split(" where ")[1].split(" order by ")[0];
    expect(where).toBe("(`control_entries`.`quality_module` = ? and `control_entries`.`factoryId` = ?)");
    expect(params).toHaveLength(2);
    expect(params[0]).toBe("monthly_checklist");
    expect(options.rowsAsArray).toBe(true);
    expect(text).toMatch(/ order by `control_entries`.`completedAt` desc, `control_entries`.`id` desc$/);
    const paths = Array.from(text.matchAll(/JSON_EXTRACT\([^,]+, '\$\.([^']+)'\)/g), match => match[1]);
    const selected = rows.filter(row => row.module === params[0] && row.factoryId === params[1])
      .sort((left, right) => right.completedAt.getTime() - left.completedAt.getTime() || right.id - left.id);
    const result = selected.map(row => {
      const source = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
        ? row.payload as Record<string, any> : {};
      const projected: Record<string, unknown> = {};
      for (const path of paths) {
        if (path === "recordLifecycle.status") projected.recordLifecycle = { status: source.recordLifecycle?.status ?? null };
        else projected[path] = source[path] ?? null;
      }
      return [row.id, row.module, row.factoryId, row.area, row.result, row.notes,
        row.completedAt.toISOString().replace("T", " ").replace("Z", ""),
        jsonAsString ? JSON.stringify(projected) : projected];
    });
    return [result, []];
  });
  const db = drizzle({ client: { query } as any });
  const select = vi.spyOn(db, "select");
  const insert = vi.spyOn(db, "insert");
  const update = vi.spyOn(db, "update");
  const remove = vi.spyOn(db, "delete");
  const transaction = vi.spyOn(db, "transaction");
  vi.mocked(getDb).mockResolvedValue(db as MySql2Database);
  return { db, query, select, insert, update, remove, transaction };
}
function saved(cycleDate: Date | string = "2026-11", factoryId = 1, role: "manager" | "technician" | "viewer" | null = "technician") {
  return qualityRouter.createCaller(context(role)).monthlyChecklistSavedResults({ factoryId, cycleDate });
}
function expectReadOnly(fake: ReturnType<typeof database>) {
  expect(fake.insert).not.toHaveBeenCalled(); expect(fake.update).not.toHaveBeenCalled();
  expect(fake.remove).not.toHaveBeenCalled(); expect(fake.transaction).not.toHaveBeenCalled();
}
beforeEach(() => vi.clearAllMocks());

describe("monthlyChecklistSavedResults — leitura mensal restrita", () => {
  it("uma única SELECT por módulo/fábrica, só colunas e JSON usados, sem tarefas/NC/analytics/fotografias", async () => {
    const oversized = "data:image/jpeg;base64," + "x".repeat(100_000);
    const rows = [entry(1, { plannedTaskId: 999, catalogPointId: "1", checklistItemLabel: "Requisito",
      evidencePhotos: [{ url: oversized }], photos: [oversized], editHistory: [{ notes: oversized }],
      recordLifecycle: { status: "active", reason: oversized } }, { result: "NC", notes: "Nota preservada" }),
      entry(2, {}, { factoryId: 2 }), entry(3, {}, { module: "weekly_checklist" }),
      entry(4, { plannedDate: "2026-10-03T12:00:00Z" })];
    const original = structuredClone(rows);
    const fake = database(rows);
    const result = await saved();
    expect(fake.query).toHaveBeenCalledTimes(1); expect(fake.select).toHaveBeenCalledTimes(1);
    const selection = fake.select.mock.calls[0][0]!;
    expect(Object.keys(selection)).toEqual(["id", "module", "factoryId", "area", "result", "notes", "completedAt", "payload"]);
    expect(selection.id).toBe(controlEntries.id);
    expect(selection.payload).not.toBe(controlEntries.payload);
    expect(fake.query.mock.calls[0][1]).toEqual(["monthly_checklist", 1]);
    const sql = fake.query.mock.calls[0][0].sql;
    expect(sql).not.toContain("*");
    expect(sql).not.toMatch(/evidencePhotos|photos|editHistory|createdBy|registeredBy|title|plannedTaskId|catalogPointId/);
    expect(sql.split(" where ")[1].split(" order by ")[0]).not.toContain("completedAt");
    expect(Object.keys(result)).toEqual(["filteredEntries"]);
    expect(result.filteredEntries).toHaveLength(1);
    expect(result.filteredEntries[0]).toMatchObject({ id: 1, result: "NC", notes: "Nota preservada", area: "Geral", factoryId: 1,
      completedAt: rows[0].completedAt, payload: { checklistItemId: 1, recordLifecycle: { status: "active" } } });
    expect(Object.keys(result.filteredEntries[0].payload)).toEqual([
      "checklistItemId", "plannedDate", "actualVerificationDate", "followUpTaskId", "sourceEntryId", "recordLifecycle",
    ]);
    expect(JSON.stringify(result)).not.toContain(oversized);
    expect(rows).toEqual(original); expectReadOnly(fake);
  });

  it("mantém registos tardios no mês planeado, sem restringir completedAt nem task id", async () => {
    const fake = database([
      entry(1, { plannedTaskId: 777, plannedDate: "2026-11-03", actualVerificationDate: "2026-12-08" },
        { completedAt: new Date("2026-12-08T12:00:00Z") }),
      entry(2, { plannedDate: "2026-10-03", actualVerificationDate: "2026-11-08" }),
    ]);
    expect((await saved()).filteredEntries.map(row => row.id)).toEqual([1]);
    expect((await saved("2026-12")).filteredEntries).toEqual([]);
    expectReadOnly(fake);
  });

  it("actualVerificationDate prevalece sobre completedAt se plannedDate faltar ou for inválida", async () => {
    database([
      entry(1, { plannedDate: undefined, actualVerificationDate: "2026-11-30" }, { completedAt: new Date("2026-12-05T12:00:00Z") }),
      entry(2, { plannedDate: "inválida", actualVerificationDate: "2026-11-02" }, { completedAt: new Date("2026-12-05T12:00:00Z") }),
      entry(3, { plannedDate: null, actualVerificationDate: "2026-10-30" }),
      entry(4, { plannedDate: undefined, actualVerificationDate: "não é data" }),
      entry(5, {}, { payload: null }),
    ]);
    expect((await saved()).filteredEntries.map(row => row.id)).toEqual([2, 1, 4]);
  });

  it("plannedDate e completedAt usam o mês de Lisboa nas fronteiras de verão, inclusive cycleDate Date", async () => {
    database([
      entry(1, { plannedDate: "2026-04-30T23:30:00Z", actualVerificationDate: "2026-04-30" }),
      entry(2, { plannedDate: undefined }, { completedAt: new Date("2026-04-30T23:30:00Z") }),
      entry(3, { plannedDate: undefined }, { completedAt: new Date("2026-04-30T22:30:00Z") }),
    ]);
    expect((await saved(new Date("2026-04-30T23:30:00Z"))).filteredEntries.map(row => row.id)).toEqual([1, 2]);
    expect((await saved("2026-04")).filteredEntries.map(row => row.id)).toEqual([3]);
  });

  it("completedAt no inverno não ganha uma hora artificial e legados sem plannedDate continuam visíveis", async () => {
    database([
      entry(1, { plannedDate: undefined }, { completedAt: new Date("2026-11-30T23:30:00Z") }),
      entry(2, { plannedDate: undefined }, { completedAt: new Date("2026-12-01T00:00:00Z") }),
    ]);
    expect((await saved()).filteredEntries.map(row => row.id)).toEqual([1]);
    expect((await saved("2026-12")).filteredEntries.map(row => row.id)).toEqual([2]);
  });

  it("exclui eliminados, source/followup, resultados inválidos e ids inválidos; último válido por ponto/área vence", async () => {
    database([
      entry(1, { checklistItemId: "101" }, { result: "C" }),
      entry(2, { checklistItemId: 101 }, { result: "NC", notes: "Revisão mais recente" }),
      entry(3, { checklistItemId: 101, recordLifecycle: { status: "deleted" } }, { completedAt: new Date("2026-12-01T12:00:00Z") }),
      entry(4, { checklistItemId: 101 }, { result: null }),
      entry(5, { checklistItemId: 102, followUpTaskId: "99" }),
      entry(6, { checklistItemId: 102, sourceEntryId: 9 }),
      entry(7, { checklistItemId: 102, followUpTaskId: 0, sourceEntryId: 0 }, { result: "N/A" }),
      entry(8, { checklistItemId: 101 }, { area: "Outra área", result: "N/A" }),
      entry(9, { checklistItemId: 101 }, { completedAt: new Date("2026-11-01T12:00:00Z") }),
      entry(10, { checklistItemId: 0 }), entry(11, { checklistItemId: "não numérico" }),
    ]);
    const result = (await saved()).filteredEntries;
    expect(result.map(row => row.id)).toEqual([8, 7, 2]);
    expect(result.find(row => row.id === 2)).toMatchObject({ result: "NC", notes: "Revisão mais recente" });
  });

  it("o âmbito SQL muda com factoryId e nunca devolve outra fábrica", async () => {
    const fake = database([entry(1), entry(2, {}, { factoryId: 2 })]);
    expect((await saved("2026-11", 2)).filteredEntries.map(row => row.id)).toEqual([2]);
    expect(fake.query.mock.calls[0][1]).toEqual(["monthly_checklist", 2]);
  });

  it.each([true, false])("decodifica a projeção JSON do driver (string=%s), sem perder ids/datas legados", async jsonAsString => {
    database([entry(1, { checklistItemId: "101", plannedDate: undefined })], jsonAsString);
    expect((await saved()).filteredEntries[0].payload).toMatchObject({ checklistItemId: "101", plannedDate: null });
  });

  it.each(["manager", "technician", "viewer"] as const)("%s pode consultar sem qualquer mutação", async role => {
    const fake = database([entry(1)]);
    expect((await saved("2026-11", 1, role)).filteredEntries).toHaveLength(1);
    expectReadOnly(fake);
  });

  it("sem sessão operacional recusa antes de consultar a base de dados", async () => {
    const fake = database([entry(1)]);
    await expect(saved("2026-11", 1, null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(getDb).not.toHaveBeenCalled(); expect(fake.query).not.toHaveBeenCalled(); expectReadOnly(fake);
  });

  it.each(["2026-00", "2026-13", "2026-11-03", "invalid"])("rejeita mês inválido %s antes de ler", async month => {
    const fake = database([]);
    await expect(saved(month)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fake.query).not.toHaveBeenCalled();
  });

  it("exige fábrica positiva e data válida", async () => {
    const fake = database([]);
    await expect(saved("2026-11", 0)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(saved(new Date("invalid"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fake.query).not.toHaveBeenCalled(); expectReadOnly(fake);
  });
});
