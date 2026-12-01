// Cobertura geografica do app. Padrao: Minas Gerais inteira.
// SCOPE_REGION=rmbh restringe as telas aos 34 municipios da RMBH (comportamento antigo).
export function isAllMinasScope() {
  return process.env.SCOPE_REGION?.trim().toLowerCase() !== "rmbh";
}
