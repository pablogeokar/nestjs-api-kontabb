import {
  camposClassificacao,
  normalizarFornecedor,
} from './classificacao-destinacao.service';
import { adquirirLockDocumento } from './fiscal-lock-protocol';
import { efeitoRegraDoItem, SEM_EFEITO_DE_REGRA } from './efeito-regra-item';
import {
  camposContratoItem,
  SEM_PENDENCIA_DE_ITEM,
} from './motivos-item-fiscal';
import {
  aptidaoParaUpdate,
  decidirAptidaoDocumento,
} from './politica-aptidao-documento';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, count, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  classificacaoDestinacaoAprendizado,
  clientes,
  documentosFiscais,
  documentosFiscaisCteEscrituracao,
  documentosFiscaisItens,
  regrasFiscais,
} from '../../database/schema';
import { CfopService } from './cfop.service';
import {
  FiscalRuleEngineService,
  type DestinacaoMercadoria,
} from './fiscal-rule-engine.service';
import {
  FiscalClosingService,
  type FechamentoEscopo,
} from './fiscal-closing.service';

// Handle de transação do drizzle, derivado do callback de `db.transaction`.
// Usado para encadear a participação no lock de escopo (R1.6) dentro da mesma
// transação da mutação.
type FiscalTx = Parameters<
  Parameters<DatabaseService['db']['transaction']>[0]
>[0];

// Toda edição de regra/CFOP de um item/CT-e muda o CFOP/CST escriturado de um
// documento de uma competência, logo altera as ENTRADAS do fechamento da EFD
// ICMS/IPI daquele período. Mutações desses dados devem participar do lock do
// mesmo escopo (R1.6).
const OBRIGACAO_FECHAMENTO_REGRA = 'EFD_ICMS_IPI' as const;

type RegraRow = typeof regrasFiscais.$inferSelect;

interface RegraMutation {
  clienteId: string | null;
  nomeRegra: string;
  prioridade?: number;
  tipoOperacaoOrigem?: string | null;
  cfopOrigem?: string | null;
  ncm?: string | null;
  fornecedorCnpjCpf?: string | null;
  ufOrigem?: string | null;
  destinacaoMercadoria?: string | null;
  cfopDestino: string;
  cstIcmsDestino?: string | null;
  csosnDestino?: string | null;
  apropriaCreditoIcms?: boolean;
  apropriaCreditoIpi?: boolean;
  cstPisDestino?: string | null;
  cstCofinsDestino?: string | null;
  exigeCiap?: boolean;
  exigeDifalEntrada?: boolean;
  observacaoFiscal?: string | null;
  ativo?: boolean;
}

@Injectable()
export class RegrasFiscaisService {
  constructor(
    private readonly database: DatabaseService,
    private readonly ruleEngine: FiscalRuleEngineService,
    private readonly cfopService: CfopService,
    private readonly closing: FiscalClosingService,
  ) {}

