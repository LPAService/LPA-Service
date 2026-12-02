import { unstable_cache } from "next/cache";
import { competitiveAnalytics } from "@/lib/data/analytics";

/**
 * Análises de histórico adjudicado (Relatórios). Mudam só quando a coleta
 * diária grava novas compras, mas varrem ~100 mil itens e levavam ~2 s por
 * visita com a base de Minas inteira. Ficam no cache de dados do Next por
 * 15 min (o Next serve a versão anterior enquanto recalcula em segundo plano).
 *
 * Cada análise tem a própria chave: se uma consulta falha, o erro sobe e NADA
 * é gravado no cache (a página mostra a seção vazia e tenta de novo na próxima).
 * Só entram resultados com número/texto; nada com Date (o cache serializa JSON).
 */
const REVALIDATE_SECONDS = 15 * 60;
// A chave inclui o deploy e a região: o cache de dados do Next sobrevive a deploys,
// e sem isso um formato novo de resposta (ou outro SCOPE_REGION) pegaria cache velho.
const CACHE_SCOPE = `${process.env.VERCEL_GIT_COMMIT_SHA ?? "local"}:${process.env.SCOPE_REGION ?? "all"}`;

function cached<Args extends unknown[], T>(key: string, fn: (...args: Args) => Promise<T>) {
  return unstable_cache(fn, ["competitive-analytics", CACHE_SCOPE, key], {
    revalidate: REVALIDATE_SECONDS,
    tags: ["competitive-analytics"]
  });
}

export const cachedCompetitiveAnalytics = {
  getSummary: cached("summary", () => competitiveAnalytics.getSummary()),
  getLossReasons: cached("loss-reasons", () => competitiveAnalytics.getLossReasons()),
  getWinnerPlaybook: cached("winner-playbook", (limit: number) => competitiveAnalytics.getWinnerPlaybook(limit)),
  getPriceBenchmark: cached("price-benchmark", (limit: number) => competitiveAnalytics.getPriceBenchmark(limit)),
  getCategoryCompetition: cached("category-competition", () => competitiveAnalytics.getCategoryCompetition()),
  getIncumbencyMap: cached("incumbency-map", (limit: number) => competitiveAnalytics.getIncumbencyMap(limit)),
  getWinnerDiscount: cached("winner-discount", () => competitiveAnalytics.getWinnerDiscount())
};
