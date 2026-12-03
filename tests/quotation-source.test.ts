import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildQuotationPortalUrl,
  createPostgresQuotationSource,
  getQuotationProposalTarget
} from "@/lib/data/quotation-source";
import * as schema from "@/lib/db/schema";
import { canSubmitQuotationProposal } from "@/lib/quotation-ui";

const databaseUrl =
  process.env.TEST_DATABASE_URL ?? "postgres://lpa:lpa@localhost:5432/lpa_leo_test";
const migrationFiles = readdirSync(resolve(process.cwd(), "drizzle"))
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => `drizzle/${name}`);
const dbTestLockKey = 941_445_002;

describe("PostgresQuotationSource", () => {
  let pool: Pool;
  let database: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query("select pg_advisory_lock($1)", [dbTestLockKey]);
    database = drizzle(pool, { schema });
  }, 30_000);

  beforeEach(async () => {
    await resetDatabase(pool);
    await seedDatabase(database);
  }, 30_000);

  afterAll(async () => {
    await pool.query("select pg_advisory_unlock($1)", [dbTestLockKey]);
    await pool.end();
  });

  it("mostra só cotações abertas por padrão e contador coerente", async () => {
    const source = createPostgresQuotationSource(database);
    const result = await source.listOpportunities({}, { pageSize: 12 });

    expect(result.total).toBe(2);
    expect(result.data.map((quotation) => quotation.externalId)).toEqual([
      "quote-open-soon",
      "quote-open-later"
    ]);
    expect(result.data.every((quotation) => quotation.canSubmitProposal)).toBe(true);
  });

  it("a busca encontra a cotação pelo número do orçamento do portal (inteiro ou parte)", async () => {
    const source = createPostgresQuotationSource(database);

    await expect(source.listOpportunities({ query: "2026166001" })).resolves.toMatchObject({
      total: 1,
      data: [{ externalId: "quote-open-soon" }]
    });
    await expect(
      source.listOpportunities({ query: "2026166003", situation: "closed" })
    ).resolves.toMatchObject({ total: 1, data: [{ externalId: "quote-closed" }] });
    await expect(source.listOpportunities({ query: "9999999999" })).resolves.toMatchObject({ total: 0 });
  });

  it("mantém encerradas acessíveis por filtro explícito", async () => {
    const source = createPostgresQuotationSource(database);

    await expect(source.listOpportunities({ situation: "closed" })).resolves.toMatchObject({
      total: 1,
      data: [{ externalId: "quote-closed", canSubmitProposal: false }]
    });
    await expect(source.listOpportunities({ situation: "all" })).resolves.toMatchObject({
      total: 3
    });
  });

  it("countQuotations devolve abertas e total sem montar lista", async () => {
    const source = createPostgresQuotationSource(database);
    const counts = await source.countQuotations();
    const open = await source.listOpportunities({ situation: "open" });
    const all = await source.listOpportunities({ situation: "all" });

    expect(counts).toEqual({ open: open.total, total: all.total });
    expect(counts).toEqual({ open: 2, total: 3 });
  });

  it("situation watched isola por usuário", async () => {
    const [userA] = await database
      .insert(schema.users)
      .values({ email: "a@test.local", password: "x" })
      .returning({ id: schema.users.id });
    const [userB] = await database
      .insert(schema.users)
      .values({ email: "b@test.local", password: "x" })
      .returning({ id: schema.users.id });

    await database.insert(schema.watchedQuotations).values([
      { userId: userA!.id, quotationExternalId: "quote-open-soon" },
      { userId: userA!.id, quotationExternalId: "quote-closed" },
      { userId: userB!.id, quotationExternalId: "quote-closed" }
    ]);
    const source = createPostgresQuotationSource(database);

    await expect(source.listOpportunities({ situation: "watched", userId: userA!.id })).resolves.toMatchObject({
      total: 2,
      data: expect.arrayContaining([
        expect.objectContaining({ externalId: "quote-open-soon" }),
        expect.objectContaining({ externalId: "quote-closed" })
      ])
    });
    await expect(source.listOpportunities({ situation: "watched", userId: userB!.id })).resolves.toMatchObject({
      total: 1,
      data: [{ externalId: "quote-closed" }]
    });
    await expect(source.listOpportunities({ situation: "watched" })).resolves.toMatchObject({
      total: 0
    });
    await expect(source.listOpportunities({ situation: "watched", userId: userA!.id, city: "Ibirité" })).resolves.toMatchObject({
      total: 2
    });
    await expect(source.listOpportunities({ situation: "watched", userId: userA!.id, city: "Contagem" })).resolves.toMatchObject({
      total: 0
    });
  });

  it("cotação vencida preserva orçamento e não permite ação de proposta", async () => {
    const source = createPostgresQuotationSource(database);
    const result = await source.listOpportunities({ situation: "closed" });
    const quotation = result.data[0]!;

    expect(quotation.orderId).toBe("2026166003");
    expect(canSubmitQuotationProposal(quotation)).toBe(false);
  });

  it("ignora total suspeito quando todos os itens estão sem preço real", async () => {
    await database
      .update(schema.quotations)
      .set({ totalReferenceValue: 400_000 });

    const source = createPostgresQuotationSource(database);
    const result = await source.listOpportunities({}, { pageSize: 12 });
    const quotation = result.data.find((item) => item.externalId === "quote-open-later")!;

    expect(quotation.totalValue).toBe(400000);
    expect(quotation.totalReferenceValue).toBe(400000);
    expect(quotation.items).toMatchObject([
      { quantity: 1, unitValue: null, referenceValue: null }
    ]);
    await expect(source.getOpportunity("quote-open-later")).resolves.toMatchObject({
      items: [{ quantity: 1, unitValue: null, referenceValue: null }]
    });
  });

  it("sinaliza total parcial quando só parte dos itens tem preço", async () => {
    const source = createPostgresQuotationSource(database);
    const quotation = await source.getOpportunity("quote-open-soon");

    expect(quotation).toMatchObject({
      totalValue: 25,
      totalReferenceValue: 25,
      isTotalValuePartial: true,
      itemCount: 2
    });
    expect(quotation!.items.map((item) => item.totalValue)).toEqual([null, null]);
    expect(quotation!.items.map((item) => item.referenceValue)).toEqual([1, null]);
  });

  it("busca cotação por externalId e também por número do orçamento", async () => {
    const source = createPostgresQuotationSource(database);

    await expect(source.getOpportunity("quote-open-soon")).resolves.toMatchObject({
      externalId: "quote-open-soon",
      orderId: "2026166001",
      proposalUrl: "/api/quotations/quote-open-soon/proposal",
      itemCount: 2
    });
    await expect(source.getOpportunity("2026166001")).resolves.toMatchObject({
      externalId: "quote-open-soon",
      orderId: "2026166001",
      itemCount: 2
    });
  });

  it("busca alvo de proposta com consulta mínima e monta link do orçamento no portal", async () => {
    const target = await getQuotationProposalTarget(database, "quote-open-soon");

    expect(target).toEqual({
      externalId: "quote-open-soon",
      nuBudgetOrder: "2026166001",
      idSubprogram: 12,
      idSchool: 34,
      idBudget: 6001,
      proposalUrl: "https://example.test/quote-open-soon"
    });
    expect(buildQuotationPortalUrl(target!)).toBe(
      "https://caixaescolar.educacao.mg.gov.br/compras/orcamento/subprograma/12/escola/34/detalhe-orcamento/6001?nuBudgetOrder=2026166001"
    );
    await expect(getQuotationProposalTarget(database, "missing")).resolves.toBeNull();
  });
});

