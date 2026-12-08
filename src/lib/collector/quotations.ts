import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import categoriesRaw from "@/lib/classification/categories.json";
import { classifyOpportunity } from "@/lib/parsing/normalize";
import { summarize } from "@/lib/parsing/summarize";
import { collectionRuns, quotationItems, quotations } from "@/lib/db/schema";
import * as dbSchema from "@/lib/db/schema";
import rmbhCounties from "@/lib/collector/rmbh-counties.json";
import mgCounties from "@/lib/collector/mg-counties.json";
import { analyzeProposalBlock } from "@/lib/collector/proposal-block";
import { upsertBidForEnviQuotation } from "@/lib/collector/bids";
import { extractReferencePrice } from "@/lib/parsing/reference-price";

const API_BASE = "https://api.caixaescolar.educacao.mg.gov.br";
const PORTAL_BASE = "https://caixaescolar.educacao.mg.gov.br";
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_ITEM_PAGE_SIZE = 50;
const DEFAULT_TIME_BUDGET_MS = 240_000;
const DEFAULT_TIME_BUDGET_RESERVE_MS = 15_000;
const TIER1_ORDER = ["Ibirité", "Contagem", "Betim", "Belo Horizonte"];
const OPEN_SUPPLIER_STATUS = "NAEN";
const STATEWIDE_PAGE_SIZE = 100;
const DEFAULT_CONCURRENCY = 4;
const REQUIRED_CHANGE_SIGNAL_KEYS = ["dtProposalSubmission", "budgetStatus", "supplierStatus"] as const;
const CHANGE_SIGNAL_KEYS = [
  "idSupplier",
  "idCounty",
  "countyName",
  "schoolName",
  "expenseGroupDescription",
  "expenseGroupRootId",
  "dtProposalSubmission",
  "dtServiceDelivery",
  "budgetStatus",
  "supplierStatus",
  "nuBudgetOrder",
  "year"
] as const;
const CATEGORIES_BY_SLUG = new Map(
  (categoriesRaw as Array<{ slug: string; name: string }>).map((category) => [category.slug, category])
);

export type QuotationCounty = { idCounty: number; name: string };

export type CollectQuotationsOptions = {
  counties?: QuotationCounty[];
  maxRecords?: number;
  dryRun?: boolean;
  pageSize?: number;
  itemPageSize?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  resume?: boolean;
  timeBudgetMs?: number;
  timeBudgetReserveMs?: number;
  nowFn?: () => number;
  runMode?: string;
  /** Cotacoes de um municipio processadas ao mesmo tempo (detalhe + itens). Padrao 4. */
  concurrency?: number;
};

export type QuotationCollectionResult = {
  runId: number;
  status: "completed" | "partial" | "failed";
  found: number;
  fetchedCount: number;
  skippedCount: number;
  newCount: number;
  updatedCount: number;
  closedCount: number;
  errorCount: number;
  errors: Array<{ externalId?: string; message: string }>;
  resumeCursor: QuotationResumeCursor | null;
  counties: QuotationCountyCollectionSummary[];
};

export type QuotationCountyCollectionSummary = {
  idCounty: number;
  name: string;
  found: number;
  fetchedCount: number;
  skippedCount: number;
  newCount: number;
  updatedCount: number;
  closedCount: number;
  errors: Array<{ externalId?: string; message: string }>;
  status: "completed" | "partial" | "failed";
  pending: boolean;
  resumeCursor: QuotationResumeCursor | null;
};

export type SummaryRecord = {
  idSubprogram: number;
  idSchool: number;
  idBudget: number;
  idSupplier?: number | null;
  idCounty?: number | null;
  countyName?: string | null;
  schoolName?: string | null;
  expenseGroupDescription?: string | null;
  expenseGroupRootId?: number | null;
  dtProposalSubmission?: string | null;
  dtServiceDelivery?: string | null;
  budgetStatus?: string | null;
  supplierStatus?: string | null;
  nuBudgetOrder?: string | number | null;
  year?: string | number | null;
};

export type DetailRecord = {
  schoolName?: string | null;
  countyName?: string | null;
  subprogramName?: string | null;
  dtProposalSubmission?: string | null;
  dtDelivery?: string | null;
  expenseGroupDescription?: string | null;
  initiativeDescription?: string | null;
  estimatedValue?: number | string | null;
  idSupplierProposalWinner?: number | null;
  txAnalystJustification?: string | null;
  status?: string | null;
};

export type BudgetProposalRecord = {
  idSupplier?: number | null;
  idSupplierWinner?: number | null;
  txFantasyName?: string | null;
  totalPropose?: number | string | null;
  personType?: string | null;
};

type ItemRecord = {
  nuItemOrder?: number | null;
  txDescription?: string | null;
  txBudgetItemType?: string | null;
  txBudgetItemUnit?: string | null;
  coBudgetItemUnit?: string | null;
  nuQuantity?: number | string | null;
  nuValueByItem?: number | string | null;
  nuReferralValue?: number | string | null;
  txExpenseCategory?: string | null;
};

type Paginated<T> = {
  data: T[];
  meta?: { totalItems?: number; totalPages?: number; currentPage?: number };
};

