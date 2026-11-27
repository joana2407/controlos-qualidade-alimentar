// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("wouter", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
  useRoute: () => [true, { module: "fragile_items" }],
  useSearch: () => window.location.search,
  useLocation: () => [window.location.pathname, (target: string) => window.history.pushState({}, "", target)],
}));

const noopMutation = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ quality: { dashboard: { invalidate: vi.fn() }, reports: { invalidate: vi.fn() }, listNcs: { invalidate: vi.fn() }, fragilePending: { invalidate: vi.fn() }, listFragileItems: { invalidate: vi.fn() }, listFragileAreas: { invalidate: vi.fn() }, fragileInspectionHistory: { invalidate: vi.fn() } } }),
    controlConfiguration: {
      catalog: { useQuery: () => ({ data: undefined, isLoading: false }) },
    },
    quality: {
      metadata: { useQuery: () => ({ data: { factories: [{ id: 1, name: "Fábrica 1 (Fatiado)" }], areas: [] } }) },
      listFragileAreas: { useQuery: () => ({ data: [{ id: 1, factoryId: 1, name: "Produção", active: "true" }] }) },
      dashboard: { useQuery: () => ({ data: { moduleProgress: { fragile_items: { expected: 0, completed: 0, registeredToday: 0, pending: [], percentage: 0 } } }, isLoading: false }) },
      createEntry: { useMutation: () => noopMutation },
      dailyControlResults: { useQuery: () => ({ data: { entries: [] }, isLoading: false }) },
      updateControlEntry: { useMutation: () => noopMutation },
      deleteControlEntry: { useMutation: () => noopMutation },
      listFragileItems: { useQuery: (input?: { factoryId?: number }) => ({ data: input?.factoryId === 1 ? [{ id: 101, name: "Ponto F1", location: "Produção", periodicity: "D", itemType: "Vidro" }] : [] }) },
      fragilePending: { useQuery: (input?: { factoryId?: number }) => ({ data: input?.factoryId === 1 ? [{ id: 101, name: "Ponto F1", location: "Produção", periodicity: "D", itemType: "Vidro", lastInspectionAt: null }] : [], isLoading: false }) },
      fragileInspectionHistory: { useQuery: () => ({ data: [], isLoading: false }) },
      addFragileItem: { useMutation: () => noopMutation },
      updateFragileItem: { useMutation: () => noopMutation },
      deleteFragileItem: { useMutation: () => noopMutation },
      renameFragileArea: { useMutation: () => noopMutation },
      mergeFragileAreas: { useMutation: () => noopMutation },
      createFragileArea: { useMutation: () => noopMutation },
      deleteFragileArea: { useMutation: () => noopMutation },
      uploadFragileReferenceImage: { useMutation: () => noopMutation },
      uploadFragileInspectionEvidence: { useMutation: () => noopMutation },
    },
  },
}));

import ModuleControl from "../client/src/pages/ModuleControl";

describe("cabeçalho de quebráveis", () => {
  afterEach(cleanup);

  it("mostra o seletor de fábrica comum e evita repetir o cabeçalho interno", () => {
    render(<ModuleControl />);
    expect(screen.getByText("Fábrica / linha")).toBeTruthy();
    expect(screen.getByText("Quebráveis")).toBeTruthy();
    expect(screen.getAllByText("Quebráveis")).toHaveLength(1);
    expect(screen.getByText("Inspeções pendentes")).toBeTruthy();
  });

  it("carrega pontos e pendências quando a fábrica é selecionada no cabeçalho", async () => {
    render(<ModuleControl />);
    expect(screen.getByText(/Selecione uma fábrica ou linha no topo/)).toBeTruthy();

    fireEvent.click(screen.getAllByRole("combobox")[0]!);
    fireEvent.click(screen.getByRole("option", { name: "Fábrica 1 (Fatiado)" }));

    await waitFor(() => {
      expect(screen.getAllByText("Ponto F1").length).toBeGreaterThan(0);
      expect(screen.getByText("1 pendentes")).toBeTruthy();
    });
  });
});
