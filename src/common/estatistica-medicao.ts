/**
 * Percentil por nearest-rank: o menor valor tal que pelo menos p% da amostra
 * fica igual ou abaixo dele. `p` = 0 devolve o mínimo.
 */
export function percentil(valores: readonly number[], p: number): number {
  if (valores.length === 0) {
    throw new Error('Lista de valores vazia.');
  }
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new Error('O percentil deve estar entre 0 e 100.');
  }
  const ordenados = [...valores].sort((a, b) => a - b);
  const posicao = Math.max(1, Math.ceil((p / 100) * ordenados.length));
  return ordenados[posicao - 1];
}

/**
 * Troca todo literal entre aspas simples (inclusive '' escapado) por '?', para
 * que planos de execução não carreguem valores como hash de token.
 */
export function redigirPlano(texto: string): string {
  return texto.replace(/'(?:[^']|'')*'/g, "'?'");
}
