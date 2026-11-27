import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HELP_GUIDES } from "../client/src/lib/helpGuides";
import { MODULES, moduleLabel } from "../client/src/lib/quality";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const source = (relativePath: string) => readFileSync(`${projectRoot}/${relativePath}`, "utf8");

const monthlyModuleId = "monthly_checklist";
const monthlyRoute = "/controlos/monthly_checklist";
const monthlyLabel = "Controlo Mensal";
const legacyVisibleName = /check\s*-?\s*list\s+mensal/gi;

/**
 * ModuleControl also accepts historical labels when importing/normalising data.
 * Those parser aliases are compatibility contracts, not visible UI copy.
 */
function visibleModuleControlSource() {
  return source("client/src/pages/ModuleControl.tsx")
    .split("\n")
    .filter(
      line =>
        !line.includes('"Checklist mensal": "monthly_checklist"') &&
        !line.includes('"Checklist Mensal": "monthly_checklist"'),
    )
    .join("\n");
}

const visibleSourceFiles = [
  "client/src/components/DashboardLayout.tsx",
  "client/src/pages/HelpCenter.tsx",
  "client/src/pages/Controls.tsx",
  "server/routers/quality.ts",
  "client/src/lib/foodDefenseCatalog.ts",
];

describe("nomenclatura do Controlo Mensal", () => {
  it("expõe Controlo Mensal no catálogo MODULES/moduleLabel e no guia de ajuda", () => {
    const module = MODULES.find(item => item.id === monthlyModuleId);
    const guide = HELP_GUIDES.find(item => item.id === monthlyModuleId);

    expect(module).toMatchObject({
      id: monthlyModuleId,
      label: monthlyLabel,
      shortLabel: monthlyLabel,
    });
    expect(moduleLabel(monthlyModuleId)).toBe(monthlyLabel);
    expect(guide).toMatchObject({
      id: monthlyModuleId,
      title: monthlyLabel,
      path: monthlyRoute,
    });
    expect(JSON.stringify(guide)).toContain(monthlyLabel);
  });

  it("mantém a âncora técnica monthly_checklist e a rota pública", () => {
    const module = MODULES.find(item => item.id === monthlyModuleId);
    const guide = HELP_GUIDES.find(item => item.id === monthlyModuleId);
    const dashboard = source("client/src/components/DashboardLayout.tsx");
    const helpCenter = source("client/src/pages/HelpCenter.tsx");

    expect(module?.id).toBe(monthlyModuleId);
    expect(guide?.id).toBe(monthlyModuleId);
    expect(guide?.path).toBe(monthlyRoute);
    expect(dashboard).toContain(`path: "${monthlyRoute}"`);
    expect(helpCenter).toContain(`id: "${monthlyModuleId}"`);
    expect(helpCenter).toContain(`path: "${monthlyRoute}"`);
  });

  it("não deixa designações antigas em textos visíveis dos menus e painéis", () => {
    const files = [
      ...visibleSourceFiles.map(path => [path, source(path)] as const),
      ["client/src/pages/ModuleControl.tsx", visibleModuleControlSource()] as const,
      ["client/src/lib/quality.ts", source("client/src/lib/quality.ts")] as const,
      ["client/src/lib/helpGuides.ts", source("client/src/lib/helpGuides.ts")] as const,
    ];

    for (const [path, content] of files) {
      expect(content.match(legacyVisibleName), `${path} ainda contém uma designação antiga`).toBeNull();
      expect(content).toContain(monthlyLabel);
    }
  });

  it("mantém o módulo e a rota nas fontes do controlo, router e catálogo Food Defense", () => {
    const moduleControl = source("client/src/pages/ModuleControl.tsx");
    const controls = source("client/src/pages/Controls.tsx");
    const router = source("server/routers/quality.ts");
    const foodDefenseCatalog = source("client/src/lib/foodDefenseCatalog.ts");

    expect(moduleControl).toContain(`module === "${monthlyModuleId}"`);
    expect(moduleControl).toContain(`module: "${monthlyModuleId}"`);
    expect(controls).toContain(monthlyModuleId);
    expect(router).toContain(`monthly_checklist: "${monthlyLabel}"`);
    expect(router).toContain(`module: "${monthlyModuleId}"`);
    expect(foodDefenseCatalog).toContain(monthlyLabel);
  });
});
