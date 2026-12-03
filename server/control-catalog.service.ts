import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  areas,
  factories,
  checklistAreas,
  checklistItems,
  checklistItemAreas,
  checklistItemFactories,
  fragileAreas,
  fragileItems,
  controlTasks,
  controlCatalogVersions,
  qualityPinProfiles,
} from "../drizzle/schema";
import {
  CONFIGURABLE_CONTROL_MODULES,
  type CatalogArea,
  type CatalogPoint,
  type ConfigurableControlModule,
  type ControlCatalog,
} from "../shared/control-catalog";
import { WEEKLY_CHECKLIST_ITEMS } from "../shared/weekly-checklist";
import { loadDispatchControlCatalog } from "../shared/dispatch-control-source";
import { FOOD_DEFENSE_CRITERIA } from "../client/src/lib/foodDefenseCatalog";
import { getDb } from "./db";

export type ControlCatalogDatabase = NonNullable<
  Awaited<ReturnType<typeof getDb>>
>;
/** Both a Drizzle database and its transaction support this interface. */
export type ControlCatalogReader = Pick<
  ControlCatalogDatabase,
  "select" | "insert" | "update" | "delete"
>;
export type ControlCatalogActor = {
  profileId: number;
  name: string;
  openId: string;
};

export const BPHF_CATALOG_CRITERIA = [
  "Estado de limpeza e conservação do fardamento",
  "Higienização das mãos dos manipuladores",
  "Cumprimento geral das regras de BPHF",
  "Estado de limpeza e organização dos cacifos do pessoal e de trabalho",
] as const;
export const INTERNAL_ANALYSIS_CATALOG_CATEGORIES = [
  {
    label: "Glúten",
    tests: [
      "Análise ao glúten superfícies",
      "Glúten fardamento",
      "Teste rápido ao glúten Matérias-primas",
      "Teste rápido glúten Produto acabado",
      "Teste Elisa glúten MP",
      "Teste Elisa Glúten Produto acabado",
    ],
  },
  { label: "Soja", tests: ["Teste rápido soja"] },
  { label: "Leite", tests: ["Teste rápido leite"] },
  { label: "Ovo", tests: ["Teste rápido ovo"] },
  { label: "Mostarda", tests: ["Teste rápido mostarda"] },
  { label: "Sésamo", tests: ["Teste rápido sementes de sésamo"] },
  {
    label: "Frutos de Casca Rija",
    tests: [
      "Teste rápido nozes",
      "Teste rápido amêndoas",
      "Teste rápido avelãs",
    ],
  },
  { label: "Tremoço", tests: ["Teste Elisa Tremoço"] },
] as const;
/** These safety rules are operational invariants, never editable catalogue flags. */
export const CONTROL_CATALOG_NC_DEFAULTS = {
  sensory: {
    nonconformityBelowPercent: 50,
    requiredTraceability: ["product", "lot", "expiry"],
  },
  shelf_life: { requiredOnNC: ["product", "lot", "expiry", "reason"] },
  weekly_checklist: { notesRequiredOnNC: true },
  dispatch_control: {
    requiredCriteria: [
      "quantity",
      "product_label",
      "box_label",
      "product_temperature",
      "vehicle_temperature",
    ],
  },
} as const;

const LEGACY_FACTORY_IDS = [1, 2, 3];
const clone = <T>(value: T): T => structuredClone(value);
const scope = (factoryId: number | null, all: number[]) =>
  factoryId ? [factoryId] : [...all];
const namedAreaId = (prefix: string, factoryId: number | null, name: string) =>
  `${prefix}:${factoryId ?? "all"}:${encodeURIComponent(name)}`;
const plainArea = (
  id: string,
  name: string,
  factoryIds: number[],
  active = true
): CatalogArea => ({ id, name, factoryIds: [...factoryIds], active });
const plainPoint = (
  id: string,
  label: string,
  section: string,
  factoryIds: number[],
  areaIds: string[],
  params: Partial<CatalogPoint> = {}
): CatalogPoint => ({
  id,
  label,
  section,
  factoryIds: [...factoryIds],
  areaIds: [...areaIds],
  active: true,
  ...params,
});

