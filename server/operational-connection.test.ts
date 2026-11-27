import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import {
  createOperationalSessionRecovery,
  isOperationalConnectionError,
  operationalQueryRetryDelay,
  OPERATIONAL_ACCESS_QUERY_KEY,
  refetchFailedOperationalQueryOnFocus,
  retryOperationalQuery,
} from "../client/src/lib/operationalSession";

const clients: QueryClient[] = [];
function client() {
  const value = new QueryClient({ defaultOptions: { queries: {
    retry: retryOperationalQuery,
    retryDelay: () => 0,
    refetchOnWindowFocus: refetchFailedOperationalQueryOnFocus,
    refetchOnReconnect: true,
    gcTime: Infinity,
  } } });
  clients.push(value);
  return value;
}
afterEach(() => { clients.forEach(value => value.clear()); clients.length = 0; vi.restoreAllMocks(); });
const failedFetch = () => TRPCClientError.from(new TypeError("Failed to fetch"));

describe("recuperação limitada de falhas de ligação", () => {
  it("identifica falhas de transporte sem confundir respostas HTTP de autorização ou servidor", () => {
    for (const message of ["Failed to fetch", "Load failed", "Network request failed", "NetworkError when attempting to fetch resource."]) {
      expect(isOperationalConnectionError(new TypeError(message))).toBe(true);
    }
    expect(isOperationalConnectionError(failedFetch())).toBe(true);
    expect(isOperationalConnectionError({ message: "Unknown error", cause: { message: "Failed to fetch" } })).toBe(true);
    expect(isOperationalConnectionError({ message: "Failed to fetch", data: { code: "INTERNAL_SERVER_ERROR" } })).toBe(false);
    expect(isOperationalConnectionError({ message: "Failed to fetch", data: { code: "FORBIDDEN" } })).toBe(false);
    expect(isOperationalConnectionError(new Error("Falha de validação"))).toBe(false);
  });

  it("permite duas repetições de leitura com espera progressiva, sem ciclos infinitos", () => {
    expect(retryOperationalQuery(0, failedFetch())).toBe(true);
    expect(retryOperationalQuery(1, failedFetch())).toBe(true);
    expect(retryOperationalQuery(2, failedFetch())).toBe(false);
    expect(operationalQueryRetryDelay(0)).toBe(1500);
    expect(operationalQueryRetryDelay(1)).toBe(3000);
    expect(operationalQueryRetryDelay(10)).toBe(5000);
    expect(retryOperationalQuery(0, { data: { code: "FORBIDDEN" } })).toBe(false);
    expect(retryOperationalQuery(0, { data: { code: "UNAUTHORIZED" } })).toBe(false);
  });

  it("recupera automaticamente a consulta de acesso depois de duas falhas transitórias", async () => {
    const value = client();
    const read = vi.fn().mockRejectedValueOnce(failedFetch()).mockRejectedValueOnce(failedFetch()).mockResolvedValue({ activeProfile: { id: 1 }, canManage: true });
    const errors: unknown[] = [];
    value.getQueryCache().subscribe(event => {
      if (event.type === "updated" && event.action.type === "error") errors.push(event.query.state.error);
    });
    const data = await value.fetchQuery({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY, queryFn: read });
    expect(read).toHaveBeenCalledTimes(3);
    expect(data).toEqual({ activeProfile: { id: 1 }, canManage: true });
    expect(errors).toEqual([]);
  });

  it("termina após três tentativas e não elimina a sessão nem a cache por falha de transporte", async () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 1 }, canManage: true });
    const protectedKey = [["quality", "monthlyChecklistSavedResults"], { type: "query", input: { factoryId: 1, cycleDate: "2026-11" } }];
    value.setQueryData(protectedKey, { filteredEntries: [{ id: 42 }] });
    const error = failedFetch();
    const read = vi.fn().mockRejectedValue(error);
    await expect(value.fetchQuery({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY, queryFn: read, staleTime: 0 })).rejects.toThrow("Failed to fetch");
    expect(read).toHaveBeenCalledTimes(3);
    expect(createOperationalSessionRecovery(value, vi.fn())(error)).toBe(false);
    expect(value.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: { id: 1 } });
    expect(value.getQueryData(protectedKey)).toEqual({ filteredEntries: [{ id: 42 }] });
    expect(refetchFailedOperationalQueryOnFocus(value.getQueryCache().find({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY })!)).toBe(true);
  });

  it("não recarrega relatórios saudáveis em cada regresso à janela", () => {
    const value = client();
    value.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: { id: 1 }, canManage: false });
    expect(refetchFailedOperationalQueryOnFocus(value.getQueryCache().find({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY })!)).toBe(false);
    expect(value.getDefaultOptions().queries?.refetchOnReconnect).toBe(true);
  });

  it("nunca repete automaticamente uma gravação cuja resposta se perdeu", async () => {
    const value = client();
    const write = vi.fn().mockRejectedValue(failedFetch());
    const mutation = value.getMutationCache().build(value, { mutationFn: write });
    await expect(mutation.execute(undefined)).rejects.toThrow("Failed to fetch");
    expect(write).toHaveBeenCalledTimes(1);
  });
});
