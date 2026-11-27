import React, { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useQualityAccess } from "@/contexts/QualityAccessContext";
import { trpc } from "@/lib/trpc";
import { CalendarClock, ClipboardCheck, Search } from "lucide-react";
import { toast } from "sonner";
import { Link } from "wouter";

export type FragileRoutineRow = {
  id: string;
  itemId: number;
  factoryId: number;
  name: string;
  location: string;
  periodicity: "D" | "S" | "Q" | "M";
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  windowStartDate: string;
  status: "unplanned" | "planned" | "completed" | "overdue";
  plannedTaskId?: number;
  completedEntryId?: number;
  responsibleProfileId?: number | null;
  substituteProfileId?: number | null;
  responsibleName?: string | null;
  substituteName?: string | null;
  canInspect: boolean;
  legacyPlan?: boolean;
};

export const fragilePeriodLabels = {
  D: "Diário",
  S: "Semanal",
  Q: "Quinzenal",
  M: "Mensal",
} as const;
const statusLabels = {
  unplanned: "Por planear",
  planned: "Planeados",
  completed: "Concluídos",
  overdue: "Em atraso",
} as const;
const statusStyles = {
  unplanned: "border-slate-200 bg-slate-50 text-slate-700",
  planned: "border-sky-200 bg-sky-50 text-sky-800",
  completed: "border-emerald-200 bg-emerald-50 text-emerald-800",
  overdue: "border-red-200 bg-red-50 text-red-800",
};