/** Pure fallback: does not seed tables or connect to a database. Revision zero means legacy. */
export function defaultControlCatalog(
  module: ConfigurableControlModule,
  factoryIds = LEGACY_FACTORY_IDS
): ControlCatalog {
  const catalog: ControlCatalog = {
    module,
    revision: 0,
    areas: [],
    points: [],
  };
  const addArea = (
    name: string,
    ids = factoryIds,
    factoryId: number | null = null
  ) => {
    const id = namedAreaId(module, factoryId, name);
    if (!catalog.areas.some(area => area.id === id))
      catalog.areas.push(plainArea(id, name, ids));
    return id;
  };
  switch (module) {
    case "bphf":
      catalog.points = BPHF_CATALOG_CRITERIA.map(label =>
        plainPoint(label, label, "BPHF", factoryIds, [])
      );
      break;
    case "weekly_checklist":
      catalog.points = WEEKLY_CHECKLIST_ITEMS.map(item =>
        plainPoint(
          item.id,
          item.label,
          item.section,
          [item.factoryId],
          item.areas.map(name =>
            addArea(name, [item.factoryId], item.factoryId)
          )
        )
      );
      break;
    case "food_defense":
      catalog.points = FOOD_DEFENSE_CRITERIA.map(item =>
        plainPoint(
          item.id,
          item.criterion,
          item.section,
          factoryIds,
          [addArea(item.section)],
          { implementedControls: item.implementedControls ?? "" }
        )
      );
      break;
    case "sensory": {
      const areaId = addArea("Avaliação sensorial");
      catalog.points = (
        [
          ["aspeto", "Aspeto", 10],
          ["fimDeBoca", "Fim de boca", 15],
          ["cor", "Cor", 15],
          ["cheiro", "Cheiro", 10],
          ["textura", "Textura", 10],
          ["sabor", "Sabor", 40],
        ] as const
      ).map(([id, label, weight]) =>
        plainPoint(id, label, "Avaliação sensorial", factoryIds, [areaId], {
          weight,
        })
      );
      break;
    }
    case "shelf_life": {
      const areaId = addArea("Shelf-life");
      catalog.points = [
        plainPoint(
          "shelf-life",
          "Verificação de shelf-life",
          "Shelf-life",
          factoryIds,
          [areaId]
        ),
      ];
      break;
    }
    case "suggestion_boxes":
      for (const factoryId of LEGACY_FACTORY_IDS) {
        const labels =
          factoryId === 1
            ? ["Caixa escritório", "Caixa WC feminino", "Caixa WC masculino"]
            : ["Caixa WC feminino", "Caixa WC masculino"];
        labels.forEach((label, index) =>
          catalog.points.push(
            plainPoint(
              `suggestion-f${factoryId}-${index + 1}`,
              label,
              "Caixas de sugestões",
              [factoryId],
              [addArea(label, [factoryId], factoryId)]
            )
          )
        );
      }
      break;
    case "internal_analysis":
      INTERNAL_ANALYSIS_CATALOG_CATEGORIES.forEach(
        (category, categoryIndex) => {
          const areaId = addArea(category.label);
          category.tests.forEach((label, testIndex) =>
            catalog.points.push(
              plainPoint(
                `analysis-${categoryIndex + 1}-${testIndex + 1}`,
                label,
                category.label,
                factoryIds,
                [areaId],
                { method: /elisa/i.test(label) ? "elisa" : "rapid" }
              )
            )
          );
        }
      );
      break;
    case "temperature_controls":
      [
        {
          id: "f1-freezer-1",
          label: "Equipamento de congelação 1",
          area: "Área da Qualidade",
          factoryId: 1,
          limit: -18,
        },
        {
          id: "f1-freezer-2",
          label: "Equipamento de congelação 2",
          area: "Área da Qualidade",
          factoryId: 1,
          limit: -18,
        },
        {
          id: "f2-cold-room",
          label: "Câmara de Frio",
          area: "Câmara de Frio",
          factoryId: 2,
          limit: 10,
        },
        {
          id: "f2-dispatch-freezer",
          label: "Arca de Congelação expedição",
          area: "Expedição",
          factoryId: 2,
          limit: -18,
        },
      ].forEach(item =>
        catalog.points.push(
          plainPoint(
            item.id,
            item.label,
            item.area,
            [item.factoryId],
            [addArea(item.area, [item.factoryId], item.factoryId)],
            { limit: item.limit }
          )
        )
      );
      break;
    case "dispatch_control":
      catalog.points = loadDispatchControlCatalog().profiles.map(profile =>
        plainPoint(
          profile.id,
          profile.label,
          "Expedição",
          factoryIds,
          [addArea(profile.label)],
          {
            limit: profile.productTemperatureLimit,
            vehicleLimit: profile.vehicleTemperatureLimit,
          }
        )
      );
      break;
    // Native modules deliberately have no synthetic database seed.
    case "metal_detectors":
    case "monthly_checklist":
    case "fragile_items":
      break;
  }
  return catalog;
}

