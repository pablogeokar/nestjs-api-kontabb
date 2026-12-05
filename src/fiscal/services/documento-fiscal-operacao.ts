import { sql } from 'drizzle-orm';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';

const CFOP_DEVOLUCAO_VENDA = '^[12](20[12]|41[01])$';
const DEVOLUCAO_VENDA = new RegExp(CFOP_DEVOLUCAO_VENDA);
const CFOP_DEVOLUCAO_COMPRA = '^([567](20[12]|210|55[36])|[56]41[0-3]|7211)$';

// O Drizzle remove qualificadores dos campos no SELECT de uma única tabela.
// A referência à NF-e deve continuar apontando para o documento fora da subconsulta.
export const documentoFiscalIdExterno = sql`${documentosFiscais}.${sql.identifier(documentosFiscais.id.name)}`;

export function ehCfopDevolucaoVenda(cfop: string) {
  return DEVOLUCAO_VENDA.test(cfop);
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
