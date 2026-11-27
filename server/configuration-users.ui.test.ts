import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const page = fs.readFileSync(path.resolve(process.cwd(), "client/src/pages/Configuration.tsx"), "utf8");
const router = fs.readFileSync(path.resolve(process.cwd(), "server/routers/quality.ts"), "utf8");
const panels = fs.readFileSync(path.resolve(process.cwd(), "shared/quality-panel-access.ts"), "utf8");

describe("Configuração de utilizadores e autorizações", () => {
  it("remove os antigos cartões de criação geral e mantém a gestão de utilizadores junto à configuração dos controlos", () => {
    expect(page).not.toContain("Nova área");
    expect(page).not.toContain("Novo plano");
    expect(page).not.toContain("Novo item de checklist");
    expect(page).toContain("Configure os controlos, as áreas e os pontos de verificação e gira os acessos da equipa.");
    expect(page).toContain("<ControlConfigurationPanel />");
    expect(page).toContain("if (!canManage)");
    expect(page).toContain("Área reservada à Responsável de Qualidade");
    expect(page).toContain("Utilizadores e autorizações");
  });

  it("disponibiliza criação de utilizadores e edição explícita de autorização", () => {
    expect(page).toContain("Novo utilizador");
    expect(page).toContain("Tipo de autorização");
    expect(page).toContain("Criar utilizador");
    expect(page).toContain("Técnica/Técnico de Qualidade");
    expect(page).toContain("Responsável de Qualidade");
    expect(page).toContain("Consulta");
    expect(page).toContain("Painéis internos autorizados");
    expect(page).toContain("Painéis externos autorizados");
    expect(panels).toContain("Painel Hoje");
    expect(panels).toContain("Controlos Operacionais");
    expect(panels).not.toContain("I&D — controlo sensorial");
    expect(panels).toContain("Gestão de Ocorrências");
    expect(panels).toContain("I&D · Artisan");
    expect(panels).toContain("Quebras de produção");
    expect(page).toContain("trpc.quality.createPinProfile");
    expect(page).toContain("trpc.quality.updatePinProfileAccess");
    expect(page).toContain("trpc.quality.updatePinProfilePanels");
  });

  it("apresenta o catálogo de colaboradores com criação, edição e eliminação", () => {
    expect(page).toContain("Colaboradores inspecionados");
    expect(page).toContain("Criar colaborador");
    expect(page).toContain("Editar");
    expect(page).toContain("Eliminar");
    expect(page).toContain("Colaboradores eliminados");
    expect(page).toContain("O histórico será preservado.");
    expect(page).toContain("trpc.quality.listBphfInspectionEmployeesAdmin");
    expect(page).toContain("trpc.quality.createBphfInspectionEmployee");
    expect(page).toContain("trpc.quality.updateBphfInspectionEmployee");
    expect(page).toContain("trpc.quality.deleteBphfInspectionEmployee");
  });

  it("limita no servidor a criação e a alteração de autorizações à Responsável de Qualidade", () => {
    expect(router).toContain("createPinProfile: qualityManagerProcedure");
    expect(router).toContain("updatePinProfileAccess: qualityManagerProcedure");
    expect(router).toContain("Tem de permanecer pelo menos uma Responsável de Qualidade ativa.");
    expect(router).toContain("Não pode alterar as suas próprias autorizações a partir desta sessão.");
    expect(router).toContain("updatePinProfilePanels: qualityManagerProcedure");
    expect(router).toContain("A Responsável de Qualidade mantém acesso integral aos painéis.");
    expect(router).toContain("allowedExternalPanels");
  });

  it("apresenta a fusão segura com colaborador correto, pré-visualização e histórico", () => {
    expect(page).toContain("Fundir colaboradores");
    expect(page).toContain("Colaborador correto");
    expect(page).toContain("Pré-visualização");
    expect(page).toContain("Confirmar fusão");
    expect(page).toContain("Histórico de fusões");
    expect(page).toContain("mergeBphfInspectionEmployees");
    expect(page).toContain("previewBphfEmployeeMerge");
    expect(page).toContain("listBphfEmployeeMerges");
  });

  it("protege a gestão do catálogo e elimina logicamente sem apagar o histórico", () => {
    expect(router).toContain("listBphfInspectionEmployeesAdmin: qualityManagerProcedure");
    expect(router).toContain("createBphfInspectionEmployee: qualityManagerProcedure");
    expect(router).toContain("updateBphfInspectionEmployee: qualityManagerProcedure");
    expect(router).toContain("deleteBphfInspectionEmployee: qualityManagerProcedure");
    expect(router).toContain('set({ active: "false", updatedAt: new Date() })');
    expect(page).toContain("Pode ser reativado ao criar com o mesmo nome");
    expect(router).toContain("reactivated: true");
    expect(router).toContain("mergeBphfInspectionEmployees: qualityManagerProcedure");
    expect(router).toContain("previewBphfEmployeeMerge: qualityManagerProcedure");
    expect(router).toContain("sourceEmployeeId");
    expect(router).toContain("targetEmployeeId");
    expect(router).toContain("bphfEmployeeMerges");
    expect(router).toContain("collaboratorMerge");
  });
});
