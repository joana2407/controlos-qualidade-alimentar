import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { developmentHmrOptions, sameOriginHmrClientPlugin, SAME_ORIGIN_HMR_PORT } from "./development-hmr";

const mocks = vi.hoisted(() => ({ createViteServer: vi.fn() }));
vi.mock("vite", () => ({ createServer: mocks.createViteServer }));
vi.mock("../vite.config", () => ({ default: { root: "/test/client", plugins: [{ name: "existing-plugin" }], base: "/" } }));
import { setupVite } from "./_core/vite";

afterEach(() => { vi.clearAllMocks(); });
const clientId = "/project/node_modules/vite/dist/client/client.mjs";
const transform = (code: string, id = clientId) =>
  (sameOriginHmrClientPlugin().transform as (code: string, id: string) => string | undefined)(code, id);

describe("WebSocket same-origin da pré-visualização Vite 7", () => {
  it("partilha o servidor HTTP com caminho dedicado e impede o fallback direto para localhost:5173", () => {
    const server = createServer();
    expect(developmentHmrOptions(server)).toEqual({ server, path: "/__vite_hmr", clientPort: 443 });
    expect(developmentHmrOptions(server)).not.toHaveProperty("host");
    expect(developmentHmrOptions(server)).not.toHaveProperty("port");
    expect(developmentHmrOptions(server)).not.toHaveProperty("protocol");
  });

  it.each([
    ["https://3000-preview.example/@vite/client", 443],
    ["http://localhost:3000/@vite/client", 3000],
    ["http://127.0.0.1:3010/@vite/client", 3010],
    ["https://preview.example:8443/@vite/client", 8443],
    ["http://dev.example/@vite/client", 80],
  ])("infere a porta do navegador em %s sem depender de variáveis de ambiente", (url, expected) => {
    const evaluate = new Function("importMetaUrl", `${SAME_ORIGIN_HMR_PORT}; return hmrPort;`);
    expect(evaluate(new URL(url))).toBe(expected);
    expect(evaluate(new URL(url))).toBeTruthy();
  });

  it("altera apenas a declaração de porta do cliente, conservando protocolo, hostname, token e reconexão", () => {
    const source = 'const socketProtocol = null;\nconst hmrPort = 443;\nconst socketHost = `${importMetaUrl.hostname}:${hmrPort}`;\nconst wsToken = "unchanged";\nif (!hmrPort) { fallback(); }';
    expect(transform(source)).toBe(source.replace("const hmrPort = 443;", SAME_ORIGIN_HMR_PORT));
    expect(transform("const hmrPort = __HMR_PORT__;")).toBe(SAME_ORIGIN_HMR_PORT);
    expect(sameOriginHmrClientPlugin().enforce).toBe("post");
  });

  it("não altera módulos da aplicação, bundles de produção ou outras bibliotecas", () => {
    for (const id of ["/project/client/src/main.tsx", "/project/dist/public/assets/main.js", "/project/node_modules/other/client.mjs"]) {
      expect(transform("const hmrPort = 443;", id)).toBeUndefined();
    }
    expect(transform("const hmrPort = null;", `${clientId}?v=123`)).toBe(SAME_ORIGIN_HMR_PORT);
  });

  it("é compatível com a declaração de porta do cliente Vite realmente instalado", () => {
    const require = createRequire(import.meta.url);
    const file = path.resolve(path.dirname(require.resolve("vite")), "../client/client.mjs");
    const source = readFileSync(file, "utf8");
    expect(source).toMatch(/const hmrPort = [^;\n]+;/);
    expect(transform(source, file)).toContain(SAME_ORIGIN_HMR_PORT);
  });

  it("pede revisão explícita se uma futura versão alterar a estrutura do cliente Vite", () => {
    expect(() => transform("const newHmrImplementation = 1;")).toThrow("A configuração HMR deve ser revista");
  });

  it("instala o plugin e as opções no createViteServer realmente chamado pelo middleware", async () => {
    const middlewares = vi.fn();
    mocks.createViteServer.mockResolvedValue({ middlewares });
    const app = express();
    const server = createServer(app);
    await setupVite(app, server);
    expect(mocks.createViteServer).toHaveBeenCalledTimes(1);
    expect(mocks.createViteServer).toHaveBeenCalledWith(expect.objectContaining({
      configFile: false,
      appType: "custom",
      root: "/test/client",
      plugins: [expect.objectContaining({ name: "existing-plugin" }), expect.objectContaining({ name: "qualicontrol-same-origin-hmr" })],
      server: expect.objectContaining({ middlewareMode: true, hmr: { server, path: "/__vite_hmr", clientPort: 443 } }),
    }));
    expect(app._router.stack.some((layer: any) => layer.handle === middlewares)).toBe(true);
  });
});