export type QuotationResumeCursor = {
  countyId: number;
  countyName: string;
  page: number;
};

export class AuthenticatedSgdClient {
  private cookie = "";
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      login: string;
      password: string;
      baseUrl?: string;
      fetchFn?: typeof fetch;
      sleepFn?: (ms: number) => Promise<void>;
    }
  ) {}

  async login() {
    const response = await this.request("/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PORTAL_BASE
      },
      body: JSON.stringify({
        txCpfCnpj: this.options.login,
        txPassword: this.options.password
      })
    }, false);

    if (response.status !== 201) {
      throw new Error(`SGD login returned ${response.status}`);
    }

    const setCookie = response.headers.get("set-cookie");
    if (!setCookie) throw new Error("SGD login sem cookie de sessão");
    this.cookie = setCookie.split(",").map((part) => part.split(";")[0]).join("; ");
  }

  async listOpenQuotations(county: QuotationCounty, page: number, limit = DEFAULT_PAGE_SIZE) {
    // A API so respeita filter.supplierStatus e filter.idCounty neste endpoint.
    // filter.status era ignorado em silencio: devolvia o municipio inteiro (922 registros
    // em Ibirite, 8.041 em BH) em vez das cotacoes abertas (15 em Ibirite).
    return this.getJson<Paginated<SummaryRecord>>("/budget-proposal/summary-by-supplier-profile", {
      "filter.supplierStatus": `$eq:${OPEN_SUPPLIER_STATUS}`,
      "filter.idCounty": `$eq:${county.idCounty}`,
      page,
      limit
    });
  }

  /**
   * Lista TODAS as cotacoes abertas (NAEN) do estado, sem filtro de municipio.
   * Uma varredura de ~31 paginas de 100 substitui ~850 chamadas por municipio.
   */
  async listAllOpenQuotations(pageSize = STATEWIDE_PAGE_SIZE, maxPages = 200) {
    const all: SummaryRecord[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await this.getJson<Paginated<SummaryRecord>>("/budget-proposal/summary-by-supplier-profile", {
        "filter.supplierStatus": `$eq:${OPEN_SUPPLIER_STATUS}`,
        page,
        limit: pageSize
      });
      all.push(...response.data);
      if (response.data.length === 0 || page >= (response.meta?.totalPages ?? page)) break;
    }
    return all;
  }

  async listRejectedQuotations(page: number, limit = DEFAULT_PAGE_SIZE) {
    return this.getJson<Paginated<SummaryRecord>>("/budget-proposal/summary-by-supplier-profile", {
      "filter.supplierStatus": "$eq:RECU",
      page,
      limit
    });
  }

  async getBudgetDetail(record: SummaryRecord) {
    return this.getJson<DetailRecord>(`/budget/by-subprogram/${record.idSubprogram}/by-school/${record.idSchool}/by-budget/${record.idBudget}`);
  }

  async listBudgetItems(record: SummaryRecord, page: number, limit = DEFAULT_ITEM_PAGE_SIZE) {
    return this.getJson<Paginated<ItemRecord>>(`/budget-item/by-subprogram/${record.idSubprogram}/by-school/${record.idSchool}/by-budget/${record.idBudget}`, {
      page,
      limit
    });
  }

  async listBudgetProposals(record: SummaryRecord, limit = 200) {
    const response = await this.getJson<BudgetProposalRecord[] | Paginated<BudgetProposalRecord>>(`/budget-proposal/by-subprogram/${record.idSubprogram}/by-school/${record.idSchool}/by-budget/${record.idBudget}`, {
      limit
    });
    return Array.isArray(response) ? response : response.data;
  }

  private async getJson<T>(path: string, params: Record<string, unknown> = {}) {
    const url = new URL(path, this.options.baseUrl ?? API_BASE);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await this.waitTurn(attempt === 0 ? 250 : 750 * attempt);
      const response = await this.request(url.pathname + url.search, { method: "GET" }, true);
      if (response.ok) return (await response.json()) as T;
      const body = await response.text();
      if (response.status === 401 && attempt === 0) {
        lastError = new Error("SGD API returned 401: sessão renovada");
        await this.login();
        continue;
      }
      lastError = new Error(`SGD API returned ${response.status}: ${body.slice(0, 240)}`);
      if (response.status !== 429 && response.status < 500) break;
      await (this.options.sleepFn ?? delay)(1_000 * (attempt + 1));
    }
    throw lastError;
  }

  private async request(path: string, init: RequestInit, authenticated: boolean) {
    const headers = new Headers(init.headers);
    headers.set("user-agent", "lpa-leo-open-quotations/0.1");
    if (authenticated) {
      if (!this.cookie) throw new Error("SGD client sem sessão");
      headers.set("cookie", this.cookie);
    }
    return (this.options.fetchFn ?? fetch)(new URL(path, this.options.baseUrl ?? API_BASE), {
      ...init,
      headers
    });
  }

  private async waitTurn(ms: number) {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    await (this.options.sleepFn ?? delay)(ms);
    release();
  }
}

