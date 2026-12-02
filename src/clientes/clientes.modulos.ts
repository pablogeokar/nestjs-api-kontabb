/** Módulos do painel do cliente que a contabilidade pode habilitar por cliente. */
export const CLIENTE_MODULOS = [
  'OBRIGACOES',
  'DEPARTAMENTO_PESSOAL',
  'FISCAL',
  'FINANCEIRO',
] as const;

export type ClienteModulo = (typeof CLIENTE_MODULOS)[number];

/** Remove duplicados e valores inválidos, mantendo a ordem canônica. */
export function normalizarModulos(valor: unknown): ClienteModulo[] {
  if (!Array.isArray(valor)) return [...CLIENTE_MODULOS];
  return CLIENTE_MODULOS.filter((modulo) => valor.includes(modulo));
}