async function factoryScope(db: ControlCatalogReader): Promise<number[]> {
  const rows = await db.select({ id: factories.id }).from(factories);
  return rows.length ? rows.map(row => row.id) : [...LEGACY_FACTORY_IDS];
}
async function latestVersion(
  db: ControlCatalogReader,
  module: ConfigurableControlModule
) {
  return (
    await db
      .select()
      .from(controlCatalogVersions)
      .where(eq(controlCatalogVersions.module, module))
      .orderBy(desc(controlCatalogVersions.revision))
      .limit(1)
  )[0];
}

/** Native table contents always win over JSON versions; JSON supplies only BPHF criteria. */
export async function getControlCatalog(
  db: ControlCatalogReader,
  module: ConfigurableControlModule
): Promise<ControlCatalog> {
  const latest = await latestVersion(db, module);
  if (
    !["bphf", "metal_detectors", "monthly_checklist", "fragile_items"].includes(
      module
    )
  ) {
    return latest
      ? clone({ ...latest.catalog, module, revision: latest.revision })
      : defaultControlCatalog(module);
  }
  const allFactories = await factoryScope(db);
  const catalog: ControlCatalog = {
    module,
    revision: latest?.revision ?? 0,
    areas: [],
    points: [],
  };
  if (module === "bphf" || module === "metal_detectors") {
    const rows = await db
      .select()
      .from(areas)
      .where(eq(areas.group, module === "bphf" ? "bphf" : "metal"))
      .orderBy(areas.id);
    catalog.areas = rows
      .filter(row => row.group === (module === "bphf" ? "bphf" : "metal"))
      .map(row =>
        plainArea(
          String(row.id),
          row.name,
          scope(row.factoryId, allFactories),
          row.active === "true"
        )
      );
    if (module === "metal_detectors") {
      catalog.points = catalog.areas.map(area =>
        plainPoint(
          area.id,
          area.name,
          "Detetores de metais",
          area.factoryIds,
          [area.id],
          { active: area.active }
        )
      );
    } else {
      const definitions =
        latest?.catalog.points ??
        defaultControlCatalog(module, allFactories).points;
      const previousAreaIds = new Set(
        latest?.catalog.areas.map(area => area.id) ?? []
      );
      catalog.points = clone(definitions).map(point => ({
        ...point,
        areaIds: latest
          ? [
              ...point.areaIds.filter(id =>
                catalog.areas.some(area => area.id === id)
              ),
              ...catalog.areas
                .filter(
                  area =>
                    !previousAreaIds.has(area.id) &&
                    area.factoryIds.some(id => point.factoryIds.includes(id))
                )
                .map(area => area.id),
            ]
          : catalog.areas
              .filter(area =>
                area.factoryIds.some(id => point.factoryIds.includes(id))
              )
              .map(area => area.id),
      }));
    }
  } else if (module === "monthly_checklist") {
    const [areaRows, items, factoryLinks, areaLinks] = await Promise.all([
      db.select().from(checklistAreas).orderBy(checklistAreas.id),
      db
        .select()
        .from(checklistItems)
        .orderBy(checklistItems.sortOrder, checklistItems.id),
      db.select().from(checklistItemFactories),
      db.select().from(checklistItemAreas),
    ]);
    catalog.areas = areaRows.map(row =>
      plainArea(String(row.id), row.name, allFactories, row.active === "true")
    );
    catalog.points = items.map(item => {
      const assignedFactories = factoryLinks
        .filter(link => link.checklistItemId === item.id)
        .map(link => link.factoryId);
      const ids = assignedFactories.length
        ? assignedFactories
        : scope(item.factoryId, allFactories);
      let assignedAreas = areaLinks
        .filter(link => link.checklistItemId === item.id)
        .map(link => String(link.checklistAreaId))
        .filter(id => catalog.areas.some(area => area.id === id));
      if (!assignedAreas.length) {
        let legacyArea = catalog.areas.find(area => area.name === item.area);
        if (!legacyArea) {
          legacyArea = plainArea(
            namedAreaId("legacy-monthly", null, item.area),
            item.area,
            allFactories,
            item.active === "true"
          );
          catalog.areas.push(legacyArea);
        }
        assignedAreas = [legacyArea.id];
      }
      return plainPoint(
        String(item.id),
        item.label,
        item.area,
        ids,
        assignedAreas,
        { active: item.active === "true" }
      );
    });
  } else {
    const [areaRows, items] = await Promise.all([
      db.select().from(fragileAreas).orderBy(fragileAreas.id),
      db
        .select()
        .from(fragileItems)
        .orderBy(fragileItems.sortOrder, fragileItems.id),
    ]);
    catalog.areas = areaRows.map(row =>
      plainArea(
        String(row.id),
        row.name,
        [row.factoryId],
        row.active === "true"
      )
    );
    catalog.points = items.map(item => {
      const ids = scope(item.factoryId, allFactories);
      const assignedAreas = ids.map(factoryId => {
        let area = catalog.areas.find(
          candidate =>
            candidate.name === item.location &&
            candidate.factoryIds.includes(factoryId)
        );
        if (!area) {
          area = plainArea(
            namedAreaId("legacy-fragile", factoryId, item.location),
            item.location,
            [factoryId],
            item.status === "active"
          );
          catalog.areas.push(area);
        }
        return area.id;
      });
      return plainPoint(
        String(item.id),
        item.name,
        item.location,
        ids,
        assignedAreas,
        {
          active: item.status === "active",
          periodicity: item.periodicity,
          routineAnchorDate: item.routineAnchorDate ?? null,
          routineEffectiveFrom: item.routineEffectiveFrom ?? null,
          anticipationBusinessDays: item.anticipationBusinessDays ?? 0,
          responsibleProfileId: item.responsibleProfileId ?? null,
          substituteProfileId: item.substituteProfileId ?? null,
          riskLevel: Number(item.riskLevel) as 1 | 2 | 3,
          itemType: item.itemType,
        }
      );
    });
  }
  return catalog;
}

