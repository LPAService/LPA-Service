import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { collectOpenQuotations, selectCounties } from "@/lib/collector/quotations";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envFile);
}

const args = new Map<string, string | boolean>();
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--") && arg.includes("=")) {
    const clean = arg.slice(2);
    const index = clean.indexOf("=");
    args.set(clean.slice(0, index), clean.slice(index + 1));
  } else if (arg.startsWith("--")) {
    args.set(arg.slice(2), true);
  }
}

const cities = args.get("cities");
const counties = args.get("counties");
const max = args.get("max");

const explicit = typeof counties === "string" ? counties : typeof cities === "string" ? cities : undefined;
const budgetMin = args.get("budget-min");

// Sem --counties/--cities: Minas inteira (varredura estadual). --budget-min=N amplia o tempo (backfill).
const result = await collectOpenQuotations({
  counties: explicit ? selectCounties(explicit) : undefined,
  timeBudgetMs: typeof budgetMin === "string" ? Number(budgetMin) * 60_000 : undefined,
  maxRecords: typeof max === "string" ? Number(max) : undefined,
  dryRun: args.get("dry-run") === true
});

console.log(JSON.stringify(result));

// Cadastro de escolas de MG segue a coleta (tela /escolas parte da tabela schools).
// Falha aqui nao derruba a coleta: ela ja terminou e foi gravada.
if (args.get("dry-run") !== true && args.get("no-schools") !== true) {
  try {
    const { db } = await import("@/lib/db");
    const { CaixaEscolarClient } = await import("@/lib/collector/client");
    const { syncSchoolsFromPortal } = await import("@/lib/collector/schools-sync");
    const schools = await syncSchoolsFromPortal(db, new CaixaEscolarClient());
    console.log(JSON.stringify({ schools }));
  } catch (error) {
    console.error("[escolas] sincronizacao do cadastro de escolas falhou:", error instanceof Error ? error.message : error);
  }
}
