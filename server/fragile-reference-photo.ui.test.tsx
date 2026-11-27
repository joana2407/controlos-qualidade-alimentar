// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({
  canManage: true,
  status: "active",
  uploadReference: vi.fn(),
  uploadEvidence: vi.fn(),
  invalidateItems: vi.fn(),
  invalidate: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  routineRow: {} as any,
}));

vi.mock("@/contexts/QualityAccessContext", () => ({
  useQualityAccess: () => ({
    activeProfile: { id: 1, role: mocks.canManage ? "manager" : "technician" },
    canManage: mocks.canManage,
    canOperate: true,
    canRegister: true,
  }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      quality: {
        invalidate: mocks.invalidate,
        listFragileItems: { invalidate: mocks.invalidateItems },
      },
    }),
    quality: {
      listFragileItems: {
        useQuery: () => ({
          data: [
            {
              id: 9,
              name: "Proteção acrílica",
              location: "Embalamento",
              factoryId: 1,
              periodicity: "S",
              itemType: "Plástico rígido",
              status: mocks.status,
              referenceImageUrl: "/reference/original.png",
            },
          ],
          isLoading: false,
        }),
      },
      fragileInspectionHistory: {
        useQuery: () => ({ data: [], isLoading: false }),
      },
      uploadFragileReferenceImage: {
        useMutation: () => ({
          mutateAsync: mocks.uploadReference,
          isPending: false,
        }),
      },
      uploadFragileInspectionEvidence: {
        useMutation: () => ({
          mutateAsync: mocks.uploadEvidence,
          isPending: false,
        }),
      },
    },
  },
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));
// Keep the real calendar/authorisation helpers; only isolate the coverage list UI.
vi.mock(
  "../client/src/components/quality/FragileRoutineCoverage",
  async importOriginal => {
    const actual =
      await importOriginal<
        typeof import("../client/src/components/quality/FragileRoutineCoverage")
      >();
    return {
      ...actual,
      FragileRoutineCoverage: ({
        onInspect,
      }: {
        onInspect: (row: any) => void;
      }) => (
        <button onClick={() => onInspect(mocks.routineRow)}>
          Inspecionar rotina de teste
        </button>
      ),
    };
  }
);

import { FragileOperationsPanel } from "../client/src/components/quality/FragileOperationsPanel";
import { fragileTodayKey } from "../client/src/components/quality/FragileRoutineCoverage";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}
function openInspection() {
  const createEntry = {
    isPending: false,
    mutateAsync: vi.fn().mockResolvedValue({ id: 123 }),
  };
  const rendered = render(
    <FragileOperationsPanel createEntry={createEntry} factoryId="1" />
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Inspecionar rotina de teste" })
  );
  return { ...rendered, createEntry };
}
async function damageState() {
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("Estado da inspeção"));
  await user.click(screen.getByRole("option", { name: "Danificado" }));
  fireEvent.change(screen.getByLabelText("Ação de contenção / observações"), {
    target: { value: "Área isolada; substituir proteção." },
  });
}
function selectReference(file: File) {
  fireEvent.change(screen.getByLabelText("Fotografia de referência"), {
    target: { files: [file] },
  });
}
function expectReferenceControlsHidden() {
  expect(screen.queryByLabelText("Fotografia de referência")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Carregar fotografia de referência" })
  ).toBeNull();
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.canManage = true;
  mocks.status = "active";
  mocks.routineRow = {
    id: "1:9:current",
    itemId: 9,
    factoryId: 1,
    name: "Proteção acrílica",
    location: "Embalamento",
    periodicity: "S",
    periodKey: "S-current",
    periodStart: "2026-11-23",
    periodEnd: "2026-11-29",
    dueDate: fragileTodayKey(),
    windowStartDate: fragileTodayKey(),
    status: "planned",
    plannedTaskId: 42,
    canInspect: true,
  };
  mocks.uploadReference.mockResolvedValue({
    success: true,
    url: "/reference/new.png",
  });
  mocks.uploadEvidence.mockResolvedValue({
    url: "/evidence/damage.png",
    key: "damage",
    fileName: "dano.png",
    mimeType: "image/png",
  });
  for (const key of [
    "hasPointerCapture",
    "setPointerCapture",
    "releasePointerCapture",
    "scrollIntoView",
  ])
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      value: key === "hasPointerCapture" ? () => false : () => undefined,
    });
});
afterEach(cleanup);