export async function loadControlCatalogs(
  db: ControlCatalogReader,
  modules: readonly ConfigurableControlModule[] = CONFIGURABLE_CONTROL_MODULES
): Promise<Record<ConfigurableControlModule, ControlCatalog>> {
  const entries = await Promise.all(
    Array.from(new Set(modules)).map(
      async module => [module, await getControlCatalog(db, module)] as const
    )
  );
  return Object.fromEntries(entries) as Record<
    ConfigurableControlModule,
    ControlCatalog
  >;
}

/** Copy on publication: later edits to a returned catalog cannot mutate a task's snapshot. */
export function snapshotForTask(catalog: ControlCatalog): ControlCatalog {
  return clone(catalog);
}

const factoryIdsSchema = z
  .array(z.number().int().positive().max(2_147_483_647))
  .min(1)
  .max(100);
const idSchema = z.string().trim().min(1).max(240);
const routineDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => {
    const date = new Date(`${value}T12:00:00.000Z`);
    return (
      !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
    );
  }, "Indique uma data de calendário válida.");
export const controlCatalogSchema = z
  .object({
    module: z.enum(CONFIGURABLE_CONTROL_MODULES),
    revision: z.number().int().min(0).max(2_147_483_646),
    areas: z
      .array(
        z
          .object({
            id: idSchema,
            name: z.string().trim().min(1).max(120),
            factoryIds: factoryIdsSchema,
            active: z.boolean(),
          })
          .strict()
      )
      .max(2_000),
    points: z
      .array(
        z
          .object({
            id: idSchema,
            label: z.string().trim().min(1).max(4_000),
            section: z.string().trim().max(500),
            areaIds: z.array(idSchema).max(2_000),
            factoryIds: factoryIdsSchema,
            active: z.boolean(),
            weight: z.number().finite().min(0).max(100).optional(),
            limit: z.number().finite().min(-100).max(200).optional(),
            vehicleLimit: z.number().finite().min(-100).max(200).optional(),
            method: z.enum(["rapid", "elisa"]).optional(),
            periodicity: z.enum(["D", "S", "Q", "M"]).optional(),
            routineAnchorDate: routineDateSchema.nullable().optional(),
            routineEffectiveFrom: routineDateSchema.nullable().optional(),
            anticipationBusinessDays: z
              .number()
              .int()
              .min(0)
              .max(10)
              .optional(),
            responsibleProfileId: z
              .number()
              .int()
              .positive()
              .nullable()
              .optional(),
            substituteProfileId: z
              .number()
              .int()
              .positive()
              .nullable()
              .optional(),
            riskLevel: z
              .union([z.literal(1), z.literal(2), z.literal(3)])
              .optional(),
            itemType: z.string().trim().max(120).optional(),
            implementedControls: z.string().max(12_000).optional(),
          })
          .strict()
      )
      .max(10_000),
  })
  .strict();

const invalid = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message });
};
const conflict = (): never => {
  throw new TRPCError({
    code: "CONFLICT",
    message:
      "O catálogo foi alterado por outra pessoa. Atualize a página e reveja as alterações antes de guardar.",
  });
};
const unique = (values: Array<string | number>, message: string) => {
  if (new Set(values).size !== values.length) invalid(message);
};
const normalizedName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-PT");
const sameSet = (a: number[], b: number[]) =>
  a.length === b.length && a.every(value => b.includes(value));

