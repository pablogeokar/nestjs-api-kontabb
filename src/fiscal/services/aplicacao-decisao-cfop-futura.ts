import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  cfops,
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
  fiscalDecisoesCfopFuturas,
} from '../../database/schema';
import {
  type CfopCatalogo,
  contraparteDoDocumento,
  decidirPorDecisoesFuturas,
  motivoResolucaoDecisaoFutura,
  type VersaoDecisaoFutura,
} from './decisao-cfop-futura';
import { SEM_EFEITO_DE_REGRA } from './efeito-regra-item';
import { SEM_PENDENCIA_DE_ITEM, unirMotivos } from './motivos-item-fiscal';
import { MODELOS_REVISAO_CFOP } from './revisao-cfop-elegibilidade';

type Executor =
  | DatabaseService['db']
  | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/** Versões (de qualquer estado) que podem alcançar os produtos informados. */
export async function carregarVersoesDecisaoFutura(
  db: Pick<Executor, 'select'>,
  clienteId: string,
  codigosProduto: readonly string[],
): Promise<VersaoDecisaoFutura[]> {
  if (codigosProduto.length === 0) return [];
  return db
    .select({
      id: fiscalDecisoesCfopFuturas.id,
      grupoId: fiscalDecisoesCfopFuturas.grupoId,
      versao: fiscalDecisoesCfopFuturas.versao,
      clienteId: fiscalDecisoesCfopFuturas.clienteId,
      contraparteCnpjCpf: fiscalDecisoesCfopFuturas.contraparteCnpjCpf,
      codigoProduto: fiscalDecisoesCfopFuturas.codigoProduto,
      ncm: fiscalDecisoesCfopFuturas.ncm,
      cfopXml: fiscalDecisoesCfopFuturas.cfopXml,
      tipoOperacao: fiscalDecisoesCfopFuturas.tipoOperacao,
      cstIcmsOrigem: fiscalDecisoesCfopFuturas.cstIcmsOrigem,
      csosnOrigem: fiscalDecisoesCfopFuturas.csosnOrigem,
      cfopDestino: fiscalDecisoesCfopFuturas.cfopDestino,
      modo: fiscalDecisoesCfopFuturas.modo,
      dataInicio: fiscalDecisoesCfopFuturas.dataInicio,
      ativadaEm: fiscalDecisoesCfopFuturas.ativadaEm,
      encerradaEm: fiscalDecisoesCfopFuturas.encerradaEm,
    })
    .from(fiscalDecisoesCfopFuturas)
    .where(
      and(
        eq(fiscalDecisoesCfopFuturas.clienteId, clienteId),
        inArray(fiscalDecisoesCfopFuturas.codigoProduto, [
          ...new Set(codigosProduto),
        ]),
      ),
    );
}

export async function carregarCatalogoDestinos(
  db: Pick<Executor, 'select'>,
  versoes: readonly VersaoDecisaoFutura[],
): Promise<Map<string, CfopCatalogo>> {
  const codigos = [...new Set(versoes.map((v) => v.cfopDestino))];
  if (codigos.length === 0) return new Map();
  const linhas = await db
    .select({
      codigo: cfops.codigo,
      ativo: cfops.ativo,
      tipoOperacao: cfops.tipoOperacao,
      abrangencia: cfops.abrangencia,
    })
    .from(cfops)
    .where(inArray(cfops.codigo, codigos));
  return new Map(linhas.map((l) => [l.codigo, l]));
}

export interface ResultadoAplicacaoFutura {
  automaticos: number;
  sugeridos: number;
  conflitos: number;
}

/**
 * Aplica as decisões futuras aos itens pendentes de um documento já gravado
 * (depois da reconciliação, antes da reavaliação da aptidão). Idempotente:
 * reimportar o mesmo documento chega à mesma decisão, porque a vigência usa a
 * primeira entrada do documento no acervo, que a reimportação preserva.
 */
