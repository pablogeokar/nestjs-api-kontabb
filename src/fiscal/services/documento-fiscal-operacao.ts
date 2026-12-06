import { sql } from 'drizzle-orm';
import { colunaQualificada } from '../../database/coluna-qualificada';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import type { AbrangenciaCfop, TipoOperacaoEscriturada } from './cfop.service';

const CFOP_DEVOLUCAO_VENDA = '^[12](20[12]|41[01])$';
const DEVOLUCAO_VENDA = new RegExp(CFOP_DEVOLUCAO_VENDA);
const CFOP_DEVOLUCAO_COMPRA = '^([567](20[12]|210|55[36])|[56]41[0-3]|7211)$';

// A referência à NF-e deve continuar apontando para o documento fora da
// subconsulta (ver `colunaQualificada`).
export const documentoFiscalIdExterno = colunaQualificada(documentosFiscais.id);

export function ehCfopDevolucaoVenda(cfop: string) {
  return DEVOLUCAO_VENDA.test(cfop);
}

export function ehVendaStComRetencaoAnterior(cfop: string) {
  return ['5405', '6404', '6405'].includes(cfop);
}

export function abrangenciaFromCodigo(codigo: string): AbrangenciaCfop {
  if (['1', '5'].includes(codigo[0])) return 'ESTADUAL';
  if (['2', '6'].includes(codigo[0])) return 'INTERESTADUAL';
  return 'EXTERIOR';
}
/**
 * CFOP genérico (x949) do sentido escriturado e da mesma abrangência do CFOP
 * de origem, usado enquanto o item aguarda revisão. Recebe o código (ou só o
 * primeiro dígito) do CFOP do XML.
 */
export function cfopProvisorio(
  cfopOrigem: string,
  tipoOperacao: TipoOperacaoEscriturada,
): string {
  const abrangencia = abrangenciaFromCodigo(cfopOrigem);
  if (tipoOperacao === 'ENTRADA') {
    if (abrangencia === 'INTERESTADUAL') return '2949';
    if (abrangencia === 'EXTERIOR') return '3949';
    return '1949';
  }
  if (abrangencia === 'INTERESTADUAL') return '6949';
  if (abrangencia === 'EXTERIOR') return '7949';
  return '5949';
}
export function convertDirection(
  cfop: string,
  tipoOperacao: TipoOperacaoEscriturada,
) {
  // A entrada de mercadoria com imposto retido depende da destinação.
  if (tipoOperacao === 'ENTRADA' && ehVendaStComRetencaoAnterior(cfop))
    return cfop;
  const mappings =
    tipoOperacao === 'ENTRADA'
      ? { '5': '1', '6': '2', '7': '3' }
      : { '1': '5', '2': '6', '3': '7' };
  const prefix = mappings[cfop[0] as keyof typeof mappings];
  return prefix ? `${prefix}${cfop.slice(1)}` : cfop;
}

export function devolucaoCompraItemSql() {
  return sql<boolean>`(${documentosFiscais.modelo} = '55'
    AND ${documentosFiscaisItens.tipoOperacaoEscriturada} = 'SAIDA'
    AND (${documentosFiscaisItens.cfop} ~ ${CFOP_DEVOLUCAO_COMPRA}
      OR (${documentosFiscais.tpNfXml} = '0'
        AND ${documentosFiscaisItens.cfopRevisaoNecessaria}
        AND COALESCE(${documentosFiscaisItens.cfopXml}, '') ~ ${CFOP_DEVOLUCAO_VENDA})))`;
}

export function devolucaoCompraDocumentoSql() {
  return sql<boolean>`(${documentosFiscais.modelo} = '55'
    AND ${documentosFiscais.tipoOperacaoEscriturada} = 'SAIDA'
    AND EXISTS (
      SELECT 1 FROM ${documentosFiscaisItens}
      WHERE ${documentosFiscaisItens.documentoFiscalId} = ${documentoFiscalIdExterno}
        AND ${devolucaoCompraItemSql()}
    ))`;
}