export async function collectOpenQuotations(options: CollectQuotationsOptions = {}) {
  const { db } = await import("@/lib/db");
  const login = process.env.SGD_LOGIN?.trim();
  const password = process.env.SGD_PASSWORD?.trim();
  if (!login || !password) throw new Error("SGD_LOGIN/SGD_PASSWORD ausente");

  const client = new AuthenticatedSgdClient({
    login,
    password,
    fetchFn: options.fetchFn,
    sleepFn: options.sleepFn
  });
  await client.login();
  const repository = new DrizzleQuotationRepository(db);
  // Sem municipios explicitos: cobertura de Minas inteira por varredura unica do estado.
  if (!options.counties) {
    const listingStartedAt = (options.nowFn ?? Date.now)();
    const records = await client.listAllOpenQuotations();
    // listagem vazia = resposta suspeita; nunca reconciliar (fecharia todas as cotacoes abertas)
    if (records.length === 0) throw new Error("Varredura estadual retornou 0 cotacoes abertas; coleta abortada sem fechar nada.");
    const plan = await planStatewideCollection(records, repository);
    // a varredura estadual (~47s para ~3.100 cotacoes) consome parte do orcamento de tempo
    const listingMs = (options.nowFn ?? Date.now)() - listingStartedAt;
    const budget = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
    return collectOpenQuotationsWithClient(plan.client(client), repository, {
      ...options,
      counties: plan.counties,
      // A ordem do plano vem do que falta coletar (banco x portal) e e refeita a cada execucao:
      // o progresso fica gravado no proprio banco. Retomar de um cursor deixaria BH (e todo
      // municipio ja visitado) esperando o rodizio dos ~500 municipios terminar.
      resume: false,
      timeBudgetMs: budget > 0 ? Math.max(budget - listingMs, (options.timeBudgetReserveMs ?? DEFAULT_TIME_BUDGET_RESERVE_MS) + 5_000) : budget
    });
  }
  return collectOpenQuotationsWithClient(client, repository, options);
}

/**
 * Agrupa a listagem estadual por municipio e devolve o plano de coleta:
 * - municipios com cotacao aberta agora (fila de trabalho) mais os que tem cotacao aberta
 *   no banco e sumiram da listagem (precisam ser reconciliados/fechados);
 * - municipios sem nada aberto em nenhum dos dois lados nao geram chamada alguma.
 * Ordem estavel (tier1, depois idCounty) para o cursor de retomada funcionar entre execucoes.
 */
export async function planStatewideCollection(
  records: SummaryRecord[],
  repository: Pick<QuotationRepository, "listCountiesWithOpenQuotations" | "listPendingExternalIds">
) {
  const byCounty = new Map<number, SummaryRecord[]>();
  const names = new Map<number, string>();
  for (const record of records) {
    if (typeof record.idCounty !== "number") continue;
    const list = byCounty.get(record.idCounty) ?? [];
    list.push(record);
    byCounty.set(record.idCounty, list);
    if (record.countyName) names.set(record.idCounty, record.countyName);
  }
  for (const known of await repository.listCountiesWithOpenQuotations?.() ?? []) {
    if (!names.has(known.idCounty)) names.set(known.idCounty, known.name);
  }
  for (const id of names.keys()) {
    if (!names.get(id)) names.set(id, mgCountyName(id) ?? String(id));
  }
  // Prazo mais proximo de cada municipio entre as cotacoes que ainda precisam ser coletadas
  // (novas ou alteradas no portal). Sem o repositorio, tudo conta como pendente.
  const pendingIds = repository.listPendingExternalIds ? await repository.listPendingExternalIds(records) : null;
  const pendingDeadline = new Map<number, number>();
  for (const record of records) {
    if (typeof record.idCounty !== "number") continue;
    if (pendingIds && !pendingIds.has(buildQuotationExternalId(record))) continue;
    const deadline = parseDate(record.dtProposalSubmission ?? null)?.getTime() ?? Number.MAX_SAFE_INTEGER;
    pendingDeadline.set(record.idCounty, Math.min(pendingDeadline.get(record.idCounty) ?? Number.MAX_SAFE_INTEGER, deadline));
  }
  const counties: QuotationCounty[] = [...names.entries()]
    .map(([idCounty, name]) => ({ idCounty, name }))
    .sort((left, right) => {
      // 1) quem tem trabalho pendente primeiro; 2) tier1; 3) prazo mais proximo; 4) idCounty (estavel)
      const leftPending = pendingDeadline.has(left.idCounty) ? 0 : 1;
      const rightPending = pendingDeadline.has(right.idCounty) ? 0 : 1;
      if (leftPending !== rightPending) return leftPending - rightPending;
      const leftIndex = TIER1_ORDER.indexOf(left.name);
      const rightIndex = TIER1_ORDER.indexOf(right.name);
      const leftRank = leftIndex === -1 ? 99 : leftIndex;
      const rightRank = rightIndex === -1 ? 99 : rightIndex;
      return (
        leftRank - rightRank ||
        (pendingDeadline.get(left.idCounty) ?? 0) - (pendingDeadline.get(right.idCounty) ?? 0) ||
        left.idCounty - right.idCounty
      );
    });

  return {
    counties,
    totalOpen: records.length,
    client<T extends Pick<AuthenticatedSgdClient, "getBudgetDetail" | "listBudgetItems">>(base: T) {
      return {
        getBudgetDetail: base.getBudgetDetail.bind(base),
        listBudgetItems: base.listBudgetItems.bind(base),
        async listOpenQuotations(county: QuotationCounty, page: number, limit = DEFAULT_PAGE_SIZE): Promise<Paginated<SummaryRecord>> {
          const list = byCounty.get(county.idCounty) ?? [];
          const totalPages = Math.ceil(list.length / limit);
          return {
            data: list.slice((page - 1) * limit, page * limit),
            meta: { totalItems: list.length, currentPage: page, totalPages }
          } as Paginated<SummaryRecord>;
        }
      };
    }
  };
}