export async function aplicarDecisoesFuturasNoDocumento(
  tx: Executor,
  documentoFiscalId: string,
): Promise<ResultadoAplicacaoFutura> {
  const resultado = { automaticos: 0, sugeridos: 0, conflitos: 0 };
  const [doc] = await tx
    .select({
      clienteId: documentosFiscais.clienteId,
      modelo: documentosFiscais.modelo,
      situacao: documentosFiscais.situacao,
      xmlLeituraStatus: documentosFiscais.xmlLeituraStatus,
      tipoOperacaoEscriturada: documentosFiscais.tipoOperacaoEscriturada,
      tpNfXml: documentosFiscais.tpNfXml,
      emitenteCnpjCpf: documentosFiscais.emitenteCnpjCpf,
      destinatarioCnpjCpf: documentosFiscais.destinatarioCnpjCpf,
      criadoEm: documentosFiscais.criadoEm,
      dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
      dataEmissao: documentosFiscais.dataEmissao,
    })
    .from(documentosFiscais)
    .where(eq(documentosFiscais.id, documentoFiscalId))
    .limit(1);
  if (!doc || !(MODELOS_REVISAO_CFOP as readonly string[]).includes(doc.modelo))
    return resultado;
  const itens = await tx
    .select({
      id: documentosFiscaisItens.id,
      codigoProduto: documentosFiscaisItens.codigoProduto,
      ncm: documentosFiscaisItens.ncm,
      cfopXml: documentosFiscaisItens.cfopXml,
      cfop: documentosFiscaisItens.cfop,
      tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
      cstIcms: documentosFiscaisItens.cstIcms,
      csosnIcms: documentosFiscaisItens.csosnIcms,
      revisaoNecessaria: documentosFiscaisItens.cfopRevisaoNecessaria,
      motivos: documentosFiscaisItens.cfopMotivosRevisao,
      decisaoFuturaId: documentosFiscaisItens.cfopDecisaoFuturaId,
      origem: documentosFiscaisItens.cfopOrigemResolucao,
    })
    .from(documentosFiscaisItens)
    .where(eq(documentosFiscaisItens.documentoFiscalId, documentoFiscalId));
  const versoes = await carregarVersoesDecisaoFutura(
    tx,
    doc.clienteId,
    itens.map((i) => i.codigoProduto),
  );
  const catalogo = await carregarCatalogoDestinos(tx, versoes);
  const documento = {
    clienteId: doc.clienteId,
    modelo: doc.modelo,
    situacao: doc.situacao,
    xmlLeituraStatus: doc.xmlLeituraStatus,
    contraparteCnpjCpf: contraparteDoDocumento(doc),
    primeiraEntradaEm: doc.criadoEm,
    dataEmissaoFiscal: doc.dataEmissaoFiscal,
    dataEmissao: doc.dataEmissao,
  };
  for (const item of itens) {
    // Item conclusivo de outra origem não carrega vínculo com decisão futura.
    if (!item.revisaoNecessaria) {
      if (item.decisaoFuturaId && item.origem !== 'DECISAO_FUTURA')
        await tx
          .update(documentosFiscaisItens)
          .set({ cfopDecisaoFuturaId: null })
          .where(eq(documentosFiscaisItens.id, item.id));
      continue;
    }
    const decisao = decidirPorDecisoesFuturas(
      item,
      documento,
      versoes,
      catalogo,
    );
    if (decisao.tipo === 'AUTOMATICO') {
      const v = decisao.versao;
      await tx
        .update(documentosFiscaisItens)
        .set({
          cfop: v.cfopDestino,
          cfopOrigemResolucao: 'DECISAO_FUTURA',
          cfopMotivoResolucao: motivoResolucaoDecisaoFutura(v),
          cfopRevisaoNecessaria: false,
          ...SEM_PENDENCIA_DE_ITEM,
          ...SEM_EFEITO_DE_REGRA,
          cfopDecisaoFuturaId: v.id,
          atualizadoEm: sql`clock_timestamp()`,
        })
        .where(eq(documentosFiscaisItens.id, item.id));
      resultado.automaticos += 1;
      // Reimportação idêntica não repete a trilha da mesma versão.
      if (item.decisaoFuturaId !== v.id)
        await tx.insert(eventosAuditoria).values({
          atorUserId: null,
          acao: 'DOCUMENTO_FISCAL_ITEM_CFOP_DECISAO_FUTURA',
          entidadeTipo: 'DOCUMENTO_FISCAL_ITEM',
          entidadeId: item.id,
          dados: {
            clienteId: doc.clienteId,
            documentoId: documentoFiscalId,
            cfopAnterior: item.cfop,
            cfopNovo: v.cfopDestino,
            decisaoFuturaId: v.id,
            decisaoFuturaGrupoId: v.grupoId,
            versao: v.versao,
            origem: 'DECISAO_FUTURA',
          },
        });
    } else if (decisao.tipo === 'SUGERIR') {
      await tx
        .update(documentosFiscaisItens)
        .set({
          cfopSugerido: decisao.versao.cfopDestino,
          cfopDecisaoFuturaId: decisao.versao.id,
          atualizadoEm: sql`clock_timestamp()`,
        })
        .where(eq(documentosFiscaisItens.id, item.id));
      resultado.sugeridos += 1;
    } else if (decisao.tipo === 'CONFLITO') {
      await tx
        .update(documentosFiscaisItens)
        .set({
          cfopMotivosRevisao: unirMotivos(item.motivos as never, [
            'REGRA_CONFLITANTE',
          ]),
          cfopDecisaoFuturaId: null,
          atualizadoEm: sql`clock_timestamp()`,
        })
        .where(eq(documentosFiscaisItens.id, item.id));
      resultado.conflitos += 1;
    } else if (item.decisaoFuturaId) {
      await tx
        .update(documentosFiscaisItens)
        .set({ cfopDecisaoFuturaId: null })
        .where(eq(documentosFiscaisItens.id, item.id));
    }
  }
  return resultado;
}
