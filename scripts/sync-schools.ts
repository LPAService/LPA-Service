import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(envFile);
}

// Cadastro de escolas de Minas inteira (backfill). Rotina diaria usa o mesmo codigo, com orcamento curto.
//   pnpm exec tsx scripts/sync-schools.ts            -> consulta todos os municipios ainda nao mapeados e as regionais
//   pnpm exec tsx scripts/sync-schools.ts --quick    -> so o que e barato (lista do portal + municipio via cotacoes)
const quick = process.argv.includes("--quick");

const { db } = await import("@/lib/db");
const { CaixaEscolarClient } = await import("@/lib/collector/client");
const { syncSchoolsFromPortal } = await import("@/lib/collector/schools-sync");

const result = await syncSchoolsFromPortal(db, new CaixaEscolarClient(), quick
  ? {}
  : { resolveAllCounties: true, mapRegionals: true, maxCountyCalls: Number.POSITIVE_INFINITY });
console.log(JSON.stringify(result));
process.exit(0);
