/** Catálogo de módulos do painel do cliente que a contabilidade pode habilitar. */
export const CLIENTE_MODULOS = [
  'OBRIGACOES',
  'DEPARTAMENTO_PESSOAL',
  'FISCAL',
  'FINANCEIRO',
  'EMISSAO_NFSE',
] as const;
export type ClienteModulo = (typeof CLIENTE_MODULOS)[number];
/** Módulos opt-in: nunca habilitados por padrão, fallback ou cadastro novo. */
export const MODULO_EMISSAO_NFSE: ClienteModulo = 'EMISSAO_NFSE';
/** Defaults legados (cadastro novo, dado ausente ou malformado). */
export const CLIENTE_MODULOS_PADRAO: readonly ClienteModulo[] = [
  'OBRIGACOES',
  'DEPARTAMENTO_PESSOAL',
  'FISCAL',
  'FINANCEIRO',
];
/** Remove duplicados e valores inválidos, mantendo a ordem canônica. */
export function normalizarModulos(valor: unknown): ClienteModulo[] {
  if (!Array.isArray(valor)) return [...CLIENTE_MODULOS_PADRAO];
  return CLIENTE_MODULOS.filter((modulo) => valor.includes(modulo));
}
/** Indica se a lista persistida concede o módulo de emissão de NFS-e. */
export function temEmissaoNfse(valor: unknown): boolean {
  return Array.isArray(valor) && valor.includes(MODULO_EMISSAO_NFSE);
}
