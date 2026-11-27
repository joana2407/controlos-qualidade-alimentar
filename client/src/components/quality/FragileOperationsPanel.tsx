import React, { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { useQualityAccess } from "@/contexts/QualityAccessContext";
import { Boxes, ImagePlus, MapPin, Plus } from "lucide-react";
import { toast } from "sonner";
import {
  canInspectFragileRoutine,
  fragileDisplayDate,
  fragilePeriodLabels,
  fragileTodayKey,
  FragileRoutineCoverage,
  type FragileRoutineRow,
} from "./FragileRoutineCoverage";

type EvidencePhoto = {
  url: string;
  key: string;
  fileName: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
};
type FragilePoint = {
  id: number;
  name: string;
  location: string;
  factoryId: number | null;
  periodicity: "D" | "S" | "Q" | "M";
  itemType: string;
  status?: string;
  referenceImageUrl?: string | null;
};
type FragileInspectionHistoryEntry = {
  id: number;
  state: string;
  result: string | null;
  notes?: string | null;
  completedAt: Date | string;
  registeredByName?: string | null;
  registeredByTitle?: string | null;
  evidencePhotos?: Array<{ url: string; fileName?: string }>;
  inspectionKind?: "routine" | "additional" | "followup" | null;
  routineDueDate?: string | null;
  plannedDate?: string | null;
  plannedTaskId?: number | null;
  actualVerificationDate?: string | null;
  periodKey?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
};
const inspectionLabels = {
  routine: "Rotina",
  additional: "Adicional",
  followup: "Seguimento",
} as const;

function fileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Não foi possível ler a imagem."));
    reader.readAsDataURL(file);
  });
}

