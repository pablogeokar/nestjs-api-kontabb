import { createHash } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, eq, inArray, not, notInArray, or, sql } from 'drizzle-orm';
import type { PaginationParams } from '../../common/types';
import { DatabaseService } from '../../database/database.service';
import {
  clientes,
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
  fiscalRevisaoCfopLotes,
} from '../../database/schema';
import { CfopService } from './cfop.service';
import { gravarCfopManualDoItem } from './confirmacao-cfop-manual';
import { abrangenciaFromCodigo } from './documento-fiscal-operacao';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
import { FiscalClosingService } from './fiscal-closing.service';
import {
  adquirirLockDocumento,
  ordenarDocumentosParaLock,
  resolverEscopoFechamentoDocumento,
} from './fiscal-lock-protocol';
import {
  bloqueioSql,
  condicaoFiltros,
  condicaoRecorte,
  dataEmissaoFilaSql,
  type ChaveGrupoRevisao,
  condicaoGrupo,
  type FiltrosRevisaoCfop,
} from './revisao-cfop-consulta';
import {
  bloqueioRevisaoCfop,
  dataEmissaoDaFila,
  dentroDoRecorte,
  type RecorteRevisaoCfop,
  validarRecorteRevisaoCfop,
} from './revisao-cfop-elegibilidade';

/**
 * Máximo de itens elegíveis gravados por confirmação, numa só transação.
 * Medido no banco de teste isolado (teste de integração do lote): 500 itens
 * em 50 notas gravam em poucos segundos, com os locks do protocolo.
 */
export const LIMITE_ITENS_LOTE = 500;
/** Máximo de itens que uma seleção pode resolver (elegíveis e bloqueados). */
export const LIMITE_SELECAO = 2000;
/** Validade de uma prévia não confirmada. */
export const VALIDADE_PREVIA_MS = 30 * 60 * 1000;

export type SelecaoLote =
  | { tipo: 'IDS'; itemIds: string[] }
  | {
      tipo: 'FILTROS';
      filtros: FiltrosRevisaoCfop;
      excluidos: string[];
      /** Produtos da fila agrupada tirados do conjunto. */
      gruposExcluidos?: ChaveGrupoRevisao[];
    }
  /** Produtos da fila agrupada, dentro dos filtros atuais. */
  | {
      tipo: 'GRUPOS';
      grupos: ChaveGrupoRevisao[];
      filtros: FiltrosRevisaoCfop;
    };

/** Impedimento de um item escolhido que a prévia não grava. */
export type BloqueioLote =
  | NonNullable<ReturnType<typeof bloqueioRevisaoCfop>>
  | 'CFOP_SENTIDO_INCOMPATIVEL'
  | 'CFOP_ABRANGENCIA_INCOMPATIVEL';

export interface LinhaPrevia {
  item_id: string;
  versao: string;
  documento_id: string;
  documento: {
    modelo: string;
    serie: string | null;
    numero: string;
    data_emissao: string;
  };
  numero_item: number;
  produto: { codigo: string; descricao: string; ncm: string | null };
  tipo_operacao: string;
  cfop_xml: string | null;
  cfop_atual: string;
  cfop_novo: string;
  status: 'ELEGIVEL' | 'BLOQUEADO';
  bloqueio: BloqueioLote | null;
  /**
   * `CONFIRMA_CODIGO_ATUAL`: o destino é o próprio CFOP gravado; a gravação
   * resolve a pendência do item sem trocar o código.
   */
  alteracao: 'ALTERA_CFOP' | 'CONFIRMA_CODIGO_ATUAL' | null;
}

/** Resultado gravado de um lote aplicado, devolvido também nas repetições. */
export interface ResultadoLoteRevisaoCfop {
  protocolo: string;
  cfop: string;
  itens_alterados: number;
  notas_alteradas: number;
  notas_aptas: number;
  notas_com_pendencias: number;
  itens_pendentes_nessas_notas: number;
  bloqueados_na_previa: number;
  revisoes_pos_fechamento: string[];
  documento_ids: string[];
}

