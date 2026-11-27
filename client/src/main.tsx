import { trpc } from "@/lib/trpc";
import { COOKIE_NAME, UNAUTHED_ERR_MSG } from '@shared/const';
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink, TRPCClientError } from "@trpc/client";
import { createRoot } from "react-dom/client";
import superjson from "superjson";
import App from "./App";
import { startLogin } from "./const";
import { initialiseOfflineIncidenceSync } from "./lib/offlineIncidences";
import { createOperationalProfileCacheGuard, createOperationalSessionRecovery, operationalQueryRetryDelay, OPERATIONAL_SESSION_EXPIRED_EVENT, refetchFailedOperationalQueryOnFocus, retryOperationalQuery } from "./lib/operationalSession";
import "./index.css";

type DeferredInstallPrompt = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

declare global {
  interface Window {
    __qualicontrolInstallPrompt?: DeferredInstallPrompt;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    window.__qualicontrolInstallPrompt = event as DeferredInstallPrompt;
    window.dispatchEvent(new Event("qualicontrol-install-available"));
  });
  window.addEventListener("appinstalled", () => {
    window.__qualicontrolInstallPrompt = undefined;
  });

  if ("serviceWorker" in navigator) {
    let isRefreshingForNewWorker = false;
    navigator.serviceWorker.ready
      .then((registration) => registration.update())
      .catch(() => undefined);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (isRefreshingForNewWorker) return;
      isRefreshingForNewWorker = true;
      window.location.reload();
    });
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Os painéis operacionais invalidam explicitamente estas queries após
      // mutações; entre navegações não é necessário repetir leituras estáveis.
      staleTime: 30_000,
      gcTime: 10 * 60_000,
      refetchOnWindowFocus: refetchFailedOperationalQueryOnFocus,
      refetchOnReconnect: true,
      retry: retryOperationalQuery,
      retryDelay: operationalQueryRetryDelay,
    },
  },
});

const recoverOperationalSession = createOperationalSessionRecovery(queryClient, () => {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OPERATIONAL_SESSION_EXPIRED_EVENT));
});
const guardOperationalProfileCache = createOperationalProfileCacheGuard(queryClient);

const redirectToLoginIfUnauthorized = (error: unknown) => {
  if (!(error instanceof TRPCClientError)) return;
  if (typeof window === "undefined") return;

  const isUnauthorized = error.message === UNAUTHED_ERR_MSG;

  if (!isUnauthorized) return;

  startLogin();
};

queryClient.getQueryCache().subscribe(event => {
  if (event.type === "updated" && event.action.type === "success") {
    guardOperationalProfileCache(event.query);
  }
  if (event.type === "updated" && event.action.type === "error") {
    const error = event.query.state.error;
    if (recoverOperationalSession(error)) return;
    redirectToLoginIfUnauthorized(error);
    console.error("[API Query Error]", error);
  }
});

queryClient.getMutationCache().subscribe(event => {
  if (event.type === "updated" && event.action.type === "error") {
    const error = event.mutation.state.error;
    if (recoverOperationalSession(error)) return;
    redirectToLoginIfUnauthorized(error);
    console.error("[API Mutation Error]", error);
  }
});

const trpcClient = trpc.createClient({
  links: [
    httpBatchLink({
      url: "/api/trpc",
      transformer: superjson,
      headers() {
        // Preview auto-login fallback: when the browser blocks iframe cookies
        // (Safari ITP / private browsing / WebView), the runtime mirrors the
        // session into sessionStorage so we can forward it as a Bearer token.
        // The regular OAuth cookie flow keeps working and takes priority server-side.
        try {
          const raw = sessionStorage.getItem("manus-cookie");
          if (raw) {
            const prefix = `${COOKIE_NAME}=`;
            const pair = raw.split(";").find(s => s.trim().startsWith(prefix));
            const token = pair?.trim().slice(prefix.length);
            if (token) {
              return { Authorization: `Bearer ${token}` };
            }
          }
        } catch {
          // sessionStorage unavailable
        }
        return {};
      },
      fetch(input, init) {
        return globalThis.fetch(input, {
          ...(init ?? {}),
          credentials: "include",
        });
      },
    }),
  ],
});

initialiseOfflineIncidenceSync();

createRoot(document.getElementById("root")!).render(
  <trpc.Provider client={trpcClient} queryClient={queryClient}>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </trpc.Provider>
);
