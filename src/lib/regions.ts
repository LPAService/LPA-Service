import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Valor da opcao "GRANDE BH" nos filtros de cidade (vai na URL como ?city=GRANDE BH). */
export const GRANDE_BH_FILTER = "GRANDE BH";

/** As 11 cidades da Grande BH (idCounty do portal + nome). Fonte unica da lista. */
export const GRANDE_BH_COUNTIES = [
  { idCounty: 2546, name: "Belo Horizonte" },
  { idCounty: 2880, name: "Nova Lima" },
  { idCounty: 2085, name: "Mário Campos" },
  { idCounty: 2077, name: "Mateus Leme" },
  { idCounty: 2678, name: "Sarzedo" },
  { idCounty: 2515, name: "Brumadinho" },
  { idCounty: 2209, name: "Ibirité" },
  { idCounty: 2340, name: "Contagem" },
  { idCounty: 2540, name: "Betim" },
  { idCounty: 2117, name: "Lagoa Santa" },
  { idCounty: 2763, name: "Ribeirão das Neves" }
] as const;

export function normalizeCityName(value: string) {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toUpperCase();
}

export const GRANDE_BH_NORMALIZED_NAMES: string[] = GRANDE_BH_COUNTIES.map((c) => normalizeCityName(c.name));

export function isGrandeBhFilter(value: string | null | undefined) {
  return !!value && normalizeCityName(value) === GRANDE_BH_FILTER;
}

const ACCENTS = "áàâãäéèêëíìîïóòôõöúùûüçÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ";
const PLAIN = "aaaaaeeeeiiiiooooouuuucAAAAAEEEEIIIIOOOOOUUUUC";

/** Condicao SQL: coluna de nome (e, se houver, de idCounty) pertence a Grande BH. */
export function grandeBhCondition(nameColumn: SQLWrapper, idColumn?: SQLWrapper): SQL {
  const names = sql.join(GRANDE_BH_NORMALIZED_NAMES.map((n) => sql`${n}`), sql`, `);
  const byName = sql`upper(translate(coalesce(${nameColumn}, ''), ${ACCENTS}, ${PLAIN})) in (${names})`;
  if (!idColumn) return sql`(${byName})`;
  const ids = sql.join(GRANDE_BH_COUNTIES.map((c) => sql`${c.idCounty}`), sql`, `);
  return sql`(${idColumn} in (${ids}) or ${byName})`;
}

/** Opcao a ser colocada no topo dos selects de cidade. */
export const GRANDE_BH_OPTION: [string, string] = [GRANDE_BH_FILTER, "GRANDE BH (11 cidades)"];
