import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { GRANDE_BH_COUNTIES, GRANDE_BH_FILTER, grandeBhCondition, normalizeCityName } from "@/lib/regions";
import mg from "@/lib/collector/mg-counties.json";

describe("GRANDE BH", () => {
  it("casa as 11 cidades pelos ids do portal", () => {
    const matched = GRANDE_BH_COUNTIES.map((c) => {
      const hit = mg.counties.find((k) => normalizeCityName(k.name) === normalizeCityName(c.name));
      return { want: c.idCounty, got: hit?.idCounty };
    });
    console.log("ids casados:", GRANDE_BH_COUNTIES.map((c) => `${c.idCounty}:${c.name}`).join(", "));
    expect(GRANDE_BH_COUNTIES).toHaveLength(11);
    for (const m of matched) expect(m.got).toBe(m.want);
    expect(GRANDE_BH_FILTER).toBe("GRANDE BH");
  });

  it("condicao SQL ignora acento e caixa, mantem so as 11", async () => {
    const names = ["BELO HORIZONTE", "mário campos", "Ibirité", "Ribeirão das Neves", "Mateus Leme", "Araxá", "Uberaba"];
    const values = sql.join(names.map((n) => sql`(${n})`), sql`, `);
    const r = await db.execute<{ n: string }>(
      sql`select n from (values ${values}) as t(n) where ${grandeBhCondition(sql`n`)}`
    );
    expect(r.rows.map((x) => x.n)).toEqual(names.slice(0, 5));
  });
});