/** Pure input/business validation, shared by the router and service tests. */
export function validateControlCatalog(
  input: ControlCatalog,
  allowedFactoryIds = LEGACY_FACTORY_IDS
): ControlCatalog {
  const parsed = controlCatalogSchema.safeParse(input);
  if (!parsed.success)
    invalid(
      `Configuração inválida: ${parsed.error.issues.map(issue => issue.message).join("; ")}`
    );
  const catalog: ControlCatalog = parsed.data!;
  unique(
    catalog.areas.map(area => area.id),
    "Os IDs das áreas têm de ser únicos."
  );
  unique(
    catalog.points.map(point => point.id),
    "Os IDs dos pontos têm de ser únicos."
  );
  for (const entity of [...catalog.areas, ...catalog.points]) {
    unique(entity.factoryIds, "Não repita fábricas numa atribuição.");
    if (entity.factoryIds.some(id => !allowedFactoryIds.includes(id)))
      invalid("Uma atribuição refere uma fábrica inexistente.");
  }
  for (const area of catalog.areas) {
    if (
      (catalog.module === "fragile_items" ||
        catalog.module === "metal_detectors") &&
      area.factoryIds.length !== 1 &&
      !sameSet(area.factoryIds, allowedFactoryIds)
    )
      invalid(
        "Esta área nativa deve pertencer a uma fábrica ou ser comum a todas."
      );
    if (catalog.module === "fragile_items" && area.factoryIds.length !== 1)
      invalid("Cada área de quebráveis deve pertencer a uma única fábrica.");
    if (
      catalog.module === "bphf" &&
      area.factoryIds.length !== 1 &&
      !sameSet(area.factoryIds, allowedFactoryIds)
    )
      invalid(
        "Cada área BPHF deve pertencer a uma fábrica ou ser comum a todas."
      );
    if (
      catalog.module === "monthly_checklist" &&
      !sameSet(area.factoryIds, allowedFactoryIds)
    )
      invalid(
        "As áreas mensais são partilhadas por todas as fábricas; atribua as fábricas nos pontos."
      );
  }
  for (const point of catalog.points) {
    unique(point.areaIds, "Não repita áreas no mesmo ponto.");
    if (point.active && !point.areaIds.length && catalog.module !== "bphf")
      invalid(`O ponto «${point.label}» precisa de uma área.`);
    for (const id of point.areaIds) {
      const area = catalog.areas.find(candidate => candidate.id === id);
      if (!area)
        return invalid(`O ponto «${point.label}» refere uma área inexistente.`);
      if (
        !point.factoryIds.some(factoryId => area.factoryIds.includes(factoryId))
      )
        invalid(
          `A área de «${point.label}» não pertence às fábricas do ponto.`
        );
    }
    if (
      point.active &&
      point.areaIds.length &&
      point.factoryIds.some(
        factoryId =>
          !point.areaIds.some(id =>
            catalog.areas
              .find(area => area.id === id)
              ?.factoryIds.includes(factoryId)
          )
      )
    )
      invalid(
        `As áreas de «${point.label}» não cobrem todas as fábricas atribuídas.`
      );
    const labelLimit =
      catalog.module === "monthly_checklist"
        ? 500
        : catalog.module === "fragile_items"
          ? 180
          : catalog.module === "metal_detectors"
            ? 120
            : 4_000;
    if (point.label.length > labelLimit)
      invalid(
        `A designação dos pontos deste módulo admite até ${labelLimit} caracteres.`
      );
    if (
      point.active &&
      catalog.module === "sensory" &&
      point.weight === undefined
    )
      invalid("Indique o peso de cada critério sensorial ativo.");
    if (catalog.module === "fragile_items") {
      point.periodicity ??= "M";
      point.riskLevel ??= 2;
      point.itemType ??= "Outro";
      point.anticipationBusinessDays ??= 0;
      if (
        point.responsibleProfileId &&
        point.responsibleProfileId === point.substituteProfileId
      )
        invalid(
          "O responsável e o substituto da rotina devem ser pessoas diferentes."
        );
      if (!["Vidro", "Plástico rígido", "Outro"].includes(point.itemType))
        invalid("Tipo de quebrável inválido.");
      if (
        point.factoryIds.length !== 1 &&
        !sameSet(point.factoryIds, allowedFactoryIds)
      )
        invalid("Um quebrável pertence a uma fábrica ou é comum a todas.");
      const locations = point.areaIds.map(
        id => catalog.areas.find(area => area.id === id)?.name
      );
      if (
        new Set(locations).size > 1 ||
        !locations.length ||
        point.areaIds.length !== point.factoryIds.length
      )
        invalid(
          "Um quebrável deve ter uma localização por fábrica, com a mesma designação."
        );
    }
    if (catalog.module === "internal_analysis") {
      point.method ??= "rapid";
      if (point.areaIds.length !== 1)
        invalid("Cada teste analítico deve ter exatamente uma categoria.");
      point.section = catalog.areas.find(
        area => area.id === point.areaIds[0]
      )!.name;
    }
    if (catalog.module === "food_defense" && point.areaIds.length === 1)
      point.section = catalog.areas.find(
        area => area.id === point.areaIds[0]
      )!.name;
    if (
      (catalog.module === "monthly_checklist" ||
        catalog.module === "fragile_items") &&
      !point.areaIds.length
    )
      invalid(
        "Um ponto nativo deve conservar pelo menos uma localização, mesmo inativo."
      );
    if (
      point.active &&
      catalog.module === "temperature_controls" &&
      point.limit === undefined
    )
      invalid("Indique o limite de temperatura de cada equipamento ativo.");
    if (
      point.active &&
      catalog.module === "dispatch_control" &&
      (point.limit === undefined || point.vehicleLimit === undefined)
    )
      invalid("Indique os limites de temperatura do produto e do veículo.");
    if (catalog.module === "metal_detectors") {
      const area = catalog.areas.find(
        candidate => candidate.id === point.areaIds[0]
      );
      if (
        point.areaIds.length !== 1 ||
        !area ||
        !sameSet(point.factoryIds, area.factoryIds) ||
        point.label !== area.name ||
        point.active !== area.active
      )
        invalid(
          "Cada linha de metais deve corresponder a uma área com a mesma designação, estado e fábricas."
        );
    }
  }
  if (
    catalog.module === "metal_detectors" &&
    (catalog.points.length !== catalog.areas.length ||
      new Set(catalog.points.map(point => point.areaIds[0])).size !==
        catalog.areas.length)
  )
    invalid("Cada área de metais deve ter exatamente um ponto/linha.");
  for (const factoryId of allowedFactoryIds) {
    const applicable = catalog.points.filter(point =>
      point.factoryIds.includes(factoryId)
    );
    if (
      catalog.module === "sensory" &&
      applicable.some(point => point.active)
    ) {
      const sum = applicable
        .filter(point => point.active)
        .reduce((total, point) => total + (point.weight ?? 0), 0);
      if (Math.abs(sum - 100) > 0.000001)
        invalid(
          `Os pesos sensoriais ativos da fábrica ${factoryId} devem totalizar 100% (atual: ${sum}%).`
        );
    }
    for (const entities of [
      catalog.areas
        .filter(area => area.active && area.factoryIds.includes(factoryId))
        .map(area => area.name),
      applicable.filter(point => point.active).map(point => point.label),
    ]) {
      unique(
        entities.map(normalizedName),
        `Existem designações ativas duplicadas na fábrica ${factoryId}.`
      );
    }
  }
  return catalog;
}