describe("fotografia de referência no diálogo de inspeção de quebráveis", () => {
  it("RQ atualiza a referência uma vez, bloqueia registo durante upload e preserva a rotina e evidências", async () => {
    const pending = deferred<{ success: boolean; url: string }>();
    mocks.uploadReference.mockReturnValue(pending.promise);
    const { createEntry } = openInspection();
    await damageState();
    fireEvent.change(screen.getByLabelText("Fotografia do dano"), {
      target: {
        files: [new File(["damage"], "dano.png", { type: "image/png" })],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("img", { name: "Evidência de dano: dano.png" })
      ).toBeTruthy()
    );

    const referenceInput = screen.getByLabelText(
      "Fotografia de referência"
    ) as HTMLInputElement;
    const click = vi.spyOn(referenceInput, "click");
    fireEvent.click(
      screen.getByRole("button", { name: "Carregar fotografia de referência" })
    );
    expect(click).toHaveBeenCalledTimes(1);
    const file = new File(["reference"], "referencia.png", {
      type: "image/png",
    });
    // Dispatch synchronously twice, before React or the mutation can provide a pending flag.
    act(() => {
      selectReference(file);
      selectReference(file);
    });
    await waitFor(() => expect(mocks.uploadReference).toHaveBeenCalledTimes(1));
    expect(mocks.uploadReference).toHaveBeenCalledWith({
      itemId: 9,
      fileName: "referencia.png",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,cmVmZXJlbmNl",
    });
    expect(screen.getByRole("status").textContent).toContain(
      "A carregar fotografia"
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Registar inspeção",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(referenceInput.disabled).toBe(true);
    fireEvent.submit(
      screen.getByRole("button", { name: "Registar inspeção" }).closest("form")!
    );
    expect(createEntry.mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(
      "Aguarde pelo carregamento"
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(mocks.invalidateItems).not.toHaveBeenCalled();

    await act(async () =>
      pending.resolve({ success: true, url: "/reference/new.png" })
    );
    expect(mocks.invalidateItems).toHaveBeenCalledWith({ factoryId: 1 });
    expect(mocks.invalidateItems).toHaveBeenCalledTimes(1);
    expect(
      screen
        .getByRole("img", { name: "Referência de Proteção acrílica" })
        .getAttribute("src")
    ).toBe("/reference/new.png");
    expect(
      screen.getByDisplayValue("Área isolada; substituir proteção.")
    ).toBeTruthy();
    expect(screen.getByLabelText("Estado da inspeção").textContent).toContain(
      "Danificado"
    );
    expect(screen.getByRole("dialog").textContent).toContain("Plano #42");
    expect(screen.getByRole("alert").textContent).toContain(
      "Aguarde pelo carregamento"
    );
    expect(
      screen.getAllByRole("img", { name: /Evidência de dano:/ })
    ).toHaveLength(1);
    expect(mocks.uploadEvidence).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", {
        name: /Ampliar imagem de referência do ponto/,
      })
    );
    expect(
      screen
        .getByRole("img", { name: /Imagem de referência ampliada/ })
        .getAttribute("src")
    ).toBe("/reference/new.png");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() =>
      expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1)
    );
    expect(createEntry.mutateAsync.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        plannedTaskId: 42,
        notes: "Área isolada; substituir proteção.",
        payload: expect.objectContaining({
          fragileItemId: 9,
          state: "Danificado",
          referenceImageUrl: "/reference/new.png",
          evidencePhotos: [
            {
              url: "/evidence/damage.png",
              key: "damage",
              fileName: "dano.png",
              mimeType: "image/png",
            },
          ],
          inspectionKind: "routine",
          routineDueDate: fragileTodayKey(),
          periodKey: "S-current",
          periodStart: "2026-11-23",
          periodEnd: "2026-11-29",
        }),
      })
    );
  });

  it("técnico mantém visualização e zoom sem upload; RQ também não edita ponto histórico inativo", () => {
    mocks.canManage = false;
    const { rerender, createEntry } = openInspection();
    expectReferenceControlsHidden();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Ampliar imagem de referência do ponto/,
      })
    );
    expect(
      screen
        .getByRole("img", { name: /Imagem de referência ampliada/ })
        .getAttribute("src")
    ).toBe("/reference/original.png");
    fireEvent.keyDown(document, { key: "Escape" });
    mocks.canManage = true;
    mocks.status = "inactive";
    rerender(
      <FragileOperationsPanel createEntry={createEntry} factoryId="1" />
    );
    expect(screen.getByRole("dialog").textContent).toContain("Plano #42");
    expectReferenceControlsHidden();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Ampliar imagem de referência do ponto/,
      })
    );
    expect(
      screen
        .getByRole("img", { name: /Imagem de referência ampliada/ })
        .getAttribute("src")
    ).toBe("/reference/original.png");
    expect(mocks.uploadReference).not.toHaveBeenCalled();
    expect(mocks.uploadEvidence).not.toHaveBeenCalled();
  });

  it("falha no upload mantém diálogo, estado, observações e referência antiga sem adicionar evidência", async () => {
    mocks.uploadReference.mockRejectedValue(
      new Error("Não foi possível guardar a referência.")
    );
    const { createEntry } = openInspection();
    await damageState();
    selectReference(
      new File(["reference"], "referencia.webp", { type: "image/webp" })
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "Não foi possível guardar a referência."
      )
    );
    expect(screen.getByRole("dialog").textContent).toContain("Plano #42");
    expect(
      screen.getByDisplayValue("Área isolada; substituir proteção.")
    ).toBeTruthy();
    expect(screen.getByLabelText("Estado da inspeção").textContent).toContain(
      "Danificado"
    );
    expect(
      screen
        .getByRole("img", { name: "Referência de Proteção acrílica" })
        .getAttribute("src")
    ).toBe("/reference/original.png");
    expect(screen.queryByRole("img", { name: /Evidência de dano/ })).toBeNull();
    expect(mocks.uploadEvidence).not.toHaveBeenCalled();
    expect(mocks.invalidateItems).not.toHaveBeenCalled();
    expect(createEntry.mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Registar inspeção" }));
    await waitFor(() =>
      expect(createEntry.mutateAsync).toHaveBeenCalledTimes(1)
    );
    expect(createEntry.mutateAsync.mock.calls[0][0].payload).toEqual(
      expect.objectContaining({
        fragileItemId: 9,
        referenceImageUrl: "/reference/original.png",
        state: "Danificado",
        evidencePhotos: [],
        periodKey: "S-current",
      })
    );
  });

  it("valida MIME e limite de 4,5 MB antes de ler ficheiros; aceita JPEG, PNG e WEBP", async () => {
    openInspection();
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
    selectReference(new File(["gif"], "referencia.gif", { type: "image/gif" }));
    const oversized = new File(["reference"], "grande.png", {
      type: "image/png",
    });
    Object.defineProperty(oversized, "size", { value: 4_500_001 });
    selectReference(oversized);
    expect(mocks.toastError).toHaveBeenNthCalledWith(
      1,
      "Use uma imagem JPG, PNG ou WEBP."
    );
    expect(mocks.toastError).toHaveBeenNthCalledWith(
      2,
      "A imagem deve ter no máximo 4,5 MB."
    );
    expect(read).not.toHaveBeenCalled();
    expect(mocks.uploadReference).not.toHaveBeenCalled();
    expect(mocks.uploadEvidence).not.toHaveBeenCalled();
    expect(mocks.invalidateItems).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();

    const types = ["image/jpeg", "image/png", "image/webp"];
    for (let index = 0; index < types.length; index++) {
      const mimeType = types[index];
      const file = new File(["reference"], `referencia-${index}`, {
        type: mimeType,
      });
      Object.defineProperty(file, "size", { value: 4_500_000 });
      selectReference(file);
      await waitFor(() =>
        expect(mocks.invalidateItems).toHaveBeenCalledTimes(index + 1)
      );
      expect(mocks.uploadReference).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ itemId: 9, mimeType })
      );
    }
    expect(mocks.uploadEvidence).not.toHaveBeenCalled();
    read.mockRestore();
  });
});
