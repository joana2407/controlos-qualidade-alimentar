/** Fonte: Checklistsemanal.xlsx, abas F1/F2/F3. Apenas a matriz principal C/NC
 * é incluída: todas as combinações ponto/área com preenchimento preto foram
 * excluídas. O apêndice COVID-19 (S/N/OBS e acompanhamento mensal) não integra
 * este controlo semanal C/NC/N/A. sourceRow conserva a referência à linha.
 */
export type WeeklyChecklistItem = {
  id: string;
  factoryId: number;
  section: string;
  label: string;
  areas: string[];
  sourceRow: number;
};

export const WEEKLY_CHECKLIST_ITEMS: readonly WeeklyChecklistItem[] = [
  {
    "id": "F1-01",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "Conformidade de redes mosquiteiras das janelas e portas (integridade e fixação correta)",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Preparação de Massas T (inc. estufa)",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T",
      "Zona de Embalamento T",
      "Armazém de Cartão (exterior)",
      "Armazém de Embalagens Primárias (contentor exterior)",
      "Zona embalamento de Croutons",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 13
  },
  {
    "id": "F1-02",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "• Os portões exteriores estão devidamente fechados e trancados com ou sem a grade",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T",
      "Armazém de Cartão (exterior)",
      "Armazém de Embalagens Primárias (contentor exterior)",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 14
  },
  {
    "id": "F1-03",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "• A vedação do exterior encontra-se íntegra e sem danos",
    "areas": [
      "Manutenção",
      "Zona Social e Exteriores"
    ],
    "sourceRow": 15
  },
  {
    "id": "F1-04",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "• As salas dos detergentes encontram-se trancadas",
    "areas": [
      "Zona de Lavagem T"
    ],
    "sourceRow": 16
  },
  {
    "id": "F1-05",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "Ausência de detergentes desprotegidos",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Preparação de Massas T (inc. estufa)",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T",
      "Zona de Embalamento T",
      "Armazém de Cartão (exterior)",
      "Armazém de Embalagens Primárias (contentor exterior)",
      "Zona embalamento de Croutons",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 17
  },
  {
    "id": "F1-06",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "• Os produtos de limpeza estão devidamente identificados.",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Preparação de Massas T (inc. estufa)",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T",
      "Zona de Embalamento T",
      "Zona embalamento de Croutons"
    ],
    "sourceRow": 18
  },
  {
    "id": "F1-07",
    "factoryId": 1,
    "section": "FOOD DEFENSE",
    "label": "• Os registos de entrada de visitantes estão a ser devidamente preenchidos e arquivados",
    "areas": [
      "Geral"
    ],
    "sourceRow": 19
  },
  {
    "id": "F1-08",
    "factoryId": 1,
    "section": "HIGIENIZAÇÕES",
    "label": "• As redes mosquiteiras encontram-se sem sujidade acumulada e o registo de limpeza está a ser efetuado",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Preparação de Massas T (inc. estufa)",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T"
    ],
    "sourceRow": 21
  },
  {
    "id": "F1-09",
    "factoryId": 1,
    "section": "HIGIENIZAÇÕES",
    "label": "• A desinfeção das superfícies de trabalho está a ser feita antes do início do turno ou mudança de referência",
    "areas": [
      "Zona de Preparação de Massas T (inc. estufa)"
    ],
    "sourceRow": 22
  },
  {
    "id": "F1-10",
    "factoryId": 1,
    "section": "HIGIENIZAÇÕES",
    "label": "• A limpeza das máquinas de trabalho está a ser efetuada e registada pelo responsável",
    "areas": [
      "Zona de Preparação de Massas T (inc. estufa)"
    ],
    "sourceRow": 23
  },
  {
    "id": "F1-11",
    "factoryId": 1,
    "section": "HIGIENIZAÇÕES",
    "label": "• Os ralos de escoamento encontram-se em bom estado de limpeza e sem obstrução.",
    "areas": [
      "Armazém de Matéria-Prima T",
      "Zona de Preparação de Massas T (inc. estufa)",
      "Zona de Lavagem T",
      "Zona de Tratamento Térmico T",
      "Zona de Arrefecimento T",
      "Zona de Embalamento T",
      "Armazém de Expedição",
      "Manutenção",
      "Zona Social e Exteriores"
    ],
    "sourceRow": 24
  },
  {
    "id": "F1-12",
    "factoryId": 1,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de pessoal está a ser cumprido: troca de vestuário e regras de utilização da bata descartável",
    "areas": [
      "Geral"
    ],
    "sourceRow": 26
  },
  {
    "id": "F1-13",
    "factoryId": 1,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuitos/fluxo das matérias-primas/ material de embalagem está a ser cumprido: receção ocorre nos devidos armazéns e estar a ser feito quando não estão a ocorrer pesagens das matérias primas.",
    "areas": [
      "Armazém de Matéria-Prima T"
    ],
    "sourceRow": 27
  },
  {
    "id": "F1-14",
    "factoryId": 1,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de resíduos (cartão, plástico, lixo comum) está a ser feito corretamente: caixotes do lixo limpos e recolha regular.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 28
  },
  {
    "id": "F1-15",
    "factoryId": 1,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de quebras de produto acabado, produto intermédio, produto não conforme está a ser cumprido e está a ser armazenado no local correto, devidamente identificado.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 29
  },
  {
    "id": "F1-16",
    "factoryId": 1,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Os registos de higienização estão a ser preenchidos e corretamente verificados pelo responsável.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 31
  },
  {
    "id": "F1-17",
    "factoryId": 1,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Estão a ser registados os desvios/incidências e providenciadas ações corretivas em tempo útil.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 32
  },
  {
    "id": "F1-18",
    "factoryId": 1,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O plano de manutenção preventiva está atualizado e encontra-se a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 34
  },
  {
    "id": "F1-19",
    "factoryId": 1,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• A higienização após manutenção preventiva/corretiva de equipamentpos e/ou instalações de trabalho está a ser realizada e registada",
    "areas": [
      "Geral"
    ],
    "sourceRow": 35
  },
  {
    "id": "F1-20",
    "factoryId": 1,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O Plano de calibração e verificação está a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 36
  },
  {
    "id": "F2-01",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "Conformidade de redes mosquiteiras das janelas e portas (integridade e fixação correta)",
    "areas": [
      "Produção SG (inc. estufa)",
      "Armazém de Cartão e Embalagens  SG",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 13
  },
  {
    "id": "F2-02",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "• Os portões exteriores estão devidamente fechados e trancados com ou sem a grade",
    "areas": [
      "Zona de Lavagem  SG",
      "Armazém de Cartão e Embalagens  SG",
      "Armazém de Expedição",
      "Manutenção",
      "Zona Social e Exteriores",
      "Geral"
    ],
    "sourceRow": 14
  },
  {
    "id": "F2-03",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "• A vedação do exterior encontra-se íntegra e sem danos",
    "areas": [
      "Geral"
    ],
    "sourceRow": 15
  },
  {
    "id": "F2-04",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "• As salas dos detergentes encontram-se trancadas",
    "areas": [
      "Geral"
    ],
    "sourceRow": 16
  },
  {
    "id": "F2-05",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "Ausência de detergentes desprotegidos",
    "areas": [
      "Produção SG (inc. estufa)",
      "Zona de Lavagem  SG",
      "Embalagem  SG",
      "Armazém de Cartão e Embalagens  SG"
    ],
    "sourceRow": 17
  },
  {
    "id": "F2-06",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "• Os produtos de limpeza estão devidamente identificados.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 18
  },
  {
    "id": "F2-07",
    "factoryId": 2,
    "section": "FOOD DEFENSE",
    "label": "• Os registos de entrada de visitantes estão a ser devidamente preenchidos e arquivados",
    "areas": [
      "Geral"
    ],
    "sourceRow": 19
  },
  {
    "id": "F2-08",
    "factoryId": 2,
    "section": "HIGIENIZAÇÕES",
    "label": "• As redes mosquiteiras encontram-se sem sujidade acumulada e o registo de limpeza está a ser efetuado",
    "areas": [
      "Produção SG (inc. estufa)"
    ],
    "sourceRow": 21
  },
  {
    "id": "F2-09",
    "factoryId": 2,
    "section": "HIGIENIZAÇÕES",
    "label": "• A desinfeção das superfícies de trabalho está a ser feita antes do início do turno ou mudança de referência",
    "areas": [
      "Produção SG (inc. estufa)",
      "Embalagem  SG"
    ],
    "sourceRow": 22
  },
  {
    "id": "F2-10",
    "factoryId": 2,
    "section": "HIGIENIZAÇÕES",
    "label": "• A limpeza das máquinas de trabalho está a ser efetuada e registada pelo responsável",
    "areas": [
      "Produção SG (inc. estufa)",
      "Embalagem  SG",
      "Armazém de Cartão e Embalagens  SG",
      "Armazém de Expedição",
      "Manutenção",
      "Zona Social e Exteriores",
      "Geral"
    ],
    "sourceRow": 23
  },
  {
    "id": "F2-11",
    "factoryId": 2,
    "section": "HIGIENIZAÇÕES",
    "label": "• Os ralos de escoamento encontram-se em bom estado de limpeza e sem obstrução.",
    "areas": [
      "Produção SG (inc. estufa)",
      "Zona de Lavagem  SG",
      "Embalagem  SG"
    ],
    "sourceRow": 24
  },
  {
    "id": "F2-12",
    "factoryId": 2,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de pessoal está a ser cumprido: troca de vestuário e regras de utilização da bata descartável",
    "areas": [
      "Geral"
    ],
    "sourceRow": 26
  },
  {
    "id": "F2-13",
    "factoryId": 2,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuitos/fluxo das matérias-primas/ material de embalagem está a ser cumprido: receção ocorre nos devidos armazéns e estar a ser feito quando não estão a ocorrer pesagens das matérias primas.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 27
  },
  {
    "id": "F2-14",
    "factoryId": 2,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de resíduos (cartão, plástico, lixo comum) está a ser feito corretamente: caixotes do lixo limpos e recolha regular.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 28
  },
  {
    "id": "F2-15",
    "factoryId": 2,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de quebras de produto acabado, produto intermédio, produto não conforme está a ser cumprido e está a ser armazenado no local correto, devidamente identificado.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 29
  },
  {
    "id": "F2-16",
    "factoryId": 2,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Os registos de higienização estão a ser preenchidos e corretamente verificados pelo responsável.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 31
  },
  {
    "id": "F2-17",
    "factoryId": 2,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Estão a ser registados os desvios/incidências e providenciadas ações corretivas em tempo útil.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 32
  },
  {
    "id": "F2-18",
    "factoryId": 2,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O plano de manutenção preventiva está atualizado e encontra-se a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 34
  },
  {
    "id": "F2-19",
    "factoryId": 2,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• A higienização após manutenção preventiva/corretiva de equipamentpos e/ou instalações de trabalho está a ser realizada e registada",
    "areas": [
      "Geral"
    ],
    "sourceRow": 35
  },
  {
    "id": "F2-20",
    "factoryId": 2,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O Plano de calibração e verificação está a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 36
  },
  {
    "id": "F3-01",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "Conformidade de redes mosquiteiras das janelas e portas (integridade e fixação correta)",
    "areas": [
      "Armazém de Matéria-Prima",
      "Zona de Arrefecimento e embalamento",
      "Armazém de Cartão",
      "Manutenção"
    ],
    "sourceRow": 13
  },
  {
    "id": "F3-02",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "• Os portões exteriores estão devidamente fechados e trancados com ou sem a grade",
    "areas": [
      "Armazém de Matéria-Prima",
      "Zona de pesagens",
      "Zona de Lavagem",
      "Armazém de Cartão",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 14
  },
  {
    "id": "F3-03",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "• A vedação do exterior encontra-se íntegra e sem danos",
    "areas": [
      "Geral"
    ],
    "sourceRow": 15
  },
  {
    "id": "F3-04",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "• As salas dos detergentes encontram-se trancadas",
    "areas": [
      "Geral"
    ],
    "sourceRow": 16
  },
  {
    "id": "F3-05",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "Ausência de detergentes desprotegidos",
    "areas": [
      "Armazém de Matéria-Prima",
      "Zona de pesagens",
      "Zona de Preparação de Massas",
      "Estufas",
      "Zona de Lavagem",
      "Geral"
    ],
    "sourceRow": 17
  },
  {
    "id": "F3-06",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "• Os produtos de limpeza estão devidamente identificados.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 18
  },
  {
    "id": "F3-07",
    "factoryId": 3,
    "section": "FOOD DEFENSE",
    "label": "• Os registos de entrada de visitantes estão a ser devidamente preenchidos e arquivados",
    "areas": [
      "Geral"
    ],
    "sourceRow": 19
  },
  {
    "id": "F3-08",
    "factoryId": 3,
    "section": "HIGIENIZAÇÕES",
    "label": "• As redes mosquiteiras encontram-se sem sujidade acumulada e o registo de limpeza está a ser efetuado",
    "areas": [
      "Armazém de Matéria-Prima",
      "Zona de Arrefecimento e embalamento",
      "Armazém de Cartão",
      "Manutenção"
    ],
    "sourceRow": 21
  },
  {
    "id": "F3-09",
    "factoryId": 3,
    "section": "HIGIENIZAÇÕES",
    "label": "• A desinfeção das superfícies de trabalho está a ser feita antes do início do turno ou mudança de referência",
    "areas": [
      "Zona de pesagens",
      "Zona de Preparação de Massas",
      "Zona de Arrefecimento e embalamento"
    ],
    "sourceRow": 22
  },
  {
    "id": "F3-10",
    "factoryId": 3,
    "section": "HIGIENIZAÇÕES",
    "label": "• A limpeza das máquinas de trabalho está a ser efetuada e registada pelo responsável",
    "areas": [
      "Zona de pesagens",
      "Zona de Preparação de Massas",
      "Zona de Arrefecimento e embalamento"
    ],
    "sourceRow": 23
  },
  {
    "id": "F3-11",
    "factoryId": 3,
    "section": "HIGIENIZAÇÕES",
    "label": "• Os ralos de escoamento encontram-se em bom estado de limpeza e sem obstrução.",
    "areas": [
      "Armazém de Matéria-Prima",
      "Zona de pesagens",
      "Zona de Preparação de Massas",
      "Estufas",
      "Zona de Lavagem",
      "Zona de Tratamento Térmico",
      "Zona de Arrefecimento e embalamento",
      "Armazém de Cartão",
      "Armazém de Expedição",
      "Manutenção"
    ],
    "sourceRow": 24
  },
  {
    "id": "F3-12",
    "factoryId": 3,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de pessoal está a ser cumprido: troca de vestuário e regras de utilização da bata descartável",
    "areas": [
      "Geral"
    ],
    "sourceRow": 26
  },
  {
    "id": "F3-13",
    "factoryId": 3,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuitos/fluxo das matérias-primas/ material de embalagem está a ser cumprido: receção ocorre nos devidos armazéns e estar a ser feito quando não estão a ocorrer pesagens das matérias primas.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 27
  },
  {
    "id": "F3-14",
    "factoryId": 3,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de resíduos (cartão, plástico, lixo comum) está a ser feito corretamente: caixotes do lixo limpos e recolha regular.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 28
  },
  {
    "id": "F3-15",
    "factoryId": 3,
    "section": "CIRCUITOS E FLUXOS",
    "label": "• O circuito de eliminação de quebras de produto acabado, produto intermédio, produto não conforme está a ser cumprido e está a ser armazenado no local correto, devidamente identificado.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 29
  },
  {
    "id": "F3-16",
    "factoryId": 3,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Os registos de higienização estão a ser preenchidos e corretamente verificados pelo responsável.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 31
  },
  {
    "id": "F3-17",
    "factoryId": 3,
    "section": "DOCUMENTAÇÃO E REGISTOS",
    "label": "• Estão a ser registados os desvios/incidências e providenciadas ações corretivas em tempo útil.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 32
  },
  {
    "id": "F3-18",
    "factoryId": 3,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O plano de manutenção preventiva está atualizado e encontra-se a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 34
  },
  {
    "id": "F3-19",
    "factoryId": 3,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• A higienização após manutenção preventiva/corretiva de equipamentpos e/ou instalações de trabalho está a ser realizada e registada",
    "areas": [
      "Geral"
    ],
    "sourceRow": 35
  },
  {
    "id": "F3-20",
    "factoryId": 3,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• O Plano de calibração e verificação está a ser cumprido",
    "areas": [
      "Geral"
    ],
    "sourceRow": 36
  },
  {
    "id": "F3-21",
    "factoryId": 3,
    "section": "MANUTENÇÃO PREVENTIVA",
    "label": "• Os registos de substituição de lâminas das fatiadoras estão a ser registadas pelos responsáveis.",
    "areas": [
      "Geral"
    ],
    "sourceRow": 37
  }
] as const;

export const WEEKLY_CHECKLIST_SECTIONS = ["FOOD DEFENSE", "HIGIENIZAÇÕES", "CIRCUITOS E FLUXOS", "DOCUMENTAÇÃO E REGISTOS", "MANUTENÇÃO PREVENTIVA"] as const;

export function weeklyChecklistItemsForFactory(factoryId: number) {
  return WEEKLY_CHECKLIST_ITEMS.filter(item => item.factoryId === factoryId);
}

/** A descrição integral pertence ao payload; títulos têm o limite SQL de 180.
 * Referências longas usam uma identificação legível e estável, sem cortar texto.
 */
export function weeklyChecklistEntryFields(item: { id: string; section: string; label: string }) {
  return {
    title: item.label.length <= 180
      ? item.label
      : `Controlo Semanal · ${item.id} — ${item.section}`.slice(0, 180),
    weeklyChecklistLabel: item.label,
  };
}

/** Progresso das áreas incluídas no snapshot, pela ordem do catálogo da fábrica.
 * completedSlots deve conter apenas slots persistidos, independentemente de
 * serem C, NC ou N/A; resultados e rascunhos não são inspecionados aqui.
 */
export function weeklyChecklistAreaProgress(
  factoryId: number,
  expectedSlots: Iterable<string>,
  completedSlots: Iterable<string>,
  items?: Array<{ id: string; areas: string[] }>,
): Array<{ area: string; total: number; completed: number; done: boolean }> {
  const expected = new Set(expectedSlots);
  const completed = new Set(completedSlots);
  const areas = new Map<string, { area: string; total: number; completed: number }>();

  for (const item of items ?? weeklyChecklistItemsForFactory(factoryId)) {
    for (const area of item.areas) {
      // Registar todas as áreas primeiro mantém a ordem do catálogo mesmo
      // quando o snapshot só inclui um ponto posterior dessa área.
      let progress = areas.get(area);
      if (!progress) {
        progress = { area, total: 0, completed: 0 };
        areas.set(area, progress);
      }
      const slot = JSON.stringify(["weekly", item.id, area]);
      // A interseção com o catálogo exclui slots inválidos, outras fábricas
      // e células pretas; a interseção com o snapshot exclui pontos novos.
      if (!expected.has(slot)) continue;
      progress.total += 1;
      if (completed.has(slot)) progress.completed += 1;
    }
  }

  return Array.from(areas.values())
    .filter(progress => progress.total > 0)
    .map(progress => ({ ...progress, done: progress.completed === progress.total }));
}

/** Conta áreas (não pontos): só uma área com todos os slots esperados
 * persistidos é concluída; as restantes áreas do snapshot ficam pendentes.
 */
export function weeklyChecklistAreaCounts(
  factoryId: number,
  expectedSlots: Iterable<string>,
  completedSlots: Iterable<string>,
  items?: Array<{ id: string; areas: string[] }>,
): { total: number; completed: number; pending: number } {
  const progress = weeklyChecklistAreaProgress(factoryId, expectedSlots, completedSlots, items);
  const completed = progress.filter(area => area.done).length;
  return { total: progress.length, completed, pending: progress.length - completed };
}
