import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const routerSource = readFileSync(resolve(import.meta.dirname, "routers/quality.ts"), "utf8");

function blockBetween(start: string, end: string) {
  const startIndex = routerSource.indexOf(start);
  const endIndex = routerSource.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return routerSource.slice(startIndex, endIndex);
}

describe("carregamento operacional", () => {
  it("não executa reconciliação histórica completa ao abrir o dashboard", () => {
    const dashboard = blockBetween("  dashboard: qualitySessionProcedure", "  controlObservations:");
    expect(dashboard).not.toContain("reconcilePendingQualityTasks(db)");
  });

  it("não executa reconciliação histórica completa ao listar tarefas", () => {
    const listTasks = blockBetween("  listTasks: qualitySessionProcedure", "  createTask:");
    expect(listTasks).not.toContain("reconcilePendingQualityTasks(db)");
  });

  it("não executa reconciliação histórica completa ao carregar pendências de um módulo", () => {
    const pendingTasks = blockBetween("  pendingControlTasks: qualitySessionProcedure", "  listFactories:");
    expect(pendingTasks).not.toContain("reconcilePendingQualityTasks(db)");
  });
});