function erro(
  Tipo:
    | typeof ConflictException
    | typeof UnprocessableEntityException
    | typeof NotFoundException,
  code: string,
  message: string,
) {
  return new Tipo({ code, message });
}

/**
 * Revisão de CFOP em lote: a prévia resolve no servidor o conjunto escolhido
 * (IDs ou filtros com exclusões), valida cada linha e guarda o plano; a
 * confirmação grava exatamente os elegíveis dessa prévia, numa transação, ou
 * nada. Repetir a confirmação com a mesma chave devolve o resultado original.
 */
@Injectable()
export class RevisaoCfopLoteService {
  constructor(
    private readonly database: DatabaseService,
    private readonly cfopService: CfopService,
    private readonly closing: FiscalClosingService,
  ) {}

  private async catalogo(codigo: string) {
    try {
      const cfop = await this.cfopService.getCfop(codigo);
      if (!cfop.ativo)
        throw erro(
          UnprocessableEntityException,
          'REVISAO_CFOP_CFOP_INATIVO',
          `O CFOP ${cfop.codigo} está inativo no catálogo.`,
        );
      return cfop;
    } catch (e) {
      if (e instanceof NotFoundException)
        throw erro(
          UnprocessableEntityException,
          'REVISAO_CFOP_CFOP_INEXISTENTE',
          `O CFOP ${codigo} não existe no catálogo.`,
        );
      throw e;
    }
  }

