import type { Server } from "node:http";
import type { HmrOptions, Plugin } from "vite";

/** Express owns the real listening port. A non-zero clientPort suppresses
 * Vite's direct localhost:5173 fallback; the plugin below resolves the actual
 * browser-facing port (HTTPS proxy or local HTTP) without environment flags.
 */
export function developmentHmrOptions(server: Server): HmrOptions {
  return { server, path: "/__vite_hmr", clientPort: 443 };
}

export const SAME_ORIGIN_HMR_PORT = 'const hmrPort = Number(importMetaUrl.port || (importMetaUrl.protocol === "https:" ? 443 : 80));';

/** Only the Vite 7 development client is transformed. Production assets,
 * application modules, API calls and HMR authentication tokens are untouched.
 * Vite's own client keeps protocol/hostname inference and reconnection logic.
 */
export function sameOriginHmrClientPlugin(): Plugin {
  return {
    name: "qualicontrol-same-origin-hmr",
    enforce: "post",
    transform(code, id) {
      const modulePath = id.split("?")[0].replace(/\\/g, "/");
      if (!modulePath.endsWith("/vite/dist/client/client.mjs")) return;
      const declaration = /const hmrPort = [^;\n]+;/;
      if (!declaration.test(code)) throw new Error("A configuração HMR deve ser revista para esta versão do cliente Vite.");
      return code.replace(declaration, SAME_ORIGIN_HMR_PORT);
    },
  };
}