  /**
   * Simula a resolução de CFOP do motor de regras sem persistir nada.
   * Base do simulador em tempo real do painel de regras.
   */
  async simular(input: {
    clienteId: string;
    tipoOperacaoEscriturada: 'ENTRADA' | 'SAIDA';
    cfopXml: string;
    ncm?: string | null;
    destinacaoMercadoria?: DestinacaoMercadoria | null;
    emitenteCnpjCpf?: string | null;
    emitenteUf?: string | null;
    cstIcmsXml?: string | null;
    csosnXml?: string | null;
  }) {
    // Mesma decisão da importação, do DF-e e do reprocessamento: passa pelo
    // resolvedor compartilhado (regras, equivalências, fallback e pendência),
    // sem persistir. A compra referenciada depende de documento real e não é
    // simulável por este contrato; quando a decisão real dependeria dela, o
    // simulador devolve a mesma pendência/sugestão que o pipeline devolveria
    // sem a referência.
    const resolvido = await this.cfopService.resolverCfopEquivalenteDetalhado({
      clienteId: input.clienteId,
      cfopXml: input.cfopXml,
      tipoOperacaoEscriturada: input.tipoOperacaoEscriturada,
      ncm: input.ncm,
      destinacaoMercadoria: input.destinacaoMercadoria,
      emitenteCnpjCpf: input.emitenteCnpjCpf,
      emitenteUf: input.emitenteUf,
      cstIcmsXml: input.cstIcmsXml,
      csosnXml: input.csosnXml,
    });
    // Caminhos legados do resolvedor não trazem os efeitos; derivam do catálogo
    // do CFOP escriturado, que é o que os consumidores aplicam nesse caso.
    const efeitos =
      resolvido.apropriaCreditoIcms === undefined
        ? await this.ruleEngine.evaluateManualCfop(resolvido.cfop)
        : null;
    return {
      // Chaves do contrato anterior (RuleEvaluationResult), preservadas.
      cfopEscriturado: resolvido.cfop,
      cstIcmsEscriturado: resolvido.cstIcmsEscriturado,
      csosnEscriturado: resolvido.csosnEscriturado,
      cstPisEscriturado: resolvido.cstPisEscriturado,
      cstCofinsEscriturado: resolvido.cstCofinsEscriturado,
      apropriaCreditoIcms:
        resolvido.apropriaCreditoIcms ?? efeitos?.apropriaCreditoIcms ?? false,
      apropriaCreditoIpi:
        resolvido.apropriaCreditoIpi ?? efeitos?.apropriaCreditoIpi ?? false,
      exigeCiap: resolvido.exigeCiap ?? efeitos?.exigeCiap ?? false,
      exigeDifalEntrada:
        resolvido.exigeDifalEntrada ?? efeitos?.exigeDifalEntrada ?? false,
      pendenteClassificacao: resolvido.revisaoNecessaria,
      origemResolucao: resolvido.origemResolucao,
      motivoResolucao: resolvido.motivoResolucao ?? '',
      regraAplicadaId: resolvido.regraAplicadaId,
      cfopSugerido: resolvido.cfopSugerido,
      classificacao: resolvido.classificacao,
      // Acrescentados: o que seria gravado no item e o motivo estruturado.
      motivoRevisao: resolvido.motivoRevisao ?? null,
      efeitoRegraGravado: efeitoRegraDoItem(resolvido),
    };
  }

  async listar(input: { clienteId: string; includeGlobal?: boolean }) {
    const escopo: SQL = input.includeGlobal
      ? or(
          eq(regrasFiscais.clienteId, input.clienteId),
          isNull(regrasFiscais.clienteId),
        )!
      : eq(regrasFiscais.clienteId, input.clienteId);
    const rows = await this.database.db
      .select()
      .from(regrasFiscais)
      .where(escopo)
      .orderBy(asc(regrasFiscais.prioridade), asc(regrasFiscais.nomeRegra));
    return { data: rows.map((row) => this.toResponse(row)) };
  }

  async listarGlobais() {
    const rows = await this.database.db
      .select()
      .from(regrasFiscais)
      .where(isNull(regrasFiscais.clienteId))
      .orderBy(asc(regrasFiscais.prioridade), asc(regrasFiscais.nomeRegra));
    return { data: rows.map((row) => this.toResponse(row)) };
  }

  async criar(input: RegraMutation) {
    await this.validar(input);
    const rows = await this.database.db
      .insert(regrasFiscais)
      .values({
        clienteId: input.clienteId,
        nomeRegra: input.nomeRegra,
        prioridade: input.prioridade ?? 100,
        tipoOperacaoOrigem: input.tipoOperacaoOrigem ?? null,
        cfopOrigem: input.cfopOrigem ?? null,
        ncm: input.ncm ?? null,
        fornecedorCnpjCpf: input.fornecedorCnpjCpf ?? null,
        ufOrigem: input.ufOrigem?.toUpperCase() ?? null,
        destinacaoMercadoria: input.destinacaoMercadoria ?? null,
        cfopDestino: input.cfopDestino,
        cstIcmsDestino: input.cstIcmsDestino ?? null,
        csosnDestino: input.csosnDestino ?? null,
        apropriaCreditoIcms: input.apropriaCreditoIcms ?? false,
        apropriaCreditoIpi: input.apropriaCreditoIpi ?? false,
        cstPisDestino: input.cstPisDestino ?? null,
        cstCofinsDestino: input.cstCofinsDestino ?? null,
        exigeCiap: input.exigeCiap ?? false,
        exigeDifalEntrada: input.exigeDifalEntrada ?? false,
        observacaoFiscal: input.observacaoFiscal ?? null,
        ativo: input.ativo ?? true,
      })
      .returning();
    return this.toResponse(rows[0]);
  }