function mgCountyName(idCounty: number) {
  return mgCounties.counties.find((county) => county.idCounty === idCounty)?.name;
}

export async function collectOpenQuotationsWithClient(
  client: Pick<AuthenticatedSgdClient, "listOpenQuotations" | "getBudgetDetail" | "listBudgetItems">,
  repository: QuotationRepository,
  options: CollectQuotationsOptions = {}
): Promise<QuotationCollectionResult> {
  const mode = options.runMode ?? (options.dryRun ? "open_quotations_dry_run" : "open_quotations");
  const runId = await repository.startRun(mode);
  const result: QuotationCollectionResult = {
    runId,
    status: "completed",
    found: 0,
    fetchedCount: 0,
    skippedCount: 0,
    newCount: 0,
    updatedCount: 0,
    closedCount: 0,
    errorCount: 0,
    errors: [],
    resumeCursor: null,
    counties: []
  };
  const counties = options.counties ?? defaultTier1Counties();
  let processed = 0;
  const now = options.nowFn ?? Date.now;
  const startedAt = now();
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const reserveMs = options.timeBudgetReserveMs ?? DEFAULT_TIME_BUDGET_RESERVE_MS;
  const previousCursor = options.resume === false ? null : await repository.getResumeCursor(mode, runId);
  const start = findResumeStart(counties, previousCursor);

  async function finishPartial(cursor: QuotationResumeCursor, message: string) {
    result.status = "partial";
    result.resumeCursor = cursor;
    result.errors.push({ message });
    result.errorCount = result.errors.length;
    await repository.saveCursor(runId, cursor);
    await repository.finishRun(runId, result);
    return result;
  }

  function shouldStop() {
    return timeBudgetMs > 0 && now() - startedAt >= Math.max(0, timeBudgetMs - reserveMs);
  }

  function countySummary(county: QuotationCounty): QuotationCountyCollectionSummary {
    const existing = result.counties.find((candidate) => candidate.idCounty === county.idCounty);
    if (existing) return existing;
    const summary: QuotationCountyCollectionSummary = {
      idCounty: county.idCounty,
      name: county.name,
      found: 0,
      fetchedCount: 0,
      skippedCount: 0,
      newCount: 0,
      updatedCount: 0,
      closedCount: 0,
      errors: [],
      status: "completed",
      pending: false,
      resumeCursor: null
    };
    result.counties.push(summary);
    return summary;
  }

  try {
    for (let countyIndex = start.countyIndex; countyIndex < counties.length; countyIndex += 1) {
      const county = counties[countyIndex];
      const countyResult = countySummary(county);
      const firstPage = countyIndex === start.countyIndex ? start.page : 1;
      let page = firstPage;
      const seenInCounty = new Set<string>();
      try {
        for (; ; page += 1) {
          const currentCursor = { countyId: county.idCounty, countyName: county.name, page };
          if (shouldStop()) {
            const message = `Orçamento de tempo atingido antes de ${county.name} página ${page}; próxima execução continuará deste cursor.`;
            countyResult.status = "partial";
            countyResult.pending = true;
            countyResult.resumeCursor = currentCursor;
            countyResult.errors.push({ message });
            return finishPartial(currentCursor, message);
          }
          const listing = await client.listOpenQuotations(county, page, options.pageSize ?? DEFAULT_PAGE_SIZE);
          if (listing.data.length === 0) break;
          const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
          // Cada cotacao nova custa detalhe + itens (>= 2 chamadas); em fila unica sao ~1,7 s por
          // cotacao e a execucao diaria (limite de 300 s) nao passa de ~100. O cliente ja espaça
          // o inicio de cada chamada, entao varias cotacoes em voo cabem no mesmo ritmo.
          for (let offset = 0; offset < listing.data.length; offset += concurrency) {
            const batch: SummaryRecord[] = [];
            for (const record of listing.data.slice(offset, offset + concurrency)) {
              if (options.maxRecords && processed >= options.maxRecords) break;
              batch.push(record);
              processed += 1;
            }
            if (batch.length === 0) break;
            if (shouldStop()) {
              const message = `Orçamento de tempo atingido em ${county.name} página ${page}; próxima execução relerá a página e pulará cotações inalteradas.`;
              countyResult.status = "partial";
              countyResult.pending = true;
              countyResult.resumeCursor = currentCursor;
              countyResult.errors.push({ message });
              return finishPartial(currentCursor, message);
            }
            await Promise.all(batch.map(async (record) => {
              const externalId = buildQuotationExternalId(record);
              seenInCounty.add(externalId);
              result.found += 1;
              countyResult.found += 1;
              try {
                if (!await repository.shouldFetchQuotation(record)) {
                  result.skippedCount += 1;
                  countyResult.skippedCount += 1;
                  return;
                }
                result.fetchedCount += 1;
                countyResult.fetchedCount += 1;
                const detail = await client.getBudgetDetail(record);
                const items = await fetchQuotationItems(client, record, options.itemPageSize ?? DEFAULT_ITEM_PAGE_SIZE);
                const quotation = buildQuotationRecord(record, detail, items);
                if (!options.dryRun) {
                  const upsert = await repository.upsertQuotation(quotation);
                  if (upsert === "new") {
                    result.newCount += 1;
                    countyResult.newCount += 1;
                  } else {
                    result.updatedCount += 1;
                    countyResult.updatedCount += 1;
                  }
                }
              } catch (error) {
                result.errorCount += 1;
                const collectedError = { externalId, message: errorMessage(error) };
                result.errors.push(collectedError);
                countyResult.errors.push(collectedError);
              }
            }));
          }
          if ((options.maxRecords && processed >= options.maxRecords) || page >= (listing.meta?.totalPages ?? page)) break;
          await repository.saveCursor(runId, { countyId: county.idCounty, countyName: county.name, page: page + 1 });
        }
        // A listagem NAEN e o conjunto completo de cotacoes que ainda aceitam proposta
        // deste fornecedor. So da para concluir isso se lemos o municipio inteiro:
        // um municipio retomado do cursor ou cortado por maxRecords tem paginas nao lidas.
        const readWholeCounty = firstPage === 1 && !(options.maxRecords && processed >= options.maxRecords);
        if (readWholeCounty && !options.dryRun) {
          const closed = await repository.reconcileCountyListing(county.idCounty, [...seenInCounty]);
          result.closedCount += closed;
          countyResult.closedCount += closed;
        }
        const nextCounty = counties[countyIndex + 1];
        await repository.saveCursor(runId, nextCounty ? { countyId: nextCounty.idCounty, countyName: nextCounty.name, page: 1 } : null);
      } catch (error) {
        result.errorCount += 1;
        countyResult.status = "failed";
        const collectedError = { message: `[${county.name}] ${errorMessage(error)}` };
        result.errors.push(collectedError);
        countyResult.errors.push(collectedError);
      }
    }
    result.errorCount = result.errors.length;
    result.resumeCursor = null;
    await repository.saveCursor(runId, null);
    await repository.finishRun(runId, result);
    return result;
  } catch (error) {
    result.status = "failed";
    result.errorCount += 1;
    result.errors.push({ message: errorMessage(error) });
    await repository.finishRun(runId, result);
    throw error;
  }
}

