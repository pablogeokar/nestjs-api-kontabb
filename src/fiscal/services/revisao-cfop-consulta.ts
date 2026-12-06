import { NotFoundException } from '@nestjs/common';
import {
  and,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import { contraparteCnpjCpf } from './fiscal-itens.service';
import type { MotivoItemFiscal } from './motivos-item-fiscal';
import {
  type BloqueioRevisaoCfop,
  MODELOS_REVISAO_CFOP,
  type RecorteRevisaoCfop,
} from './revisao-cfop-elegibilidade';

/**
 * Consultas da fila de revisão de CFOP, compartilhadas pela listagem e pela
 * prévia do lote: o mesmo recorte e os mesmos filtros definem o mesmo universo.
 */
export interface FiltrosRevisaoCfop {
  cfopXml?: string;
  cfop?: string;
  ncm?: string;
  motivo?: MotivoItemFiscal;
  tipoOperacao?: 'ENTRADA' | 'SAIDA';
  /** Código ou descrição do produto (contém, sem diferenciar maiúsculas). */
  produto?: string;
  numeroDocumento?: string;
  elegibilidade?: 'ELEGIVEIS' | 'BLOQUEADOS';
  /** ID de um item do recorte: traz os itens equivalentes a ele. */
  semelhanteA?: string;
  /** Código do produto no emissor, exato (chave do agrupamento por produto). */
  codigoProduto?: string;
  /** CNPJ/CPF da contraparte, exato (chave do agrupamento por produto). */
  contraparte?: string;
}

/** Identidade de um produto na fila agrupada. */
export interface ChaveGrupoRevisao {
  contraparte: string | null;
  codigoProduto: string;
  ncm: string | null;
  cfopXml: string | null;
  tipoOperacao: string;
}

/**
 * Agrupamento da fila: fornecedor (contraparte) + código do produto + NCM +
 * CFOP do XML + sentido. Mesmo critério de "semelhantes" e das decisões
 * futuras; uma diferença de NCM ou CFOP do XML separa as linhas.
 */
export const colunasGrupo = {
  contraparte: contraparteCnpjCpf,
  codigoProduto: documentosFiscaisItens.codigoProduto,
  ncm: documentosFiscaisItens.ncm,
  cfopXml: documentosFiscaisItens.cfopXml,
  tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
};

/** Condição de um grupo (igualdade exata, com nulos iguais entre si). */
export function condicaoGrupo(g: ChaveGrupoRevisao): SQL {
  return and(
    sql`${contraparteCnpjCpf} IS NOT DISTINCT FROM ${g.contraparte}`,
    eq(documentosFiscaisItens.codigoProduto, g.codigoProduto),
    sql`${documentosFiscaisItens.ncm} IS NOT DISTINCT FROM ${g.ncm}`,
    sql`${documentosFiscaisItens.cfopXml} IS NOT DISTINCT FROM ${g.cfopXml}`,
    eq(documentosFiscaisItens.tipoOperacaoEscriturada, g.tipoOperacao),
  )!;
}

/** Data de emissão da fila em SQL; mesma regra de `dataEmissaoDaFila`. */
export const dataEmissaoFilaSql = sql<string>`COALESCE(${documentosFiscais.dataEmissaoFiscal}, (${documentosFiscais.dataEmissao} AT TIME ZONE 'UTC')::date)::text`;

/** Predicado de `bloqueioRevisaoCfop` em SQL, para filtrar e contar no banco. */
export const bloqueioSql = sql<BloqueioRevisaoCfop | null>`CASE
  WHEN ${documentosFiscais.situacao} <> 'AUTORIZADA' THEN 'SITUACAO_IMPEDITIVA'
  WHEN ${documentosFiscais.xmlLeituraStatus} = 'IDENTIDADE_DIVERGENTE' THEN 'XML_IDENTIDADE_DIVERGENTE'
  WHEN 'SENTIDO_INDETERMINADO' = ANY(${documentosFiscaisItens.cfopMotivosRevisao}) THEN 'SENTIDO_INDETERMINADO'
  WHEN 'REFERENCIA_PENDENTE' = ANY(${documentosFiscaisItens.cfopMotivosRevisao}) THEN 'REFERENCIA_PENDENTE'
  WHEN 'DECISAO_MANUAL_INCOMPATIVEL' = ANY(${documentosFiscaisItens.cfopMotivosRevisao}) THEN 'DECISAO_MANUAL_INCOMPATIVEL'
  ELSE NULL END`;

function escaparLike(valor: string) {
  return valor.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Condição do recorte: empresa, modelos, pendência do item e emissão. */
export function condicaoRecorte(recorte: RecorteRevisaoCfop): SQL {
  // Forma que aproveita o índice (cliente, data fiscal): data fiscal no
  // intervalo, ou sem data fiscal e timestamp no intervalo em UTC.
  const fimExclusivo = new Date(`${recorte.dataFim}T00:00:00Z`);
  fimExclusivo.setUTCDate(fimExclusivo.getUTCDate() + 1);
  return and(
    eq(documentosFiscais.clienteId, recorte.clienteId),
    inArray(documentosFiscais.modelo, [...MODELOS_REVISAO_CFOP]),
    eq(documentosFiscaisItens.cfopRevisaoNecessaria, true),
    or(
      sql`${documentosFiscais.dataEmissaoFiscal} BETWEEN ${recorte.dataInicio}::date AND ${recorte.dataFim}::date`,
      and(
        isNull(documentosFiscais.dataEmissaoFiscal),
        sql`${documentosFiscais.dataEmissao} >= ${`${recorte.dataInicio}T00:00:00Z`}::timestamptz`,
        sql`${documentosFiscais.dataEmissao} < ${fimExclusivo.toISOString()}::timestamptz`,
      ),
    ),
  )!;
}

/**
 * Condições dos filtros da fila. `semelhanteA` traz os itens equivalentes a
 * um item de referência do mesmo recorte: mesmo produto no emissor, NCM e
 * CFOP do XML, mesmo sentido e mesma contraparte.
 */
export async function condicaoFiltros(
  db: Pick<DatabaseService['db'], 'select'>,
  recorte: RecorteRevisaoCfop,
  filtros: FiltrosRevisaoCfop,
): Promise<SQL[]> {
  const condicoes: SQL[] = [];
  if (filtros.cfopXml)
    condicoes.push(eq(documentosFiscaisItens.cfopXml, filtros.cfopXml));
  if (filtros.cfop)
    condicoes.push(eq(documentosFiscaisItens.cfop, filtros.cfop));
  if (filtros.ncm) condicoes.push(eq(documentosFiscaisItens.ncm, filtros.ncm));
  if (filtros.motivo)
    condicoes.push(
      sql`${filtros.motivo} = ANY(${documentosFiscaisItens.cfopMotivosRevisao})`,
    );
  if (filtros.tipoOperacao)
    condicoes.push(
      eq(documentosFiscaisItens.tipoOperacaoEscriturada, filtros.tipoOperacao),
    );
  if (filtros.produto) {
    const termo = `%${escaparLike(filtros.produto.trim())}%`;
    condicoes.push(
      or(
        ilike(documentosFiscaisItens.codigoProduto, termo),
        ilike(documentosFiscaisItens.descricao, termo),
      )!,
    );
  }
  if (filtros.numeroDocumento)
    condicoes.push(
      eq(documentosFiscais.numeroDocumento, filtros.numeroDocumento.trim()),
    );
  if (filtros.elegibilidade === 'ELEGIVEIS')
    condicoes.push(sql`(${bloqueioSql}) IS NULL`);
  if (filtros.elegibilidade === 'BLOQUEADOS')
    condicoes.push(sql`(${bloqueioSql}) IS NOT NULL`);
  if (filtros.codigoProduto)
    condicoes.push(
      eq(documentosFiscaisItens.codigoProduto, filtros.codigoProduto),
    );
  if (filtros.contraparte)
    condicoes.push(sql`${contraparteCnpjCpf} = ${filtros.contraparte}`);
  if (filtros.semelhanteA) {
    const [referencia] = await db
      .select({
        codigoProduto: documentosFiscaisItens.codigoProduto,
        ncm: documentosFiscaisItens.ncm,
        cfopXml: documentosFiscaisItens.cfopXml,
        tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
        contraparte: contraparteCnpjCpf,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          eq(documentosFiscaisItens.id, filtros.semelhanteA),
          eq(documentosFiscais.clienteId, recorte.clienteId),
        ),
      )
      .limit(1);
    if (!referencia)
      throw new NotFoundException('Item de referência não encontrado.');
    // Contexto incompleto não vira semelhança: sem NCM, CFOP do XML ou
    // contraparte, só o próprio item entra.
    if (!referencia.ncm || !referencia.cfopXml || !referencia.contraparte)
      condicoes.push(eq(documentosFiscaisItens.id, filtros.semelhanteA));
    else
      condicoes.push(
        eq(documentosFiscaisItens.codigoProduto, referencia.codigoProduto),
        eq(documentosFiscaisItens.ncm, referencia.ncm),
        eq(documentosFiscaisItens.cfopXml, referencia.cfopXml),
        eq(
          documentosFiscaisItens.tipoOperacaoEscriturada,
          referencia.tipoOperacao,
        ),
        sql`${contraparteCnpjCpf} = ${referencia.contraparte}`,
      );
  }
  return condicoes;
}
