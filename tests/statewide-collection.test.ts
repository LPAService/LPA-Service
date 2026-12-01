import { describe, expect, it } from "vitest";
import { planStatewideCollection, selectCounties, type SummaryRecord } from "@/lib/collector/quotations";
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
});
