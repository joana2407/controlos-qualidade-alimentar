import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  createOperationalSessionRecovery,
  isOperationalSessionError,
  isProfileScopedQuery,
  OPERATIONAL_ACCESS_QUERY_KEY,
  OPERATIONAL_SESSION_REQUIRED_MESSAGE,
  retryOperationalQuery,
} from "../client/src/lib/operationalSession";

const clients: QueryClient[] = [];
function client() {
  const value = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(value);
  return value;
}
const sessionError = () => ({ message: OPERATIONAL_SESSION_REQUIRED_MESSAGE, data: { code: "FORBIDDEN" } });
const privateKey = [["quality", "monthlyChecklistSavedResults"], { type: "query", input: { factoryId: 1, month: "2026-11" } }];
const waitForRecovery = async () => { await new Promise(resolve => setTimeout(resolve, 0)); };
afterEach(() => { clients.forEach(value => value.clear()); clients.length = 0; vi.restoreAllMocks(); });

describe("recuperação da sessão operacional", () => {
  it("identifica apenas a mensagem e o código de sessão PIN em falta", () => {
    expect(isOperationalSessionError(sessionError())).toBe(true);
    expect(isOperationalSessionError({ ...sessionError(), data: { code: "UNAUTHORIZED" } })).toBe(true);
    expect(isOperationalSessionError({ message: OPERATIONAL_SESSION_REQUIRED_MESSAGE, data: { code: "INTERNAL_SERVER_ERROR" } })).toBe(false);
    expect(isOperationalSessionError({ message: "Apenas a Responsável de Qualidade pode executar esta ação.", data: { code: "FORBIDDEN" } })).toBe(false);
    expect(isOperationalSessionError(new Error("PIN incorreto."))).toBe(false);
    expect(isOperationalSessionError(null)).toBe(false);
  });

  it("não repete pedidos de autorização nem confunde falhas transitórias com sessão terminada", () => {
    expect(retryOperationalQuery(0, sessionError())).toBe(false);
    expect(retryOperationalQuery(0, { data: { code: "UNAUTHORIZED" } })).toBe(false);
    expect(retryOperationalQuery(0, { data: { code: "FORBIDDEN" }, message: "Permissão insuficiente" })).toBe(false);
    expect(retryOperationalQuery(0, new Error("Falha de rede"))).toBe(true);
    expect(retryOperationalQuery(1, new Error("Falha de rede"))).toBe(false);
  });

  it("distingue a consulta pública das consultas dependentes do perfil", () => {
    expect(isProfileScopedQuery({ queryKey: privateKey })).toBe(true);
    expect(isProfileScopedQuery({ queryKey: [["controlConfiguration", "catalog"], { type: "query" }] })).toBe(true);
    expect(isProfileScopedQuery({ queryKey: [["occurrences", "access"], { type: "query" }] })).toBe(true);
    expect(isProfileScopedQuery({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY })).toBe(false);
    expect(isProfileScopedQuery({ queryKey: [["auth", "me"]] })).toBe(false);
    expect(isProfileScopedQuery({ queryKey: ["unrelated"] })).toBe(false);
  });

  it("bloqueia imediatamente o perfil cacheado e preserva a lista de perfis para nova entrada", async () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 1, role: "manager" }, canManage: true, profiles: [{ id: 1, name: "RQ" }], needsInitialSetup: false });
    value.setQueryData(privateKey, { filteredEntries: [{ id: 42, notes: "Dados do perfil anterior" }] });
    value.setQueryData([["auth", "me"]], { id: 123 });
    const notify = vi.fn();
    const invalidate = vi.spyOn(value, "invalidateQueries");
    const recover = createOperationalSessionRecovery(value, notify);
    expect(recover(sessionError())).toBe(true);
    expect(value.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: null, canManage: false, profiles: [{ id: 1, name: "RQ" }] });
    await waitForRecovery();
    expect(value.getQueryData(privateKey)).toBeUndefined();
    expect(value.getQueryData([["auth", "me"]])).toEqual({ id: 123 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY, exact: true });
  });

  it("agrega múltiplos erros do mesmo lote sem repetir recuperação ou pedidos públicos", async () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 2 }, canManage: false });
    const notify = vi.fn();
    const invalidate = vi.spyOn(value, "invalidateQueries");
    const recover = createOperationalSessionRecovery(value, notify);
    recover(sessionError()); recover(sessionError()); recover(sessionError());
    await waitForRecovery();
    recover(sessionError());
    expect(notify).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("não termina a sessão por uma negação legítima de permissões de RQ", async () => {
    const value = client();
    const access = { activeProfile: { id: 3, role: "technician" }, canManage: false };
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, access);
    value.setQueryData(privateKey, { result: "C" });
    const notify = vi.fn();
    expect(createOperationalSessionRecovery(value, notify)({ message: "Apenas a Responsável de Qualidade pode executar esta ação.", data: { code: "FORBIDDEN" } })).toBe(false);
    await waitForRecovery();
    expect(value.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toEqual(access);
    expect(value.getQueryData(privateKey)).toEqual({ result: "C" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("cancela pedidos privados em curso antes de descartar os resultados do perfil anterior", async () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 3 }, canManage: false });
    let aborted = false;
    const pending = value.fetchQuery({ queryKey: privateKey, queryFn: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelado")); });
    }) }).catch(() => undefined);
    createOperationalSessionRecovery(value, vi.fn())(sessionError());
    await pending;
    await waitForRecovery();
    expect(aborted).toBe(true);
    expect(value.getQueryData(privateKey)).toBeUndefined();
  });

  it("permite uma nova recuperação depois de uma entrada PIN confirmada pelo servidor", async () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 1 }, canManage: true });
    const notify = vi.fn();
    const recover = createOperationalSessionRecovery(value, notify);
    recover(sessionError());
    await waitForRecovery();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 2 }, canManage: false });
    recover(sessionError());
    await waitForRecovery();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(value.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: null });
  });
});
