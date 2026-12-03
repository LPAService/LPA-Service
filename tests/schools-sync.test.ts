import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildQuotationRecord,
  DrizzleQuotationRepository
} from "@/lib/collector/quotations";
import { syncSchoolsFromPortal, type SchoolsSyncClient } from "@/lib/collector/schools-sync";
import * as schema from "@/lib/db/schema";

const databaseUrl =
  process.env.TEST_DATABASE_URL ?? "postgres://lpa:lpa@localhost:5432/lpa_leo_test";
const dbTestLockKey = 941_445_031;

type Filters = Awaited<ReturnType<SchoolsSyncClient["getPortalFilters"]>>;

describe("cadastro de escolas de Minas inteira (Postgres real)", () => {
  const originalScope = process.env.SCOPE_REGION;
  let pool: Pool;
  let database: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    process.env.SCOPE_REGION = "all";
    pool = new Pool({ connectionString: databaseUrl });
    try {
      await pool.query("select 1");
    } catch (error) {
      throw new Error(`Postgres real indisponível em ${databaseUrl}: ${errorMessage(error)}`);
    }
    await pool.query("select pg_advisory_lock($1)", [dbTestLockKey]);
    database = drizzle(pool, { schema });
  }, 30_000);

  beforeEach(async () => {
    await resetDatabase(pool);
  }, 30_000);

  afterAll(async () => {
    if (originalScope === undefined) delete process.env.SCOPE_REGION;
    else process.env.SCOPE_REGION = originalScope;
    await pool.query("select pg_advisory_unlock($1)", [dbTestLockKey]);
    await pool.end();
  });

  it("upsert de cotação cria a escola (município e cidade da cotação) e não sobrescreve a que já existe", async () => {
    const repository = new DrizzleQuotationRepository(database);

    await repository.upsertQuotation(quotationRecord("cot-unai", { idSchool: 9817, idCounty: 2620, county: "Unaí", school: "EE MANOELA FARIA SOARES" }));
    await database.execute(sql`update schools set regional = 'SRE/UNAI', name = 'NOME CURADO' where id_school = 9817`);
    await repository.upsertQuotation(quotationRecord("cot-unai-2", { idSchool: 9817, idCounty: 2620, county: "Unaí", school: "EE OUTRO NOME" }));

    const [school] = (await database.execute<{ id_school: number; name: string; id_county: number; city: string; regional: string }>(
      sql`select id_school, name, id_county, city, regional from schools where id_school = 9817`
    )).rows;
    expect(school).toMatchObject({ name: "NOME CURADO", id_county: 2620, city: "Unaí", regional: "SRE/UNAI" });
  });

  it("upsert de cotação completa o município de uma escola stub do histórico", async () => {
    await database.execute(sql`insert into schools (id_school, name, raw_json) values (9111, 'EE ALBANO', '{"stub": true}')`);
    const repository = new DrizzleQuotationRepository(database);

    await repository.upsertQuotation(quotationRecord("cot-marm", { idSchool: 9111, idCounty: 2082, county: "Marmelópolis", school: "EE ALBANO DE OLIVEIRA" }));

    const [school] = (await database.execute<{ id_county: number; city: string; name: string }>(
      sql`select id_county, city, name from schools where id_school = 9111`
    )).rows;
    expect(school).toMatchObject({ id_county: 2082, city: "Marmelópolis", name: "EE ALBANO" });
  });

  it("sincronização insere todas as escolas do portal, herda município das cotações e não toca nas existentes", async () => {
    await database.execute(sql`
      insert into schools (id_school, name, id_county, city, regional, raw_json)
      values (8374, 'EE DOS PALMARES', 2209, 'Ibirité', 'SRE/METROPOLITANA B', '{"county": {"idCounty": 2209}}')
    `);
    await insertQuotationRow({ externalId: "q1", idSchool: 9817, idCounty: 2620, county: "Unaí", school: "EE MANOELA" });
    const client = fakeClient({
      base: {
        schools: [
          { idSchool: 8374, txName: "EE DOS PALMARES" },
          { idSchool: 9817, txName: "EE MANOELA FARIA SOARES" },
          { idSchool: 5000, txName: "EE SEM COTACAO" },
          { idSchool: 5000, txName: "EE SEM COTACAO (repetida)" }
        ],
        counties: [{ idCounty: 2620, txCounty: "Unaí" }, { idCounty: 2700, txCounty: "Vazamento" }],
        regionals: [{ idNetwork: 1, txName: "SRE/UNAI" }]
      },
      county: { 2700: { schools: [{ idSchool: 5000, txName: "EE SEM COTACAO" }] } },
      regional: { 1: { schools: [{ idSchool: 9817, txName: "x" }] } }
    });

    const result = await syncSchoolsFromPortal(database, client, { maxCountyCalls: 10 });

    expect(result).toMatchObject({ portalSchools: 3, insertedFromPortal: 2, countyFilledFromQuotations: 0, unresolvedCounty: 0 });
    const rows = (await database.execute<{ id_school: number; name: string; id_county: number | null; city: string | null; regional: string | null }>(
      sql`select id_school, name, id_county, city, regional from schools order by id_school`
    )).rows;
    expect(rows).toEqual([
      { id_school: 5000, name: "EE SEM COTACAO", id_county: 2700, city: "Vazamento", regional: null },
      { id_school: 8374, name: "EE DOS PALMARES", id_county: 2209, city: "Ibirité", regional: "SRE/METROPOLITANA B" },
      { id_school: 9817, name: "EE MANOELA FARIA SOARES", id_county: 2620, city: "Unaí", regional: "SRE/UNAI" }
    ]);
    // a escola 5000 não tem cotação: só a consulta do município 2700 consegue resolvê-la
    expect(client.calls.filter((call) => call.county !== undefined).map((call) => call.county)).toContain(2700);
  });

  it("segunda execução é idempotente e, sem escola pendente, não consulta municípios", async () => {
    await insertQuotationRow({ externalId: "q1", idSchool: 9817, idCounty: 2620, county: "Unaí", school: "EE MANOELA" });
    const base: Filters = {
      schools: [{ idSchool: 9817, txName: "EE MANOELA FARIA SOARES" }],
      counties: [{ idCounty: 2620, txCounty: "Unaí" }],
      regionals: [{ idNetwork: 1, txName: "SRE/UNAI" }]
    };
    const first = fakeClient({ base });
    await syncSchoolsFromPortal(database, first);
    const second = fakeClient({ base });
    const result = await syncSchoolsFromPortal(database, second);

    expect(result).toMatchObject({ insertedFromPortal: 0, insertedFromQuotations: 0, countyCalls: 0, unresolvedCounty: 0, totalSchools: 1 });
    expect(second.calls).toEqual([{}]); // só a lista base; sem município nem regional
  });

  it("escola citada por cotação e ausente do portal entra pela cotação", async () => {
    await insertQuotationRow({ externalId: "q9", idSchool: 7777, idCounty: 2300, county: "Cidade X", school: "EE FANTASMA" });
    const result = await syncSchoolsFromPortal(database, fakeClient({
      base: { schools: [{ idSchool: 1, txName: "EE QUALQUER" }], counties: [], regionals: [] }
    }));

    expect(result.insertedFromQuotations).toBe(1);
    const [school] = (await database.execute<{ name: string; id_county: number; city: string }>(
      sql`select name, id_county, city from schools where id_school = 7777`
    )).rows;
    expect(school).toMatchObject({ name: "EE FANTASMA", id_county: 2300, city: "Cidade X" });
  });

  it("lista vazia do portal aborta sem alterar nada", async () => {
    await database.execute(sql`insert into schools (id_school, name, id_county, city, raw_json) values (1, 'EE', 1, 'X', '{}')`);
    await expect(
      syncSchoolsFromPortal(database, fakeClient({ base: { schools: [], counties: [], regionals: [] } }))
    ).rejects.toThrow(/vazia/);
    const count = (await database.execute<{ total: number }>(sql`select count(*)::integer as total from schools`)).rows[0]?.total;
    expect(count).toBe(1);
  });

  it("erro em município não derruba a sincronização e fica registrado", async () => {
    await database.execute(sql`insert into schools (id_school, name, raw_json) values (5000, 'EE STUB', '{"stub": true}')`);
    const client = fakeClient({
      base: {
        schools: [{ idSchool: 5000, txName: "EE STUB" }],
        counties: [{ idCounty: 2700, txCounty: "A" }],
        regionals: []
      },
      failCounty: 2700
    });

    const result = await syncSchoolsFromPortal(database, client, { maxCountyCalls: 5 });

    expect(result.errors).toHaveLength(1);
    expect(result.unresolvedCounty).toBe(1);
  });

  it("/escolas lista e abre as escolas de MG depois da sincronização (SCOPE_REGION=all)", async () => {
    await insertQuotationRow({ externalId: "q-unai", idSchool: 9817, idCounty: 2620, county: "Unaí", school: "EE MANOELA FARIA SOARES", future: true });
    vi.resetModules();
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = databaseUrl;
    const { listSchools, getSchool, summarizeSchools, getSchoolQuotations, listSchoolCities } = await import("@/lib/data/schools");

    expect(await listSchools()).toHaveLength(0);
    expect(await getSchool(9817)).toBeNull();

    await syncSchoolsFromPortal(database, fakeClient({
      base: {
        schools: [{ idSchool: 9817, txName: "EE MANOELA FARIA SOARES" }, { idSchool: 5000, txName: "EE OUTRA" }],
        counties: [{ idCounty: 2620, txCounty: "Unaí" }],
        regionals: []
      },
      county: { 2620: { schools: [{ idSchool: 9817, txName: "EE MANOELA FARIA SOARES" }] } }
    }), { maxCountyCalls: 5 });

    const unai = await listSchools({ city: "Unaí" });
    expect(unai.map((school) => [school.idSchool, school.openQuotations])).toEqual([[9817, 1]]);
    expect((await getSchool(9817))?.name).toBe("EE MANOELA FARIA SOARES");
    expect((await getSchoolQuotations(9817)).map((row) => row.external_id)).toEqual(["q-unai"]);
    expect((await summarizeSchools({ city: "Unaí" })).totalSchools).toBe(1);
    expect(await listSchoolCities("Una")).toEqual(["Unaí"]);
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });

  async function insertQuotationRow(input: { externalId: string; idSchool: number; idCounty: number; county: string; school: string; future?: boolean }) {
    const deadline = new Date(Date.now() + (input.future ? 7 : -7) * 86_400_000).toISOString();
    await pool.query(
      `insert into quotations (external_id, nu_budget_order, id_subprogram, id_school, id_budget, id_county, county_name,
         school_name, expense_group, headline, summary, top_items, proposal_deadline, item_count, proposal_url, raw_json)
       values ($1, $1, 1, $2, 1, $3, $4, $5, 'Material de Consumo', 'h', 's', '[]', $6, 1, 'https://x', '{}')`,
      [input.externalId, input.idSchool, input.idCounty, input.county, input.school, deadline]
    );
  }
});

