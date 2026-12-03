import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PortalFilters, PortalFiltersQuery } from "@/lib/collector/client";

/**
 * Cadastro de escolas de Minas inteira.
 *
 * Antes, `schools` so recebia as escolas dos 11 municipios da RMBH (coletor de historico),
 * entao /escolas e /escolas/<id> nao enxergavam as escolas das cotacoes do resto do estado.
 *
 * Esta rotina e idempotente e barata no dia a dia:
 *  1. 1 chamada a /public/portal/filters (lista de TODAS as escolas do portal) e insere as que faltam;
 *  2. completa municipio/cidade a partir das cotacoes ja coletadas (sem chamar a API);
 *  3. garante que toda escola citada por uma cotacao exista (a escola some do portal -> ainda aparece);
 *  4. so se sobrar escola sem municipio, consulta municipios (um por chamada), dentro de um orcamento;
 *  5. se entrou escola nova, mapeia a regional (SRE).
 * Nunca apaga nem sobrescreve regional/raw_json de escola que ja existe.
 */

export type SchoolsSyncClient = {
  getPortalFilters(query?: PortalFiltersQuery): Promise<PortalFilters>;
};

type SchoolsSyncDatabase = Pick<NodePgDatabase<Record<string, never>>, "execute">;

export type SchoolsSyncOptions = {
  /** Maximo de consultas por municipio nesta execucao. Padrao 40 (rotina diaria). */
  maxCountyCalls?: number;
  /** Tempo maximo gasto nas consultas por municipio e por regional. Padrao 15s. */
  timeBudgetMs?: number;
  /** Backfill: consulta todo municipio ainda nao mapeado, mesmo sem escola pendente. */
  resolveAllCounties?: boolean;
  /** Backfill: mapeia a regional mesmo sem escola nova. */
  mapRegionals?: boolean;
  now?: () => number;
};

export type SchoolsSyncResult = {
  portalSchools: number;
  insertedFromPortal: number;
  insertedFromQuotations: number;
  countyFilledFromQuotations: number;
  countyCalls: number;
  countySchoolsUpserted: number;
  regionalsMapped: number;
  unresolvedCounty: number;
  totalSchools: number;
  errors: string[];
};

const CHUNK = 500;
const DEFAULT_MAX_COUNTY_CALLS = 40;
const DEFAULT_TIME_BUDGET_MS = 15_000;
const MAX_CONSECUTIVE_ERRORS = 3;