export function defaultTier1Counties() {
  return [...rmbhCounties.collected].sort((left, right) => {
    const leftIndex = TIER1_ORDER.indexOf(left.name);
    const rightIndex = TIER1_ORDER.indexOf(right.name);
    return (leftIndex === -1 ? 99 : leftIndex) - (rightIndex === -1 ? 99 : rightIndex);
  });
}

export function selectCounties(input?: string) {
  if (!input) return defaultTier1Counties();
  const tokens = input.split(",").map((token) => token.trim()).filter(Boolean);
  const all = [...rmbhCounties.counties, ...rmbhCounties.priority, ...mgCounties.counties];
  const unknown: string[] = [];
  const selected = tokens.flatMap((token) => {
    const byId = all.find((county) => String(county.idCounty) === token);
    const byName = all.find((county) => normalize(county.name) === normalize(token));
    const county = byId ?? byName;
    if (!county) {
      unknown.push(token);
      return [];
    }
    return { idCounty: county.idCounty, name: county.name };
  });
  if (unknown.length > 0) throw new UnknownCountiesError(unknown);
  return selected;
}

export class UnknownCountiesError extends Error {
  constructor(public readonly unknown: string[]) {
    super(`Município desconhecido: ${unknown.join(", ")}`);
    this.name = "UnknownCountiesError";
  }
}

export function buildQuotationExternalId(record: Pick<SummaryRecord, "idSubprogram" | "idSchool" | "idBudget">) {
  return `${record.idSubprogram}-${record.idSchool}-${record.idBudget}`;
}

export function shouldRefreshQuotationFromListing(current: SummaryRecord, storedRawJson: unknown) {
  const currentFingerprint = buildListingChangeFingerprint(current, true);
  if (!currentFingerprint) return true;
  const previousListing = readStoredListing(storedRawJson);
  if (!previousListing) return true;
  const previousFingerprint = buildListingChangeFingerprint(previousListing, true);
  if (!previousFingerprint) return true;
  return JSON.stringify(currentFingerprint) !== JSON.stringify(previousFingerprint);
}

export function buildProposalUrl(record: Pick<SummaryRecord, "idSubprogram" | "idSchool" | "idBudget">) {
  return `${PORTAL_BASE}/compras/orcamento/subprograma/${record.idSubprogram}/escola/${record.idSchool}/detalhe-orcamento/${record.idBudget}`;
}