  async criarPrevia(
    input: RecorteRevisaoCfop & {
      actorUserId: string;
      cfop: string;
      justificativa?: string;
      selecao: SelecaoLote;
    },
  ) {
    validarRecorteRevisaoCfop(input);
    const db = this.database.db;
    const [cliente] = await db
      .select({ id: clientes.id })
      .from(clientes)
      .where(eq(clientes.id, input.clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const destino = await this.catalogo(input.cfop);
    const selecao = input.selecao;
    const condicoes =
      selecao.tipo === 'IDS'
        ? [inArray(documentosFiscaisItens.id, selecao.itemIds)]
        : selecao.tipo === 'GRUPOS'
          ? [
              ...(await condicaoFiltros(db, input, selecao.filtros)),
              or(...selecao.grupos.map(condicaoGrupo))!,
            ]
          : [
              ...(await condicaoFiltros(db, input, selecao.filtros)),
              ...(selecao.excluidos.length
                ? [notInArray(documentosFiscaisItens.id, selecao.excluidos)]
                : []),
              ...(selecao.gruposExcluidos?.length
                ? [not(or(...selecao.gruposExcluidos.map(condicaoGrupo))!)]
                : []),
            ];
    const linhas = await db
      .select({
        itemId: documentosFiscaisItens.id,
        versao: sql<string>`${documentosFiscaisItens.atualizadoEm}::text`,
        documentoId: documentosFiscais.id,
        modelo: documentosFiscais.modelo,
        serie: documentosFiscais.serie,
        numero: documentosFiscais.numeroDocumento,
        dataEmissao: dataEmissaoFilaSql,
        numeroItem: documentosFiscaisItens.numeroItem,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        descricao: documentosFiscaisItens.descricao,
        ncm: documentosFiscaisItens.ncm,
        tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
        cfopXml: documentosFiscaisItens.cfopXml,
        cfop: documentosFiscaisItens.cfop,
        bloqueio: bloqueioSql,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(and(condicaoRecorte(input), ...condicoes))
      .orderBy(
        asc(dataEmissaoFilaSql),
        asc(documentosFiscais.numeroDocumento),
        asc(documentosFiscais.id),
        asc(documentosFiscaisItens.numeroItem),
        asc(documentosFiscaisItens.id),
      )
      .limit(LIMITE_SELECAO + 1);
    if (linhas.length > LIMITE_SELECAO)
      throw erro(
        UnprocessableEntityException,
        'REVISAO_CFOP_SELECAO_GRANDE',
        `A seleção passa de ${LIMITE_SELECAO} itens. Refine os filtros.`,
      );
    const itens: LinhaPrevia[] = linhas.map((l) => {
      const bloqueio: BloqueioLote | null =
        l.bloqueio ??
        (l.tipoOperacao !== destino.tipo_operacao
          ? 'CFOP_SENTIDO_INCOMPATIVEL'
          : l.cfopXml &&
              /^[1-7]\d{3}$/.test(l.cfopXml) &&
              abrangenciaFromCodigo(l.cfopXml) !== destino.abrangencia
            ? 'CFOP_ABRANGENCIA_INCOMPATIVEL'
            : null);
      return {
        item_id: l.itemId,
        versao: l.versao,
        documento_id: l.documentoId,
        documento: {
          modelo: l.modelo,
          serie: l.serie,
          numero: l.numero,
          data_emissao: l.dataEmissao,
        },
        numero_item: l.numeroItem,
        produto: {
          codigo: l.codigoProduto,
          descricao: l.descricao,
          ncm: l.ncm,
        },
        tipo_operacao: l.tipoOperacao,
        cfop_xml: l.cfopXml,
        cfop_atual: l.cfop,
        cfop_novo: destino.codigo,
        status: bloqueio ? 'BLOQUEADO' : 'ELEGIVEL',
        bloqueio,
        alteracao: bloqueio
          ? null
          : l.cfop === destino.codigo
            ? 'CONFIRMA_CODIGO_ATUAL'
            : 'ALTERA_CFOP',
      };
    });
    const elegiveis = itens.filter((i) => i.status === 'ELEGIVEL');
    if (elegiveis.length > LIMITE_ITENS_LOTE)
      throw erro(
        UnprocessableEntityException,
        'REVISAO_CFOP_LOTE_GRANDE',
        `A seleção tem ${elegiveis.length} itens elegíveis e o máximo por confirmação é ${LIMITE_ITENS_LOTE}. Refine os filtros ou divida a seleção; nada foi aplicado.`,
      );
    const bloqueadosPorMotivo: Record<string, number> = {};
    for (const i of itens)
      if (i.bloqueio)
        bloqueadosPorMotivo[i.bloqueio] =
          (bloqueadosPorMotivo[i.bloqueio] ?? 0) + 1;
    const totais = {
      itens_selecionados: itens.length,
      documentos: new Set(itens.map((i) => i.documento_id)).size,
      elegiveis: elegiveis.length,
      documentos_elegiveis: new Set(elegiveis.map((i) => i.documento_id)).size,
      confirmam_codigo_atual: elegiveis.filter(
        (i) => i.alteracao === 'CONFIRMA_CODIGO_ATUAL',
      ).length,
      bloqueados: itens.length - elegiveis.length,
      bloqueados_por_motivo: bloqueadosPorMotivo,
      // IDs escolhidos que já não estão pendentes no recorte.
      fora_da_fila:
        selecao.tipo === 'IDS'
          ? new Set(selecao.itemIds).size - itens.length
          : 0,
    };
    const criterio =
      selecao.tipo === 'IDS'
        ? { tipo: 'IDS', quantidade: new Set(selecao.itemIds).size }
        : selecao.tipo === 'GRUPOS'
          ? {
              tipo: 'GRUPOS',
              quantidade: selecao.grupos.length,
              filtros: selecao.filtros,
            }
          : {
              tipo: 'FILTROS',
              filtros: selecao.filtros,
              excluidos: selecao.excluidos.length,
            };
    const versao = createHash('sha256')
      .update(
        JSON.stringify([
          input.actorUserId,
          input.clienteId,
          input.dataInicio,
          input.dataFim,
          destino.codigo,
          destino.atualizado_em,
          input.justificativa?.trim() || null,
          elegiveis.map((i) => [i.item_id, i.versao]),
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const [lote] = await db
      .insert(fiscalRevisaoCfopLotes)
      .values({
        clienteId: input.clienteId,
        atorUserId: input.actorUserId,
        competencia: input.competencia,
        dataInicio: input.dataInicio,
        dataFim: input.dataFim,
        cfopDestino: destino.codigo,
        justificativa: input.justificativa?.trim() || null,
        criterio,
        itens,
        totais,
        versao,
        expiraEm: new Date(Date.now() + VALIDADE_PREVIA_MS),
      })
      .returning({ id: fiscalRevisaoCfopLotes.id });
    return this.obterPrevia({
      previaId: lote.id,
      actorUserId: input.actorUserId,
      pagination: { page: 1, pageSize: 25, offset: 0, limit: 25 },
    });
  }

  /** Página da prévia (ou do lote já aplicado), só para quem a criou. */
  async obterPrevia(input: {
    previaId: string;
    actorUserId: string;
    pagination: PaginationParams;
  }) {
    const [lote] = await this.database.db
      .select()
      .from(fiscalRevisaoCfopLotes)
      .where(eq(fiscalRevisaoCfopLotes.id, input.previaId))
      .limit(1);
    if (!lote || lote.atorUserId !== input.actorUserId)
      throw new NotFoundException('Prévia não encontrada.');
    const itens = lote.itens as LinhaPrevia[];
    const { offset, limit, page, pageSize } = input.pagination;
    const destino = await this.cfopService
      .getCfop(lote.cfopDestino)
      .catch(() => null);
    return {
      id: lote.id,
      versao: lote.versao,
      estado: lote.estado,
      expira_em: lote.expiraEm.toISOString(),
      recorte: {
        cliente_id: lote.clienteId,
        competencia: lote.competencia,
        data_inicio: lote.dataInicio,
        data_fim: lote.dataFim,
      },
      cfop: {
        codigo: lote.cfopDestino,
        descricao: destino?.descricao ?? null,
        tipo_operacao: destino?.tipo_operacao ?? null,
      },
      justificativa: lote.justificativa,
      criterio: lote.criterio,
      totais: lote.totais,
      resultado: lote.resultado ?? null,
      itens: itens.slice(offset, offset + limit),
      pagination: {
        page,
        pageSize,
        total: itens.length,
        totalPages: Math.max(1, Math.ceil(itens.length / pageSize)),
        hasNext: offset + limit < itens.length,
        hasPrev: page > 1,
      },
    };
  }

  /**
   * Grava os elegíveis da prévia, todos ou nenhum. Locks na ordem do
   * protocolo: documentos (ordem de chave), escopos de fechamento (ordem de
   * competência) e só então as linhas dos itens, relidas e comparadas com a
   * versão da prévia.
   */
  async aplicar(input: {
    previaId: string;
    chaveIdempotencia: string;
    actorUserId: string;
  }) {
    try {
      return await this.database.db.transaction(async (tx) => {
        const [lote] = await tx
          .select()
          .from(fiscalRevisaoCfopLotes)
          .where(eq(fiscalRevisaoCfopLotes.id, input.previaId))
          .for('update')
          .limit(1);
        if (!lote || lote.atorUserId !== input.actorUserId)
          throw new NotFoundException('Prévia não encontrada.');
        if (lote.estado === 'APLICADA') {
          if (lote.chaveIdempotencia === input.chaveIdempotencia)
            return {
              ...(lote.resultado as unknown as ResultadoLoteRevisaoCfop),
              repetida: true,
            };
          throw erro(
            ConflictException,
            'REVISAO_CFOP_PREVIA_JA_APLICADA',
            'Esta prévia já foi aplicada. Gere uma nova prévia para outra revisão.',
          );
        }
        const [outro] = await tx
          .select({ id: fiscalRevisaoCfopLotes.id })
          .from(fiscalRevisaoCfopLotes)
          .where(
            eq(
              fiscalRevisaoCfopLotes.chaveIdempotencia,
              input.chaveIdempotencia,
            ),
          )
          .limit(1);
        if (outro)
          throw erro(
            ConflictException,
            'REVISAO_CFOP_CHAVE_REUTILIZADA',
            'A chave de confirmação já foi usada em outra revisão.',
          );
        if (lote.expiraEm.getTime() < Date.now())
          throw erro(
            ConflictException,
            'REVISAO_CFOP_PREVIA_EXPIRADA',
            'A prévia expirou. Gere uma nova prévia antes de aplicar.',
          );
        const elegiveis = (lote.itens as LinhaPrevia[]).filter(
          (i) => i.status === 'ELEGIVEL',
        );
        if (elegiveis.length === 0)
          throw erro(
            UnprocessableEntityException,
            'REVISAO_CFOP_PREVIA_SEM_ELEGIVEIS',
            'A prévia não tem itens elegíveis para gravar.',
          );
        const [cliente] = await tx
          .select({ id: clientes.id })
          .from(clientes)
          .where(eq(clientes.id, lote.clienteId))
          .limit(1);
        if (!cliente) throw new NotFoundException('Empresa não encontrada.');
        const destino = await this.catalogo(lote.cfopDestino);
        const recorte: RecorteRevisaoCfop = {
          clienteId: lote.clienteId,
          competencia: lote.competencia,
          dataInicio: lote.dataInicio,
          dataFim: lote.dataFim,
        };
        const desatualizada = () =>
          erro(
            ConflictException,
            'REVISAO_CFOP_PREVIA_DESATUALIZADA',
            'Itens da prévia mudaram desde que ela foi gerada. Nada foi gravado; gere uma nova prévia.',
          );

        // 1. Documentos, em ordem determinística de chave.
        const documentos = await tx
          .select({
            id: documentosFiscais.id,
            clienteId: documentosFiscais.clienteId,
            chaveAcesso: documentosFiscais.chaveAcesso,
            dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
            dataEmissao: documentosFiscais.dataEmissao,
          })
          .from(documentosFiscais)
          .where(
            inArray(documentosFiscais.id, [
              ...new Set(elegiveis.map((i) => i.documento_id)),
            ]),
          );
        for (const doc of ordenarDocumentosParaLock(documentos))
          await adquirirLockDocumento(tx, doc.clienteId, doc.chaveAcesso);
        // 2. Escopos de fechamento, em ordem de competência.
        const escopos = new Map<
          string,
          NonNullable<ReturnType<typeof resolverEscopoFechamentoDocumento>>
        >();
        for (const doc of documentos) {
          const escopo = resolverEscopoFechamentoDocumento(doc);
          if (escopo) escopos.set(escopo.competencia, escopo);
        }
        const revisoesPosFechamento: string[] = [];
        for (const competencia of [...escopos.keys()].sort()) {
          const escopo = escopos.get(competencia)!;
          const sinal = await this.closing.withEscopoLock(tx, escopo, () =>
            this.closing.sinalizarRevisaoPosFechamento(tx, escopo),
          );
          if (sinal.revisaoNecessaria) revisoesPosFechamento.push(competencia);
        }
        // 3. Linhas dos itens, relidas sob lock e comparadas com a prévia.
        const atuais = await tx
          .select({
            item: documentosFiscaisItens,
            revisao: sql<string>`${documentosFiscaisItens.atualizadoEm}::text`,
            modelo: documentosFiscais.modelo,
            situacao: documentosFiscais.situacao,
            xmlLeituraStatus: documentosFiscais.xmlLeituraStatus,
            dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
            dataEmissao: documentosFiscais.dataEmissao,
          })
          .from(documentosFiscaisItens)
          .innerJoin(
            documentosFiscais,
            eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
          )
          .where(
            inArray(
              documentosFiscaisItens.id,
              elegiveis.map((i) => i.item_id),
            ),
          )
          .for('update', { of: documentosFiscaisItens });
        const porId = new Map(atuais.map((a) => [a.item.id, a]));
        for (const linha of elegiveis) {
          const atual = porId.get(linha.item_id);
          if (
            !atual ||
            atual.revisao !== linha.versao ||
            atual.item.clienteId !== recorte.clienteId ||
            atual.item.documentoFiscalId !== linha.documento_id ||
            !dentroDoRecorte(
              recorte,
              dataEmissaoDaFila(atual.dataEmissaoFiscal, atual.dataEmissao),
            ) ||
            bloqueioRevisaoCfop({
              modelo: atual.modelo,
              situacao: atual.situacao,
              xmlLeituraStatus: atual.xmlLeituraStatus,
              cfopRevisaoNecessaria: atual.item.cfopRevisaoNecessaria,
              motivos: atual.item.cfopMotivosRevisao,
            }) !== null ||
            atual.item.tipoOperacaoEscriturada !== destino.tipo_operacao ||
            (atual.item.cfopXml &&
              /^[1-7]\d{3}$/.test(atual.item.cfopXml) &&
              abrangenciaFromCodigo(atual.item.cfopXml) !== destino.abrangencia)
          )
            throw desatualizada();
        }
        // 4. Gravação e aptidão, uma vez por documento.
        for (const linha of elegiveis)
          await gravarCfopManualDoItem(tx, {
            item: porId.get(linha.item_id)!.item,
            codigo: destino.codigo,
            actorUserId: input.actorUserId,
            motivo: lote.justificativa,
            origem: 'REVISAO_CFOP_LOTE',
            protocolo: lote.id,
          });
        let notasAptas = 0;
        const notasComPendencias: string[] = [];
        for (const doc of documentos) {
          const r = await reavaliarDocumentoPosReconciliacao(tx, doc.id);
          if (r?.aptidao.escrituracaoStatus === 'ESCRITURADO') notasAptas += 1;
          else notasComPendencias.push(doc.id);
        }
        const [restantes] = notasComPendencias.length
          ? await tx
              .select({ total: sql<number>`count(*)::int` })
              .from(documentosFiscaisItens)
              .where(
                and(
                  inArray(
                    documentosFiscaisItens.documentoFiscalId,
                    notasComPendencias,
                  ),
                  eq(documentosFiscaisItens.cfopRevisaoNecessaria, true),
                ),
              )
          : [{ total: 0 }];
        const resultado: ResultadoLoteRevisaoCfop = {
          protocolo: lote.id,
          cfop: destino.codigo,
          itens_alterados: elegiveis.length,
          notas_alteradas: documentos.length,
          notas_aptas: notasAptas,
          notas_com_pendencias: notasComPendencias.length,
          itens_pendentes_nessas_notas: Number(restantes?.total ?? 0),
          bloqueados_na_previa:
            (lote.totais as { bloqueados?: number }).bloqueados ?? 0,
          revisoes_pos_fechamento: revisoesPosFechamento,
          documento_ids: documentos.map((d) => d.id),
        };
        await tx.insert(eventosAuditoria).values({
          atorUserId: input.actorUserId,
          acao: 'REVISAO_CFOP_LOTE_APLICADA',
          entidadeTipo: 'CLIENTE',
          entidadeId: lote.clienteId,
          dados: {
            protocolo: lote.id,
            competencia: lote.competencia,
            dataInicio: lote.dataInicio,
            dataFim: lote.dataFim,
            cfop: destino.codigo,
            itens: elegiveis.length,
            notas: documentos.length,
            justificativa: lote.justificativa,
          },
        });
        await tx
          .update(fiscalRevisaoCfopLotes)
          .set({
            estado: 'APLICADA',
            chaveIdempotencia: input.chaveIdempotencia,
            resultado: { ...resultado },
            aplicadoEm: new Date(),
          })
          .where(eq(fiscalRevisaoCfopLotes.id, lote.id));
        return { ...resultado, repetida: false };
      });
    } catch (e) {
      // Duas confirmações simultâneas com a mesma chave em prévias diferentes.
      if (
        (e as { cause?: { constraint_name?: string } })?.cause
          ?.constraint_name === 'uidx_revisao_cfop_lotes_chave'
      )
        throw erro(
          ConflictException,
          'REVISAO_CFOP_CHAVE_REUTILIZADA',
          'A chave de confirmação já foi usada em outra revisão.',
        );
      throw e;
    }
  }
}
