import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import {
  createOperationalProfileCacheGuard,
  createOperationalSessionRecovery,
  OPERATIONAL_ACCESS_QUERY_KEY,
  OPERATIONAL_SESSION_REQUIRED_MESSAGE,
} from "../client/src/lib/operationalSession";

const protectedKey = [["quality", "monthlyChecklistSavedResults"], { type: "query", input: { factoryId: 1, cycleDate: "2026-11" } }];
const clients: QueryClient[] = [];
function guardedClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  clients.push(client);
  const guard = createOperationalProfileCacheGuard(client);
  client.getQueryCache().subscribe(event => {
    if (event.type === "updated" && event.action.type === "success") guard(event.query);
  });
  return client;
}
function setAccess(client: QueryClient, profileId: number | null, canManage = false) {
  client.setQueryData(OPERATIONAL_ACCESS_QUERY_KEY, { activeProfile: profileId === null ? null : { id: profileId }, canManage, profiles: [{ id: 1 }, { id: 2 }] });
}
afterEach(() => { clients.forEach(client => client.clear()); clients.length = 0; vi.restoreAllMocks(); });

describe("cache por perfil operacional confirmado", () => {
  it("não descarta resultados quando a revalidação confirma o mesmo perfil", () => {
    const client = guardedClient();
    setAccess(client, 1);
    client.setQueryData(protectedKey, { results: [{ id: 10 }] });
    setAccess(client, 1);
    expect(client.getQueryData(protectedKey)).toEqual({ results: [{ id: 10 }] });
  });

  it("descarta a cache imediatamente quando a consulta pública deteta expiração ou saída", () => {
    const client = guardedClient();
    setAccess(client, 1);
    client.setQueryData(protectedKey, { results: [{ id: 10 }] });
    setAccess(client, null);
    expect(client.getQueryData(protectedKey)).toBeUndefined();
    expect(client.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: null });
    setAccess(client, 2);
    expect(client.getQueryData(protectedKey)).toBeUndefined();
  });

  it("remove consultas de todas as áreas protegidas ao mudar o perfil, mantendo acesso público e OAuth", () => {
    const client = guardedClient();
    setAccess(client, 1, true);
    const catalogKey = [["controlConfiguration", "catalog"], { type: "query" }];
    const occurrencesKey = [["occurrences", "access"], { type: "query" }];
    const authKey = [["auth", "me"], { type: "query" }];
    client.setQueryData(protectedKey, { managerOnly: true });
    client.setQueryData(catalogKey, { revision: 7 });
    client.setQueryData(occurrencesKey, { scope: "all" });
    client.setQueryData(authKey, { id: 123 });
    setAccess(client, 2);
    expect(client.getQueryData(protectedKey)).toBeUndefined();
    expect(client.getQueryData(catalogKey)).toBeUndefined();
    expect(client.getQueryData(occurrencesKey)).toBeUndefined();
    expect(client.getQueryData(authKey)).toEqual({ id: 123 });
    expect(client.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: { id: 2 }, canManage: false });
  });

  it("não remove resultados recém-carregados do perfil seguinte numa microtarefa tardia", async () => {
    const client = guardedClient();
    setAccess(client, 1);
    client.setQueryData(protectedKey, { owner: 1 });
    setAccess(client, null);
    setAccess(client, 2);
    client.setQueryData(protectedKey, { owner: 2 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(client.getQueryData(protectedKey)).toEqual({ owner: 2 });
  });

  it("ignora atualizações bem-sucedidas de outras consultas", () => {
    const client = guardedClient();
    setAccess(client, 1);
    client.setQueryData(protectedKey, { results: [{ id: 10 }] });
    client.setQueryData([["auth", "me"], { type: "query" }], { activeProfile: null });
    expect(client.getQueryData(protectedKey)).toEqual({ results: [{ id: 10 }] });
  });

  it("integra o erro tRPC real com a limpeza da cache e uma única recuperação por lote", async () => {
    const client = guardedClient();
    setAccess(client, 1, true);
    client.setQueryData(protectedKey, { results: [{ id: 10 }] });
    const error = TRPCClientError.from({ error: { message: OPERATIONAL_SESSION_REQUIRED_MESSAGE, code: -32003, data: { code: "FORBIDDEN", httpStatus: 403 } } });
    const notify = vi.fn();
    const recover = createOperationalSessionRecovery(client, notify);
    expect(recover(error)).toBe(true);
    expect(recover(error)).toBe(true);
    expect(client.getQueryData(protectedKey)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: null, canManage: false });
  });
});

describe("corridas da recuperação operacional", () => {
  it("não limpa dados do perfil novo depois de aguardar o cancelamento do perfil antigo", async () => {
    const client = guardedClient();
    setAccess(client, 1);
    client.setQueryData(protectedKey, { owner: 1 });
    let finishCancellation!: () => void;
    const cancelled = new Promise<void>(resolve => { finishCancellation = resolve; });
    vi.spyOn(client, "cancelQueries").mockReturnValue(cancelled);
    const notify = vi.fn();
    const recover = createOperationalSessionRecovery(client, notify);
    const error = { message: OPERATIONAL_SESSION_REQUIRED_MESSAGE, data: { code: "FORBIDDEN" } };
    recover(error);
    expect(client.getQueryData(protectedKey)).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
    setAccess(client, 2);
    client.setQueryData(protectedKey, { owner: 2 });
    finishCancellation();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(client.getQueryData(protectedKey)).toEqual({ owner: 2 });
    expect(client.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: { id: 2 } });
  });

  it("uma falha na revalidação não recupera o perfil antigo nem os seus dados", async () => {
    const client = guardedClient();
    setAccess(client, 1, true);
    client.setQueryData(protectedKey, { owner: 1 });
    vi.spyOn(client, "invalidateQueries").mockRejectedValue(new Error("Ligação indisponível"));
    createOperationalSessionRecovery(client, vi.fn())({ message: OPERATIONAL_SESSION_REQUIRED_MESSAGE, data: { code: "FORBIDDEN" } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(client.getQueryData(protectedKey)).toBeUndefined();
    expect(client.getQueryData(OPERATIONAL_ACCESS_QUERY_KEY)).toMatchObject({ activeProfile: null, canManage: false });
  });
});