export function getQuotationStatus(proposalDeadline: Date | string | null, collectedAt: Date | string | null, now = new Date()) {
  const deadline = parseDate(proposalDeadline);
  if (deadline && deadline.getTime() < now.getTime()) return "Encerrada";
  const collected = parseDate(collectedAt);
  if (collected && now.getTime() - collected.getTime() <= 24 * 60 * 60 * 1000) return "Nova";
  if (deadline && deadline.getTime() - now.getTime() <= 3 * 24 * 60 * 60 * 1000) return "Encerrando em breve";
  return "Aberta";
}

async function fetchQuotationItems(
  client: Pick<AuthenticatedSgdClient, "listBudgetItems">,
  record: SummaryRecord,
  itemPageSize: number
) {
  const all: ItemRecord[] = [];
  for (let page = 1; ; page += 1) {
    const response = await client.listBudgetItems(record, page, itemPageSize);
    all.push(...response.data);
    if (response.data.length === 0 || page >= (response.meta?.totalPages ?? page)) break;
  }
  return all;
}

type QuotationRecord = ReturnType<typeof buildQuotationRecord>;

export function buildQuotationRecord(listing: SummaryRecord, detail: DetailRecord, sourceItems: ItemRecord[]) {
  const mappedItems = sourceItems.map(mapQuotationItem);
  const expenseGroup = detail.expenseGroupDescription ?? listing.expenseGroupDescription ?? "Não informado";
  const classification = classifyOpportunity({
    expenseGroup,
    initiativeDescription: detail.initiativeDescription ?? null,
    itemNames: mappedItems.map((item) => item.name)
  });
  const category = (categoriesRaw as Array<{ slug: string; name: string }>).find(
    (candidate) => candidate.slug === (classification.needsFallback ? "outros" : classification.categoryId)
  ) ?? { slug: "outros", name: "Outros" };
  const summary = summarize({
    category: { slug: category.slug, name: category.name, confidence: classification.confidence, needsFallback: classification.needsFallback },
    initiativeDescription: detail.initiativeDescription ?? null,
    expenseGroup,
    items: mappedItems.map((item) => ({
      order: item.itemOrder,
      name: item.name,
      description: item.description,
      unit: item.unit,
      quantity: item.quantity,
      unitValue: item.referenceValue,
      totalValue: item.referenceValue === null ? null : item.referenceValue * item.quantity,
      isPermanent: false,
      expenseCategory: ""
    }))
  });
  const itemTotals = mappedItems.filter((item) => item.referenceValue !== null);
  const proposalBlock = analyzeProposalBlock(mappedItems);
  const totalReferenceValue =
    parseNumber(detail.estimatedValue) ??
    (itemTotals.length === 0 ? null : itemTotals.reduce((total, item) => total + ((item.referenceValue ?? 0) * item.quantity), 0));

  return {
    externalId: buildQuotationExternalId(listing),
    nuBudgetOrder: listing.nuBudgetOrder === null || listing.nuBudgetOrder === undefined ? null : String(listing.nuBudgetOrder),
    ourSupplierId: listing.idSupplier ?? null,
    idSubprogram: listing.idSubprogram,
    idSchool: listing.idSchool,
    idBudget: listing.idBudget,
    idCounty: listing.idCounty ?? null,
    countyName: detail.countyName ?? listing.countyName ?? null,
    schoolName: detail.schoolName ?? listing.schoolName ?? "Não informado",
    expenseGroup,
    categorySlug: category.slug,
    headline: summary.headline || category.name,
    summary: summary.summary || "Resumo não informado.",
    topItems: summary.topItems,
    proposalDeadline: parseDate(detail.dtProposalSubmission ?? listing.dtProposalSubmission),
    deliveryDate: parseDate(detail.dtDelivery ?? listing.dtServiceDelivery),
    itemCount: mappedItems.length,
    totalReferenceValue,
    budgetStatus: listing.budgetStatus ?? detail.status ?? null,
    supplierStatus: listing.supplierStatus ?? null,
    proposalUrl: buildProposalUrl(listing),
    proposalBlocked: proposalBlock.blocked,
    proposalBlockedReason: proposalBlock.reason,
    proposalBlockedItemCount: proposalBlock.blockedItemCount,
    proposalSuspect: proposalBlock.suspect,
    proposalSuspectItemCount: proposalBlock.suspectItemCount,
    rawJson: { listing, detail, items: sourceItems },
    items: mappedItems
  };
}

function mapQuotationItem(item: ItemRecord) {
  const description = item.txDescription ?? "Não informado";
  return {
    itemOrder: item.nuItemOrder ?? 0,
    name: item.txBudgetItemType ?? item.txDescription ?? "Não informado",
    description,
    unit: item.txBudgetItemUnit ?? item.coBudgetItemUnit ?? "Não informado",
    quantity: parseNumber(item.nuQuantity) ?? 0,
    referenceValue: parseNumber(item.nuReferralValue) ?? parseNumber(item.nuValueByItem) ?? extractReferencePrice(description),
    rawJson: item
  };
}

