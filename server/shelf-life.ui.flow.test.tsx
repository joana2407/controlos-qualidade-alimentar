// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div role="tooltip">{children}</div>,
}));

// Match the weekly flow harness: native selects avoid Radix's hidden form
// controls resetting an asynchronously populated select in jsdom.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  type State = { value: string; disabled?: boolean; onValueChange: (value: string) => void; options: React.ReactNode[] };
  const Context = React.createContext<State | null>(null);
  function SelectItem({ children, value }: { children: React.ReactNode; value: string }) {
    return <option value={value}>{children}</option>;
  }
  function optionsFrom(children: React.ReactNode): React.ReactNode[] {
    return React.Children.toArray(children).flatMap(child => {
      if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return [];
      return child.type === SelectItem ? [child] : optionsFrom(child.props.children);
    });
  }
  return {
    Select: ({ children, ...props }: Omit<State, "options"> & { children: React.ReactNode }) =>
      <Context.Provider value={{ ...props, options: optionsFrom(children) }}>{children}</Context.Provider>,
    SelectTrigger: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => {
      const state = React.useContext(Context)!;
      return <select {...props} value={state.value} disabled={state.disabled} onChange={event => state.onValueChange(event.target.value)}>
        <option value="">Selecione</option>{state.options}
      </select>;
    },
    SelectItem, SelectValue: () => null, SelectContent: () => null,
    SelectGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>, SelectLabel: () => null,
  };
});

vi.mock("@/lib/trpc", async () => {
  const { defaultControlCatalog } = await import("./control-catalog.service");
  const catalog = defaultControlCatalog("shelf_life");
  return { trpc: {
    controlConfiguration: { catalog: { useQuery: () => ({ data: catalog, isLoading: false, isError: false, refetch: vi.fn() }) } },
    quality: { uploadVerificationEvidence: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) } },
  } };
});

import { ControlFactoryContext, ShelfLife } from "../client/src/pages/ModuleControl";

function mountShelfLife(mutate = vi.fn()) {
  return render(<ControlFactoryContext.Provider value={{
    factories: [{ id: 1, name: "Fábrica 1 (teste)" }], factoryId: "1", setFactoryId: vi.fn(),
  }}><ShelfLife createEntry={{ isPending: false, mutate }} /></ControlFactoryContext.Provider>);
}

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal("ResizeObserver", ResizeObserverMock);

afterEach(cleanup);

describe("fluxo shelf-life", () => {
  it("inclui ajuda contextual acessível junto ao ícone do resultado global", () => {
    mountShelfLife();

    const help = screen.getByRole("button", { name: "Explicação do resultado da verificação global" });
    expect(help).toBeTruthy();
    expect(screen.getByRole("tooltip").textContent).toMatch(/Selecione C quando a amostra estiver conforme/);
  });

  it("mantém o registo conforme simplificado sem campos de rastreabilidade", () => {
    const mutate = vi.fn((_input, options) => options?.onSuccess?.());
    mountShelfLife(mutate);

    expect((screen.getByRole("combobox", { name: "Ponto Shelf-life" }) as HTMLSelectElement).value).toBe("shelf-life");
    expect((screen.getByRole("combobox", { name: "Área Shelf-life" }) as HTMLSelectElement).value).toBe("Shelf-life");
    expect(screen.queryByLabelText("Produto")).toBeNull();
    expect((screen.getByRole("button", { name: "Selecione o resultado" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "C" }));
    expect((screen.getByRole("button", { name: "Registar verificação conforme" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Registar verificação conforme" }));

    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        module: "shelf_life",
        result: "C",
        createNonconformity: false,
        title: "Shelf-life — Conforme",
        area: "Shelf-life",
        payload: expect.objectContaining({
          catalogPointId: "shelf-life", shelfLifePointId: "shelf-life",
          shelfLifePointLabel: "Verificação de shelf-life",
          product: null, lot: null, validity: null, reason: null,
        }),
      }),
      expect.any(Object)
    );
    expect(screen.getByText(/1 avaliação registada nesta sessão/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "C" }));
    expect(
      screen.getByRole("button", {
        name: "Registar nova verificação conforme",
      })
    ).toBeTruthy();
  });

  it("mostra os campos de rastreabilidade em NC e gera automaticamente a incidência", () => {
    const mutate = vi.fn();
    mountShelfLife(mutate);

    fireEvent.click(screen.getByRole("button", { name: "NC" }));
    const product = document.getElementById("shelf-life-product") as HTMLInputElement;
    const lot = document.getElementById("shelf-life-lot") as HTMLInputElement;
    const validity = document.getElementById("shelf-life-validity") as HTMLInputElement;
    const reason = document.getElementById("shelf-life-reason") as HTMLTextAreaElement;
    expect(product).not.toBeNull();
    expect(lot).not.toBeNull();
    expect(validity).not.toBeNull();
    expect(reason).not.toBeNull();
    fireEvent.change(product, { target: { value: "Pão de forma" } });
    fireEvent.change(lot, { target: { value: "L-2026" } });
    fireEvent.change(validity, { target: { value: "2026-08-20" } });
    fireEvent.change(reason, { target: { value: "Bolor identificado." } });
    fireEvent.click(screen.getByRole("button", { name: "Registar incidência" }));

    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        result: "NC",
        createNonconformity: false,
        title: "Incidência shelf-life — Pão de forma",
        payload: expect.objectContaining({
          catalogPointId: "shelf-life", shelfLifePointId: "shelf-life",
          shelfLifePointLabel: "Verificação de shelf-life",
          product: "Pão de forma",
          lot: "L-2026",
          validity: "2026-08-20",
          reason: "Bolor identificado.",
          dailyIncidenceGenerated: true,
        }),
      }),
      expect.any(Object)
    );
  });
});
