// @vitest-environment jsdom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("wouter", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
  useRoute: () => [true, { module: "fragile_items" }],
  useSearch: () => window.location.search,
  useLocation: () => [
    window.location.pathname,
    (target: string) => window.history.pushState({}, "", target),
  ],
}));

const calls = vi.hoisted(() => ({
  coverageInputs: [] as Array<{ factoryId?: number } | undefined>,
}));
const noopMutation = {
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  isPending: false,
};
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      quality: {
        invalidate: vi.fn(),
        dashboard: { invalidate: vi.fn() },
        reports: { invalidate: vi.fn() },
        listNcs: { invalidate: vi.fn() },
        fragilePending: { invalidate: vi.fn() },
        listFragileItems: { invalidate: vi.fn() },
        listFragileAreas: { invalidate: vi.fn() },
        fragileInspectionHistory: { invalidate: vi.fn() },
      },
    }),
    controlConfiguration: {
      catalog: { useQuery: () => ({ data: undefined, isLoading: false }) },
    },
    quality: {
      metadata: {
        useQuery: () => ({
          data: {
            factories: [
              { id: 1, name: "Fábrica 1 (Fatiado)" },
              { id: 2, name: "Fábrica 2 (Granel)" },
            ],
            areas: [],
            collaborators: [],
          },
        }),
      },
      listFragileAreas: {
        useQuery: () => ({
          data: [{ id: 1, factoryId: 1, name: "Produção", active: "true" }],
        }),
      },
      dashboard: {
        useQuery: () => ({
          data: {
            moduleProgress: {
              fragile_items: {
                expected: 0,
                completed: 0,
                registeredToday: 0,
                pending: [],
                percentage: 0,
              },
            },
          },
          isLoading: false,
        }),
      },
      createEntry: { useMutation: () => noopMutation },
      dailyControlResults: {
        useQuery: () => ({ data: { entries: [] }, isLoading: false }),
      },
      updateControlEntry: { useMutation: () => noopMutation },
      deleteControlEntry: { useMutation: () => noopMutation },
      listFragileItems: {
        useQuery: (input?: { factoryId?: number }) => ({
          data: input?.factoryId
            ? [
                {
                  id: 100 + input.factoryId,
                  factoryId: input.factoryId,
                  name: `Ponto F${input.factoryId}`,
                  location: "Produção",
                  periodicity: "D",
                  itemType: "Vidro",
                  status: "active",
                },
              ]
            : [],
        }),
      },
      fragileRoutineCoverage: {
        useQuery: (input?: { factoryId?: number }) => {
          calls.coverageInputs.push(input);
          return {
            data: {
              rows: input?.factoryId
                ? [
                    {
                      id: `${input.factoryId}:current`,
                      itemId: 100 + input.factoryId,
                      factoryId: input.factoryId,
                      name: `Ponto F${input.factoryId}`,
                      location: "Produção",
                      periodicity: "D",
                      periodKey: "D-current",
                      periodStart: "2026-11-27",
                      periodEnd: "2026-11-27",
                      dueDate: "2026-11-27",
                      windowStartDate: "2026-11-27",
                      status: "unplanned",
                      canInspect: false,
                    },
                  ]
                : [],
              counts: {
                total: input?.factoryId ? 1 : 0,
                unplanned: input?.factoryId ? 1 : 0,
                planned: 0,
                completed: 0,
                overdue: 0,
              },
              catalogRevision: 1,
            },
            isLoading: false,
          };
        },
      },
      publishFragileRoutineBatch: { useMutation: () => noopMutation },
      fragilePending: { useQuery: () => ({ data: [], isLoading: false }) },
      fragileInspectionHistory: {
        useQuery: () => ({ data: [], isLoading: false }),
      },
      uploadFragileInspectionEvidence: { useMutation: () => noopMutation },
      uploadFragileReferenceImage: { useMutation: () => noopMutation },
    },
  },
}));

import ModuleControl from "../client/src/pages/ModuleControl";

describe("cabeçalho de quebráveis", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    calls.coverageInputs = [];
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

  it("mostra o seletor de fábrica comum e evita repetir o cabeçalho interno", () => {
    render(<ModuleControl />);
    expect(screen.getByText("Fábrica / linha")).toBeTruthy();
    expect(screen.getAllByText("Quebráveis")).toHaveLength(1);
    expect(
      screen.getByRole("heading", { name: "Cobertura de rotinas" })
    ).toBeTruthy();
    expect(screen.getAllByText("Registo operacional")).toHaveLength(1);
  });

  it("consulta cobertura ao selecionar uma fábrica e substitui os pontos quando muda de fábrica", async () => {
    render(<ModuleControl />);
    expect(
      screen.getByText(/Selecione uma fábrica ou linha no topo/)
    ).toBeTruthy();
    fireEvent.click(screen.getAllByRole("combobox")[0]!);
    fireEvent.click(
      screen.getByRole("option", { name: "Fábrica 1 (Fatiado)" })
    );
    await waitFor(() => {
      expect(screen.getByText("Ponto F1")).toBeTruthy();
      expect(screen.getByText("1 de 1 pontos/períodos visíveis")).toBeTruthy();
    });
    expect(calls.coverageInputs.at(-1)?.factoryId).toBe(1);
    fireEvent.click(screen.getAllByRole("combobox")[0]!);
    fireEvent.click(screen.getByRole("option", { name: "Fábrica 2 (Granel)" }));
    await waitFor(() => {
      expect(screen.getByText("Ponto F2")).toBeTruthy();
      expect(screen.queryByText("Ponto F1")).toBeNull();
    });
    expect(calls.coverageInputs.at(-1)?.factoryId).toBe(2);
    expect(screen.getAllByText("Quebráveis")).toHaveLength(1);
  });
});