export type QuotationRepository = {
  startRun(mode: string): Promise<number>;
  finishRun(runId: number, result: QuotationCollectionResult): Promise<void>;
  getResumeCursor(mode: string, currentRunId: number): Promise<QuotationResumeCursor | null>;
  saveCursor(runId: number, cursor: QuotationResumeCursor | null): Promise<void>;
  shouldFetchQuotation(record: SummaryRecord): Promise<boolean>;
  upsertQuotation(record: QuotationRecord): Promise<"new" | "updated">;
  reconcileCountyListing(countyId: number, openExternalIds: string[]): Promise<number>;
  listCountiesWithOpenQuotations?(): Promise<QuotationCounty[]>;
  /** Das cotacoes listadas no portal, quais ainda precisam ser coletadas (novas ou alteradas). */
  listPendingExternalIds?(records: SummaryRecord[]): Promise<Set<string>>;
};

export class DrizzleQuotationRepository implements QuotationRepository {
  constructor(private readonly database: NodePgDatabase<typeof dbSchema>) {}

  async startRun(mode: string) {
    const [run] = await this.database.insert(collectionRuns).values({ mode }).returning({ id: collectionRuns.id });
    return run.id;
  }

  async finishRun(runId: number, result: QuotationCollectionResult) {
    await this.database.update(collectionRuns).set({
      status: result.status,
      finishedAt: new Date(),
      found: result.found,
      newCount: result.newCount,
      updatedCount: result.updatedCount,
      errorCount: result.errorCount,
      errors: result.errors
    }).where(eq(collectionRuns.id, runId));
  }

  async getResumeCursor(mode: string, currentRunId: number) {
    const [row] = await this.database
      .select({ cursor: collectionRuns.cursor })
      .from(collectionRuns)
      .where(and(eq(collectionRuns.mode, mode), lt(collectionRuns.id, currentRunId)))
      .orderBy(desc(collectionRuns.id))
      .limit(1);
    return parseResumeCursor(row?.cursor);
  }

  async saveCursor(runId: number, cursor: QuotationResumeCursor | null) {
    await this.database.update(collectionRuns).set({ cursor }).where(eq(collectionRuns.id, runId));
  }

  async shouldFetchQuotation(record: SummaryRecord) {
    const [existing] = await this.database
      .select({ rawJson: quotations.rawJson })
      .from(quotations)
      .where(eq(quotations.externalId, buildQuotationExternalId(record)))
      .limit(1);
    return existing ? shouldRefreshQuotationFromListing(record, existing.rawJson) : true;
  }

  async listPendingExternalIds(records: SummaryRecord[]) {
    const stored = new Map<string, unknown>();
    const ids = records.map(buildQuotationExternalId);
    for (let index = 0; index < ids.length; index += 1000) {
      const rows = await this.database
        .select({ externalId: quotations.externalId, listing: sql<unknown>`coalesce(${quotations.rawJson} -> 'listing', ${quotations.rawJson})` })
        .from(quotations)
        .where(inArray(quotations.externalId, ids.slice(index, index + 1000)));
      for (const row of rows) stored.set(row.externalId, row.listing);
    }
    const pending = new Set<string>();
    for (const record of records) {
      const externalId = buildQuotationExternalId(record);
      if (!stored.has(externalId) || shouldRefreshQuotationFromListing(record, stored.get(externalId))) pending.add(externalId);
    }
    return pending;
  }

  async listCountiesWithOpenQuotations() {
    const result = await this.database.execute<{ id_county: number; county_name: string | null }>(sql`
      select id_county, max(county_name) as county_name
        from ${quotations}
       where id_county is not null
         and no_longer_listed_at is null
         and proposal_deadline >= now()
       group by id_county
    `);
    return result.rows.map((row) => ({ idCounty: row.id_county, name: row.county_name ?? String(row.id_county) }));
  }

  async reconcileCountyListing(countyId: number, openExternalIds: string[]) {
    const listed = openExternalIds.length > 0
      ? sql`(${sql.join(openExternalIds.map((id) => sql`${id}`), sql`, `)})`
      : sql`('')`;

    await this.database.execute(sql`
      update ${quotations}
         set no_longer_listed_at = null
       where ${quotations.idCounty} = ${countyId}
         and no_longer_listed_at is not null
         and ${quotations.externalId} in ${listed}
    `);

    const closed = await this.database.execute<{ external_id: string }>(sql`
      update ${quotations}
         set no_longer_listed_at = now()
       where ${quotations.idCounty} = ${countyId}
         and no_longer_listed_at is null
         and ${quotations.proposalDeadline} >= now()
         and ${quotations.externalId} not in ${listed}
      returning ${quotations.externalId} as external_id
    `);

    return closed.rows.length;
  }