/** Omission means soft deactivation, not loss of a stable historical identifier. */
function preserveRemoved(
  current: ControlCatalog,
  proposed: ControlCatalog
): ControlCatalog {
  const catalog = clone(proposed);
  if (
    ["bphf", "metal_detectors", "monthly_checklist", "fragile_items"].includes(
      catalog.module
    )
  ) {
    for (const area of catalog.areas)
      if (
        !current.areas.some(old => old.id === area.id) &&
        !area.id.startsWith("new-")
      )
        invalid(
          "Um ID de área nativa desconhecido não pode ser editado. Atualize o catálogo; novas áreas devem ter um ID temporário new-."
        );
    if (catalog.module !== "bphf")
      for (const point of catalog.points)
        if (
          !current.points.some(old => old.id === point.id) &&
          !point.id.startsWith("new-")
        )
          invalid(
            "Um ID de ponto nativo desconhecido não pode ser editado. Atualize o catálogo; novos pontos devem ter um ID temporário new-."
          );
  }
  for (const old of current.areas)
    if (!catalog.areas.some(area => area.id === old.id))
      catalog.areas.push({ ...clone(old), active: false });
  for (const old of current.points)
    if (!catalog.points.some(point => point.id === old.id))
      catalog.points.push({ ...clone(old), active: false });
  return catalog;
}

async function freezeUnversionedTasks(
  db: ControlCatalogReader,
  current: ControlCatalog
): Promise<void> {
  // Only this column changes: coverage, status, revision, attribution and entries remain untouched.
  await db
    .update(controlTasks)
    .set({ catalogSnapshot: snapshotForTask(current) })
    .where(
      and(
        eq(controlTasks.module, current.module),
        isNull(controlTasks.catalogSnapshot)
      )
    );
}