async function resetDatabase(pool: Pool) {
  await pool.query("drop schema if exists public cascade");
  await pool.query("create schema public");

  for (const file of migrationFiles) {
    const sqlText = readFileSync(resolve(process.cwd(), file), "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean);

    for (const statement of statements) {
      await pool.query(statement);
    }
  }
}

async function seedDatabase(database: NodePgDatabase<typeof schema>) {
  const [category] = await database
    .insert(schema.categories)
    .values({ slug: "material", name: "Material escolar" })
    .returning();

  const quotations = await database
    .insert(schema.quotations)
    .values([
      quotationValues({
        externalId: "quote-open-later",
        nuBudgetOrder: "2026166002",
        idBudget: 6002,
        proposalDeadline: futureDate(5),
        headline: "Compra aberta depois"
      }, category!.id),
      quotationValues({
        externalId: "quote-closed",
        nuBudgetOrder: "2026166003",
        idBudget: 6003,
        proposalDeadline: pastDate(1),
        headline: "Compra encerrada"
      }, category!.id),
      quotationValues({
        externalId: "quote-open-soon",
        nuBudgetOrder: "2026166001",
        idBudget: 6001,
        proposalDeadline: futureDate(1),
        headline: "Compra aberta próxima",
        itemCount: 2,
        totalReferenceValue: 25
      }, category!.id)
    ])
    .returning({ id: schema.quotations.id, externalId: schema.quotations.externalId });

  const ids = new Map(quotations.map((row) => [row.externalId, row.id]));
  await database.insert(schema.quotationItems).values([
    itemValues(ids.get("quote-open-later")!, "Caderno"),
    itemValues(ids.get("quote-closed")!, "Lápis"),
    itemValues(ids.get("quote-open-soon")!, "Borracha", { referenceValue: 5, quantity: 5 }),
    itemValues(ids.get("quote-open-soon")!, "Apontador", { itemOrder: 2 })
  ]);
}

function quotationValues(input: {
  externalId: string;
  nuBudgetOrder: string;
  idBudget: number;
  proposalDeadline: Date;
  headline: string;
  itemCount?: number;
  totalReferenceValue?: number | null;
}, categoryId: number) {
  return {
    externalId: input.externalId,
    nuBudgetOrder: input.nuBudgetOrder,
    idSubprogram: 12,
    idSchool: 34,
    idBudget: input.idBudget,
    idCounty: 2209,
    countyName: "Ibirité",
    schoolName: "EE Teste",
    expenseGroup: "Material de Consumo",
    categoryId,
    headline: input.headline,
    summary: "Materiais para escola.",
    topItems: ["caderno"],
    proposalDeadline: input.proposalDeadline,
    deliveryDate: futureDate(10),
    itemCount: input.itemCount ?? 1,
    totalReferenceValue: input.totalReferenceValue ?? null,
    budgetStatus: "ENVI",
    supplierStatus: "NAEN",
    proposalUrl: `https://example.test/${input.externalId}`,
    rawJson: { source: "test" }
  };
}

function itemValues(quotationId: number, name: string, overrides: Partial<{
  itemOrder: number;
  quantity: number;
  referenceValue: number | null;
}> = {}) {
  return {
    quotationId,
    itemOrder: overrides.itemOrder ?? 1,
    name,
    description: name,
    unit: "UN",
    quantity: overrides.quantity ?? 1,
    referenceValue: overrides.referenceValue ?? null,
    rawJson: { source: "test" }
  };
}

function futureDate(days: number) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

function pastDate(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}
