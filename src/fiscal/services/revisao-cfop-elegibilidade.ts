import { BadRequestException } from '@nestjs/common';

/** Modelos cobertos pela fila: NF-e (55) e NFC-e (65). */
export const MODELOS_REVISAO_CFOP = ['55', '65'] as const;

/**
 * Por que uma pendência do recorte não pode ser resolvida pela tabela. A linha
 * aparece na fila com o motivo e o acesso ao documento, onde a ação certa é
 * outra (regularizar a nota, importar a compra, conferir a decisão anterior).
 */
export const BLOQUEIOS_REVISAO_CFOP = [
  // Nota não autorizada (cancelada, denegada, resumo): não há escrituração a corrigir.
  'SITUACAO_IMPEDITIVA',
  // O XML armazenado é de outro documento: a identidade precisa ser regularizada.
  'XML_IDENTIDADE_DIVERGENTE',
  // Não se sabe se a operação é entrada ou saída: o CFOP depende disso.
  'SENTIDO_INDETERMINADO',
  // A devolução depende de uma compra de origem ainda não localizada.
  'REFERENCIA_PENDENTE',
  // Havia uma decisão manual que já não serve: conferir no documento.
  'DECISAO_MANUAL_INCOMPATIVEL',
  // Fora do escopo da fila (modelo, item sem pendência).
  'FORA_DO_ESCOPO',
] as const;
export type BloqueioRevisaoCfop = (typeof BLOQUEIOS_REVISAO_CFOP)[number];

export interface EstadoItemRevisaoCfop {
  modelo: string;
  situacao: string;
  xmlLeituraStatus: string | null;
  cfopRevisaoNecessaria: boolean;
  /** Motivos gravados no item (`cfop_motivos_revisao`). */
  motivos: readonly string[];
}

/**
 * Predicado único de elegibilidade da fila, usado na listagem e de novo sob
 * lock na gravação. `null` significa que a correção pela tabela é permitida.
 * Integridade não conferida não bloqueia: a confirmação do CFOP resolve só a
 * pendência do item, e o documento segue pendente pela integridade.
 */
export function bloqueioRevisaoCfop(
  estado: EstadoItemRevisaoCfop,
): BloqueioRevisaoCfop | null {
  if (
    !(MODELOS_REVISAO_CFOP as readonly string[]).includes(estado.modelo) ||
    !estado.cfopRevisaoNecessaria
  )
    return 'FORA_DO_ESCOPO';
  if (estado.situacao !== 'AUTORIZADA') return 'SITUACAO_IMPEDITIVA';
  if (estado.xmlLeituraStatus === 'IDENTIDADE_DIVERGENTE')
    return 'XML_IDENTIDADE_DIVERGENTE';
  if (estado.motivos.includes('SENTIDO_INDETERMINADO'))
    return 'SENTIDO_INDETERMINADO';
  if (estado.motivos.includes('REFERENCIA_PENDENTE'))
    return 'REFERENCIA_PENDENTE';
  if (estado.motivos.includes('DECISAO_MANUAL_INCOMPATIVEL'))
    return 'DECISAO_MANUAL_INCOMPATIVEL';
  return null;
}

export interface RecorteRevisaoCfop {
  clienteId: string;
  /** 'AAAA-MM' */
  competencia: string;
  /** 'AAAA-MM-DD', inclusivo */
  dataInicio: string;
  /** 'AAAA-MM-DD', inclusivo */
  dataFim: string;
}

function dataReal(valor: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
  const data = new Date(`${valor}T00:00:00Z`);
  return (
    !Number.isNaN(data.getTime()) && data.toISOString().slice(0, 10) === valor
  );
}

/**
 * Valida o recorte da fila: competência 'AAAA-MM' e intervalo de emissão
 * finito, com datas reais, em ordem e dentro da competência.
 */
export function validarRecorteRevisaoCfop(recorte: RecorteRevisaoCfop) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(recorte.competencia))
    throw new BadRequestException(
      'Competência inválida. Use o formato AAAA-MM.',
    );
  if (!dataReal(recorte.dataInicio) || !dataReal(recorte.dataFim))
    throw new BadRequestException(
      'Informe datas de emissão reais no formato AAAA-MM-DD.',
    );
  if (recorte.dataInicio > recorte.dataFim)
    throw new BadRequestException(
      'A data inicial não pode ser posterior à data final.',
    );
  if (
    !recorte.dataInicio.startsWith(recorte.competencia) ||
    !recorte.dataFim.startsWith(recorte.competencia)
  )
    throw new BadRequestException(
      `O intervalo de emissão deve estar dentro da competência ${recorte.competencia}.`,
    );
}

/**
 * Data de emissão usada pela fila: a data fiscal gravada ou, no acervo legado
 * sem ela, o dia UTC do timestamp de emissão. É a mesma regra da competência
 * do fechamento (`competenciaFechamentoDocumento`) e da condição SQL da fila.
 */
export function dataEmissaoDaFila(
  dataEmissaoFiscal: string | null,
  dataEmissao: Date | null,
): string | null {
  if (dataEmissaoFiscal && /^\d{4}-\d{2}-\d{2}$/.test(dataEmissaoFiscal))
    return dataEmissaoFiscal;
  if (dataEmissao instanceof Date && !Number.isNaN(dataEmissao.getTime()))
    return dataEmissao.toISOString().slice(0, 10);
  return null;
}

export function dentroDoRecorte(
  recorte: Pick<RecorteRevisaoCfop, 'dataInicio' | 'dataFim'>,
  data: string | null,
): boolean {
  return data !== null && data >= recorte.dataInicio && data <= recorte.dataFim;
}