export async function syncSchoolsFromPortal(
  database: SchoolsSyncDatabase,
  client: SchoolsSyncClient,
  options: SchoolsSyncOptions = {}
): Promise<SchoolsSyncResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const maxCountyCalls = options.maxCountyCalls ?? DEFAULT_MAX_COUNTY_CALLS;
  const result: SchoolsSyncResult = {
    portalSchools: 0,
    insertedFromPortal: 0,
    insertedFromQuotations: 0,
    countyFilledFromQuotations: 0,
    countyCalls: 0,
    countySchoolsUpserted: 0,
    regionalsMapped: 0,
    unresolvedCounty: 0,
    totalSchools: 0,
    errors: []
  };

  // 1. lista completa do portal. Lista vazia = resposta ruim: nao mexe em nada.
  const base = await client.getPortalFilters({});
  const portalSchools = dedupeSchools(base.schools ?? []);
  if (portalSchools.length === 0) {
    throw new Error("Portal devolveu lista de escolas vazia; cadastro de escolas nao foi alterado");
  }
  result.portalSchools = portalSchools.length;

  for (const chunk of chunks(portalSchools, CHUNK)) {
    const inserted = await database.execute<{ id_school: number }>(sql`
      insert into schools (id_school, name, id_county, city, raw_json)
      select p.id, p.name, h.id_county, h.county_name,
             jsonb_build_object('source', 'portal_filters',
                                'school', jsonb_build_object('idSchool', p.id, 'txName', p.name))
        from jsonb_to_recordset(${JSON.stringify(chunk.map((s) => ({ id: s.idSchool, name: s.txName })))}::jsonb)
             as p(id integer, name text)
        left join (
          select distinct on (id_school) id_school, id_county, county_name
            from quotations
           where id_county is not null
           order by id_school, collected_at desc
        ) h on h.id_school = p.id
      on conflict (id_school) do nothing
      returning id_school
    `);
    result.insertedFromPortal += inserted.rows.length;
  }

  // 2. escola citada por cotacao que o portal nao lista: entra com o nome da cotacao.
  const fromQuotations = await database.execute<{ id_school: number }>(sql`
    insert into schools (id_school, name, id_county, city, raw_json)
    select distinct on (q.id_school) q.id_school, q.school_name, q.id_county, q.county_name,
           jsonb_build_object('source', 'quotations')
      from quotations q
     where not exists (select 1 from schools s where s.id_school = q.id_school)
     order by q.id_school, q.collected_at desc
    on conflict (id_school) do nothing
    returning id_school
  `);
  result.insertedFromQuotations = fromQuotations.rows.length;

  // 3. escola sem municipio (stub do historico ou recem-inserida) herda o das cotacoes.
  const filled = await database.execute<{ id_school: number }>(sql`
    update schools s
       set id_county = h.id_county,
           city = coalesce(nullif(s.city, ''), h.county_name),
           updated_at = now()
      from (
        select distinct on (id_school) id_school, id_county, county_name
          from quotations
         where id_county is not null
         order by id_school, collected_at desc
      ) h
     where h.id_school = s.id_school
       and s.id_county is null
    returning s.id_school
  `);
  result.countyFilledFromQuotations = filled.rows.length;

  // 4. o que sobrou sem municipio: consulta municipio a municipio (so os ainda nao mapeados).
  let unresolved = await countUnresolved(database);
  if (unresolved > 0 || options.resolveAllCounties) {
    const mapped = await listMappedCounties(database);
    const pending = (base.counties ?? []).filter((county) => !mapped.has(county.idCounty));
    const ordered = rotate(pending, Math.floor(now() / 86_400_000) * maxCountyCalls);
    let consecutiveErrors = 0;

    for (const county of ordered) {
      if (result.countyCalls >= maxCountyCalls) break;
      if (!options.resolveAllCounties && unresolved === 0) break;
      if (now() - startedAt >= timeBudgetMs && !options.resolveAllCounties) break;

      result.countyCalls += 1;
      try {
        const filters = await client.getPortalFilters({ county: county.idCounty });
        const countySchools = dedupeSchools(filters.schools ?? []);
        result.countySchoolsUpserted += await upsertCountySchools(database, county, countySchools);
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        result.errors.push(`municipio ${county.idCounty}: ${errorMessage(error)}`);
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) break;
      }
      if (!options.resolveAllCounties) unresolved = await countUnresolved(database);
    }
  }

  // 5. regional (SRE): so quando entrou escola nova (ou no backfill).
  const insertedAny = result.insertedFromPortal + result.insertedFromQuotations > 0;
  if (insertedAny || options.mapRegionals) {
    const regionalStartedAt = now();
    let consecutiveErrors = 0;
    for (const regional of base.regionals ?? []) {
      if (now() - regionalStartedAt >= Math.max(timeBudgetMs, 1_000) && !options.mapRegionals) break;
      try {
        const filters = await client.getPortalFilters({ regional: regional.idNetwork });
        const ids = dedupeSchools(filters.schools ?? []).map((school) => school.idSchool);
        for (const chunk of chunks(ids, CHUNK)) {
          const updated = await database.execute<{ id_school: number }>(sql`
            update schools
               set regional = ${regional.txName}, updated_at = now()
             where id_school in (select value::integer from jsonb_array_elements_text(${JSON.stringify(chunk)}::jsonb))
               and regional is distinct from ${regional.txName}
            returning id_school
          `);
          result.regionalsMapped += updated.rows.length;
        }
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        result.errors.push(`regional ${regional.idNetwork}: ${errorMessage(error)}`);
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) break;
      }
    }
  }

  result.unresolvedCounty = await countUnresolved(database);
  const total = await database.execute<{ total: number }>(sql`select count(*)::integer as total from schools`);
  result.totalSchools = total.rows[0]?.total ?? 0;
  return result;
}

async function countUnresolved(database: SchoolsSyncDatabase) {
  const result = await database.execute<{ total: number }>(sql`
    select count(*)::integer as total from schools where id_county is null
  `);
  return result.rows[0]?.total ?? 0;
}

/** Municipios cuja lista de escolas ja veio inteira do portal (raw_json tem a chave `county`). */
async function listMappedCounties(database: SchoolsSyncDatabase) {
  const result = await database.execute<{ id_county: number }>(sql`
    select distinct id_county from schools where id_county is not null and raw_json ? 'county'
  `);
  return new Set(result.rows.map((row) => row.id_county));
}

async function upsertCountySchools(
  database: SchoolsSyncDatabase,
  county: { idCounty: number; txCounty: string },
  countySchools: Array<{ idSchool: number; txName: string }>
) {
  let count = 0;
  for (const chunk of chunks(countySchools, CHUNK)) {
    const payload = chunk.map((school) => ({
      id: school.idSchool,
      name: school.txName,
      raw: { school, county, source: "county_filters" }
    }));
    // nao toca em regional; raw_json antigo e preservado e ganha a chave `county`.
    const upserted = await database.execute<{ id_school: number }>(sql`
      insert into schools (id_school, name, id_county, city, raw_json)
      select p.id, p.name, ${county.idCounty}, ${county.txCounty}, p.raw
        from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) as p(id integer, name text, raw jsonb)
      on conflict (id_school) do update
         set name = excluded.name,
             id_county = excluded.id_county,
             city = excluded.city,
             raw_json = schools.raw_json || excluded.raw_json,
             updated_at = now()
      returning id_school
    `);
    count += upserted.rows.length;
  }
  return count;
}

function dedupeSchools<T extends { idSchool: number; txName: string }>(list: T[]) {
  const seen = new Map<number, T>();
  for (const school of list) {
    if (!Number.isInteger(school.idSchool) || school.idSchool <= 0) continue;
    if (!school.txName?.trim()) continue;
    if (!seen.has(school.idSchool)) seen.set(school.idSchool, { ...school, txName: school.txName.trim() });
  }
  return [...seen.values()];
}

function chunks<T>(list: T[], size: number) {
  const out: T[][] = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

function rotate<T>(list: T[], offset: number) {
  if (list.length === 0) return list;
  const start = ((offset % list.length) + list.length) % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
