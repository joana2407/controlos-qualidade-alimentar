export const CONFIGURABLE_CONTROL_MODULES = ["bphf", "metal_detectors", "sensory", "shelf_life", "monthly_checklist", "weekly_checklist", "suggestion_boxes", "fragile_items", "dispatch_control", "internal_analysis", "temperature_controls", "food_defense"] as const;
export type ConfigurableControlModule = typeof CONFIGURABLE_CONTROL_MODULES[number];
export type CatalogArea = { id: string; name: string; factoryIds: number[]; active: boolean };
export type CatalogPoint = {
  id: string;
  label: string;
  section: string;
  areaIds: string[];
  factoryIds: number[];
  active: boolean;
  weight?: number;
  limit?: number;
  vehicleLimit?: number;
  method?: "rapid" | "elisa";
  periodicity?: "D" | "S" | "Q" | "M";
  routineAnchorDate?: string | null;
  routineEffectiveFrom?: string | null;
  anticipationBusinessDays?: number;
  responsibleProfileId?: number | null;
  substituteProfileId?: number | null;
  riskLevel?: 1 | 2 | 3;
  itemType?: string;
  implementedControls?: string;
};
export type ControlCatalog = {
  module: ConfigurableControlModule;
  revision: number;
  areas: CatalogArea[];
  points: CatalogPoint[];
};
export function catalogAreasForFactory(catalog: ControlCatalog, factoryId: number, includeInactive = false) {
  return catalog.areas.filter(area => (includeInactive || area.active) && (!factoryId || area.factoryIds.includes(factoryId)));
}
export function catalogPointsForFactory(catalog: ControlCatalog, factoryId: number, includeInactive = false) {
  const areas = catalogAreasForFactory(catalog, factoryId, includeInactive);
  return catalog.points.filter(point => (includeInactive || point.active) && (!factoryId || point.factoryIds.includes(factoryId))).map(point => ({
    ...point,
    areas: areas.filter(area => point.areaIds.includes(area.id)).map(area => area.name),
    factoryId,
    sourceRow: 0,
  }));
}
export function catalogueForTask(task: { catalogSnapshot?: unknown } | null | undefined, fallback: ControlCatalog): ControlCatalog {
  const snapshot = task?.catalogSnapshot as ControlCatalog | null | undefined;
  return snapshot?.module === fallback.module && Array.isArray(snapshot.points) && Array.isArray(snapshot.areas) ? snapshot : fallback;
}
export const CONTROL_CONFIGURATION_GUIDES: Record<ConfigurableControlModule, { areaLabel: string; pointLabel: string; description: string; suggestions: string[] }> = {
  bphf: { areaLabel: "Áreas de inspeção", pointLabel: "Verificações de BPHF", description: "Defina as áreas e as verificações aplicáveis a cada fábrica.", suggestions: ["Adicionar uma área de produção ou embalagem nova.", "Adicionar uma verificação de higiene ou boas práticas.", "Desativar uma área ou verificação que deixou de ser aplicável."] },
  metal_detectors: { areaLabel: "Áreas / linhas", pointLabel: "Linhas com detetor", description: "Cada linha é um ponto de verificação; produto e lote continuam a ser registados na operação.", suggestions: ["Adicionar uma linha com novo detetor.", "Atribuir a linha à fábrica correta.", "Desativar uma linha retirada de serviço sem apagar verificações."] },
  sensory: { areaLabel: "Áreas de avaliação", pointLabel: "Critérios sensoriais", description: "Configure critérios e pesos. Os pesos dos critérios ativos de cada fábrica têm de totalizar 100%.", suggestions: ["Adicionar um atributo sensorial e ajustar os pesos.", "Editar a designação de um critério.", "Preservar produto, lote, validade e a rastreabilidade das avaliações."] },
  shelf_life: { areaLabel: "Áreas / locais", pointLabel: "Pontos de acompanhamento", description: "Configure locais e verificações de shelf-life. Em NC mantêm-se os campos obrigatórios de rastreabilidade.", suggestions: ["Adicionar um local de armazenamento ou acompanhamento.", "Criar uma verificação específica para uma nova família de produtos.", "Desativar verificações que deixaram de fazer sentido."] },
  monthly_checklist: { areaLabel: "Áreas / zonas", pointLabel: "Pontos mensais", description: "Atribua cada ponto a uma ou várias áreas e fábricas.", suggestions: ["Adicionar uma área ou requisito novo.", "Aplicar o mesmo ponto a várias fábricas.", "Desativar pontos obsoletos sem apagar o histórico mensal."] },
  weekly_checklist: { areaLabel: "Áreas / zonas", pointLabel: "Pontos semanais", description: "Mantenha a checklist por fábrica, secção e área. Só as combinações atribuídas são aplicáveis.", suggestions: ["Adicionar uma área que não estava no modelo inicial.", "Criar um ponto e escolher as áreas onde se aplica.", "Desativar uma combinação deixando de atribuir essa área ao ponto."] },
  suggestion_boxes: { areaLabel: "Locais", pointLabel: "Caixas de sugestões", description: "Cada caixa/local é um ponto de recolha e triagem.", suggestions: ["Adicionar uma caixa instalada num novo local.", "Atribuir a caixa à fábrica correta.", "Desativar uma caixa removida sem apagar recolhas anteriores."] },
  fragile_items: { areaLabel: "Áreas de quebráveis", pointLabel: "Elementos quebráveis", description: "Configure localização, periodicidade e risco. Fotografias de referência continuam disponíveis no controlo.", suggestions: ["Adicionar um vidro, plástico rígido ou outro elemento novo.", "Alterar a periodicidade conforme a avaliação de risco.", "Desativar um elemento retirado de serviço."] },
  dispatch_control: { areaLabel: "Áreas / perfis", pointLabel: "Perfis de expedição", description: "Configure os perfis e limites de temperatura. Quantidades, rotulagem e rastreabilidade continuam obrigatórias.", suggestions: ["Criar um perfil para um novo tipo de expedição.", "Ajustar limites de produto e veículo com base na especificação aprovada.", "Desativar um perfil que já não é utilizado."] },
  internal_analysis: { areaLabel: "Categorias", pointLabel: "Testes analíticos", description: "Configure testes por categoria e método rápido ou ELISA. O método determina os campos da análise.", suggestions: ["Adicionar um alergénio ou teste novo.", "Criar uma categoria analítica.", "Selecionar o método e desativar testes substituídos."] },
  temperature_controls: { areaLabel: "Áreas / locais", pointLabel: "Equipamentos", description: "Configure equipamentos, fábrica, localização e limite máximo de temperatura em °C.", suggestions: ["Adicionar uma câmara ou arca nova, incluindo noutra fábrica.", "Atualizar o limite segundo a especificação aprovada.", "Desativar equipamentos retirados de serviço."] },
  food_defense: { areaLabel: "Áreas / secções", pointLabel: "Critérios Food Defense", description: "Configure critérios, secções e controlos implementados. Mantém-se a avaliação de vulnerabilidade P × S.", suggestions: ["Adicionar um novo acesso, circuito ou requisito de proteção.", "Atualizar os controlos preventivos implementados.", "Atribuir cada critério apenas às fábricas onde é aplicável."] },
};