  async atualizar(input: {
    id: string;
    clienteId: string | null;
    patch: Partial<Omit<RegraMutation, 'clienteId'>>;
  }) {
    const atual = await this.buscarRegra(input.id, input.clienteId);
    if (input.patch.cfopDestino) {
      await this.assertCfopAtivo(input.patch.cfopDestino);
    }
    const rows = await this.database.db
      .update(regrasFiscais)
      .set({
        ...this.sanitizePatch(input.patch),
        atualizadoEm: sql`clock_timestamp()`,
      })
      .where(eq(regrasFiscais.id, atual.id))
      .returning();
    return this.toResponse(rows[0]);
  }

  async remover(input: { id: string; clienteId: string | null }) {
    const atual = await this.buscarRegra(input.id, input.clienteId);
    await this.database.db
      .delete(regrasFiscais)
      .where(eq(regrasFiscais.id, atual.id));
  }

  /**
   * Define (ou limpa, com 'AUTOMATICA') a destinação de um item e re-resolve o
   * CFOP escriturado via motor de regras. Retorna o item atualizado.
   */
  async definirDestinacaoItem(input: {
    clienteId: string;
    itemId: string;
    destinacao: DestinacaoMercadoria | 'AUTOMATICA';
  }) {
    return this.database.db.transaction(async (tx) => {
      const lerItem = () =>
        tx
          .select({
            item: documentosFiscaisItens,
            chaveAcesso: documentosFiscais.chaveAcesso,
            emitenteCnpjCpf: documentosFiscais.emitenteCnpjCpf,
            emitenteUf: sql<
              string | null
            >`${documentosFiscais.emitenteDados} ->> 'uf'`,
            dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
            dataEmissao: documentosFiscais.dataEmissao,
          })
          .from(documentosFiscaisItens)
          .innerJoin(
            documentosFiscais,
            eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
          )
          .where(
            and(
              eq(documentosFiscaisItens.id, input.itemId),
              eq(documentosFiscaisItens.clienteId, input.clienteId),
            ),
          )
          .limit(1);
      // Leitura sem lock apenas para localizar documento e competência; o
      // estado que a decisão usa é relido sob os locks (documento →
      // fechamento → linha).
      const previo = (await lerItem())[0];
      if (!previo) throw new NotFoundException('Item fiscal não encontrado.');

      // R1.6: a edição de regra/destinação altera o CFOP/CST escriturado do
      // item, logo as entradas do fechamento da competência do documento.
      // Participa do MESMO lock de escopo (cliente/obrigação/competência) da
      // importação/baixa de bem/geração EFD e sinaliza revisão pós-fechamento.
      return this.comLockFechamentoItem(
        tx,
        {
          clienteId: input.clienteId,
          chaveAcesso: previo.chaveAcesso,
          dataEmissaoFiscal: previo.dataEmissaoFiscal,
          dataEmissao: previo.dataEmissao,
        },
        async () => {
          const registro = (
            await lerItem().for('update', { of: documentosFiscaisItens })
          )[0];
          this.exigirItemEstavel(previo, registro);
          const item = registro.item;
          const destinacao =
            input.destinacao === 'AUTOMATICA' ? null : input.destinacao;
          const cfopXml = item.cfopXml ?? item.cfop;

          const resolvido =
            await this.cfopService.resolverCfopEquivalenteDetalhado({
              clienteId: input.clienteId,
              cfopXml,
              tipoOperacaoEscriturada: item.tipoOperacaoEscriturada as
                'ENTRADA' | 'SAIDA',
              ncm: item.ncm,
              itemId: item.id,
              codigoProduto: item.codigoProduto,
              descricao: item.descricao,
              destinacaoMercadoria: destinacao,
              emitenteCnpjCpf: registro.emitenteCnpjCpf,
              emitenteUf: registro.emitenteUf,
              cstIcmsXml: item.cstIcms,
              csosnXml: item.csosnIcms,
            });

          const rows = await tx
            .update(documentosFiscaisItens)
            .set({
              destinacaoMercadoria: destinacao,
              ...camposClassificacao(resolvido.classificacao),
              cfopManual: false,
              cfopOrigemResolucao: resolvido.origemResolucao,
              ...efeitoRegraDoItem(resolvido),
              ...camposContratoItem(resolvido),
              cfopMotivoResolucao: resolvido.motivoResolucao ?? null,
              cfop: resolvido.cfop,
              ...(resolvido.cstIcmsEscriturado
                ? { cstIcms: resolvido.cstIcmsEscriturado, csosnIcms: null }
                : resolvido.csosnEscriturado
                  ? { cstIcms: null, csosnIcms: resolvido.csosnEscriturado }
                  : {}),
              ...(resolvido.cstPisEscriturado
                ? { cstPis: resolvido.cstPisEscriturado }
                : {}),
              ...(resolvido.cstCofinsEscriturado
                ? { cstCofins: resolvido.cstCofinsEscriturado }
                : {}),
              cfopRevisaoNecessaria: resolvido.revisaoNecessaria,
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(eq(documentosFiscaisItens.id, item.id))
            .returning();

          // Uma evidência por item, gravada atomicamente junto com a decisão.
          if (
            destinacao &&
            !resolvido.revisaoNecessaria &&
            item.tipoOperacaoEscriturada === 'ENTRADA' &&
            /^\d{8}$/.test(item.ncm ?? '') &&
            normalizarFornecedor(registro.emitenteCnpjCpf)
          ) {
            const evidencia = {
              itemId: item.id,
              clienteId: input.clienteId,
              fornecedor: normalizarFornecedor(registro.emitenteCnpjCpf),
              codigoProduto: item.codigoProduto,
              ncm: item.ncm!,
              destinacao,
              ultimaConfirmacaoEm: new Date(),
            };
            await tx
              .insert(classificacaoDestinacaoAprendizado)
              .values(evidencia)
              .onConflictDoUpdate({
                target: classificacaoDestinacaoAprendizado.itemId,
                set: evidencia,
              });
          } else {
            await tx
              .delete(classificacaoDestinacaoAprendizado)
              .where(eq(classificacaoDestinacaoAprendizado.itemId, item.id));
          }
          const [documento] = await tx
            .select()
            .from(documentosFiscais)
            .where(eq(documentosFiscais.id, item.documentoFiscalId));
          const [pendencias] = await tx
            .select({ total: count() })
            .from(documentosFiscaisItens)
            .where(
              and(
                eq(
                  documentosFiscaisItens.documentoFiscalId,
                  item.documentoFiscalId,
                ),
                eq(documentosFiscaisItens.cfopRevisaoNecessaria, true),
              ),
            );
          if (documento)
            await tx
              .update(documentosFiscais)
              .set({
                ...aptidaoParaUpdate(
                  decidirAptidaoDocumento({
                    situacao: documento.situacao,
                    manifestacaoStatus: documento.manifestacaoStatus,
                    integridadeStatus: documento.integridadeStatus,
                    itensPendentes: Number(pendencias?.total ?? 0),
                  }),
                ),
                atualizadoEm: sql`clock_timestamp()`,
              })
              .where(eq(documentosFiscais.id, item.documentoFiscalId));

          return {
            id: rows[0].id,
            cfop: rows[0].cfop,
            cfop_xml: rows[0].cfopXml,
            destinacao_mercadoria: rows[0].destinacaoMercadoria,
            cfop_revisao_necessaria: rows[0].cfopRevisaoNecessaria,
            cfop_sugerido: rows[0].cfopSugerido,
            motivos_revisao: rows[0].cfopMotivosRevisao,
            origem_resolucao: resolvido.origemResolucao,
            destinacao_inferida: rows[0].destinacaoInferida,
            destinacao_origem: rows[0].destinacaoOrigem,
            destinacao_confianca: rows[0].destinacaoConfianca,
            destinacao_justificativa: rows[0].destinacaoJustificativa,
            apropria_credito_icms: resolvido.apropriaCreditoIcms ?? null,
            apropria_credito_ipi: resolvido.apropriaCreditoIpi ?? null,
            exige_ciap: resolvido.exigeCiap ?? null,
            exige_difal_entrada: resolvido.exigeDifalEntrada ?? null,
          };
        },
      );
    });
  }

  /** Confirma manualmente o CFOP de um item e recalcula a aptidão do documento. */
  async editarCfopItem(input: { itemId: string; cfop: string }) {
    return this.database.db.transaction(async (tx) => {
      const lerItem = () =>
        tx
          .select({
            item: documentosFiscaisItens,
            chaveAcesso: documentosFiscais.chaveAcesso,
            situacao: documentosFiscais.situacao,
            manifestacaoStatus: documentosFiscais.manifestacaoStatus,
            integridadeStatus: documentosFiscais.integridadeStatus,
            dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
            dataEmissao: documentosFiscais.dataEmissao,
          })
          .from(documentosFiscaisItens)
          .innerJoin(
            documentosFiscais,
            eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
          )
          .where(eq(documentosFiscaisItens.id, input.itemId))
          .limit(1);
      const previo = (await lerItem())[0];
      if (!previo) throw new NotFoundException('Item fiscal não encontrado.');

      // R1.6: a confirmação manual de CFOP muda o item escriturado, logo as
      // entradas do fechamento da competência do documento. Participa do mesmo
      // lock de escopo e sinaliza revisão pós-fechamento (como importação/CIAP).
      return this.comLockFechamentoItem(
        tx,
        {
          clienteId: previo.item.clienteId,
          chaveAcesso: previo.chaveAcesso,
          dataEmissaoFiscal: previo.dataEmissaoFiscal,
          dataEmissao: previo.dataEmissao,
        },
        async () => {
          const registro = (
            await lerItem().for('update', { of: documentosFiscaisItens })
          )[0];
          this.exigirItemEstavel(previo, registro);
          const anterior = registro.item.cfop;
          const resolvido = await this.cfopService.resolverCfopManual({
            cfop: input.cfop,
            tipoOperacaoEscriturada: registro.item.tipoOperacaoEscriturada as
              'ENTRADA' | 'SAIDA',
          });
          const atualizados = await tx
            .update(documentosFiscaisItens)
            .set({
              cfop: resolvido.catalogo.codigo,
              cfopManual: true,
              cfopOrigemResolucao: 'MANUAL',
              // A decisão humana substitui o efeito de qualquer regra anterior.
              ...SEM_EFEITO_DE_REGRA,
              ...SEM_PENDENCIA_DE_ITEM,
              cfopMotivoResolucao: 'CFOP confirmado pelo responsável fiscal.',
              cfopRevisaoNecessaria: false,
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(eq(documentosFiscaisItens.id, registro.item.id))
            .returning();

          const pendencias = await tx
            .select({ total: count() })
            .from(documentosFiscaisItens)
            .where(
              and(
                eq(
                  documentosFiscaisItens.documentoFiscalId,
                  registro.item.documentoFiscalId,
                ),
                eq(documentosFiscaisItens.cfopRevisaoNecessaria, true),
              ),
            );
          const aptidao = decidirAptidaoDocumento({
            situacao: registro.situacao,
            manifestacaoStatus: registro.manifestacaoStatus,
            integridadeStatus: registro.integridadeStatus,
            itensPendentes: Number(pendencias[0]?.total ?? 0),
          });
          await tx
            .update(documentosFiscais)
            .set({
              ...aptidaoParaUpdate(aptidao),
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(eq(documentosFiscais.id, registro.item.documentoFiscalId));

          const item = atualizados[0];
          return {
            id: item.id,
            documento_fiscal_id: item.documentoFiscalId,
            cfop_anterior: anterior,
            cfop: item.cfop,
            cfop_xml: item.cfopXml,
            cfop_revisao_necessaria: item.cfopRevisaoNecessaria,
            cfop_sugerido: item.cfopSugerido,
            motivos_revisao: item.cfopMotivosRevisao,
            apropria_credito_icms: resolvido.efeitos.apropriaCreditoIcms,
            apropria_credito_ipi: resolvido.efeitos.apropriaCreditoIpi,
            exige_ciap: resolvido.efeitos.exigeCiap,
            exige_difal_entrada: resolvido.efeitos.exigeDifalEntrada,
            escrituracao_status: aptidao.escrituracaoStatus,
            documento_apto_sped: aptidao.escrituracaoStatus === 'ESCRITURADO',
          };
        },
      );
    });
  }

  /** Confirma manualmente o CFOP do CT-e sem liberar outras revisões. */
  async editarCfopCte(input: { documentoId: string; cfop: string }) {
    return this.database.db.transaction(async (tx) => {
      const lerCte = () =>
        tx
          .select({
            cte: documentosFiscaisCteEscrituracao,
            chaveAcesso: documentosFiscais.chaveAcesso,
            situacao: documentosFiscais.situacao,
            integridadeStatus: documentosFiscais.integridadeStatus,
            clienteId: documentosFiscais.clienteId,
            dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
            dataEmissao: documentosFiscais.dataEmissao,
          })
          .from(documentosFiscaisCteEscrituracao)
          .innerJoin(
            documentosFiscais,
            eq(
              documentosFiscais.id,
              documentosFiscaisCteEscrituracao.documentoFiscalId,
            ),
          )
          .where(
            eq(
              documentosFiscaisCteEscrituracao.documentoFiscalId,
              input.documentoId,
            ),
          )
          .limit(1);
      const previo = (await lerCte())[0];
      if (!previo)
        throw new NotFoundException(
          'Este CT-e ainda não possui escrituração calculada. Reprocesse a escrituração da empresa e tente novamente.',
        );

      // R1.6: a confirmação manual de CFOP do CT-e muda o escriturado, logo as
      // entradas do fechamento da competência do documento. Participa do mesmo
      // lock de escopo e sinaliza revisão pós-fechamento (como importação/CIAP).
      return this.comLockFechamentoItem(
        tx,
        {
          clienteId: previo.clienteId,
          chaveAcesso: previo.chaveAcesso,
          dataEmissaoFiscal: previo.dataEmissaoFiscal,
          dataEmissao: previo.dataEmissao,
        },
        async () => {
          const registro = (
            await lerCte().for('update', {
              of: documentosFiscaisCteEscrituracao,
            })
          )[0];
          this.exigirItemEstavel(previo, registro);
          const anterior = registro.cte.cfop;
          const resolvido = await this.cfopService.resolverCfopManual({
            cfop: input.cfop,
            tipoOperacaoEscriturada: registro.cte.tipoOperacaoEscriturada as
              'ENTRADA' | 'SAIDA',
          });
          const outraRevisao =
            registro.cte.revisaoNecessaria &&
            !registro.cte.cfopRevisaoNecessaria;
          const atualizados = await tx
            .update(documentosFiscaisCteEscrituracao)
            .set({
              cfop: resolvido.catalogo.codigo,
              cfopManual: true,
              cfopRevisaoNecessaria: false,
              revisaoNecessaria: outraRevisao,
              valorIcmsCreditavel:
                resolvido.efeitos.apropriaCreditoIcms &&
                registro.cte.tipoOperacaoEscriturada === 'ENTRADA'
                  ? registro.cte.valorIcmsCreditavel
                  : '0.00',
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(eq(documentosFiscaisCteEscrituracao.id, registro.cte.id))
            .returning();

          const escrituravel =
            registro.situacao === 'AUTORIZADA' && registro.cte.escrituravel;
          const apto =
            escrituravel &&
            registro.integridadeStatus === 'OK' &&
            !outraRevisao;
          const status = !escrituravel
            ? ('NAO_ESCRITURAVEL' as const)
            : apto
              ? ('ESCRITURADO' as const)
              : ('PENDENTE_REVISAO' as const);
          await tx
            .update(documentosFiscais)
            .set({
              escriturado: escrituravel,
              escrituracaoStatus: status,
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(eq(documentosFiscais.id, input.documentoId));

          const cte = atualizados[0];
          return {
            id: cte.id,
            documento_fiscal_id: cte.documentoFiscalId,
            cfop_anterior: anterior,
            cfop: cte.cfop,
            cfop_xml: cte.cfopXml,
            cfop_manual: cte.cfopManual,
            cfop_revisao_necessaria: cte.cfopRevisaoNecessaria,
            revisao_necessaria: cte.revisaoNecessaria,
            apropria_credito_icms: resolvido.efeitos.apropriaCreditoIcms,
            apropria_credito_ipi: resolvido.efeitos.apropriaCreditoIpi,
            exige_ciap: resolvido.efeitos.exigeCiap,
            exige_difal_entrada: resolvido.efeitos.exigeDifalEntrada,
            escrituracao_status: status,
            documento_apto_sped: apto,
          };
        },
      );
    });
  }

  /**
   * Participação da edição de regra/CFOP no lock/versionamento do fechamento
   * (R1.6, tarefa 3.4).
   *
   * Toda escrita que muda o CFOP/CST escriturado de um item/CT-e altera as
   * ENTRADAS do fechamento da EFD ICMS/IPI da competência do documento. Para
   * não correr em paralelo com importação, baixa de bem e geração do SPED do
   * mesmo período — produzindo um fechamento irreproduzível — a mutação adquire,
   * DENTRO da sua própria transação, o MESMO advisory lock por escopo
   * (cliente/obrigação/competência) usado por esses caminhos, via
   * {@link FiscalClosingService.withEscopoLock}. Em seguida sinaliza revisão
   * pós-fechamento ({@link FiscalClosingService.sinalizarRevisaoPosFechamento}),
   * de modo que editar após uma entrega FECHADA abra uma nova versão de revisão
   * em vez de mutar silenciosamente a entrega congelada (R1.3/R1.4) — espelhando
   * exatamente o que a importação e a baixa de bem fazem.
   *
   * A competência deriva da DATA FISCAL DE EMISSÃO do documento (a finalidade
   * EMISSAO da EFD ICMS/IPI): prioriza `dataEmissaoFiscal` (fuso local já
   * aplicado na importação) e cai para o timestamp `dataEmissao` quando a data
   * fiscal não foi derivada — exatamente o mesmo recorte que a seleção de
   * período usa para a competência de emissão. Quando a mutação NÃO mapeia para
   * um escopo concreto (não há cliente ou não há data de emissão para derivar a
   * competência — ex.: uma regra global sem documento associado), não há um
   * fechamento único a proteger: o lock é PULADO e a mutação segue direta. Isso
   * é correto porque sem (cliente, competência) não existe uma chave de escopo
   * para serializar.
   */
  /**
   * A releitura sob lock deve encontrar o mesmo documento e a mesma
   * competência da leitura que escolheu os locks; se mudou, os locks
   * adquiridos não protegem o escopo certo e a edição precisa ser refeita.
   */
  private exigirItemEstavel(
    previo: {
      dataEmissaoFiscal: string | null;
      dataEmissao: Date | null;
      chaveAcesso: string;
    },
    atual:
      | {
          dataEmissaoFiscal: string | null;
          dataEmissao: Date | null;
          chaveAcesso: string;
        }
      | undefined,
  ): asserts atual is NonNullable<typeof atual> {
    if (!atual) throw new NotFoundException('Item fiscal não encontrado.');
    if (
      previo.chaveAcesso !== atual.chaveAcesso ||
      this.competenciaEmissao(previo.dataEmissaoFiscal, previo.dataEmissao) !==
        this.competenciaEmissao(atual.dataEmissaoFiscal, atual.dataEmissao)
    )
      throw new ConflictException(
        'O documento foi alterado por outra operação. Recarregue e tente novamente.',
      );
  }
  private async comLockFechamentoItem<T>(
    tx: FiscalTx,
    origem: {
      clienteId: string | null;
      /** Quando informada, o lock do documento precede o de fechamento. */
      chaveAcesso?: string | null;
      dataEmissaoFiscal: string | null;
      dataEmissao: Date | null;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (origem.clienteId && origem.chaveAcesso)
      await adquirirLockDocumento(tx, origem.clienteId, origem.chaveAcesso);
    const escopo = this.resolverEscopoFechamento(origem);
    if (!escopo) {
      // Sem (cliente, competência) a escrita não mapeia para um fechamento
      // concreto — nada a serializar; segue direto.
      return fn();
    }
    return this.closing.withEscopoLock(tx, escopo, async () => {
      await this.closing.sinalizarRevisaoPosFechamento(tx, escopo);
      return fn();
    });
  }

  /**
   * Resolve o escopo de fechamento (cliente/EFD ICMS-IPI/competência) a partir
   * da data fiscal de emissão do documento, ou `null` quando não há escopo
   * concreto (sem cliente ou sem data de emissão). A competência é 'AAAA-MM'
   * derivada de `dataEmissaoFiscal` (preferida) ou do timestamp `dataEmissao`.
   */
  private resolverEscopoFechamento(origem: {
    clienteId: string | null;
    dataEmissaoFiscal: string | null;
    dataEmissao: Date | null;
  }): FechamentoEscopo | null {
    if (!origem.clienteId) return null;
    const competencia = this.competenciaEmissao(
      origem.dataEmissaoFiscal,
      origem.dataEmissao,
    );
    if (!competencia) return null;
    return {
      clienteId: origem.clienteId,
      obrigacao: OBRIGACAO_FECHAMENTO_REGRA,
      competencia,
    };
  }

  /**
   * Deriva a competência 'AAAA-MM' da emissão fiscal: prioriza a data fiscal
   * `date` ('AAAA-MM-DD') e cai para o mês (UTC) do timestamp de emissão,
   * espelhando o recorte de EMISSAO da seleção de período. Retorna `null`
   * quando nenhuma das duas está disponível.
   */
  private competenciaEmissao(
    dataEmissaoFiscal: string | null,
    dataEmissao: Date | null,
  ): string | null {
    const match = /^(\d{4})-(0[1-9]|1[0-2])-\d{2}$/.exec(
      dataEmissaoFiscal ?? '',
    );
    if (match) return `${match[1]}-${match[2]}`;
    if (dataEmissao instanceof Date && !Number.isNaN(dataEmissao.getTime())) {
      return `${dataEmissao.getUTCFullYear()}-${String(
        dataEmissao.getUTCMonth() + 1,
      ).padStart(2, '0')}`;
    }
    return null;
  }

  private async buscarRegra(
    id: string,
    clienteId: string | null,
  ): Promise<RegraRow> {
    const rows = await this.database.db
      .select()
      .from(regrasFiscais)
      .where(eq(regrasFiscais.id, id))
      .limit(1);
    const regra = rows[0];
    if (!regra) throw new NotFoundException('Regra fiscal não encontrada.');
    // Cliente só administra as próprias regras; admin (clienteId null) só as
    // globais quando o escopo assim exigir.
    if (clienteId !== null && regra.clienteId !== clienteId) {
      throw new NotFoundException('Regra fiscal não encontrada.');
    }
    if (clienteId === null && regra.clienteId !== null) {
      throw new NotFoundException('Regra fiscal não encontrada.');
    }
    return regra;
  }

  private async validar(input: RegraMutation) {
    await this.assertCfopAtivo(input.cfopDestino);
    if (input.clienteId) {
      const rows = await this.database.db
        .select({ id: clientes.id })
        .from(clientes)
        .where(eq(clientes.id, input.clienteId))
        .limit(1);
      if (!rows[0]) throw new BadRequestException('Empresa não encontrada.');
    }
  }

  private async assertCfopAtivo(codigo: string) {
    // getCfop lança NotFound quando o CFOP não existe.
    await this.cfopService.getCfop(codigo);
  }

  private sanitizePatch(patch: Partial<Omit<RegraMutation, 'clienteId'>>) {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      clean[key] =
        key === 'ufOrigem' && typeof value === 'string'
          ? value.toUpperCase()
          : value;
    }
    return clean;
  }

  private toResponse(row: RegraRow) {
    return {
      id: row.id,
      cliente_id: row.clienteId,
      escopo: row.clienteId ? ('CLIENTE' as const) : ('GLOBAL' as const),
      prioridade: row.prioridade,
      nome_regra: row.nomeRegra,
      tipo_operacao_origem: row.tipoOperacaoOrigem,
      cfop_origem: row.cfopOrigem,
      ncm: row.ncm,
      cst_icms_origem: row.cstIcmsOrigem,
      csosn_origem: row.csosnOrigem,
      fornecedor_cnpj_cpf: row.fornecedorCnpjCpf,
      uf_origem: row.ufOrigem,
      destinacao_mercadoria: row.destinacaoMercadoria,
      cfop_destino: row.cfopDestino,
      cst_icms_destino: row.cstIcmsDestino,
      csosn_destino: row.csosnDestino,
      apropria_credito_icms: row.apropriaCreditoIcms,
      apropria_credito_ipi: row.apropriaCreditoIpi,
      cst_pis_destino: row.cstPisDestino,
      cst_cofins_destino: row.cstCofinsDestino,
      exige_ciap: row.exigeCiap,
      exige_difal_entrada: row.exigeDifalEntrada,
      observacao_fiscal: row.observacaoFiscal,
      ativo: row.ativo,
      criado_em: row.criadoEm.toISOString(),
      atualizado_em: row.atualizadoEm.toISOString(),
    };
  }
}
