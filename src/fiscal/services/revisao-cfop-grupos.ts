import { and, asc, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PaginationParams } from '../../common/types';
import type { DatabaseService } from '../../database/database.service';
import {
  cfops,
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import { contraparteNome, contraparteUf } from './fiscal-itens.service';
import {
  bloqueioSql,
  colunasGrupo,
  condicaoFiltros,
  condicaoRecorte,
  dataEmissaoFilaSql,
  type FiltrosRevisaoCfop,
} from './revisao-cfop-consulta';
import type { RecorteRevisaoCfop } from './revisao-cfop-elegibilidade';

const cfopsXml = alias(cfops, 'cfops_xml_grupo');

function lista(valor: string | null): string[] {
  return [
    ...new Set(
      (valor ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ].sort();
}

/**
 * Fila agrupada por produto do fornecedor: uma linha por fornecedor +
 * código do produto + NCM + CFOP do XML + sentido, com as notas em que o
 * produto aparece no recorte. Mesmo recorte e filtros da fila por item.
 */
export async function listarGruposRevisao(
  db: DatabaseService['db'],
  input: RecorteRevisaoCfop & {
    filtros: FiltrosRevisaoCfop;
    pagination: PaginationParams;
  },
) {
  const where = and(
    condicaoRecorte(input),
    ...(await condicaoFiltros(db, input, input.filtros)),
  );
  const descricao = sql<string>`min(${documentosFiscaisItens.descricao})`;
  const linhas = await db
    .select({
      ...colunasGrupo,
      descricao,
      contraparteNome: sql<string | null>`min(${contraparteNome})`,
      contraparteUf: sql<string | null>`min(${contraparteUf})`,
      cfopXmlDescricao: sql<string | null>`min(${cfopsXml.descricao})`,
      itens: sql<number>`count(*)::int`,
      documentos: sql<number>`count(DISTINCT ${documentosFiscais.id})::int`,
      elegiveis: sql<number>`(count(*) FILTER (WHERE (${bloqueioSql}) IS NULL))::int`,
      cfopsAtuais: sql<string>`string_agg(DISTINCT ${documentosFiscaisItens.cfop}, ',')`,
      motivos: sql<
        string | null
      >`string_agg(DISTINCT array_to_string(${documentosFiscaisItens.cfopMotivosRevisao}, ','), ',')`,
      bloqueios: sql<string | null>`string_agg(DISTINCT (${bloqueioSql}), ',')`,
      sugestoes: sql<
        string | null
      >`string_agg(DISTINCT ${documentosFiscaisItens.cfopSugerido}, ',')`,
      sugestaoDeDecisaoFutura: sql<boolean>`bool_and(${documentosFiscaisItens.cfopDecisaoFuturaId} IS NOT NULL)`,
      primeiraEmissao: sql<string>`min(${dataEmissaoFilaSql})`,
      ultimaEmissao: sql<string>`max(${dataEmissaoFilaSql})`,
      itemId: sql<string>`min(${documentosFiscaisItens.id}::text)`,
      versao: sql<string>`min(${documentosFiscaisItens.atualizadoEm}::text)`,
      totalGrupos: sql<number>`(count(*) OVER ())::int`,
    })
    .from(documentosFiscaisItens)
    .innerJoin(
      documentosFiscais,
      eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
    )
    .leftJoin(cfopsXml, eq(cfopsXml.codigo, documentosFiscaisItens.cfopXml))
    .where(where)
    .groupBy(
      colunasGrupo.contraparte,
      colunasGrupo.codigoProduto,
      colunasGrupo.ncm,
      colunasGrupo.cfopXml,
      colunasGrupo.tipoOperacao,
    )
    .orderBy(
      asc(descricao),
      asc(colunasGrupo.codigoProduto),
      asc(colunasGrupo.contraparte),
      asc(colunasGrupo.ncm),
      asc(colunasGrupo.cfopXml),
      asc(colunasGrupo.tipoOperacao),
    )
    .limit(input.pagination.limit)
    .offset(input.pagination.offset);
  const [totais] = await db
    .select({
      itens: sql<number>`count(*)::int`,
      documentos: sql<number>`count(DISTINCT ${documentosFiscais.id})::int`,
      elegiveis: sql<number>`(count(*) FILTER (WHERE (${bloqueioSql}) IS NULL))::int`,
      grupos: sql<number>`count(DISTINCT (${colunasGrupo.contraparte}, ${colunasGrupo.codigoProduto}, ${colunasGrupo.ncm}, ${colunasGrupo.cfopXml}, ${colunasGrupo.tipoOperacao}))::int`,
    })
    .from(documentosFiscaisItens)
    .innerJoin(
      documentosFiscais,
      eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
    )
    .where(where);
  return {
    totais: {
      itens: Number(totais?.itens ?? 0),
      documentos: Number(totais?.documentos ?? 0),
      elegiveis: Number(totais?.elegiveis ?? 0),
      grupos: Number(totais?.grupos ?? 0),
    },
    total: Number(totais?.grupos ?? 0),
    data: linhas.map((l) => {
      const sugestoes = lista(l.sugestoes);
      const unico = l.itens === 1;
      return {
        chave: {
          contraparte: l.contraparte,
          codigoProduto: l.codigoProduto,
          ncm: l.ncm,
          cfopXml: l.cfopXml,
          tipoOperacao: l.tipoOperacao,
        },
        produto: {
          codigo: l.codigoProduto,
          descricao: l.descricao,
          ncm: l.ncm,
        },
        operacao: {
          tipo: l.tipoOperacao,
          contraparte_cnpj_cpf: l.contraparte,
          contraparte_nome: l.contraparteNome,
          contraparte_uf: l.contraparteUf,
        },
        cfop_xml: l.cfopXml,
        cfop_xml_descricao: l.cfopXmlDescricao,
        cfops_atuais: lista(l.cfopsAtuais),
        motivos_revisao: lista(l.motivos),
        bloqueios: lista(l.bloqueios),
        itens: l.itens,
        documentos: l.documentos,
        elegiveis: l.elegiveis,
        // Sugestão só quando todas as ocorrências concordam.
        cfop_sugerido: sugestoes.length === 1 ? sugestoes[0] : null,
        cfop_sugerido_origem:
          sugestoes.length === 1
            ? l.sugestaoDeDecisaoFutura
              ? 'DECISAO_FUTURA'
              : 'PERSISTIDO'
            : null,
        primeira_emissao: l.primeiraEmissao,
        ultima_emissao: l.ultimaEmissao,
        // Grupo de uma ocorrência: corrige direto, com a versão do item.
        item_unico: unico ? { id: l.itemId, versao: l.versao } : null,
      };
    }),
  };
}
