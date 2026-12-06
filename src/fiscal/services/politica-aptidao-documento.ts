/**
 * Política única de aptidão de escrituração de NF-e.
 *
 * Situação SEFAZ, manifestação, integridade e pendências de item são dimensões
 * independentes. Todos os canais (importação, DF-e, reprocessamento, edição de
 * CFOP) devem derivar `escriturado` e `escrituracaoStatus` desta função, lendo
 * o estado atual do documento dentro da transação.
 */
export type EscrituracaoStatusDocumento =
  'ESCRITURADO' | 'NAO_ESCRITURAVEL' | 'PENDENTE_REVISAO';

/** Manifestações que impedem a escrituração até uma confirmação documental. */
export const MANIFESTACOES_BLOQUEANTES = [
  'CIENCIA',
  'DESCONHECIDA',
  'NAO_REALIZADA',
] as const;

export type MotivoAptidaoDocumento =
  | 'SITUACAO_NAO_AUTORIZADA'
  | 'MANIFESTACAO_BLOQUEANTE'
  | 'INTEGRIDADE_NAO_CONFERIDA'
  | 'ITEM_PENDENTE';

export interface EntradaAptidaoDocumento {
  situacao: string | null | undefined;
  /** Ausente equivale a `SEM_MANIFESTACAO`. */
  manifestacaoStatus?: string | null;
  /**
   * Quando informada, qualquer valor diferente de `OK` mantém o documento em
   * revisão. Canais que ainda não conhecem a integridade omitem o campo.
   */
  integridadeStatus?: string | null;
  itensPendentes: number;
}

export interface DecisaoAptidaoDocumento {
  escriturado: boolean;
  escrituracaoStatus: EscrituracaoStatusDocumento;
  motivos: MotivoAptidaoDocumento[];
}

export function manifestacaoBloqueiaEscrituracao(
  manifestacaoStatus: string | null | undefined,
): boolean {
  return (MANIFESTACOES_BLOQUEANTES as readonly string[]).includes(
    manifestacaoStatus ?? 'SEM_MANIFESTACAO',
  );
}

export function decidirAptidaoDocumento(
  entrada: EntradaAptidaoDocumento,
): DecisaoAptidaoDocumento {
  if (entrada.situacao !== 'AUTORIZADA')
    return {
      escriturado: false,
      escrituracaoStatus: 'NAO_ESCRITURAVEL',
      motivos: ['SITUACAO_NAO_AUTORIZADA'],
    };
  if (manifestacaoBloqueiaEscrituracao(entrada.manifestacaoStatus))
    return {
      escriturado: false,
      escrituracaoStatus: 'NAO_ESCRITURAVEL',
      motivos: ['MANIFESTACAO_BLOQUEANTE'],
    };
  const motivos: MotivoAptidaoDocumento[] = [];
  if (
    entrada.integridadeStatus !== undefined &&
    entrada.integridadeStatus !== 'OK'
  )
    motivos.push('INTEGRIDADE_NAO_CONFERIDA');
  if (entrada.itensPendentes > 0) motivos.push('ITEM_PENDENTE');
  return {
    escriturado: true,
    escrituracaoStatus: motivos.length ? 'PENDENTE_REVISAO' : 'ESCRITURADO',
    motivos,
  };
}

/** Campos persistidos derivados da decisão, para uso em `.set()` do Drizzle. */
export function aptidaoParaUpdate(decisao: DecisaoAptidaoDocumento) {
  return {
    escriturado: decisao.escriturado,
    escrituracaoStatus: decisao.escrituracaoStatus,
  };
}
