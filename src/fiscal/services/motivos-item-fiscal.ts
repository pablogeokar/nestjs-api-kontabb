/**
 * Contrato de motivos estáveis da escrituração de um item.
 *
 * Os códigos são parte do contrato com a interface, a exportação e os testes:
 * não renomear. Cada código descreve UMA causa de o item não estar definitivo.
 * Um item pode acumular vários.
 */
export const MOTIVOS_ITEM_FISCAL = [
  // O sentido (entrada/saída) não pôde ser concluído com os fatos disponíveis.
  'SENTIDO_INDETERMINADO',
  // XML do documento ausente, malformado ou inacessível.
  'XML_INDISPONIVEL',
  // XML de outra identidade ou com divergência de totais.
  'XML_DIVERGENTE',
  // Devolução sem documento de origem localizado ou ainda pendente.
  'REFERENCIA_PENDENTE',
  // A destinação (revenda, uso/consumo, ativo) não é conclusiva.
  'DESTINACAO_AMBIGUA',
  // Regra, equivalência ou CFOP de destino inativo, inexistente ou incompatível.
  'REGRA_INATIVA',
  // Regras do mesmo escopo e prioridade chegam a resultados diferentes.
  'REGRA_CONFLITANTE',
  // Decisão manual que já não serve ao contexto atual.
  'DECISAO_MANUAL_INCOMPATIVEL',
  // Sem regra nem equivalência segura: classificação humana necessária.
  'CLASSIFICACAO_PENDENTE',
  // CFOP sem equivalente cadastrado no catálogo.
  'CFOP_NAO_CADASTRADO',
  'CFOP_DESTINO_NAO_CADASTRADO',
  // Saída pela perspectiva do declarante sem CFOP determinável.
  'CFOP_SAIDA_PENDENTE',
] as const;

export type MotivoItemFiscal = (typeof MOTIVOS_ITEM_FISCAL)[number];

export function unirMotivos(
  ...grupos: Array<readonly MotivoItemFiscal[] | undefined>
): MotivoItemFiscal[] {
  const vistos = new Set<MotivoItemFiscal>();
  for (const grupo of grupos) for (const m of grupo ?? []) vistos.add(m);
  return MOTIVOS_ITEM_FISCAL.filter((m) => vistos.has(m));
}

export function ehMotivoItemFiscal(valor: unknown): valor is MotivoItemFiscal {
  return (
    typeof valor === 'string' &&
    (MOTIVOS_ITEM_FISCAL as readonly string[]).includes(valor)
  );
}

/**
 * Motivos que viram aviso no resultado da importação de XML, em ordem de
 * prioridade: um item gera no máximo um aviso, o primeiro desta lista que
 * estiver entre os seus motivos.
 */
export const MOTIVOS_AVISO_IMPORTACAO = [
  'CFOP_SAIDA_PENDENTE',
  'CFOP_DESTINO_NAO_CADASTRADO',
  'CFOP_NAO_CADASTRADO',
  'SENTIDO_INDETERMINADO',
] as const satisfies readonly MotivoItemFiscal[];
export type MotivoAvisoImportacao = (typeof MOTIVOS_AVISO_IMPORTACAO)[number];
export function motivoDeAvisoNaImportacao(
  motivos: readonly MotivoItemFiscal[] | undefined,
): MotivoAvisoImportacao | null {
  return (
    MOTIVOS_AVISO_IMPORTACAO.find((m) => motivos?.includes(m) ?? false) ?? null
  );
}
export type SituacaoItemFiscal =
  | 'REVISAO'
  | 'MANUAL'
  | 'DEFINITIVO'
  // Gravado antes do contrato de motivos: não é promovido a definitivo.
  | 'LEGADO';

export function situacaoDoItem(item: {
  cfopRevisaoNecessaria: boolean;
  cfopManual: boolean;
  cfopOrigemResolucao: string | null;
}): SituacaoItemFiscal {
  if (item.cfopRevisaoNecessaria) return 'REVISAO';
  if (item.cfopManual) return 'MANUAL';
  if (!item.cfopOrigemResolucao) return 'LEGADO';
  return 'DEFINITIVO';
}

/** Colunas de contrato gravadas no item a partir de uma resolução. */
export function camposContratoItem(resolvido: {
  revisaoNecessaria: boolean;
  cfopSugerido?: string;
  motivosRevisao?: readonly MotivoItemFiscal[];
}) {
  return {
    cfopSugerido: resolvido.revisaoNecessaria
      ? (resolvido.cfopSugerido ?? null)
      : null,
    cfopMotivosRevisao: resolvido.revisaoNecessaria
      ? unirMotivos(resolvido.motivosRevisao)
      : [],
  };
}

export const SEM_PENDENCIA_DE_ITEM = {
  cfopSugerido: null,
  cfopMotivosRevisao: [] as MotivoItemFiscal[],
};