function fakeClient(config: {
  base: Filters;
  county?: Record<number, Filters>;
  regional?: Record<number, Filters>;
  failCounty?: number;
}) {
  const calls: Array<{ county?: number; regional?: number }> = [];
  return {
    calls,
    async getPortalFilters(query: { county?: number | string; regional?: number | string } = {}) {
      calls.push({
        ...(query.county !== undefined ? { county: Number(query.county) } : {}),
        ...(query.regional !== undefined ? { regional: Number(query.regional) } : {})
      });
      if (query.county !== undefined) {
        if (Number(query.county) === config.failCounty) throw new Error("portal fora do ar");
        return config.county?.[Number(query.county)] ?? { schools: [] };
      }
      if (query.regional !== undefined) return config.regional?.[Number(query.regional)] ?? { schools: [] };
      return config.base;
    }
  } satisfies SchoolsSyncClient & { calls: unknown[] };
}

function quotationRecord(
  externalId: string,
  input: { idSchool: number; idCounty: number; county: string; school: string }
) {
  return {
    ...buildQuotationRecord(
      {
        idSubprogram: 12,
        idSchool: input.idSchool,
        idBudget: Number(externalId.replace(/\D/g, "").slice(0, 6)) || 56,
        idCounty: input.idCounty,
        countyName: input.county,
        schoolName: input.school,
        expenseGroupDescription: "Material de Consumo",
        dtProposalSubmission: "2026-09-20T12:00:00.000Z",
        dtServiceDelivery: "2026-09-30T12:00:00.000Z",
        budgetStatus: "ENVI",
        supplierStatus: "NAEN",
        nuBudgetOrder: externalId,
        year: 2026
      },
      {
        schoolName: input.school,
        countyName: input.county,
        expenseGroupDescription: "Material de Consumo",
        initiativeDescription: "Compra de notebook para escola",
        estimatedValue: 100
      },
      [
        {
          nuItemOrder: 1,
          txBudgetItemType: "Notebook",
          txDescription: "Notebook",
          txBudgetItemUnit: "UN",
          nuQuantity: 1,
          nuReferralValue: 100
        }
      ]
    ),
    externalId
  };
}

async function resetDatabase(pool: Pool) {
  await pool.query("drop schema if exists public cascade");
  await pool.query("create schema public");
  const migrationFiles = readdirSync(resolve(process.cwd(), "drizzle")).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrationFiles) {
    const sqlText = readFileSync(resolve(process.cwd(), "drizzle", file), "utf8");
    for (const statement of sqlText.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) {
      await pool.query(statement);
    }
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
