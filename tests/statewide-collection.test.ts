import { describe, expect, it } from "vitest";
import {
  buildQuotationExternalId,
  collectOpenQuotationsWithClient,
  planStatewideCollection,
  selectCounties,
  type QuotationRepository,
  type SummaryRecord
} from "@/lib/collector/quotations";
import mgCounties from "@/lib/collector/mg-counties.json";
import rmbhCounties from "@/lib/collector/rmbh-counties.json";

const rec = (idBudget: number, idCounty: number, countyName: string) =>
  ({ idSubprogram: 1, idSchool: idBudget, idBudget, idCounty, countyName }) as SummaryRecord;

describe("coleta estadual", () => {
  it("lista de MG tem 852 municipios e cobre toda a RMBH coletada", () => {
    expect(mgCounties.counties).toHaveLength(852);
    const ids = new Set(mgCounties.counties.map((county) => county.idCounty));
    expect(rmbhCounties.collected.every((county) => ids.has(county.idCounty))).toBe(true);
  });

  it("selectCounties aceita municipio fora da RMBH", () => {
    expect(selectCounties("Abaeté")).toEqual([{ idCounty: 2726, name: "Abaeté" }]);
  });

  it("agrupa por municipio, tier1 primeiro, e atende paginas sem chamar a API", async () => {
    const records = [rec(1, 2726, "Abaeté"), rec(2, 2546, "Belo Horizonte"), rec(3, 2726, "Abaeté"), rec(4, 2725, "Abadia dos Dourados")];
    const plan = await planStatewideCollection(records, {
      listCountiesWithOpenQuotations: async () => [{ idCounty: 9999, name: "So no banco" }]
    });
    expect(plan.counties.map((county) => county.name)).toEqual(["Belo Horizonte", "Abadia dos Dourados", "Abaeté", "So no banco"]);
    const client = plan.client({ getBudgetDetail: async () => ({}) as never, listBudgetItems: async () => ({ data: [] }) as never });
    const page1 = await client.listOpenQuotations({ idCounty: 2726, name: "Abaeté" }, 1, 1);
    const page2 = await client.listOpenQuotations({ idCounty: 2726, name: "Abaeté" }, 2, 1);
    expect(page1.data.map((record) => record.idBudget)).toEqual([1]);
    expect(page2.data.map((record) => record.idBudget)).toEqual([3]);
    expect(page1.meta?.totalPages).toBe(2);
    // municipio so no banco: listagem vazia => coleta reconcilia e fecha o que sumiu
    expect((await client.listOpenQuotations({ idCounty: 9999, name: "x" }, 1)).data).toEqual([]);
  });

  it("coloca primeiro os municipios com cotacao nova/alterada: BH nao espera o rodizio do estado", async () => {
    const at = (idBudget: number, idCounty: number, countyName: string, dtProposalSubmission: string) =>
      ({ ...rec(idBudget, idCounty, countyName), dtProposalSubmission }) as SummaryRecord;
    const records = [
      at(1, 2725, "Abadia dos Dourados", "2026-12-20T12:00:00Z"), // sem pendencia
      at(2, 2546, "Belo Horizonte", "2026-12-12T12:00:00Z"), // pendente (tier1)
      at(3, 2726, "Abaeté", "2026-12-09T12:00:00Z"), // pendente, vence antes
      at(4, 2800, "Zzz", "2026-12-15T12:00:00Z") // pendente
    ];
    const pending = new Set(["1-2-2", "1-3-3", "1-4-4"]);
    const plan = await planStatewideCollection(records, {
      listPendingExternalIds: async (listed) => new Set(listed.map(buildQuotationExternalId).filter((id) => pending.has(id)))
    });
    // tier1 pendente, depois pendentes por prazo mais proximo, por ultimo o que ja esta em dia
    expect(plan.counties.map((county) => county.name)).toEqual(["Belo Horizonte", "Abaeté", "Zzz", "Abadia dos Dourados"]);
  });

  it("processa varias cotacoes do municipio em paralelo (varredura estadual nao cabe em 1 por vez)", async () => {
    const records = [1, 2, 3, 4, 5, 6].map((id) => rec(id, 2546, "Belo Horizonte"));
    let inFlight = 0;
    let maxInFlight = 0;
    const client = {
      async listOpenQuotations() {
        return { data: records, meta: { totalPages: 1 } } as never;
      },
      async getBudgetDetail() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return {} as never;
      },
      async listBudgetItems() {
        return { data: [], meta: { totalPages: 1 } } as never;
      }
    };
    const repo: QuotationRepository = {
      startRun: async () => 1,
      finishRun: async () => undefined,
      getResumeCursor: async () => null,
      saveCursor: async () => undefined,
      shouldFetchQuotation: async () => true,
      upsertQuotation: async () => "new",
      reconcileCountyListing: async () => 0
    };
    const result = await collectOpenQuotationsWithClient(client, repo, {
      counties: [{ idCounty: 2546, name: "Belo Horizonte" }],
      concurrency: 3,
      sleepFn: async () => undefined
    });
    expect(result.newCount).toBe(6);
    expect(result.fetchedCount).toBe(6);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });
});