  async upsertQuotation(record: QuotationRecord) {
    const categoryId = await this.categoryId(record.categorySlug);
    await this.ensureSchool(record);
    const existing = await this.database.select({ id: quotations.id }).from(quotations).where(eq(quotations.externalId, record.externalId)).limit(1);
    const values = {
      externalId: record.externalId,
      nuBudgetOrder: record.nuBudgetOrder,
      idSubprogram: record.idSubprogram,
      idSchool: record.idSchool,
      idBudget: record.idBudget,
      idCounty: record.idCounty,
      countyName: record.countyName,
      schoolName: record.schoolName,
      expenseGroup: record.expenseGroup,
      categoryId,
      headline: record.headline,
      summary: record.summary,
      topItems: record.topItems,
      proposalDeadline: record.proposalDeadline,
      deliveryDate: record.deliveryDate,
      itemCount: record.itemCount,
      totalReferenceValue: record.totalReferenceValue,
      budgetStatus: record.budgetStatus,
      supplierStatus: record.supplierStatus,
      proposalUrl: record.proposalUrl,
      proposalBlocked: record.proposalBlocked,
      proposalBlockedReason: record.proposalBlockedReason,
      proposalBlockedItemCount: record.proposalBlockedItemCount,
      proposalSuspect: record.proposalSuspect,
      proposalSuspectItemCount: record.proposalSuspectItemCount,
      rawJson: record.rawJson,
      // apareceu na listagem NAEN agora: e uma cotacao aberta, limpa qualquer marca antiga
      noLongerListedAt: null,
      updatedAt: new Date()
    };
    const [row] = await this.database.insert(quotations).values(values).onConflictDoUpdate({
      target: quotations.externalId,
      set: values
    }).returning({ id: quotations.id });

    await this.database.delete(quotationItems).where(eq(quotationItems.quotationId, row.id));
    if (record.items.length > 0) {
      await this.database.insert(quotationItems).values(record.items.map((item) => ({
        quotationId: row.id,
        itemOrder: item.itemOrder,
        name: item.name,
        description: item.description,
        unit: item.unit,
        quantity: item.quantity,
        referenceValue: item.referenceValue,
        rawJson: item.rawJson
      })));
    }
    await upsertBidForEnviQuotation(this.database, record);
    return existing.length === 0 ? "new" : "updated";
  }

  /**
   * Toda cotacao tem escola em `schools` (a tela /escolas parte dessa tabela). Se a escola ainda
   * nao existe, entra com o nome e o municipio da propria cotacao; se existe sem municipio
   * (stub do historico), so completa o municipio. Nunca sobrescreve nome/regional/raw_json.
   */
  private async ensureSchool(record: QuotationRecord) {
    await this.database.execute(sql`
      insert into schools (id_school, name, id_county, city, raw_json)
      values (${record.idSchool}, ${record.schoolName}, ${record.idCounty}, ${record.countyName},
              ${JSON.stringify({ source: "quotations" })}::jsonb)
      on conflict (id_school) do update
         set id_county = excluded.id_county,
             city = coalesce(nullif(schools.city, ''), excluded.city),
             updated_at = now()
       where schools.id_county is null and excluded.id_county is not null
    `);
  }

  private async categoryId(slug: string) {
    const category = CATEGORIES_BY_SLUG.get(slug);
    if (!category) return null;

    const result = await this.database.execute<{ id: number }>(sql`
      insert into categories (slug, name, active)
      values (${category.slug}, ${category.name}, true)
      on conflict (slug) do update set
        name = excluded.name,
        active = true
      returning id
    `);
    return result.rows[0]?.id ?? null;
  }
}

function findResumeStart(counties: QuotationCounty[], cursor: QuotationResumeCursor | null) {
  if (!cursor) return { countyIndex: 0, page: 1 };
  const countyIndex = counties.findIndex((county) => county.idCounty === cursor.countyId);
  if (countyIndex === -1) return { countyIndex: 0, page: 1 };
  return { countyIndex, page: Math.max(1, cursor.page) };
}

function parseResumeCursor(value: unknown): QuotationResumeCursor | null {
  if (!value || typeof value !== "object") return null;
  const cursor = value as Partial<QuotationResumeCursor>;
  if (
    typeof cursor.countyId !== "number" ||
    typeof cursor.countyName !== "string" ||
    typeof cursor.page !== "number" ||
    cursor.page < 1
  ) {
    return null;
  }
  return { countyId: cursor.countyId, countyName: cursor.countyName, page: Math.floor(cursor.page) };
}

function readStoredListing(rawJson: unknown): Partial<SummaryRecord> | null {
  if (!rawJson || typeof rawJson !== "object") return null;
  const listing = (rawJson as { listing?: unknown }).listing;
  if (listing && typeof listing === "object") return listing as Partial<SummaryRecord>;
  return "idSubprogram" in rawJson && "idSchool" in rawJson && "idBudget" in rawJson ? rawJson as Partial<SummaryRecord> : null;
}

function buildListingChangeFingerprint(record: Partial<SummaryRecord>, requireSignals: boolean) {
  if (requireSignals && REQUIRED_CHANGE_SIGNAL_KEYS.some((key) => record[key] === undefined || record[key] === null)) return null;
  return Object.fromEntries(CHANGE_SIGNAL_KEYS.map((key) => [key, normalizeSignalValue(record[key])]));
}

function normalizeSignalValue(value: unknown) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const trimmed = value.trim();
    const date = new Date(trimmed);
    return Number.isFinite(date.getTime()) && /\d{4}-\d{2}-\d{2}/.test(trimmed) ? date.toISOString() : trimmed;
  }
  return value ?? null;
}

function parseDate(value: unknown) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date : null;
}

function parseNumber(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalize(value: string) {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLowerCase();
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