/** Calendar dates are Lisbon dates, not UTC timestamps or the browser's timezone. */
export function fragileTodayKey() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Lisbon",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) =>
    parts.find(value => value.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function fragileDisplayDate(value?: string | null) {
  if (!value) return "Não indicado";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}

export function canInspectFragileRoutine(
  row: FragileRoutineRow,
  actualDate = fragileTodayKey()
) {
  return (
    row.canInspect &&
    Boolean(row.plannedTaskId) &&
    row.status !== "completed" &&
    actualDate >= row.windowStartDate
  );
}

const publishable = (row: FragileRoutineRow) =>
  (row.status === "unplanned" || row.status === "overdue") &&
  !row.plannedTaskId;
const signature = (rows: FragileRoutineRow[], revision: number | undefined) =>
  JSON.stringify([
    revision,
    rows.map(row => [
      row.id,
      row.dueDate,
      row.status,
      row.responsibleProfileId,
      row.substituteProfileId,
    ]),
  ]);

export function FragileRoutineCoverage({
  factoryId,
  referenceDate,
  onInspect,
}: {
  factoryId: string;
  referenceDate?: Date | string | null;
  onInspect: (row: FragileRoutineRow) => void;
}) {
  const access = useQualityAccess() as ReturnType<typeof useQualityAccess> & {
    canRegister?: boolean;
  };
  const { canManage } = access;
  const canOperate =
    access.canRegister ??
    (access.canOperate && access.activeProfile?.role !== "viewer");
  const utils = trpc.useUtils();
  const [horizon, setHorizon] = useState<"week" | "month">("week");
  const [status, setStatus] = useState<"all" | FragileRoutineRow["status"]>(
    "all"
  );
  const [area, setArea] = useState("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [assignees, setAssignees] = useState<number[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewSignature, setPreviewSignature] = useState("");
  const [publicationError, setPublicationError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const publicationLock = useRef(false);
  const input = useMemo(
    () => ({
      factoryId: factoryId ? Number(factoryId) : undefined,
      referenceDate: referenceDate ? new Date(referenceDate) : undefined,
      horizon,
    }),
    [factoryId, referenceDate, horizon]
  );
  const coverage = trpc.quality.fragileRoutineCoverage.useQuery(input, {
    enabled: Boolean(factoryId),
  });
  const metadata = trpc.quality.metadata.useQuery();
  const publication = trpc.quality.publishFragileRoutineBatch.useMutation();
  const rows = (coverage.data?.rows ?? []) as FragileRoutineRow[];
  const availableAreas = Array.from(
    new Set(rows.map(row => row.location))
  ).sort((a, b) => a.localeCompare(b, "pt-PT"));
  const term = search.trim().toLocaleLowerCase("pt-PT");
  const visibleRows = rows.filter(
    row =>
      (status === "all" || row.status === status) &&
      (area === "all" || row.location === area) &&
      (!term ||
        [row.name, row.location, row.responsibleName, row.substituteName].some(
          value => value?.toLocaleLowerCase("pt-PT").includes(term)
        ))
  );
  const totals = rows.reduce(
    (result, row) => {
      result[row.status]++;
      return result;
    },
    { unplanned: 0, planned: 0, completed: 0, overdue: 0 }
  );
  // Counts describe the entire horizon, including legacy delays, never the filtered shortlist.
  const counts = coverage.data?.counts ?? totals;
  const selectedRows = rows.filter(
    row => selected.includes(row.id) && publishable(row)
  );
  const selectableVisible = visibleRows.filter(publishable);
  const collaborators = (
    (metadata.data?.collaborators ?? []) as Array<{
      id: number;
      name: string;
      title: string;
      role?: string;
    }>
  ).filter(profile => profile.role !== "viewer");
  const activeProfileIds = new Set(collaborators.map(profile => profile.id));
  const validAssignees = assignees.filter(id => activeProfileIds.has(id));
  const needsFallback = selectedRows.some(
    row => !row.responsibleProfileId && !row.substituteProfileId
  );
  const currentSignature = signature(
    selectedRows,
    coverage.data?.catalogRevision
  );
  const stalePreview = previewOpen && previewSignature !== currentSignature;
  const busy = submitting || publication.isPending;

  useEffect(() => {
    setSelected([]);
    setAssignees([]);
    setArea("all");
    setStatus("all");
    setSearch("");
    setPreviewOpen(false);
    setPublicationError("");
  }, [factoryId, horizon, referenceDate]);
  useEffect(() => {
    if (!canManage) {
      setSelected([]);
      setPreviewOpen(false);
    }
  }, [canManage]);

  function toggleRow(id: string, checked: boolean) {
    if (!canManage || busy) return;
    setSelected(current =>
      checked
        ? Array.from(new Set([...current, id]))
        : current.filter(value => value !== id)
    );
  }
  function openPreview() {
    if (
      !canManage ||
      !factoryId ||
      !selectedRows.length ||
      coverage.isFetching ||
      coverage.isError
    )
      return;
    setPreviewSignature(currentSignature);
    setPublicationError("");
    setPreviewOpen(true);
  }
  function publish() {
    if (
      !canManage ||
      !factoryId ||
      publicationLock.current ||
      busy ||
      !selectedRows.length ||
      stalePreview ||
      coverage.isFetching ||
      coverage.isError
    )
      return;
    if (needsFallback && !validAssignees.length) {
      setPublicationError(
        "Selecione pelo menos um técnico de recurso para os pontos sem responsável ou substituto."
      );
      return;
    }
    publicationLock.current = true;
    setSubmitting(true);
    setPublicationError("");
    publication.mutate(
      {
        ...input,
        factoryId: Number(factoryId),
        rowIds: selectedRows.map(row => row.id),
        assigneeProfileIds: validAssignees,
      },
      {
        onSuccess: result => {
          publicationLock.current = false;
          setSubmitting(false);
          setPreviewOpen(false);
          setSelected([]);
          setAssignees([]);
          void utils.quality.invalidate();
          toast.success(
            `${result.created} ${result.created === 1 ? "plano criado" : "planos criados"}; ${result.skipped} ${result.skipped === 1 ? "ciclo já coberto" : "ciclos já cobertos"}.`
          );
        },
        onError: error => {
          publicationLock.current = false;
          setSubmitting(false);
          setPublicationError(error.message);
          toast.error(error.message);
          // A conflict may mean another manager published these cycles in the meantime.
          void utils.quality.invalidate();
        },
      }
    );
  }

  return (
    <Card className="min-w-0 border-0 panel-shadow">
      <CardHeader className="border-b border-slate-100">
        <p className="font-mono-ui text-[11px] uppercase tracking-[0.16em] text-teal-700">
          Operação diária
        </p>
        <CardTitle
          role="heading"
          aria-level={2}
          className="flex items-center gap-2"
        >
          <CalendarClock className="h-5 w-5 shrink-0 text-teal-700" />
          Cobertura de rotinas
        </CardTitle>
        <CardDescription>
          Pontos diários vencem em dias úteis; S no último dia útil da semana, Q
          no fecho do ciclo fixo de 14 dias e M no último dia útil do mês.
        </CardDescription>
        <p className="text-xs text-muted-foreground">
          Consultar não cria planos. A publicação é sempre manual, pelo
          Responsável de Qualidade. A configuração dos pontos e das rotinas
          encontra-se na Configuração central.
        </p>
        {canManage && (
          <Button asChild variant="outline" size="sm" className="w-fit">
            <Link href="/configuracao">Configurar rotinas e pontos</Link>
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-5 p-4 sm:p-5">
        {!factoryId ? (
          <p className="rounded-xl border border-dashed bg-slate-50 p-4 text-sm">
            Selecione uma fábrica ou linha no topo para consultar a cobertura.
          </p>
        ) : (
          <>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div className="space-y-2">
                <Label htmlFor="fragile-horizon">Horizonte</Label>
                <Select
                  value={horizon}
                  onValueChange={value => setHorizon(value as "week" | "month")}
                  disabled={busy}
                >
                  <SelectTrigger id="fragile-horizon">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="week">Semana</SelectItem>
                    <SelectItem value="month">Mês</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="fragile-coverage-status">
                  Estado da cobertura
                </Label>
                <Select
                  value={status}
                  onValueChange={value => setStatus(value as typeof status)}
                >
                  <SelectTrigger id="fragile-coverage-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todos os estados</SelectItem>
                    {Object.entries(statusLabels).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="fragile-coverage-area">Área</Label>
                <Select value={area} onValueChange={setArea}>
                  <SelectTrigger id="fragile-coverage-area">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todas as áreas</SelectItem>
                    {availableAreas.map(value => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="fragile-coverage-search">
                  Pesquisar cobertura
                </Label>
                <div className="relative">
                  <Search
                    className="absolute left-3 top-3 h-4 w-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    id="fragile-coverage-search"
                    value={search}
                    onChange={event => setSearch(event.target.value)}
                    placeholder="Ponto, área ou responsável…"
                    className="pl-9"
                  />
                </div>
              </div>
            </div>
            <dl
              aria-label="Contagens de todo o horizonte"
              className="grid grid-cols-2 gap-2 sm:grid-cols-4"
            >
              {Object.entries(statusLabels).map(([key, label]) => (
                <div
                  key={key}
                  className={`rounded-xl border p-3 ${statusStyles[key as keyof typeof statusStyles]}`}
                >
                  <dt className="text-xs font-medium">{label}</dt>
                  <dd className="mt-1 text-2xl font-semibold tabular-nums">
                    {counts[key as keyof typeof totals] ??
                      totals[key as keyof typeof totals]}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-muted-foreground">
              Contagens de todos os pontos/períodos do horizonte, antes dos
              filtros. Incluem planos anteriores ainda pendentes.
            </p>
            {coverage.data?.truncated && (
              <p
                role="alert"
                className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
              >
                A cobertura atingiu o limite de consulta. Existem períodos
                adicionais por consultar; esta lista não representa a cobertura
                completa.
              </p>
            )}
            {coverage.isLoading ? (
              <p role="status" className="rounded-xl bg-slate-50 p-4 text-sm">
                A calcular cobertura…
              </p>
            ) : coverage.isError ? (
              <div
                role="alert"
                className="space-y-2 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
              >
                <p>
                  Não foi possível carregar a cobertura.{" "}
                  {coverage.error?.message}
                </p>
                <Button
                  variant="outline"
                  onClick={() => void coverage.refetch()}
                >
                  Tentar novamente
                </Button>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <p role="status" className="text-sm text-muted-foreground">
                    {visibleRows.length} de {rows.length} pontos/períodos
                    visíveis{coverage.isFetching ? " · A atualizar…" : ""}
                  </p>
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={
                          !selectableVisible.length ||
                          busy ||
                          coverage.isFetching
                        }
                        onClick={() =>
                          setSelected(current =>
                            Array.from(
                              new Set([
                                ...current,
                                ...selectableVisible.map(row => row.id),
                              ])
                            )
                          )
                        }
                      >
                        Selecionar visíveis
                      </Button>
                      <Button
                        size="sm"
                        disabled={
                          !selectedRows.length || busy || coverage.isFetching
                        }
                        onClick={openPreview}
                      >
                        Pré-visualizar publicação ({selectedRows.length})
                      </Button>
                    </div>
                  )}
                </div>
                {visibleRows.length ? (
                  <ul
                    aria-label="Pontos e períodos de rotina"
                    className="space-y-3"
                  >
                    {visibleRows.map(row => {
                      const inspectable =
                        canOperate && canInspectFragileRoutine(row);
                      return (
                        <li
                          key={row.id}
                          className={`min-w-0 rounded-xl border p-3 sm:p-4 ${row.status === "overdue" ? "border-red-200" : "border-slate-200"}`}
                        >
                          <div className="flex items-start gap-3">
                            {canManage && publishable(row) && (
                              <Checkbox
                                className="mt-1"
                                aria-label={`Selecionar ${row.name}, vencimento ${fragileDisplayDate(row.dueDate)}`}
                                checked={selected.includes(row.id)}
                                disabled={busy || coverage.isFetching}
                                onCheckedChange={checked =>
                                  toggleRow(row.id, checked === true)
                                }
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <h3 className="break-words text-sm font-semibold">
                                  {row.name}
                                </h3>
                                <Badge
                                  variant="outline"
                                  className={statusStyles[row.status]}
                                >
                                  {statusLabels[row.status]}
                                </Badge>
                                <Badge variant="outline">
                                  {row.periodicity} ·{" "}
                                  {fragilePeriodLabels[row.periodicity]}
                                </Badge>
                                {row.legacyPlan && (
                                  <Badge variant="outline">
                                    Plano anterior
                                  </Badge>
                                )}
                              </div>
                              <p className="mt-1 break-words text-sm text-muted-foreground">
                                {row.location}
                              </p>
                              <p className="mt-2 text-xs">
                                Período: {fragileDisplayDate(row.periodStart)} –{" "}
                                {fragileDisplayDate(row.periodEnd)}
                              </p>
                              <p className="mt-1 text-xs font-semibold">
                                Vencimento: {fragileDisplayDate(row.dueDate)} ·
                                Janela desde{" "}
                                {fragileDisplayDate(row.windowStartDate)}
                              </p>
                              <p className="mt-2 break-words text-xs text-slate-600">
                                Responsável:{" "}
                                {row.responsibleName || "Não atribuído"} ·
                                Substituto:{" "}
                                {row.substituteName || "Não atribuído"}
                              </p>
                              {row.plannedTaskId && (
                                <p className="mt-1 text-xs text-muted-foreground">
                                  Plano #{row.plannedTaskId}
                                </p>
                              )}
                              {row.status !== "completed" && (
                                <div className="mt-3 flex flex-col items-start gap-2 sm:flex-row sm:items-center">
                                  <Button
                                    size="sm"
                                    aria-label={`Inspecionar rotina ${row.name}, vencimento ${fragileDisplayDate(row.dueDate)}`}
                                    disabled={
                                      !inspectable || coverage.isFetching
                                    }
                                    onClick={() => {
                                      if (inspectable) onInspect(row);
                                    }}
                                  >
                                    <ClipboardCheck className="mr-2 h-4 w-4" />
                                    Inspecionar rotina
                                  </Button>
                                  {!inspectable && (
                                    <p className="break-words text-xs text-muted-foreground">
                                      {!canOperate
                                        ? "O perfil não tem permissão para registar inspeções."
                                        : !row.plannedTaskId
                                          ? "Aguarda publicação manual pelo RQ. Pode registar uma inspeção adicional."
                                          : fragileTodayKey() <
                                              row.windowStartDate
                                            ? `Fora da janela: abre em ${fragileDisplayDate(row.windowStartDate)}.`
                                            : "Inspeção não autorizada para este plano/período."}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                    Não existem pontos/períodos com estes filtros.
                  </p>
                )}
              </>
            )}
          </>
        )}
      </CardContent>
      <Dialog
        open={previewOpen && canManage}
        onOpenChange={open => {
          if (!busy) setPreviewOpen(open);
        }}
      >
        <DialogContent
          className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
          showCloseButton={!busy}
        >
          <DialogHeader>
            <DialogTitle>Confirmar publicação manual</DialogTitle>
            <DialogDescription>
              Reveja os pontos e vencimentos. Esta confirmação publica o lote
              uma única vez. Os planos e os históricos já publicados não serão
              reescritos.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm">
            Fábrica:{" "}
            {metadata.data?.factories?.find(
              factory => String(factory.id) === factoryId
            )?.name ?? factoryId}{" "}
            · Horizonte: {horizon === "week" ? "Semana" : "Mês"} · Revisão do
            catálogo: {coverage.data?.catalogRevision ?? "Não indicada"}
          </p>
          <ul
            className="space-y-2"
            aria-label="Pré-visualização dos pontos a publicar"
          >
            {selectedRows.map(row => (
              <li
                key={row.id}
                className="break-words rounded-lg border p-3 text-sm"
              >
                <strong>{row.name}</strong> · {row.location}
                <p className="mt-1 text-xs">
                  Período: {fragileDisplayDate(row.periodStart)} –{" "}
                  {fragileDisplayDate(row.periodEnd)} · Vencimento:{" "}
                  {fragileDisplayDate(row.dueDate)}
                </p>
                <p className="mt-1 text-xs">
                  Responsável: {row.responsibleName || "Técnico de recurso"} ·
                  Substituto: {row.substituteName || "Não atribuído"}
                </p>
              </li>
            ))}
          </ul>
          <fieldset className="space-y-3 rounded-lg border p-3" disabled={busy}>
            <legend className="px-1 text-sm font-medium">
              Técnicos de recurso
            </legend>
            <p className="text-xs text-muted-foreground">
              Responsáveis e substitutos configurados são associados pelo
              servidor. Selecione os perfis de recurso para pontos sem
              atribuição.
            </p>
            {metadata.isLoading ? (
              <p role="status" className="text-sm">
                A carregar perfis…
              </p>
            ) : metadata.isError ? (
              <p role="alert" className="text-sm text-red-700">
                Não foi possível carregar os perfis de recurso.
              </p>
            ) : collaborators.length ? (
              collaborators.map(profile => (
                <label
                  key={profile.id}
                  className="flex items-start gap-2 text-sm"
                >
                  <Checkbox
                    aria-label={`Técnico de recurso ${profile.name}`}
                    checked={assignees.includes(profile.id)}
                    onCheckedChange={checked =>
                      setAssignees(current =>
                        checked === true
                          ? [...current, profile.id]
                          : current.filter(id => id !== profile.id)
                      )
                    }
                  />
                  <span className="break-words">
                    {profile.name}
                    {profile.title ? ` · ${profile.title}` : ""}
                  </span>
                </label>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                Não existem perfis ativos disponíveis.
              </p>
            )}
          </fieldset>
          {stalePreview && (
            <p role="alert" className="text-sm text-amber-800">
              A cobertura ou a revisão mudou. Cancele e volte a pré-visualizar
              antes de publicar.
            </p>
          )}
          {publicationError && (
            <p role="alert" className="text-sm text-red-700">
              {publicationError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setPreviewOpen(false)}
            >
              Cancelar
            </Button>
            <Button
              disabled={
                busy ||
                !selectedRows.length ||
                stalePreview ||
                coverage.isFetching ||
                coverage.isError ||
                (needsFallback && !validAssignees.length)
              }
              onClick={publish}
            >
              {busy ? "A publicar…" : "Confirmar e publicar lote"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
