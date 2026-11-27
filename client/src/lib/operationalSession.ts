import type { Query, QueryClient } from "@tanstack/react-query";

export const OPERATIONAL_SESSION_EXPIRED_EVENT = "qualicontrol-operational-session-expired";
export const OPERATIONAL_SESSION_REQUIRED_MESSAGE = "Selecione o perfil operacional e introduza o respetivo PIN.";
export const OPERATIONAL_SESSION_NOTICE = "A sessão operacional terminou ou deixou de estar disponível. Selecione o perfil e introduza novamente o PIN para continuar nesta página.";
export const OPERATIONAL_ACCESS_QUERY_KEY = [["quality", "accessStatus"], { type: "query" }] as const;

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { data?: { code?: unknown }; code?: unknown };
  const code = value.data?.code ?? value.code;
  return typeof code === "string" ? code : undefined;
}

export function isOperationalSessionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const message = (error as { message?: unknown }).message;
  const code = errorCode(error);
  return message === OPERATIONAL_SESSION_REQUIRED_MESSAGE &&
    (code === "FORBIDDEN" || code === "UNAUTHORIZED");
}

export function retryOperationalQuery(failureCount: number, error: unknown): boolean {
  const code = errorCode(error);
  if (code === "FORBIDDEN" || code === "UNAUTHORIZED") return false;
  if (isOperationalConnectionError(error)) return failureCount < 2;
  return failureCount < 1;
}

export function isOperationalConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object" || errorCode(error)) return false;
  const value = error as { message?: unknown; cause?: { message?: unknown } };
  return [value.message, value.cause?.message].some(message =>
    typeof message === "string" && /^(failed to fetch|fetch failed|load failed|network request failed|networkerror when attempting to fetch resource\.?)$/i.test(message.trim())
  );
}

export function operationalQueryRetryDelay(attemptIndex: number): number {
  return Math.min(1_500 * 2 ** attemptIndex, 5_000);
}

/** Stable pages should not refetch all historical reports on every focus, but
 * failed reads should resume when returning to the tab. Mutations never use
 * this policy: retrying a write after a lost response could create duplicates.
 */
export function refetchFailedOperationalQueryOnFocus(query: Pick<Query, "state">): boolean {
  return query.state.status === "error";
}

export function isProfileScopedQuery(query: Pick<Query, "queryKey">): boolean {
  const path = query.queryKey[0];
  if (!Array.isArray(path)) return false;
  return (path[0] === "quality" && path[1] !== "accessStatus") ||
    path[0] === "controlConfiguration" || path[0] === "occurrences";
}

type CachedAccess = { activeProfile: unknown | null; canManage: boolean; [key: string]: unknown };

/** Public access revalidation may notice expiry before any protected request
 * fails. Also discard private results on normal logout or a profile switch.
 * Clear synchronously so a freshly confirmed profile cannot see old cache.
 */
export function createOperationalProfileCacheGuard(client: QueryClient) {
  let previousProfileId: number | null | undefined;
  return (query: Pick<Query, "queryKey" | "state">) => {
    const path = query.queryKey[0];
    if (!Array.isArray(path) || path.length !== 2 || path[0] !== "quality" || path[1] !== "accessStatus") return;
    const access = query.state.data as CachedAccess | undefined;
    if (!access) return;
    const profileId = (access.activeProfile as { id?: number } | null)?.id ?? null;
    const changed = previousProfileId !== undefined && previousProfileId !== profileId;
    previousProfileId = profileId;
    if (!changed) return;
    void client.cancelQueries({ predicate: isProfileScopedQuery }, { silent: true }).catch(() => undefined);
    client.removeQueries({ predicate: isProfileScopedQuery });
  };
}

/** Recover a lost PIN session, never a normal permission denial or invalid PIN.
 * The public access query is retained; private results from the old profile are
 * cancelled and discarded before another profile can enter. No cookie/token is
 * created here, and the server remains the authority on valid sessions.
 */
export function createOperationalSessionRecovery(client: QueryClient, notify: () => void) {
  let recovering = false;
  return (error: unknown): boolean => {
    if (!isOperationalSessionError(error)) return false;
    const current = client.getQueryData<CachedAccess>(OPERATIONAL_ACCESS_QUERY_KEY);
    if (recovering || (current && !current.activeProfile)) return true;
    recovering = true;
    client.setQueryData<CachedAccess>(OPERATIONAL_ACCESS_QUERY_KEY, previous => previous ?
      { ...previous, activeProfile: null, canManage: false } : previous);
    void (async () => {
      try {
        const cancellation = client.cancelQueries({ predicate: isProfileScopedQuery }, { silent: true });
        client.removeQueries({ predicate: isProfileScopedQuery });
        notify();
        // Removal is synchronous: a later PIN login must not lose its new
        // results while we wait for cancellation of requests from the old one.
        await cancellation;
        // Refetch only the small public access query. Protected queries must wait
        // for the layout to mount them again after a server-confirmed PIN login.
        await client.invalidateQueries({ queryKey: OPERATIONAL_ACCESS_QUERY_KEY, exact: true });
      } finally {
        recovering = false;
      }
    })().catch(() => {
      // The layout exposes access-query failures with a retry action. Do not
      // resurrect a cached profile or leave an unhandled rejection on recovery.
    });
    return true;
  };
}