export function FragileOperationsPanel({
  createEntry,
  factoryId,
  referenceDate,
  plannedTaskId: _plannedTaskId,
  showHeader = true,
}: {
  createEntry: any;
  factoryId: string;
  referenceDate?: Date | string | null;
  plannedTaskId?: number | null;
  showHeader?: boolean;
}) {
  const access = useQualityAccess() as ReturnType<typeof useQualityAccess> & {
    canRegister?: boolean;
  };
  const canRegister =
    access.canRegister ??
    (access.canOperate && access.activeProfile?.role !== "viewer");
  const utils = trpc.useUtils();
  const [itemId, setItemId] = useState("");
  const [inspectionKind, setInspectionKind] = useState<
    "routine" | "additional"
  >("additional");
  const [routineRow, setRoutineRow] = useState<FragileRoutineRow | null>(null);
  const [state, setState] = useState("Íntegro");
  const [notes, setNotes] = useState("");
  const [damagePhotos, setDamagePhotos] = useState<EvidencePhoto[]>([]);
  const [inspectionOpen, setInspectionOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [inspectionError, setInspectionError] = useState("");
  const [referencePreview, setReferencePreview] = useState(false);
  const [referenceImageUrls, setReferenceImageUrls] = useState<
    Record<number, string>
  >({});
  const referencePhotoInput = useRef<HTMLInputElement>(null);
  const [retroactiveReason, setRetroactiveReason] = useState<
    "technical_unavailability" | "other" | ""
  >("");
  const [retroactiveJustification, setRetroactiveJustification] = useState("");
  const saveLock = useRef(false);
  const uploadLock = useRef(false);
  const [uploading, setUploading] = useState(false);
  const itemsInput = useMemo(
    () => (factoryId ? { factoryId: Number(factoryId) } : undefined),
    [factoryId]
  );
  const items = trpc.quality.listFragileItems.useQuery(itemsInput, {
    enabled: Boolean(factoryId),
  });
  const catalog = (items.data ?? []) as FragilePoint[];
  const activeFactoryPoints = catalog.filter(
    point =>
      String(point.factoryId) === factoryId &&
      (!point.status || point.status === "active")
  );
  const catalogPoint = activeFactoryPoints.find(
    point => String(point.id) === itemId
  );
  const historicalCatalogPoint = catalog.find(
    point => String(point.id) === itemId && String(point.factoryId) === factoryId
  );
  // A pending legacy plan can retain a published point no longer present in the active catalogue.
  const selectedItem =
    inspectionKind === "routine" &&
    routineRow &&
    String(routineRow.itemId) === itemId &&
    String(routineRow.factoryId) === factoryId
      ? {
          id: routineRow.itemId,
          name: routineRow.name,
          location: routineRow.location,
          factoryId: routineRow.factoryId,
          periodicity: routineRow.periodicity,
          itemType: catalogPoint?.itemType ?? "Ponto do plano publicado",
          referenceImageUrl: historicalCatalogPoint?.referenceImageUrl ?? null,
        }
      : catalogPoint;
  const referenceImageUrl = selectedItem
    ? (referenceImageUrls[selectedItem.id] ?? selectedItem.referenceImageUrl)
    : null;
  const inspectionHistoryInput = useMemo(
    () => ({ itemId: selectedItem?.id ?? 0 }),
    [selectedItem?.id]
  );
  const inspectionHistory = trpc.quality.fragileInspectionHistory.useQuery(
    inspectionHistoryInput,
    { enabled: Boolean(selectedItem && inspectionOpen) }
  );
  const uploadDamageEvidence =
    trpc.quality.uploadFragileInspectionEvidence.useMutation();
  const uploadReferenceImage =
    trpc.quality.uploadFragileReferenceImage.useMutation();
  const uploadingPhoto =
    uploading || uploadDamageEvidence.isPending || uploadReferenceImage.isPending;
  const busy = saving || createEntry.isPending;
  const routineAllowed = Boolean(
    routineRow && canInspectFragileRoutine(routineRow)
  );
  const inspectionAllowed =
    canRegister &&
    Boolean(factoryId && selectedItem) &&
    (inspectionKind === "additional" || routineAllowed);
  const delayedRoutine =
    inspectionKind === "routine" &&
    Boolean(routineRow && routineRow.dueDate < fragileTodayKey());

  useEffect(() => {
    setInspectionOpen(false);
    setItemId("");
    setRoutineRow(null);
    setDamagePhotos([]);
    setInspectionError("");
  }, [factoryId, referenceDate]);
  useEffect(() => {
    if (!canRegister && !saving) setInspectionOpen(false);
  }, [canRegister, saving]);

  function resetInspection(
    kind: "routine" | "additional",
    row: FragileRoutineRow | null
  ) {
    if (!canRegister || busy || uploadingPhoto || uploadLock.current || !factoryId)
      return;
    if (
      row &&
      (String(row.factoryId) !== factoryId || !canInspectFragileRoutine(row))
    )
      return;
    setInspectionKind(kind);
    setRoutineRow(row);
    setItemId(row ? String(row.itemId) : "");
    setState("Íntegro");
    setNotes("");
    setDamagePhotos([]);
    setInspectionError("");
    setInspectionOpen(true);
    setRetroactiveReason("");
    setRetroactiveJustification("");
  }
  function changeAdditionalPoint(value: string) {
    if (busy || uploadingPhoto || uploadLock.current) return;
    setItemId(value);
    setState("Íntegro");
    setNotes("");
    setDamagePhotos([]);
    setInspectionError("");
  }
  async function uploadDamagePhoto(file?: File) {
    if (
      !file ||
      !selectedItem ||
      !inspectionAllowed ||
      busy ||
      uploadingPhoto ||
      uploadLock.current
    )
      return;
    if (!file.type.match(/^image\/(jpeg|png|webp)$/))
      return toast.error("Use uma imagem JPG, PNG ou WEBP.");
    if (file.size > 4_500_000)
      return toast.error("A imagem deve ter no máximo 4,5 MB.");
    uploadLock.current = true;
    setUploading(true);
    try {
      const dataUrl = await fileAsDataUrl(file);
      const result = await uploadDamageEvidence.mutateAsync({
        itemId: selectedItem.id,
        fileName: file.name,
        mimeType: file.type as EvidencePhoto["mimeType"],
        dataUrl,
      });
      setDamagePhotos(photos => [...photos, result]);
      toast.success("Fotografia de dano adicionada.");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Não foi possível carregar a fotografia.";
      setInspectionError(message);
      toast.error(message);
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  }
  async function uploadReferencePhoto(file?: File) {
    if (
      !file ||
      !inspectionOpen ||
      !access.canManage ||
      !catalogPoint ||
      busy ||
      uploadingPhoto ||
      uploadLock.current
    )
      return;
    if (!file.type.match(/^image\/(jpeg|png|webp)$/))
      return toast.error("Use uma imagem JPG, PNG ou WEBP.");
    if (file.size > 4_500_000)
      return toast.error("A imagem deve ter no máximo 4,5 MB.");
    const referenceItemId = catalogPoint.id;
    uploadLock.current = true;
    setUploading(true);
    try {
      const dataUrl = await fileAsDataUrl(file);
      const result = await uploadReferenceImage.mutateAsync({
        itemId: referenceItemId,
        fileName: file.name,
        mimeType: file.type as EvidencePhoto["mimeType"],
        dataUrl,
      });
      setReferenceImageUrls(urls => ({ ...urls, [referenceItemId]: result.url }));
      void utils.quality.listFragileItems.invalidate(itemsInput);
      toast.success("Fotografia de referência atualizada.");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Não foi possível carregar a fotografia de referência.";
      setInspectionError(message);
      toast.error(message);
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  }
  function inspectionSucceeded() {
    saveLock.current = false;
    setSaving(false);
    setInspectionOpen(false);
    setInspectionError("");
    // One router-wide invalidation also covers dashboard, coverage, authorisation, tasks and history.
    void utils.quality.invalidate();
  }
  function inspectionFailed(error: unknown) {
    saveLock.current = false;
    setSaving(false);
    const message =
      error instanceof Error
        ? error.message
        : "Não foi possível registar a inspeção. Tente novamente.";
    setInspectionError(message);
    toast.error(message);
  }
  async function submitInspection(event: FormEvent) {
    event.preventDefault();
    if (saveLock.current || busy) return;
    if (!inspectionAllowed || !selectedItem) {
      setInspectionError(
        "A inspeção não está autorizada. Verifique o ponto, o plano e a janela de realização."
      );
      return;
    }
    if (state !== "Íntegro" && !notes.trim()) {
      setInspectionError(
        "A ação de contenção é obrigatória em caso de dano ou ausência."
      );
      return;
    }
    if (uploadingPhoto || uploadLock.current) {
      setInspectionError(
        "Aguarde pelo carregamento da fotografia antes de registar a inspeção."
      );
      return;
    }
    if (
      delayedRoutine &&
      (!retroactiveReason ||
        (retroactiveReason === "other" && !retroactiveJustification.trim()))
    ) {
      setInspectionError(
        "Indique o motivo da realização em atraso e a justificação quando selecionar outro motivo."
      );
      return;
    }
    const actualVerificationDate = fragileTodayKey();
    const taskId =
      inspectionKind === "routine" ? routineRow!.plannedTaskId! : undefined;
    const dueDate = inspectionKind === "routine" ? routineRow!.dueDate : null;
    const input = {
      module: "fragile_items",
      factoryId: Number(factoryId),
      // Explicit task association is essential when recording a delay from another period.
      ...(taskId ? { plannedTaskId: taskId } : {}),
      performedAt: actualVerificationDate,
      ...(delayedRoutine
        ? {
            retroactiveReason,
            retroactiveJustification:
              retroactiveReason === "other"
                ? retroactiveJustification.trim()
                : undefined,
          }
        : {}),
      title: `Quebrável — ${selectedItem.name}`,
      area: selectedItem.location,
      result: state === "Íntegro" ? "C" : "NC",
      notes,
      payload: {
        fragileItemId: selectedItem.id,
        state,
        containmentAction: notes,
        periodicity: selectedItem.periodicity,
        referenceImageUrl,
        evidencePhotos: state === "Íntegro" ? [] : damagePhotos,
        inspectionKind,
        routineDueDate: dueDate,
        plannedTaskId: taskId ?? null,
        plannedDate: dueDate,
        actualVerificationDate,
        ...(routineRow && inspectionKind === "routine"
          ? {
              periodKey: routineRow.periodKey,
              periodStart: routineRow.periodStart,
              periodEnd: routineRow.periodEnd,
            }
          : {}),
      },
      createNonconformity: false,
      severity: state === "Danificado" ? "high" : "medium",
    };
    saveLock.current = true;
    setSaving(true);
    setInspectionError("");
    try {
      // mutateAsync also reports local validation failures from the parent's scoped adapter.
      if (createEntry.mutateAsync) {
        await createEntry.mutateAsync(input);
        inspectionSucceeded();
      } else
        createEntry.mutate(input, {
          onSuccess: inspectionSucceeded,
          onError: inspectionFailed,
        });
    } catch (error) {
      inspectionFailed(error);
    }
  }

  return (
    <div className="min-w-0 space-y-6">
      {showHeader && (
        <header className="flex rounded-2xl bg-slate-900 px-4 py-5 text-white sm:px-6">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-teal-500/15 p-3 text-teal-300">
              <Boxes className="h-6 w-6" />
            </div>
            <div>
              <p className="font-mono-ui text-xs uppercase tracking-[0.17em] text-teal-300">
                Registo operacional
              </p>
              <h1 className="mt-1 text-2xl font-semibold">Quebráveis</h1>
            </div>
          </div>
        </header>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          Inspeções pendentes e cobertura dos períodos de rotina. Inspeções
          adicionais não dispensam a rotina.
        </p>
        <Button
          variant="outline"
          className="w-full shrink-0 sm:w-auto"
          disabled={!canRegister || !factoryId || busy || uploadingPhoto}
          onClick={() => resetInspection("additional", null)}
        >
          <Plus className="mr-2 h-4 w-4" />
          Inspeção adicional
        </Button>
      </div>
      <FragileRoutineCoverage
        factoryId={factoryId}
        referenceDate={referenceDate}
        onInspect={row => resetInspection("routine", row)}
      />
      <Dialog
        open={inspectionOpen}
        onOpenChange={open => {
          if (!busy && !uploadingPhoto && !uploadLock.current) {
            setInspectionOpen(open);
            if (!open) setReferencePreview(false);
          }
        }}
      >
        <DialogContent
          className="max-h-[90dvh] min-w-0 overflow-y-auto sm:max-w-xl"
          showCloseButton={!busy && !uploadingPhoto}
        >
          <DialogHeader>
            <DialogTitle>Registar inspeção</DialogTitle>
            <DialogDescription>
              {inspectionKind === "routine"
                ? `Verificação de rotina de ${selectedItem?.name ?? "ponto do plano"}.`
                : "Selecione qualquer ponto ativo desta fábrica para uma inspeção adicional."}
            </DialogDescription>
          </DialogHeader>
          <div
            className={`rounded-xl border p-3 text-sm ${inspectionKind === "additional" ? "border-amber-200 bg-amber-50 text-amber-950" : "border-teal-200 bg-teal-50 text-teal-950"}`}
          >
            <p className="font-semibold">
              Tipo: {inspectionLabels[inspectionKind]}
            </p>
            {inspectionKind === "additional" ? (
              <p className="mt-1">
                Esta inspeção adicional não fecha, não dispensa nem desloca a
                rotina. Não será associada a um plano de rotina.
              </p>
            ) : (
              routineRow && (
                <>
                  <p className="mt-1">
                    Período: {fragileDisplayDate(routineRow.periodStart)} –{" "}
                    {fragileDisplayDate(routineRow.periodEnd)}
                  </p>
                  <p className="mt-1">
                    Vencimento: {fragileDisplayDate(routineRow.dueDate)} · Plano
                    #{routineRow.plannedTaskId}
                  </p>
                  <p className="mt-1 text-xs">
                    Janela desde{" "}
                    {fragileDisplayDate(routineRow.windowStartDate)}. O
                    vencimento original é preservado, incluindo em atraso.
                  </p>
                </>
              )
            )}
            <p className="mt-2 font-medium">
              Data real da verificação: {fragileDisplayDate(fragileTodayKey())}
            </p>
          </div>
          {inspectionKind === "additional" && (
            <div className="space-y-2">
              <Label htmlFor="fragile-additional-point">
                Ponto ativo da fábrica
              </Label>
              <Select
                value={itemId}
                onValueChange={changeAdditionalPoint}
                disabled={busy || uploadingPhoto || items.isLoading}
              >
                <SelectTrigger id="fragile-additional-point">
                  <SelectValue placeholder="Selecione o ponto a inspecionar" />
                </SelectTrigger>
                <SelectContent>
                  {activeFactoryPoints.map(point => (
                    <SelectItem key={point.id} value={String(point.id)}>
                      {point.name} · {point.location}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {items.isLoading ? (
                <p role="status" className="text-xs">
                  A carregar pontos…
                </p>
              ) : items.isError ? (
                <p role="alert" className="text-sm text-red-700">
                  Não foi possível carregar os pontos.{" "}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void items.refetch()}
                  >
                    Tentar novamente
                  </Button>
                </p>
              ) : (
                !activeFactoryPoints.length && (
                  <p className="text-sm text-muted-foreground">
                    Não existem pontos ativos nesta fábrica.
                  </p>
                )
              )}
            </div>
          )}
          {selectedItem && (
            <>
              <section
                aria-label="Histórico de verificações anteriores"
                className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3 sm:p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-semibold text-slate-950">
                      Histórico de verificações anteriores
                    </h2>
                    <p className="mt-1 text-xs text-slate-600">
                      Tipo, período/vencimento e data real, sem substituir a
                      data de registo.
                    </p>
                  </div>
                  <Badge variant="outline">
                    {inspectionHistory.data?.length ?? 0} {inspectionHistory.data?.length === 1 ? "registo" : "registos"}
                  </Badge>
                </div>
                {inspectionHistory.isLoading ? (
                  <p role="status" className="text-sm">
                    A carregar histórico…
                  </p>
                ) : inspectionHistory.isError ? (
                  <p role="alert" className="text-sm text-red-700">
                    Não foi possível carregar o histórico.{" "}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void inspectionHistory.refetch()}
                    >
                      Tentar novamente
                    </Button>
                  </p>
                ) : inspectionHistory.data?.length ? (
                  <div className="max-h-64 space-y-2 overflow-y-auto">
                    {(
                      inspectionHistory.data as FragileInspectionHistoryEntry[]
                    ).map(history => (
                      <article
                        key={history.id}
                        className="rounded-lg border border-slate-200 bg-white p-3"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <p className="text-sm font-medium">
                            {history.state} ·{" "}
                            {history.inspectionKind
                              ? inspectionLabels[history.inspectionKind]
                              : "Registo legado"}
                          </p>
                          <Badge
                            variant={
                              history.result === "NC"
                                ? "destructive"
                                : "secondary"
                            }
                          >
                            {history.result === "NC"
                              ? "Não conforme"
                              : "Conforme"}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs text-slate-600">
                          Data real:{" "}
                          {history.actualVerificationDate
                            ? fragileDisplayDate(history.actualVerificationDate)
                            : `Não indicada no registo legado (registado em ${new Date(history.completedAt).toLocaleDateString("pt-PT", { timeZone: "Europe/Lisbon" })})`}
                        </p>
                        <p className="mt-1 break-words text-xs text-slate-600">
                          {history.inspectionKind === "additional" ||
                          (history.inspectionKind === "followup" &&
                            !history.plannedTaskId)
                            ? "Sem período de rotina cumprido por esta inspeção."
                            : `${history.inspectionKind === "followup" ? "Seguimento associado explicitamente à rotina. " : ""}Período: ${history.periodStart && history.periodEnd ? `${fragileDisplayDate(history.periodStart)} – ${fragileDisplayDate(history.periodEnd)}` : (history.periodKey ?? "Legado / não indicado")} · Vencimento: ${fragileDisplayDate(history.routineDueDate ?? history.plannedDate)}`}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          Registado em{" "}
                          {new Date(history.completedAt).toLocaleString(
                            "pt-PT",
                            { timeZone: "Europe/Lisbon" }
                          )}
                          {history.registeredByName
                            ? ` por ${history.registeredByName}${history.registeredByTitle ? ` · ${history.registeredByTitle}` : ""}`
                            : ""}
                        </p>
                        {history.notes && (
                          <p className="mt-2 break-words rounded-md bg-slate-50 p-2 text-xs text-slate-700">
                            {history.notes}
                          </p>
                        )}
                        {history.evidencePhotos?.length ? (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {history.evidencePhotos.map(photo => (
                              <img
                                key={photo.url}
                                src={photo.url}
                                alt={`Evidência anterior: ${photo.fileName ?? "fotografia"}`}
                                className="h-16 w-16 rounded-md border object-cover"
                              />
                            ))}
                          </div>
                        ) : null}
                      </article>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-slate-600">
                    Ainda não existem verificações anteriores para este ponto.
                  </p>
                )}
              </section>
              <form onSubmit={submitInspection} className="space-y-4">
                <fieldset
                  disabled={busy || uploadingPhoto}
                  className="min-w-0 space-y-4"
                >
                  <div className="space-y-3 rounded-xl border border-teal-100 bg-teal-50/50 p-3 sm:p-4">
                    {referenceImageUrl && (
                      <button
                        type="button"
                        className="w-full rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700"
                        aria-label={`Ampliar imagem de referência do ponto ${selectedItem.name}`}
                        onClick={() => setReferencePreview(true)}
                      >
                        <img
                          src={referenceImageUrl}
                          alt={`Referência de ${selectedItem.name}`}
                          className="h-32 w-full rounded-lg object-cover"
                        />
                        <span className="text-xs text-teal-800">
                          Ampliar imagem de referência
                        </span>
                      </button>
                    )}
                    {access.canManage && catalogPoint && (
                      <div className="space-y-2">
                        <Label htmlFor="fragile-reference-photo">
                          Fotografia de referência
                        </Label>
                        <Input
                          ref={referencePhotoInput}
                          id="fragile-reference-photo"
                          type="file"
                          className="hidden"
                          accept="image/jpeg,image/png,image/webp"
                          disabled={busy || uploadingPhoto}
                          onChange={event => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            void uploadReferencePhoto(file);
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy || uploadingPhoto}
                          onClick={() => referencePhotoInput.current?.click()}
                        >
                          <ImagePlus className="mr-2 h-4 w-4" />
                          Carregar fotografia de referência
                        </Button>
                        <p className="text-xs text-muted-foreground">
                          JPG, PNG ou WEBP até 4,5 MB. Esta imagem identifica o
                          ponto; não é uma evidência de dano da inspeção.
                        </p>
                      </div>
                    )}
                    <div className="flex items-start gap-2">
                      <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-teal-700" />
                      <div className="min-w-0">
                        <p className="break-words font-medium">
                          {selectedItem.name}
                        </p>
                        <p className="mt-1 break-words text-sm text-muted-foreground">
                          {selectedItem.location}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Badge variant="outline">{selectedItem.itemType}</Badge>
                      <Badge variant="outline">
                        {selectedItem.periodicity} —{" "}
                        {fragilePeriodLabels[selectedItem.periodicity]}
                      </Badge>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="fragile-inspection-state">
                      Estado da inspeção
                    </Label>
                    <Select value={state} onValueChange={setState}>
                      <SelectTrigger id="fragile-inspection-state">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {["Íntegro", "Danificado", "Em falta"].map(value => (
                          <SelectItem key={value} value={value}>
                            {value}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {state === "Danificado" && (
                    <div className="space-y-3 rounded-xl border border-dashed border-red-200 bg-red-50/60 p-3">
                      <Label htmlFor="fragile-damage-photo">
                        Fotografia do dano
                      </Label>
                      <p className="text-xs text-red-900">
                        Anexe uma ou mais fotografias. JPG, PNG ou WEBP até 4,5
                        MB.
                      </p>
                      <Input
                        id="fragile-damage-photo"
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        onChange={event =>
                          void uploadDamagePhoto(event.target.files?.[0])
                        }
                        disabled={uploadingPhoto || busy}
                      />
                      {damagePhotos.length > 0 && (
                        <div className="grid grid-cols-2 gap-2">
                          {damagePhotos.map(photo => (
                            <img
                              key={photo.url}
                              src={photo.url}
                              alt={`Evidência de dano: ${photo.fileName}`}
                              className="h-24 w-full rounded-lg border border-red-100 object-cover"
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="space-y-2">
                    <Label htmlFor="fragile-inspection-notes">
                      Ação de contenção / observações
                    </Label>
                    <Textarea
                      id="fragile-inspection-notes"
                      value={notes}
                      onChange={event => setNotes(event.target.value)}
                      required={state !== "Íntegro"}
                      placeholder="Obrigatório em caso de item danificado ou em falta."
                    />
                  </div>
                  {delayedRoutine && (
                    <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
                      <p className="text-sm text-amber-950">
                        Rotina realizada hoje, após o vencimento. Justifique o
                        atraso; a data real não será substituída pela data do
                        plano.
                      </p>
                      <div className="space-y-2">
                        <Label htmlFor="fragile-delay-reason">
                          Motivo da realização em atraso
                        </Label>
                        <Select
                          value={retroactiveReason}
                          onValueChange={value =>
                            setRetroactiveReason(
                              value as typeof retroactiveReason
                            )
                          }
                        >
                          <SelectTrigger id="fragile-delay-reason">
                            <SelectValue placeholder="Selecione o motivo" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="technical_unavailability">
                              Falta de disponibilidade técnica na data prevista
                            </SelectItem>
                            <SelectItem value="other">Outro motivo</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {retroactiveReason === "other" && (
                        <div className="space-y-2">
                          <Label htmlFor="fragile-delay-justification">
                            Justificação do atraso
                          </Label>
                          <Textarea
                            id="fragile-delay-justification"
                            value={retroactiveJustification}
                            onChange={event =>
                              setRetroactiveJustification(event.target.value)
                            }
                            maxLength={1500}
                            required
                          />
                        </div>
                      )}
                    </div>
                  )}
                </fieldset>
                {uploadingPhoto && (
                  <p role="status" className="text-sm">
                    A carregar fotografia…
                  </p>
                )}
                {inspectionKind === "routine" && !routineAllowed && (
                  <p role="alert" className="text-sm text-red-700">
                    Esta rotina não está autorizada ou está fora da janela de
                    realização.
                  </p>
                )}
                {inspectionError && (
                  <p role="alert" className="text-sm text-red-700">
                    {inspectionError}
                  </p>
                )}
                <Button
                  className="w-full"
                  size="lg"
                  variant={state === "Íntegro" ? "default" : "destructive"}
                  disabled={busy || uploadingPhoto || !inspectionAllowed}
                >
                  {busy ? "A registar…" : "Registar inspeção"}
                </Button>
              </form>
            </>
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={referencePreview && inspectionOpen}
        onOpenChange={setReferencePreview}
      >
        <DialogContent className="max-h-[92dvh] overflow-y-auto p-4 sm:max-w-5xl sm:p-6">
          <DialogHeader>
            <DialogTitle>Imagem de referência</DialogTitle>
            <DialogDescription>
              {selectedItem
                ? `Imagem associada ao ponto «${selectedItem.name}», ${selectedItem.location}.`
                : "Imagem do ponto selecionado."}
            </DialogDescription>
          </DialogHeader>
          {selectedItem && referenceImageUrl && (
            <img
              src={referenceImageUrl}
              alt={`Imagem de referência ampliada do ponto ${selectedItem.name}`}
              className="max-h-[72dvh] w-full rounded-xl border bg-slate-50 object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