async function applyNativeCatalog(
  db: ControlCatalogReader,
  current: ControlCatalog,
  proposed: ControlCatalog,
  actor: ControlCatalogActor
): Promise<ControlCatalog> {
  const catalog = clone(proposed);
  const module = catalog.module;
  if (
    !["bphf", "metal_detectors", "monthly_checklist", "fragile_items"].includes(
      module
    )
  )
    return catalog;
  const areaRemap = new Map<string, string>();
  const audit = {
    updatedBy: actor.openId,
    updatedByProfileId: actor.profileId,
    updatedByName: actor.name,
  };
  for (const area of catalog.areas) {
    const originalId = area.id;
    const numericId = /^\d+$/.test(area.id) ? Number(area.id) : null;
    const existing = current.areas.find(candidate => candidate.id === area.id);
    if (numericId !== null && !existing)
      invalid("Uma área nativa já não existe. Atualize o catálogo.");
    const active = area.active ? ("true" as const) : ("false" as const);
    let id = numericId;
    if (module === "bphf" || module === "metal_detectors") {
      const values = {
        name: area.name,
        group: module === "bphf" ? ("bphf" as const) : ("metal" as const),
        factoryId: area.factoryIds.length === 1 ? area.factoryIds[0] : null,
        active,
      };
      if (id !== null)
        await db
          .update(areas)
          .set(values)
          .where(and(eq(areas.id, id), eq(areas.group, values.group)));
      else
        id = (
          await db
            .insert(areas)
            .values({ ...values, createdBy: actor.openId })
            .$returningId()
        )[0]!.id;
    } else if (module === "monthly_checklist") {
      if (id !== null)
        await db
          .update(checklistAreas)
          .set({ name: area.name, active })
          .where(eq(checklistAreas.id, id));
      else {
        // Unique name applies to inactive rows too; reusing one does not erase history.
        const reusable = (
          await db
            .select()
            .from(checklistAreas)
            .where(eq(checklistAreas.name, area.name))
            .limit(1)
        )[0];
        if (reusable) {
          id = reusable.id;
          await db
            .update(checklistAreas)
            .set({ active })
            .where(eq(checklistAreas.id, id));
        } else
          id = (
            await db
              .insert(checklistAreas)
              .values({ name: area.name, active, createdBy: actor.openId })
              .$returningId()
          )[0]!.id;
      }
    } else {
      const values = {
        name: area.name,
        factoryId: area.factoryIds[0]!,
        active,
        ...audit,
      };
      if (id !== null)
        await db
          .update(fragileAreas)
          .set(values)
          .where(eq(fragileAreas.id, id));
      else {
        const reusable = (
          await db
            .select()
            .from(fragileAreas)
            .where(
              and(
                eq(fragileAreas.name, area.name),
                eq(fragileAreas.factoryId, values.factoryId)
              )
            )
            .limit(1)
        )[0];
        if (reusable) {
          id = reusable.id;
          await db
            .update(fragileAreas)
            .set(values)
            .where(eq(fragileAreas.id, id));
        } else
          id = (
            await db
              .insert(fragileAreas)
              .values({
                ...values,
                createdBy: actor.openId,
                createdByProfileId: actor.profileId,
                createdByName: actor.name,
              })
              .$returningId()
          )[0]!.id;
      }
    }
    area.id = String(id);
    areaRemap.set(originalId, area.id);
  }
  for (const point of catalog.points)
    point.areaIds = point.areaIds.map(id => areaRemap.get(id) ?? id);
  if (module === "metal_detectors") {
    catalog.points = catalog.areas.map(area =>
      plainPoint(
        area.id,
        area.name,
        "Detetores de metais",
        area.factoryIds,
        [area.id],
        { active: area.active }
      )
    );
    return catalog;
  }
  if (module === "bphf") return catalog;
  for (let index = 0; index < catalog.points.length; index++) {
    const point = catalog.points[index]!;
    const numericId = /^\d+$/.test(point.id) ? Number(point.id) : null;
    if (
      numericId !== null &&
      !current.points.some(candidate => candidate.id === point.id)
    )
      invalid("Um ponto nativo já não existe. Atualize o catálogo.");
    let id = numericId;
    const location = catalog.areas.find(
      area => area.id === point.areaIds[0]
    )!.name;
    if (module === "monthly_checklist") {
      const values = {
        label: point.label,
        area: location,
        factoryId: point.factoryIds[0],
        active: point.active ? ("true" as const) : ("false" as const),
        sortOrder: index + 1,
      };
      if (id !== null)
        await db
          .update(checklistItems)
          .set(values)
          .where(eq(checklistItems.id, id));
      else
        id = (
          await db
            .insert(checklistItems)
            .values({ ...values, createdBy: actor.openId })
            .$returningId()
        )[0]!.id;
      // These join rows have no soft-delete column and contain no control history.
      // Replacing assignments never deletes checklist items, areas, tasks or entries.
      await db
        .delete(checklistItemFactories)
        .where(eq(checklistItemFactories.checklistItemId, id));
      await db
        .delete(checklistItemAreas)
        .where(eq(checklistItemAreas.checklistItemId, id));
      if (point.factoryIds.length)
        await db.insert(checklistItemFactories).values(
          point.factoryIds.map(factoryId => ({
            checklistItemId: id!,
            factoryId,
          }))
        );
      if (point.areaIds.length)
        await db.insert(checklistItemAreas).values(
          point.areaIds.map(areaId => ({
            checklistItemId: id!,
            checklistAreaId: Number(areaId),
          }))
        );
    } else {
      const values = {
        name: point.label,
        location,
        factoryId: point.factoryIds.length === 1 ? point.factoryIds[0] : null,
        periodicity: point.periodicity ?? ("M" as const),
        routineAnchorDate: point.routineAnchorDate ?? null,
        routineEffectiveFrom: point.routineEffectiveFrom ?? null,
        anticipationBusinessDays: point.anticipationBusinessDays ?? 0,
        responsibleProfileId: point.responsibleProfileId ?? null,
        substituteProfileId: point.substituteProfileId ?? null,
        riskLevel: String(point.riskLevel ?? 2) as "1" | "2" | "3",
        itemType: (point.itemType ?? "Outro") as
          | "Vidro"
          | "Plástico rígido"
          | "Outro",
        status: point.active ? ("active" as const) : ("inactive" as const),
        sortOrder: index + 1,
        ...audit,
      };
      // Deliberately omit sourceSheet and all referenceImage* fields to preserve reference media.
      if (id !== null)
        await db
          .update(fragileItems)
          .set(values)
          .where(eq(fragileItems.id, id));
      else
        id = (
          await db
            .insert(fragileItems)
            .values({
              ...values,
              createdBy: actor.openId,
              createdByProfileId: actor.profileId,
              createdByName: actor.name,
            })
            .$returningId()
        )[0]!.id;
    }
    point.id = String(id);
    point.section = location;
  }
  return catalog;
}

