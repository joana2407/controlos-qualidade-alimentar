import React, { useEffect, useMemo, useState } from "react";
import { useQualityAccess } from "@/contexts/QualityAccessContext";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Eye,
  History,
  LockKeyhole,
  Pencil,
  Plus,
  Save,
  Settings2,
} from "lucide-react";
import { toast } from "sonner";
import {
  CONFIGURABLE_CONTROL_MODULES,
  CONTROL_CONFIGURATION_GUIDES,
  type CatalogArea,
  type CatalogPoint,
  type ConfigurableControlModule,
  type ControlCatalog,
} from "@shared/control-catalog";

const MODULE_LABELS: Record<ConfigurableControlModule, string> = {
  bphf: "BPHF",
  metal_detectors: "Detetores de metais",
  sensory: "Sensorial de produto acabado",
  shelf_life: "Shelf-life",
  monthly_checklist: "Controlo Mensal",
  weekly_checklist: "Controlo Semanal",
  suggestion_boxes: "Caixas de sugestões",
  fragile_items: "Quebráveis",
  dispatch_control: "Expedição",
  internal_analysis: "Análises internas",
  temperature_controls: "Temperaturas",
  food_defense: "Food Defense",
};
const SELECT_CLASS =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 disabled:opacity-50";
const ACTION_CLASS = "bg-teal-700 text-white hover:bg-teal-800";
type Factory = { id: number; name: string };
type RoutineProfile = { id: number; name: string; role?: string };
type Editor =
  | { kind: "area"; item: CatalogArea; original: CatalogArea | null }
  | { kind: "point"; item: CatalogPoint; original: CatalogPoint | null };
type PreviewRow = { factory: Factory; area: CatalogArea; point: CatalogPoint };
const cloneCatalog = (catalog: ControlCatalog): ControlCatalog =>
  JSON.parse(JSON.stringify(catalog));
const normalizedName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-PT");
const intersects = (a: number[], b: number[]) => a.some(id => b.includes(id));

/** Only factory × area × point assignments shared by all three entities are applicable. */
export function controlConfigurationPreview(
  catalog: ControlCatalog,
  factories: Factory[],
  factoryId = 0
): PreviewRow[] {
  return factories
    .filter(factory => !factoryId || factory.id === factoryId)
    .flatMap(factory =>
      catalog.points
        .filter(point => point.active && point.factoryIds.includes(factory.id))
        .flatMap(point =>
          catalog.areas
            .filter(
              area =>
                area.active &&
                area.factoryIds.includes(factory.id) &&
                point.areaIds.includes(area.id)
            )
            .map(area => ({ factory, area, point }))
        )
    );
}

export function controlConfigurationErrors(
  catalog: ControlCatalog,
  factories: Factory[]
): string[] {
  const errors: string[] = [];
  const allFactoryIds = factories.map(factory => factory.id);
  const isShared = (ids: number[]) =>
    ids.length === allFactoryIds.length &&
    allFactoryIds.every(id => ids.includes(id));
  for (const area of catalog.areas) {
    if (!area.name.trim() || !area.factoryIds.length)
      errors.push(
        `A área «${area.name || area.id}» precisa de nome e fábrica.`
      );
    if (area.name.length > 120)
      errors.push(`O nome de «${area.name}» admite até 120 caracteres.`);
    if (catalog.module === "monthly_checklist" && !isShared(area.factoryIds))
      errors.push(
        `A área mensal «${area.name}» é partilhada por todas as fábricas; atribua as fábricas nos pontos.`
      );
    if (catalog.module === "fragile_items" && area.factoryIds.length !== 1)
      errors.push(
        `A área de quebráveis «${area.name}» deve pertencer a uma única fábrica.`
      );
    if (
      (catalog.module === "bphf" || catalog.module === "metal_detectors") &&
      area.factoryIds.length !== 1 &&
      !isShared(area.factoryIds)
    )
      errors.push(
        `A área «${area.name}» deve pertencer a uma fábrica ou ser comum a todas.`
      );
    if (
      catalog.areas.some(
        other =>
          other.id !== area.id &&
          normalizedName(other.name) === normalizedName(area.name) &&
          intersects(other.factoryIds, area.factoryIds)
      )
    ) {
      errors.push(`Nome de área repetido na mesma fábrica: ${area.name}.`);
    }
  }
  for (const point of catalog.points) {
    if (
      !point.label.trim() ||
      !point.factoryIds.length ||
      (!point.areaIds.length && catalog.module !== "bphf")
    )
      errors.push(
        `O ponto «${point.label || point.id}» precisa de designação, fábrica e área.`
      );
    if (
      catalog.points.some(
        other =>
          other.id !== point.id &&
          normalizedName(other.label) === normalizedName(point.label) &&
          intersects(other.factoryIds, point.factoryIds)
      )
    ) {
      errors.push(
        `Designação de ponto repetida na mesma fábrica: ${point.label}. Edite ou reative o ponto existente.`
      );
    }
    if (point.areaIds.some(id => !catalog.areas.some(area => area.id === id)))
      errors.push(`O ponto «${point.label}» referencia uma área inexistente.`);
    if (
      point.active &&
      point.areaIds.some(id =>
        catalog.areas.some(area => area.id === id && !area.active)
      )
    )
      errors.push(
        `O ponto ativo «${point.label}» está atribuído a uma área inativa. Edite as áreas aplicáveis ou desative o ponto.`
      );
    const labelLimit =
      catalog.module === "metal_detectors"
        ? 120
        : catalog.module === "fragile_items"
          ? 180
          : catalog.module === "monthly_checklist"
            ? 500
            : 4000;
    if (point.label.length > labelLimit)
      errors.push(
        `A designação de «${point.label}» admite até ${labelLimit} caracteres.`
      );
    if (
      (point.areaIds.length > 0 || catalog.module !== "bphf") &&
      point.factoryIds.some(
        id =>
          !catalog.areas.some(
            area =>
              point.areaIds.includes(area.id) && area.factoryIds.includes(id)
          )
      )
    )
      errors.push(
        `Selecione uma área aplicável a cada fábrica de «${point.label}».`
      );
    if (
      catalog.module === "sensory" &&
      (point.active || point.weight !== undefined) &&
      (!Number.isFinite(point.weight) ||
        point.weight! < 0 ||
        point.weight! > 100)
    )
      errors.push(`Indique um peso entre 0 e 100 para «${point.label}».`);
    if (
      (catalog.module === "temperature_controls" ||
        catalog.module === "dispatch_control") &&
      (point.active || point.limit !== undefined) &&
      (!Number.isFinite(point.limit) ||
        point.limit! < -100 ||
        point.limit! > 200)
    )
      errors.push(`Indique o limite de temperatura de «${point.label}».`);
    if (
      catalog.module === "dispatch_control" &&
      (point.active || point.vehicleLimit !== undefined) &&
      (!Number.isFinite(point.vehicleLimit) ||
        point.vehicleLimit! < -100 ||
        point.vehicleLimit! > 200)
    )
      errors.push(
        `Indique o limite de temperatura do veículo de «${point.label}».`
      );
    if (catalog.module === "internal_analysis") {
      const area = catalog.areas.find(area => area.id === point.areaIds[0]);
      if (point.areaIds.length !== 1 || point.section !== area?.name)
        errors.push(
          `«${point.label}» deve ter uma categoria; a secção é o nome dessa categoria.`
        );
      if (point.method !== "rapid" && point.method !== "elisa")
        errors.push(`Selecione o método de «${point.label}».`);
    }
    if (
      catalog.module === "fragile_items" &&
      (!point.periodicity ||
        !["D", "S", "Q", "M"].includes(point.periodicity) ||
        ![1, 2, 3].includes(point.riskLevel ?? 0) ||
        !point.itemType?.trim())
    )
      errors.push(`Indique periodicidade, risco e tipo de «${point.label}».`);
    if (catalog.module === "fragile_items") {
      for (const value of [
        point.routineAnchorDate,
        point.routineEffectiveFrom,
      ]) {
        if (!value) continue;
        const parsed = new Date(`${value}T12:00:00.000Z`);
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          Number.isNaN(parsed.getTime()) ||
          parsed.toISOString().slice(0, 10) !== value
        )
          errors.push(
            `Indique uma data de rotina válida para «${point.label}».`
          );
      }
      if (
        !Number.isInteger(point.anticipationBusinessDays ?? 0) ||
        (point.anticipationBusinessDays ?? 0) < 0 ||
        (point.anticipationBusinessDays ?? 0) > 10
      )
        errors.push(
          `A antecipação de «${point.label}» deve ser entre 0 e 10 dias úteis.`
        );
      if (
        point.responsibleProfileId &&
        point.responsibleProfileId === point.substituteProfileId
      )
        errors.push(
          `O responsável e o substituto de «${point.label}» devem ser diferentes.`
        );
      if (
        !["Vidro", "Plástico rígido", "Outro"].includes(
          point.itemType ?? "Outro"
        )
      )
        errors.push(
          `Selecione um tipo de quebrável válido para «${point.label}».`
        );
      if (point.factoryIds.length !== 1 && !isShared(point.factoryIds))
        errors.push(
          `«${point.label}» deve pertencer a uma fábrica ou ser comum a todas.`
        );
      const locations = point.areaIds.map(
        id => catalog.areas.find(area => area.id === id)?.name
      );
      if (new Set(locations).size > 1)
        errors.push(
          `O quebrável «${point.label}» só pode ter uma localização.`
        );
    }
  }
  if (catalog.module === "sensory") {
    for (const factory of factories) {
      const points = catalog.points.filter(
        point => point.active && point.factoryIds.includes(factory.id)
      );
      const total = points.reduce((sum, point) => sum + (point.weight ?? 0), 0);
      if (points.length && Math.abs(total - 100) > 0.000001)
        errors.push(
          `Os pesos ativos de ${factory.name} totalizam ${Number(total.toFixed(3))}%; devem totalizar 100%.`
        );
    }
  }
  return Array.from(new Set(errors));
}

