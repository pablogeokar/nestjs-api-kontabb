import { sql } from 'drizzle-orm';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import type { TipoOperacaoEscriturada } from './cfop.service';

const CFOP_DEVOLUCAO_VENDA = '^[12](20[12]|41[01])$';
const DEVOLUCAO_VENDA = new RegExp(CFOP_DEVOLUCAO_VENDA);
const CFOP_DEVOLUCAO_COMPRA = '^([567](20[12]|210|55[36])|[56]41[0-3]|7211)$';

// O Drizzle remove qualificadores dos campos no SELECT de uma única tabela.
// A referência à NF-e deve continuar apontando para o documento fora da subconsulta.
export const documentoFiscalIdExterno = sql`${documentosFiscais}.${sql.identifier(documentosFiscais.id.name)}`;

export function ehCfopDevolucaoVenda(cfop: string) {
  return DEVOLUCAO_VENDA.test(cfop);
}

export function ehVendaStComRetencaoAnterior(cfop: string) {
  return ['5405', '6404', '6405'].includes(cfop);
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