function concurrentWriteError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errno?: unknown; cause?: unknown };
  return (
    ["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(
      String(record.code)
    ) ||
    [1062, 1213, 1205].includes(Number(record.errno)) ||
    (record.cause !== error && concurrentWriteError(record.cause))
  );
}

export async function saveControlCatalog(
  db: ControlCatalogDatabase,
  input: { catalog: ControlCatalog; expectedRevision: number; reason: string },
  actor: ControlCatalogActor
): Promise<ControlCatalog> {
  if (!input.reason.trim() || input.reason.trim().length > 500)
    invalid("Indique um motivo entre 1 e 500 caracteres.");
  if (
    !Number.isInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.catalog.revision !== input.expectedRevision
  )
    invalid("A revisão enviada não corresponde à revisão esperada.");
  try {
    return await db.transaction(async tx => {
      const current = await getControlCatalog(tx, input.catalog.module);
      if (current.revision !== input.expectedRevision) conflict();
      const factoryIds = await factoryScope(tx);
      const proposed = validateControlCatalog(
        preserveRemoved(current, input.catalog),
        factoryIds
      );
      if (proposed.module === "fragile_items") {
        const assignedIds = new Set(
          proposed.points
            .filter(point => point.active)
            .flatMap(point =>
              [point.responsibleProfileId, point.substituteProfileId].filter(
                (id): id is number => Boolean(id)
              )
            )
        );
        if (assignedIds.size) {
          const profiles = await tx.select().from(qualityPinProfiles);
          for (const id of Array.from(assignedIds)) {
            if (
              !profiles.some(
                profile =>
                  profile.id === id &&
                  profile.active === "true" &&
                  profile.role !== "viewer"
              )
            )
              invalid(
                "Selecione responsáveis e substitutos ativos com autorização de preenchimento."
              );
          }
        }
      }
      await freezeUnversionedTasks(tx, current);
      const next = await applyNativeCatalog(tx, current, proposed, actor);
      // IDs can change only through native auto-increment materialisation; validate
      // again so unique-name reuse cannot produce duplicate aliases in a version.
      validateControlCatalog(next, factoryIds);
      next.revision = current.revision + 1;
      // Append-only version insert. The unique (module, revision) key is the cross-process
      // optimistic concurrency guard; a loser rolls back snapshots AND native writes.
      await tx.insert(controlCatalogVersions).values({
        module: next.module,
        revision: next.revision,
        catalog: snapshotForTask(next),
        reason: input.reason.trim(),
        changedByProfileId: actor.profileId,
        changedByName: actor.name,
        changedBy: actor.openId,
      });
      return snapshotForTask(next);
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (concurrentWriteError(error)) conflict();
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "Não foi possível guardar o catálogo. Nenhuma alteração desta operação foi aplicada.",
      cause: error,
    });
  }
}
