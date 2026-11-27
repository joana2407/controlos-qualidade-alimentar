// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: {} as any,
  options: undefined as any,
  protectedQuery: vi.fn(),
  refetch: vi.fn(),
}));
const mutation = { mutate: vi.fn(), isPending: false };
vi.mock("@/lib/trpc", () => ({ trpc: {
  quality: {
    accessStatus: { useQuery: (_input: unknown, options: unknown) => { mocks.options = options; return { ...mocks.access, refetch: mocks.refetch }; } },
    activatePinProfile: { useMutation: () => mutation },
    configureTeamPins: { useMutation: () => mutation },
  },
  useUtils: () => ({ quality: {} }),
} }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import DashboardLayout from "../client/src/components/DashboardLayout";
import { useQualityAccess } from "../client/src/contexts/QualityAccessContext";
import { OPERATIONAL_SESSION_EXPIRED_EVENT, OPERATIONAL_SESSION_NOTICE } from "../client/src/lib/operationalSession";

const profile = { id: 1, code: "RQ", name: "RQ de teste", title: "Resp. Qualidade", role: "manager", isConfigured: true, active: true };
const access = (activeProfile: any = null) => ({ profiles: [profile], activeProfile, canManage: activeProfile?.role === "manager", canBootstrap: false, needsInitialSetup: false });
function ProtectedMonthlyContent() {
  mocks.protectedQuery();
  const context = useQualityAccess();
  return <div>Controlo Mensal protegido — {context.activeProfile?.id} — {context.canOperate ? "registo autorizado" : "consulta"}</div>;
}
function TestPage() { return <DashboardLayout workspace="selector"><ProtectedMonthlyContent /></DashboardLayout>; }

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  window.history.replaceState({}, "", "/controlos/monthly_checklist");
  mocks.access = { data: access(), isLoading: false, isFetching: false, error: null };
});
afterEach(cleanup);

describe("gate da sessão operacional no Controlo Mensal", () => {
  it("não monta formulários nem consultas privadas antes de uma entrada PIN válida", () => {
    render(<TestPage />);
    expect(screen.getByText("Acesso operacional")).toBeTruthy();
    expect(mocks.protectedQuery).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/controlos/monthly_checklist");
  });

  it("aguarda o estado público de acesso sem iniciar consultas mensais", () => {
    mocks.access = { data: undefined, isLoading: true, isFetching: true, error: null };
    render(<TestPage />);
    expect(mocks.protectedQuery).not.toHaveBeenCalled();
    expect(screen.queryByText(/Controlo Mensal protegido/)).toBeNull();
  });

  it("mostra uma ação recuperável em vez de skeleton infinito quando falha a confirmação de acesso", () => {
    mocks.access = { data: undefined, isLoading: false, isFetching: false, error: new Error("Rede indisponível") };
    render(<TestPage />);
    expect(screen.getByRole("alert").textContent).toContain("Não foi possível confirmar o acesso");
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(mocks.protectedQuery).not.toHaveBeenCalled();
  });

  it("retorna ao PIN com aviso claro e mantém a rota depois de expirar a sessão", () => {
    mocks.access.data = access({ ...profile });
    const page = render(<TestPage />);
    expect(screen.getByText(/Controlo Mensal protegido/)).toBeTruthy();
    act(() => { window.dispatchEvent(new Event(OPERATIONAL_SESSION_EXPIRED_EVENT)); });
    mocks.access.data = access();
    page.rerender(<TestPage />);
    expect(screen.getByRole("status").textContent).toBe(OPERATIONAL_SESSION_NOTICE);
    expect(screen.queryByText(/Controlo Mensal protegido/)).toBeNull();
    expect(window.location.pathname).toBe("/controlos/monthly_checklist");
    fireEvent.click(screen.getByRole("button", { name: "RQ de teste Resp. Qualidade" }));
    expect(screen.getByLabelText("PIN de RQ de teste")).toBeTruthy();
  });

  it("volta ao painel apenas com um perfil validado e conserva a permissão de consulta", () => {
    const page = render(<TestPage />);
    expect(mocks.protectedQuery).not.toHaveBeenCalled();
    mocks.access.data = access({ ...profile, id: 2, role: "viewer" });
    page.rerender(<TestPage />);
    expect(screen.getByText("Controlo Mensal protegido — 2 — consulta")).toBeTruthy();
    expect(mocks.protectedQuery).toHaveBeenCalledTimes(1);
  });

  it("revalida a pequena consulta de sessão ao regressar à janela ou à ligação", () => {
    render(<TestPage />);
    expect(mocks.options).toMatchObject({ refetchOnWindowFocus: true, refetchOnReconnect: true });
    expect(mocks.options.retry(0, { data: { code: "FORBIDDEN" } })).toBe(false);
  });
});