/** Keep all data hooks in the manager-only child, not in this authorization wrapper. */
export function ControlConfigurationPanel() {
  const { canManage } = useQualityAccess();
  if (!canManage)
    return (
      <Card>
        <CardContent className="flex items-center gap-3 p-6">
          <LockKeyhole className="h-5 w-5 shrink-0 text-muted-foreground" />
          <p>Configuração de controlos reservada à Responsável de Qualidade.</p>
        </CardContent>
      </Card>
    );
  return <ManagerControlConfiguration />;
}
export default ControlConfigurationPanel;

function ManagerControlConfiguration() {
  const metadata = trpc.quality.metadata.useQuery();
  const [module, setModule] = useState<ConfigurableControlModule>(() => {
    const requested = new URLSearchParams(window.location.search).get(
      "control"
    );
    return (
      CONFIGURABLE_CONTROL_MODULES.find(value => value === requested) ?? "bphf"
    );
  });
  const [factoryId, setFactoryId] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const factories = metadata.data?.factories ?? [];
  const permitSwitch = () =>
    !busy &&
    (!dirty ||
      window.confirm(
        "Existem alterações por guardar. Descartar o rascunho e continuar?"
      ));
  return (
    <section
      aria-labelledby="control-configuration-title"
      className="space-y-5"
    >
      <header className="space-y-2">
        <p className="font-mono-ui text-xs uppercase tracking-[0.18em] text-teal-700">
          Catálogos operacionais · RQ
        </p>
        <h2
          id="control-configuration-title"
          className="flex items-center gap-2 text-2xl font-semibold"
        >
          <Settings2 className="h-6 w-6 text-teal-700" />
          Configuração de controlos
        </h2>
        <p className="text-sm text-muted-foreground">
          Gira áreas e pontos dos 12 módulos. As alterações aplicam-se apenas a
          novos planos; planos já publicados e histórico não são apagados nem
          reescritos.
        </p>
      </header>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="control-config-module">Módulo</Label>
          <select
            id="control-config-module"
            className={SELECT_CLASS}
            value={module}
            disabled={busy}
            onChange={event => {
              if (permitSwitch()) {
                setDirty(false);
                setModule(event.target.value as ConfigurableControlModule);
              }
            }}
          >
            {CONFIGURABLE_CONTROL_MODULES.map(value => (
              <option key={value} value={value}>
                {MODULE_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="control-config-factory">Fábrica</Label>
          <select
            id="control-config-factory"
            className={SELECT_CLASS}
            value={factoryId}
            disabled={busy || metadata.isLoading || Boolean(metadata.error)}
            onChange={event => {
              if (permitSwitch()) {
                setDirty(false);
                setFactoryId(Number(event.target.value));
              }
            }}
          >
            <option value="0">Todas as fábricas</option>
            {factories.map(factory => (
              <option key={factory.id} value={factory.id}>
                {factory.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <Card className="border-teal-100 bg-teal-50/50">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <h3 className="font-semibold">13. Checklist de Processos</h3>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              A gestão de produtos, fases e pontos e o respetivo histórico são
              guardados localmente neste navegador. Não são partilhados entre
              dispositivos nem sincronizados com o servidor.
            </p>
          </div>
          <Button asChild variant="outline">
            <a
              href="/checklist-processos?configure=1"
              onClick={event => {
                if (!permitSwitch()) event.preventDefault();
              }}
            >
              Gerir produtos, fases e pontos
            </a>
          </Button>
        </CardContent>
      </Card>
      {metadata.isLoading ? (
        <p role="status" className="p-6 text-muted-foreground">
          A carregar fábricas…
        </p>
      ) : metadata.error ? (
        <Card>
          <CardContent className="space-y-3 p-6">
            <p role="alert">
              Não foi possível carregar as fábricas: {metadata.error.message}
            </p>
            <Button variant="outline" onClick={() => void metadata.refetch()}>
              Tentar novamente
            </Button>
          </CardContent>
        </Card>
      ) : !factories.length ? (
        <p role="status" className="rounded-xl border p-6">
          Não existem fábricas disponíveis. A configuração requer pelo menos uma
          fábrica.
        </p>
      ) : (
        <ModuleCatalogEditor
          key={`${module}:${factoryId}`}
          module={module}
          factories={factories}
          factoryId={factoryId}
          routineProfiles={metadata.data?.collaborators ?? []}
          onDirtyChange={setDirty}
          onBusyChange={setBusy}
        />
      )}
    </section>
  );
}

function ModuleCatalogEditor({
  module,
  factories,
  factoryId,
  routineProfiles,
  onDirtyChange,
  onBusyChange,
}: {
  module: ConfigurableControlModule;
  factories: Factory[];
  factoryId: number;
  routineProfiles: RoutineProfile[];
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const input = useMemo(() => ({ module }), [module]);
  const catalogQuery = trpc.controlConfiguration.catalog.useQuery(input);
  const history = trpc.controlConfiguration.history.useQuery(input);
  const utils = trpc.useUtils();
  const [draft, setDraft] = useState<ControlCatalog | null>(null);
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"active" | "inactive" | "all">("active");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editorError, setEditorError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const catalog = draft ?? catalogQuery.data;
  const editorDirty = Boolean(
    editor && JSON.stringify(editor.item) !== JSON.stringify(editor.original)
  );
  const dirty = Boolean(draft || editorDirty || reason.trim());
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const save = trpc.controlConfiguration.save.useMutation({
    onSuccess: async result => {
      utils.controlConfiguration.catalog.setData(input, result);
      // Root invalidation includes catalog/history, metadata, native catalogs, plans,
      // weeklyChecklistProgress, dashboard and controlAuthorization consumers.
      try {
        await utils.invalidate();
      } catch {
        toast.error(
          "Configuração guardada, mas a atualização das consultas falhou. Atualize o catálogo antes de voltar a editar."
        );
      }
      setDraft(null);
      setReason("");
      setSaveError("");
      toast.success(
        "Configuração guardada. Apenas os novos planos usarão esta revisão; o histórico foi preservado."
      );
    },
    onError: error => {
      const conflict =
        error.data?.code === "CONFLICT" ||
        /revis[ãa]o|concor|conflict/i.test(error.message);
      setSaveError(
        conflict
          ? `Conflito de revisão: ${error.message} O rascunho foi mantido. Recarregue a revisão atual antes de voltar a editar; não será sobrescrita automaticamente.`
          : error.message
      );
    },
  });
  useEffect(() => {
    onBusyChange(save.isPending);
  }, [save.isPending, onBusyChange]);
  const guide = CONTROL_CONFIGURATION_GUIDES[module];
  const rows = catalog
    ? controlConfigurationPreview(catalog, factories, factoryId)
    : [];
  const errors = catalog ? controlConfigurationErrors(catalog, factories) : [];
  const matches = (name: string, active: boolean, ids: number[]) =>
    (!factoryId || ids.includes(factoryId)) &&
    (filter === "all" || active === (filter === "active")) &&
    normalizedName(name).includes(normalizedName(search));
  const visibleAreas =
    catalog?.areas.filter(area =>
      matches(area.name, area.active, area.factoryIds)
    ) ?? [];
  const visiblePoints =
    catalog?.points.filter(point =>
      matches(`${point.label} ${point.section}`, point.active, point.factoryIds)
    ) ?? [];
  const scopeAreas =
    catalog?.areas.filter(
      area => !factoryId || area.factoryIds.includes(factoryId)
    ) ?? [];
  const scopePoints =
    catalog?.points.filter(
      point => !factoryId || point.factoryIds.includes(factoryId)
    ) ?? [];
  const writeDraft = (change: (current: ControlCatalog) => ControlCatalog) => {
    if (!catalog || save.isPending) return;
    setDraft(change(cloneCatalog(catalog)));
    setSaveError("");
  };
  const reload = async () => {
    if (
      dirty &&
      !window.confirm(
        "Descartar todas as alterações por guardar e carregar a revisão atual?"
      )
    )
      return;
    setDraft(null);
    setEditor(null);
    setReason("");
    setSaveError("");
    await catalogQuery.refetch();
    await history.refetch();
  };
  const startEdit = (
    kind: "area" | "point",
    item?: CatalogArea | CatalogPoint
  ) => {
    if (!catalog || save.isPending) return;
    if (module === "metal_detectors" && kind === "point") {
      const linked = item
        ? catalog.areas.find(area =>
            (item as CatalogPoint).areaIds.includes(area.id)
          )
        : undefined;
      startEdit("area", linked);
      return;
    }
    setEditorError("");
    const ids =
      module === "monthly_checklist" && kind === "area"
        ? factories.map(factory => factory.id)
        : factoryId
          ? [factoryId]
          : [];
    if (kind === "area") {
      const original = item as CatalogArea | undefined;
      setEditor({
        kind,
        original: original ?? null,
        item: original
          ? JSON.parse(JSON.stringify(original))
          : {
              id: `new-${crypto.randomUUID()}`,
              name: "",
              factoryIds: ids,
              active: true,
            },
      });
    } else {
      const original = item as CatalogPoint | undefined;
      const parameters: Partial<CatalogPoint> =
        module === "sensory"
          ? { weight: 0 }
          : module === "temperature_controls"
            ? { limit: 0 }
            : module === "dispatch_control"
              ? { limit: 0, vehicleLimit: 0 }
              : module === "internal_analysis"
                ? { method: "rapid" }
                : module === "fragile_items"
                  ? { periodicity: "M", riskLevel: 1, itemType: "Outro" }
                  : module === "food_defense"
                    ? { implementedControls: "" }
                    : {};
      setEditor({
        kind,
        original: original ?? null,
        item: original
          ? JSON.parse(JSON.stringify(original))
          : {
              id: `new-${crypto.randomUUID()}`,
              label: "",
              section: "",
              factoryIds: ids,
              areaIds: [],
              active: true,
              ...parameters,
            },
      });
    }
  };
  const closeEditor = () => {
    if (
      editorDirty &&
      !window.confirm("Descartar as alterações deste formulário?")
    )
      return;
    setEditor(null);
    setEditorError("");
  };
  const commitEditor = (event: React.FormEvent) => {
    event.preventDefault();
    if (!editor || !catalog) return;
    const next = cloneCatalog(catalog);
    if (editor.kind === "area") {
      const item = { ...editor.item, name: editor.item.name.trim() };
      if (item.name.length > 120)
        return setEditorError("O nome da área admite até 120 caracteres.");
      if (!item.name || !item.factoryIds.length)
        return setEditorError(
          "Indique o nome da área e pelo menos uma fábrica."
        );
      if (
        next.areas.some(
          other =>
            other.id !== item.id &&
            normalizedName(other.name) === normalizedName(item.name) &&
            intersects(other.factoryIds, item.factoryIds)
        )
      )
        return setEditorError(
          "Já existe uma área com esse nome na mesma fábrica. Edite ou reative a área existente."
        );
      const index = next.areas.findIndex(area => area.id === item.id);
      if (index < 0) next.areas.push(item);
      else next.areas[index] = item;
      if (module === "metal_detectors") {
        const linked = next.points.find(point =>
          point.areaIds.includes(item.id)
        );
        const point: CatalogPoint = {
          ...linked,
          id: linked?.id ?? item.id,
          label: item.name,
          section: linked?.section ?? "Detetores de metais",
          areaIds: [item.id],
          factoryIds: item.factoryIds,
          active: item.active,
        };
        if (linked)
          next.points = next.points.map(old =>
            old.id === linked.id ? point : old
          );
        else next.points.push(point);
      }
      if (module === "internal_analysis")
        next.points = next.points.map(point =>
          point.areaIds.includes(item.id)
            ? { ...point, section: item.name }
            : point
        );
    } else {
      const item = {
        ...editor.item,
        label: editor.item.label.trim(),
        section: editor.item.section.trim(),
      };
      if (
        !item.label ||
        !item.factoryIds.length ||
        (!item.areaIds.length && module !== "bphf")
      )
        return setEditorError(
          "Indique a designação do ponto, pelo menos uma fábrica e uma área aplicável."
        );
      if (module === "internal_analysis")
        item.section =
          next.areas.find(area => area.id === item.areaIds[0])?.name ?? "";
      const index = next.points.findIndex(point => point.id === item.id);
      if (index < 0) next.points.push(item);
      else next.points[index] = item;
      // Weight totals are validated at publication, so several weights can be edited in one draft.
      const itemErrors = controlConfigurationErrors(
        { ...next, module: module === "sensory" ? "shelf_life" : module },
        factories
      ).filter(
        error =>
          error.includes(item.label) ||
          error.includes("Designação de ponto repetida")
      );
      if (
        module === "sensory" &&
        (!Number.isFinite(item.weight) ||
          item.weight! < 0 ||
          item.weight! > 100)
      )
        itemErrors.push("Indique um peso entre 0 e 100%.");
      if (itemErrors.length) return setEditorError(itemErrors[0]);
    }
    setDraft(next);
    setEditor(null);
    setEditorError("");
    setSaveError("");
  };
  const toggleActive = (kind: "area" | "point", id: string) =>
    writeDraft(current => {
      if (module === "metal_detectors") {
        const areaId =
          kind === "area"
            ? id
            : current.points.find(point => point.id === id)?.areaIds[0];
        const active = !current.areas.find(area => area.id === areaId)?.active;
        return {
          ...current,
          areas: current.areas.map(area =>
            area.id === areaId ? { ...area, active } : area
          ),
          points: current.points.map(point =>
            point.areaIds.includes(areaId ?? "") ? { ...point, active } : point
          ),
        };
      }
      return kind === "area"
        ? {
            ...current,
            areas: current.areas.map(area =>
              area.id === id ? { ...area, active: !area.active } : area
            ),
          }
        : {
            ...current,
            points: current.points.map(point =>
              point.id === id ? { ...point, active: !point.active } : point
            ),
          };
    });
  const submitSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft || save.isPending) return;
    if (reason.trim().length < 3)
      return setSaveError("Indique um motivo com pelo menos 3 caracteres.");
    if (errors.length)
      return setSaveError("Corrija os problemas do rascunho antes de guardar.");
    save.mutate({
      catalog: draft,
      expectedRevision: draft.revision,
      reason: reason.trim(),
    });
  };

  if (catalogQuery.isLoading)
    return (
      <p role="status" className="p-6 text-muted-foreground">
        A carregar o catálogo de {MODULE_LABELS[module]}…
      </p>
    );
  if (catalogQuery.error && !draft)
    return (
      <Card>
        <CardContent className="space-y-3 p-6">
          <p role="alert">
            Não foi possível carregar o catálogo: {catalogQuery.error.message}
          </p>
          <Button variant="outline" onClick={() => void catalogQuery.refetch()}>
            Tentar carregar catálogo
          </Button>
        </CardContent>
      </Card>
    );
  if (!catalog || catalog.module !== module)
    return (
      <p role="alert" className="rounded-xl border p-6">
        Catálogo indisponível para o módulo selecionado.{" "}
        <Button variant="outline" onClick={() => void catalogQuery.refetch()}>
          Recarregar catálogo
        </Button>
      </p>
    );
  const updatePoint = (patch: Partial<CatalogPoint>) =>
    setEditor(current =>
      current?.kind === "point"
        ? { ...current, item: { ...current.item, ...patch } }
        : current
    );
  const updateFactories = (ids: number[]) =>
    setEditor(current =>
      current
        ? ({ ...current, item: { ...current.item, factoryIds: ids } } as Editor)
        : current
    );

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
      <aside className="space-y-4" aria-label="Resumo e sugestões do catálogo">
        <Card className="border-0 panel-shadow">
          <CardHeader>
            <CardTitle className="text-base">{MODULE_LABELS[module]}</CardTitle>
            <CardDescription>{guide.description}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Badge variant="outline">Revisão {catalog.revision}</Badge>
            {draft && (
              <Badge className="ml-2 bg-amber-100 text-amber-900">
                Rascunho
              </Badge>
            )}
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-muted-foreground">Áreas ativas</dt>
                <dd className="text-2xl font-semibold text-teal-700">
                  {scopeAreas.filter(area => area.active).length}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Pontos ativos</dt>
                <dd className="text-2xl font-semibold text-teal-700">
                  {scopePoints.filter(point => point.active).length}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Áreas inativas</dt>
                <dd>{scopeAreas.filter(area => !area.active).length}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Pontos inativos</dt>
                <dd>{scopePoints.filter(point => !point.active).length}</dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">
              Resumo da fábrica selecionada. A gravação inclui o catálogo
              completo de todas as fábricas deste módulo.
            </p>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => setPreviewOpen(true)}
            >
              <Eye className="h-4 w-4" />
              Pré-visualizar novo plano
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => setHistoryOpen(true)}
            >
              <History className="h-4 w-4" />
              Histórico de revisões
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              Sugestões de configuração
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-3 text-sm text-muted-foreground">
              {guide.suggestions.map(suggestion => (
                <li
                  key={suggestion}
                  className="border-l-2 border-teal-200 pl-3"
                >
                  {suggestion}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </aside>
      <div className="min-w-0 space-y-4">
        {draft &&
          catalogQuery.data &&
          catalogQuery.data.revision !== draft.revision && (
            <p
              role="alert"
              className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
            >
              Foi publicada uma revisão mais recente. O seu rascunho mantém a
              revisão {draft.revision}; recarregue o catálogo para evitar um
              conflito.
            </p>
          )}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
          <div className="space-y-1">
            <Label htmlFor="control-config-search">
              Pesquisar áreas ou pontos
            </Label>
            <Input
              id="control-config-search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="Designação ou secção"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="control-config-state">Estado</Label>
            <select
              id="control-config-state"
              className={SELECT_CLASS}
              value={filter}
              onChange={event => setFilter(event.target.value as typeof filter)}
            >
              <option value="active">Ativos</option>
              <option value="inactive">Inativos</option>
              <option value="all">Todos</option>
            </select>
          </div>
        </div>
        <Card>
          <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-3">
            <CardTitle className="text-lg">{guide.areaLabel}</CardTitle>
            <Button
              variant="outline"
              disabled={save.isPending}
              onClick={() => startEdit("area")}
            >
              <Plus className="h-4 w-4" />
              Criar área
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {visibleAreas.length ? (
              visibleAreas.map(area => (
                <article
                  key={area.id}
                  aria-label={`Área ${area.name}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/20 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <h4 className="break-words font-medium">{area.name}</h4>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {factoryNames(area.factoryIds, factories)}
                    </p>
                    <Badge variant="outline" className="mt-2">
                      {area.active ? "Ativa" : "Inativa"}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Editar área ${area.name}`}
                      disabled={save.isPending}
                      onClick={() => startEdit("area", area)}
                    >
                      <Pencil className="h-3 w-3" />
                      Editar
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${area.active ? "Desativar" : "Reativar"} área ${area.name}`}
                      disabled={save.isPending}
                      onClick={() => toggleActive("area", area.id)}
                    >
                      {area.active ? "Desativar" : "Reativar"}
                    </Button>
                  </div>
                </article>
              ))
            ) : (
              <p role="status" className="py-4 text-sm text-muted-foreground">
                {catalog.areas.length
                  ? "Nenhuma área corresponde aos filtros."
                  : "Ainda não existem áreas. Crie a primeira área e atribua-lhe uma fábrica."}
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-3">
            <CardTitle className="text-lg">{guide.pointLabel}</CardTitle>
            <Button
              variant="outline"
              disabled={save.isPending || !catalog.areas.length}
              onClick={() => startEdit("point")}
            >
              <Plus className="h-4 w-4" />
              Criar ponto
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {visiblePoints.length ? (
              visiblePoints.map(point => (
                <article
                  key={point.id}
                  aria-label={`Ponto ${point.label}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/20 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <h4 className="break-words font-medium">{point.label}</h4>
                    <p className="mt-1 break-words text-xs text-muted-foreground">
                      {point.section && `${point.section} · `}
                      {point.areaIds
                        .map(
                          id =>
                            catalog.areas.find(area => area.id === id)?.name ??
                            id
                        )
                        .join(", ")}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {factoryNames(point.factoryIds, factories)}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {pointParameters(module, point)}
                    </p>
                    <Badge variant="outline" className="mt-2">
                      {point.active ? "Ativo" : "Inativo"}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Editar ponto ${point.label}`}
                      disabled={save.isPending}
                      onClick={() => startEdit("point", point)}
                    >
                      <Pencil className="h-3 w-3" />
                      Editar
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${point.active ? "Desativar" : "Reativar"} ponto ${point.label}`}
                      disabled={save.isPending}
                      onClick={() => toggleActive("point", point.id)}
                    >
                      {point.active ? "Desativar" : "Reativar"}
                    </Button>
                  </div>
                </article>
              ))
            ) : (
              <p role="status" className="py-4 text-sm text-muted-foreground">
                {catalog.points.length
                  ? "Nenhum ponto corresponde aos filtros."
                  : "Ainda não existem pontos. Crie um ponto e selecione as áreas e fábricas onde se aplica."}
              </p>
            )}
          </CardContent>
        </Card>
        <Card className="border-teal-100">
          <CardContent className="space-y-3 p-4">
            <p className="text-sm">
              Desativar é uma operação lógica: o objeto, o ID e o histórico são
              conservados. Só os novos planos usarão as alterações guardadas.
            </p>
            {errors.length > 0 && (
              <div
                role="alert"
                className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950"
              >
                <p className="font-semibold">Verifique antes de guardar</p>
                <ul className="mt-2 list-inside list-disc space-y-1">
                  {errors.map(error => (
                    <li key={error}>{error}</li>
                  ))}
                </ul>
              </div>
            )}
            <form onSubmit={submitSave} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="control-config-reason">
                  Motivo da alteração (obrigatório)
                </Label>
                <Textarea
                  id="control-config-reason"
                  value={reason}
                  disabled={save.isPending}
                  onChange={event => setReason(event.target.value)}
                  minLength={3}
                  maxLength={500}
                  placeholder="Descreva a necessidade e a especificação aprovada"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Será registado o motivo, a Responsável de Qualidade e a data. A
                gravação verifica a revisão {catalog.revision} para impedir
                alterações concorrentes.
              </p>
              {saveError && (
                <p role="alert" className="text-sm text-destructive">
                  {saveError}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  className={ACTION_CLASS}
                  type="submit"
                  disabled={
                    !draft ||
                    reason.trim().length < 3 ||
                    Boolean(errors.length) ||
                    save.isPending ||
                    Boolean(editor)
                  }
                >
                  <Save className="h-4 w-4" />
                  {save.isPending ? "A guardar…" : "Guardar configuração"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={save.isPending}
                  onClick={() => void reload()}
                >
                  Recarregar catálogo
                </Button>
              </div>
              <p role="status" className="text-xs text-muted-foreground">
                {draft
                  ? "Existem alterações no rascunho por guardar."
                  : "Sem alterações no catálogo por guardar."}
              </p>
            </form>
          </CardContent>
        </Card>
      </div>
      <Dialog
        open={Boolean(editor)}
        onOpenChange={open => {
          if (!open) closeEditor();
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {editor?.original ? "Editar" : "Criar"}{" "}
              {editor?.kind === "area" ? "área" : "ponto"}
            </DialogTitle>
            <DialogDescription>
              Altere o rascunho e depois guarde a configuração com um motivo. O
              identificador permanece estável.
            </DialogDescription>
          </DialogHeader>
          {editor && (
            <form onSubmit={commitEditor} className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor="control-editor-id">ID (só de leitura)</Label>
                <Input
                  id="control-editor-id"
                  value={editor.item.id}
                  readOnly
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="control-editor-name">
                  {editor.kind === "area"
                    ? "Nome da área"
                    : "Designação do ponto"}
                </Label>
                <Input
                  autoFocus
                  id="control-editor-name"
                  maxLength={
                    editor.kind === "area"
                      ? 120
                      : module === "fragile_items"
                        ? 180
                        : module === "metal_detectors"
                          ? 120
                          : module === "monthly_checklist"
                            ? 500
                            : 4000
                  }
                  required
                  value={
                    editor.kind === "area"
                      ? editor.item.name
                      : editor.item.label
                  }
                  onChange={event =>
                    setEditor(current =>
                      current?.kind === "area"
                        ? {
                            ...current,
                            item: { ...current.item, name: event.target.value },
                          }
                        : current?.kind === "point"
                          ? {
                              ...current,
                              item: {
                                ...current.item,
                                label: event.target.value,
                              },
                            }
                          : current
                    )
                  }
                />
              </div>
              <AssignmentChoices
                label="Fábricas aplicáveis"
                options={[
                  ...factories.map(factory => ({
                    id: factory.id,
                    label: factory.name,
                  })),
                  ...editor.item.factoryIds
                    .filter(id => !factories.some(factory => factory.id === id))
                    .map(id => ({
                      id,
                      label: `Fábrica ${id} (não disponível)`,
                    })),
                ]}
                selected={editor.item.factoryIds}
                onChange={updateFactories}
              />
              {editor.kind === "area" && module === "monthly_checklist" && (
                <p className="text-xs text-muted-foreground">
                  As áreas mensais são comuns a todas as fábricas. Mantenha
                  todas selecionadas; a aplicabilidade por fábrica é definida
                  nos pontos.
                </p>
              )}
              {module === "metal_detectors" && (
                <p className="text-xs text-muted-foreground">
                  Cada área corresponde a uma linha com detetor. Nome, estado e
                  fábricas da linha e do ponto são atualizados em conjunto.
                </p>
              )}
              {module === "fragile_items" && (
                <p className="text-xs text-muted-foreground">
                  Cada área pertence a uma única fábrica. Um elemento é local a
                  uma fábrica ou comum a todas e só pode ter uma localização.
                  Fotografias e referências existentes são preservadas.
                </p>
              )}
              {module === "bphf" && (
                <p className="text-xs text-muted-foreground">
                  Os IDs dos critérios existentes são conservados, incluindo os
                  critérios de higiene. Uma área pode pertencer a uma fábrica ou
                  ser comum a todas.
                </p>
              )}
              {module === "dispatch_control" && (
                <p className="text-xs text-muted-foreground">
                  Os pontos são perfis de expedição, não encomendas. Quantidade,
                  rotulagem de produto e caixa, temperatura de produto e veículo
                  e rastreabilidade permanecem obrigatórios no controlo.
                </p>
              )}
              {editor.kind === "point" && (
                <>
                  {module === "internal_analysis" ? (
                    <div className="space-y-1">
                      <Label htmlFor="control-editor-category">Categoria</Label>
                      <select
                        id="control-editor-category"
                        className={SELECT_CLASS}
                        value={editor.item.areaIds[0] ?? "unassigned"}
                        onChange={event => {
                          const area = catalog.areas.find(
                            area => area.id === event.target.value
                          );
                          updatePoint({
                            areaIds: area ? [area.id] : [],
                            section: area?.name ?? "",
                          });
                        }}
                      >
                        <option value="unassigned" disabled>
                          Selecione uma categoria
                        </option>
                        {catalog.areas.map(area => (
                          <option key={area.id} value={area.id}>
                            {area.name}
                            {!area.active && " (inativa)"}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <AssignmentChoices
                      label="Áreas aplicáveis"
                      options={catalog.areas.map(area => ({
                        id: area.id,
                        label: `${area.name}${area.active ? "" : " (inativa)"} · ${factoryNames(area.factoryIds, factories)}`,
                      }))}
                      selected={editor.item.areaIds}
                      onChange={areaIds => updatePoint({ areaIds })}
                    />
                  )}
                  <div className="space-y-1">
                    <Label htmlFor="control-editor-section">
                      Secção
                      {module === "internal_analysis"
                        ? " (definida pela categoria)"
                        : " (opcional)"}
                    </Label>
                    <Input
                      id="control-editor-section"
                      value={editor.item.section}
                      readOnly={module === "internal_analysis"}
                      maxLength={500}
                      onChange={event =>
                        updatePoint({ section: event.target.value })
                      }
                    />
                  </div>
                  {module === "sensory" && (
                    <NumberSetting
                      id="control-editor-weight"
                      label="Peso do critério (%)"
                      value={editor.item.weight}
                      min={0}
                      max={100}
                      onChange={weight => updatePoint({ weight })}
                    />
                  )}
                  {(module === "temperature_controls" ||
                    module === "dispatch_control") && (
                    <NumberSetting
                      id="control-editor-limit"
                      label={
                        module === "dispatch_control"
                          ? "Limite máximo do produto (°C)"
                          : "Limite máximo de temperatura (°C)"
                      }
                      value={editor.item.limit}
                      min={-100}
                      max={200}
                      onChange={limit => updatePoint({ limit })}
                    />
                  )}
                  {module === "dispatch_control" && (
                    <NumberSetting
                      id="control-editor-vehicle"
                      label="Limite máximo do veículo (°C)"
                      value={editor.item.vehicleLimit}
                      min={-100}
                      max={200}
                      onChange={vehicleLimit => updatePoint({ vehicleLimit })}
                    />
                  )}
                  {module === "internal_analysis" && (
                    <div className="space-y-1">
                      <Label htmlFor="control-editor-method">
                        Método de análise
                      </Label>
                      <select
                        id="control-editor-method"
                        className={SELECT_CLASS}
                        value={editor.item.method ?? "rapid"}
                        onChange={event =>
                          updatePoint({
                            method: event.target
                              .value as CatalogPoint["method"],
                          })
                        }
                      >
                        <option value="rapid">Teste rápido</option>
                        <option value="elisa">ELISA</option>
                      </select>
                    </div>
                  )}
                  {module === "fragile_items" && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-periodicity">
                          Periodicidade
                        </Label>
                        <select
                          id="control-editor-periodicity"
                          className={SELECT_CLASS}
                          value={editor.item.periodicity ?? "M"}
                          onChange={event =>
                            updatePoint({
                              periodicity: event.target
                                .value as CatalogPoint["periodicity"],
                            })
                          }
                        >
                          <option value="D">Diária</option>
                          <option value="S">Semanal</option>
                          <option value="Q">Quinzenal</option>
                          <option value="M">Mensal</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-risk">
                          Nível de risco
                        </Label>
                        <select
                          id="control-editor-risk"
                          className={SELECT_CLASS}
                          value={editor.item.riskLevel ?? 1}
                          onChange={event =>
                            updatePoint({
                              riskLevel: Number(
                                event.target.value
                              ) as CatalogPoint["riskLevel"],
                            })
                          }
                        >
                          <option value="1">1 — Baixo</option>
                          <option value="2">2 — Médio</option>
                          <option value="3">3 — Alto</option>
                        </select>
                      </div>
                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor="control-editor-type">
                          Tipo de elemento
                        </Label>
                        <select
                          id="control-editor-type"
                          className={SELECT_CLASS}
                          value={editor.item.itemType ?? "Outro"}
                          onChange={event =>
                            updatePoint({ itemType: event.target.value })
                          }
                        >
                          <option value="Vidro">Vidro</option>
                          <option value="Plástico rígido">
                            Plástico rígido
                          </option>
                          <option value="Outro">Outro</option>
                        </select>
                      </div>
                      <div className="rounded-xl border border-teal-100 bg-teal-50 p-3 text-sm text-teal-950 sm:col-span-2">
                        Semanal: último dia útil da semana. Quinzenal: fecho de
                        cada ciclo fixo de duas semanas. Mensal: último dia útil
                        do mês. Verificações adicionais não dispensam nem
                        deslocam a rotina.
                      </div>
                      {editor.item.periodicity === "Q" && (
                        <div className="space-y-1">
                          <Label htmlFor="control-editor-routine-anchor">
                            Referência do fecho quinzenal
                          </Label>
                          <Input
                            id="control-editor-routine-anchor"
                            type="date"
                            value={editor.item.routineAnchorDate ?? ""}
                            onChange={event =>
                              updatePoint({
                                routineAnchorDate: event.target.value || null,
                              })
                            }
                          />
                          <p className="text-xs text-muted-foreground">
                            Escolha a semana de fecho do primeiro ciclo; os
                            seguintes mantêm intervalos fixos de duas semanas.
                          </p>
                        </div>
                      )}
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-routine-effective">
                          Início das novas rotinas
                        </Label>
                        <Input
                          id="control-editor-routine-effective"
                          type="date"
                          value={editor.item.routineEffectiveFrom ?? ""}
                          onChange={event =>
                            updatePoint({
                              routineEffectiveFrom: event.target.value || null,
                            })
                          }
                        />
                        <p className="text-xs text-muted-foreground">
                          Sem valor: desde a ativação da regra ou criação do
                          ponto, o que for posterior. Planos publicados
                          anteriores mantêm-se.
                        </p>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-routine-anticipation">
                          Antecipação autorizada (dias úteis)
                        </Label>
                        <Input
                          id="control-editor-routine-anticipation"
                          type="number"
                          min={0}
                          max={10}
                          step={1}
                          value={editor.item.anticipationBusinessDays ?? 0}
                          onChange={event =>
                            updatePoint({
                              anticipationBusinessDays: Number(
                                event.target.value
                              ),
                            })
                          }
                        />
                        <p className="text-xs text-muted-foreground">
                          0: apenas no vencimento ou posteriormente. Só a RQ
                          pode alterar esta janela.
                        </p>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-routine-responsible">
                          Responsável pela rotina
                        </Label>
                        <select
                          id="control-editor-routine-responsible"
                          className={SELECT_CLASS}
                          value={editor.item.responsibleProfileId ?? ""}
                          onChange={event =>
                            updatePoint({
                              responsibleProfileId: event.target.value
                                ? Number(event.target.value)
                                : null,
                            })
                          }
                        >
                          <option value="">A atribuir no planeamento</option>
                          {routineProfiles
                            .filter(profile => profile.role !== "viewer")
                            .map(profile => (
                              <option key={profile.id} value={profile.id}>
                                {profile.name}
                              </option>
                            ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="control-editor-routine-substitute">
                          Substituto
                        </Label>
                        <select
                          id="control-editor-routine-substitute"
                          className={SELECT_CLASS}
                          value={editor.item.substituteProfileId ?? ""}
                          onChange={event =>
                            updatePoint({
                              substituteProfileId: event.target.value
                                ? Number(event.target.value)
                                : null,
                            })
                          }
                        >
                          <option value="">Sem substituto definido</option>
                          {routineProfiles
                            .filter(
                              profile =>
                                profile.role !== "viewer" &&
                                profile.id !== editor.item.responsibleProfileId
                            )
                            .map(profile => (
                              <option key={profile.id} value={profile.id}>
                                {profile.name}
                              </option>
                            ))}
                        </select>
                      </div>
                    </div>
                  )}
                  {module === "food_defense" && (
                    <div className="space-y-1">
                      <Label htmlFor="control-editor-controls">
                        Controlos implementados
                      </Label>
                      <Textarea
                        id="control-editor-controls"
                        value={editor.item.implementedControls ?? ""}
                        maxLength={12000}
                        onChange={event =>
                          updatePoint({
                            implementedControls: event.target.value,
                          })
                        }
                      />
                      <p className="text-xs text-muted-foreground">
                        A avaliação de vulnerabilidade P × S mantém-se no
                        controlo operacional.
                      </p>
                    </div>
                  )}
                </>
              )}
              <label className="flex min-h-10 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={editor.item.active}
                  onChange={event =>
                    setEditor(current =>
                      current
                        ? ({
                            ...current,
                            item: {
                              ...current.item,
                              active: event.target.checked,
                            },
                          } as Editor)
                        : current
                    )
                  }
                  className="h-4 w-4 accent-teal-700"
                />
                {editor.kind === "area" ? "Área ativa" : "Ponto ativo"}
              </label>
              {editorError && (
                <p role="alert" className="text-sm text-destructive">
                  {editorError}
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={closeEditor}>
                  Cancelar
                </Button>
                <Button type="submit" className={ACTION_CLASS}>
                  Aplicar ao rascunho
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Pré-visualização do novo plano</DialogTitle>
            <DialogDescription>
              {MODULE_LABELS[module]} ·{" "}
              {draft
                ? "Rascunho ainda não guardado"
                : `Revisão ${catalog.revision}`}
              . Esta pré-visualização não publica um plano. Mostra apenas
              combinações ativas atribuídas à fábrica, área e ponto; os planos
              existentes mantêm o seu conteúdo.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm font-medium">
            {rows.length} combinações aplicáveis
          </p>
          {rows.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">
                  Combinações aplicáveis ao futuro plano
                </caption>
                <thead>
                  <tr className="border-b">
                    <th className="p-2">Fábrica</th>
                    <th className="p-2">Área / categoria</th>
                    <th className="p-2">Ponto e parâmetros</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(row => (
                    <tr
                      key={`${row.factory.id}:${row.area.id}:${row.point.id}`}
                      className="border-b"
                    >
                      <td className="p-2 align-top">{row.factory.name}</td>
                      <td className="p-2 align-top">{row.area.name}</td>
                      <td className="p-2">
                        {row.point.section && (
                          <span className="block text-xs text-muted-foreground">
                            {row.point.section}
                          </span>
                        )}
                        {row.point.label}
                        <span className="block text-xs text-muted-foreground">
                          {pointParameters(module, row.point)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="rounded-lg bg-muted p-4 text-sm text-muted-foreground">
              Nenhuma combinação aplicável. Verifique as atribuições de áreas e
              fábricas e o estado ativo dos pontos e áreas.
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreviewOpen(false)}>
              Fechar pré-visualização
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Histórico de revisões</DialogTitle>
            <DialogDescription>
              {MODULE_LABELS[module]} · Motivo, autor e data de cada gravação.
              Desativar não apaga o histórico.
            </DialogDescription>
          </DialogHeader>
          {history.isLoading ? (
            <p role="status">A carregar revisões…</p>
          ) : history.error ? (
            <div className="space-y-3">
              <p role="alert">
                Não foi possível carregar o histórico: {history.error.message}
              </p>
              <Button variant="outline" onClick={() => void history.refetch()}>
                Tentar carregar histórico
              </Button>
            </div>
          ) : history.data?.length ? (
            <ol className="space-y-3">
              {history.data.map((revision, index) => (
                <HistoryRevision key={index} value={revision} />
              ))}
            </ol>
          ) : (
            <p>Não existem revisões guardadas para este módulo.</p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setHistoryOpen(false)}>
              Fechar histórico
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function factoryNames(ids: number[], factories: Factory[]) {
  return ids
    .map(
      id =>
        factories.find(factory => factory.id === id)?.name ?? `Fábrica ${id}`
    )
    .join(", ");
}
function pointParameters(
  module: ConfigurableControlModule,
  point: CatalogPoint
) {
  if (module === "sensory") return `Peso: ${point.weight ?? "—"}%`;
  if (module === "temperature_controls")
    return `Limite máximo: ${point.limit ?? "—"} °C`;
  if (module === "dispatch_control")
    return `Produto: ${point.limit ?? "—"} °C · Veículo: ${point.vehicleLimit ?? "—"} °C`;
  if (module === "internal_analysis")
    return `Método: ${point.method === "elisa" ? "ELISA" : point.method === "rapid" ? "Teste rápido" : "Não definido"}`;
  if (module === "fragile_items")
    return `Tipo: ${point.itemType || "—"} · Periodicidade: ${point.periodicity ?? "—"} · Risco: ${point.riskLevel ?? "—"} · Vencimento: ${point.periodicity === "M" ? "último dia útil do mês" : point.periodicity === "Q" ? `último dia útil do ciclo quinzenal${point.routineAnchorDate ? ` (referência ${point.routineAnchorDate})` : ""}` : point.periodicity === "S" ? "último dia útil da semana" : "cada dia útil"} · Antecipação: ${point.anticipationBusinessDays ?? 0} dias úteis`;
  if (module === "food_defense")
    return `Controlos implementados: ${point.implementedControls || "Não definidos"}`;
  return "";
}
function NumberSetting({
  id,
  label,
  value,
  onChange,
  min,
  max,
}: {
  id: string;
  label: string;
  value?: number;
  onChange: (value: number | undefined) => void;
  min?: number;
  max?: number;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        step="any"
        required
        min={min}
        max={max}
        value={value ?? ""}
        onChange={event =>
          onChange(
            event.target.value === "" ? undefined : Number(event.target.value)
          )
        }
      />
    </div>
  );
}
function AssignmentChoices<T extends string | number>({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: { id: T; label: string }[];
  selected: T[];
  onChange: (ids: T[]) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{label}</legend>
      <div className="grid max-h-48 gap-1 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2">
        {options.map(option => (
          <label
            key={option.id}
            className="flex min-h-10 items-center gap-2 px-1 text-sm"
          >
            <input
              type="checkbox"
              className="h-4 w-4 shrink-0 accent-teal-700"
              checked={selected.includes(option.id)}
              onChange={event =>
                onChange(
                  event.target.checked
                    ? [...selected, option.id]
                    : selected.filter(id => id !== option.id)
                )
              }
            />
            {option.label}
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Selecione pelo menos uma opção. As atribuições existentes são
        preservadas até as alterar.
      </p>
    </fieldset>
  );
}
function HistoryRevision({ value }: { value: unknown }) {
  const row =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const actor = row.changedByName ?? row.actor ?? row.actorName;
  const actorLabel =
    typeof actor === "string"
      ? actor
      : actor && typeof actor === "object" && "name" in actor
        ? String(actor.name)
        : "Autor não indicado";
  const rawDate = row.date ?? row.createdAt;
  const date =
    rawDate instanceof Date
      ? rawDate
      : typeof rawDate === "string" || typeof rawDate === "number"
        ? new Date(rawDate)
        : null;
  const validDate = date && !Number.isNaN(date.getTime());
  return (
    <li className="rounded-lg border p-3">
      <p className="font-medium">Revisão {String(row.revision ?? "—")}</p>
      <p className="mt-1 break-words text-sm">
        {String(row.reason ?? "Motivo não indicado")}
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        {actorLabel} ·{" "}
        {validDate ? (
          <time dateTime={date.toISOString()}>
            {date.toLocaleString("pt-PT", { timeZone: "Europe/Lisbon" })}
          </time>
        ) : (
          "Data não indicada"
        )}
      </p>
    </li>
  );
}
