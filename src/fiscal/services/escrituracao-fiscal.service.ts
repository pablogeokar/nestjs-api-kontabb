import {
  camposClassificacao,
  type PerfilClassificacaoCache,
} from './classificacao-destinacao.service';
import {
  integridadeParaLeituraFalha,
  lerXmlArmazenado,
  type LeituraXmlArmazenado,
} from './leitura-xml-armazenado';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
import {
  carregarCatalogoDestinos,
  carregarVersoesDecisaoFutura,
} from './aplicacao-decisao-cfop-futura';
import {
  comDecisaoFutura,
  contraparteDoDocumento,
} from './decisao-cfop-futura';
import type {
  DestinacaoMercadoria,
  RegrasFiscaisCache,
} from './fiscal-rule-engine.service';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  clientes,
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
  regrasFiscais,
} from '../../database/schema';
import { StorageService } from '../../storage/storage.service';
import { type ParsedDocumentoFiscal } from './dfe-document.parser';
import {
  CfopService,
  type CfopResolvido,
  type TipoOperacaoEscriturada,
} from './cfop.service';
import {
  chaveDeResolucao,
  marcarSentidoIndeterminado,
  type ParametrosResolucaoCfop,
} from './cfop.service';
import {
  type FiltroReprocessamento,
  resumirPlano,
  validarFiltro,
  versaoDoPlano,
} from './reprocessamento-previa';
import { FiscalCteService } from './fiscal-cte.service';
import { efeitoRegraDoItem } from './efeito-regra-item';
import { camposContratoItem, unirMotivos } from './motivos-item-fiscal';
import { FiscalClosingService } from './fiscal-closing.service';
import {
  adquirirLockDocumento,
  ordenarDocumentosParaLock,
  resolverEscopoFechamentoDocumento,
} from './fiscal-lock-protocol';
import type { RegimeTributario } from '../../clientes/clientes.types';
import { buildDocumentoFiscalSpedMetadata } from './documento-fiscal-sped-metadata';

interface DocumentoReprocessado {
  id: string;
  chaveAcesso: string;
  emitenteCnpjCpf: string;
  emitenteDados: Record<string, unknown> | null;
  destinatarioCnpjCpf: string;
  documentosReferenciados: typeof documentosFiscais.$inferSelect.documentosReferenciados;
  modelo: string;
  situacao: string;
  manifestacaoStatus: string;
  integridadeStatus: string;
  quantidadeItensDeclaradaXml: number | null;
  numeroDocumento: string;
  escrituracaoStatus: string;
  tpNfXml: string | null;
  xmlKey: string;
  dataEmissaoFiscal: string | null;
  dataEmissao: Date;
  /** `atualizado_em` lido no plano; deve permanecer igual sob lock. */
  revisao: string;
  /** Primeira entrada no acervo: define o alcance das decisões futuras. */
  criadoEm: Date;
  xmlLeituraStatus: string | null;
}

// Downloads simultâneos de XML. Sobe de 4 para 8 para caber no prazo de 30 s do
// proxy do frontend; valor ainda não medido contra o R2 em lote real.
export const XML_PARSE_BATCH_SIZE = 8;
/**
 * Máximo de documentos por prévia e por aplicação versionada. O reprocessamento
 * lê todos os XMLs do recorte antes de calcular, e uma chamada HTTP acima do
 * prazo do proxy (30 s) cai com `socket hang up`. Recortes maiores devem ser
 * divididos por período até existir execução assíncrona persistida.
 */
export const LIMITE_DOCUMENTOS_PREVIA = 400;
/**
 * Prazo de cada leitura de XML no storage durante o reprocessamento. Esgotado,
 * o download é cancelado (não fica ocupando conexão) e a leitura conta como
 * XML indisponível.
 */
export const PRAZO_LEITURA_XML_MS = 10_000;
/** Token opcional para trocar o teto da prévia (usado por testes). */
export const LIMITE_DOCUMENTOS_PREVIA_TOKEN = Symbol(
  'LIMITE_DOCUMENTOS_PREVIA',
);

function formatarDia(data: Date) {
  return data.toISOString().slice(0, 10).split('-').reverse().join('/');
}

/** Descreve o período recebido, para que o usuário confira o que foi filtrado. */
function descreverRecorte(filtro: FiltroReprocessamento) {
  if (filtro.documentoId) return 'do documento selecionado';
  if (filtro.dataInicio && filtro.dataFim)
    return `de ${formatarDia(filtro.dataInicio)} a ${formatarDia(filtro.dataFim)}`;
  if (filtro.dataInicio) return `a partir de ${formatarDia(filtro.dataInicio)}`;
  if (filtro.dataFim) return `até ${formatarDia(filtro.dataFim)}`;
  return 'sem período (todas as datas)';
}
type ExecucaoReprocessamento = FiltroReprocessamento & {
  versaoPrevia?: string;
  actorUserId?: string;
  motivo?: string;
};

type PlanoComDados = Extract<
  Awaited<ReturnType<EscrituracaoFiscalService['montarPlano']>>,
  { vazio: false }
>;

@Injectable()
export class EscrituracaoFiscalService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly cfopService: CfopService,
    private readonly fiscalCteService: FiscalCteService,
    private readonly closing: FiscalClosingService,
    @Optional()
    @Inject(LIMITE_DOCUMENTOS_PREVIA_TOKEN)
    private readonly limiteDocumentosPrevia: number = LIMITE_DOCUMENTOS_PREVIA,
  ) {}

  async reprocessar(input: ExecucaoReprocessamento) {
    validarFiltro(input);
    // O fluxo versionado (prévia + confirmação) tem teto; o legado sem prévia
    // segue como antes.
    const plano = await this.montarPlano(
      input,
      input.versaoPrevia ? this.limiteDocumentosPrevia : undefined,
    );
    if (input.versaoPrevia && input.versaoPrevia !== plano.versao)
      throw new ConflictException(
        'Os dados mudaram desde a prévia. Gere uma nova prévia antes de aplicar.',
      );
    if (plano.vazio) return plano.resultado;
    return this.aplicarPlano(input, plano);
  }

  /** Prévia somente leitura: o que o reprocessamento mudaria, sem gravar. */
  async previa(
    input: FiltroReprocessamento & {
      pagina?: number;
      tamanhoPagina?: number;
      somenteFiscais?: boolean;
    },
  ) {
    validarFiltro(input);
    const plano = await this.montarPlano(input, this.limiteDocumentosPrevia);
    return resumirPlano(input, plano);
  }

  /**
   * Monta o plano de reprocessamento sem gravar nada: lê documentos, itens e
   * XMLs, resolve cada item e calcula a aptidão resultante. É a única fonte do
   * que a prévia mostra e do que a aplicação grava.
   */
  async montarPlano(input: FiltroReprocessamento, limiteDocumentos?: number) {
    const clienteRows = await this.database.db
      .select({
        id: clientes.id,
        cnpj: clientes.cnpj,
        regimeTributario: clientes.regimeTributario,
        apuraIcms: clientes.apuraIcms,
      })
      .from(clientes)
      .where(eq(clientes.id, input.clienteId))
      .limit(1);
    const cliente = clienteRows[0];
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');

    const conditions: SQL[] = [
      eq(documentosFiscais.clienteId, input.clienteId),
    ];
    if (input.documentoId) {
      conditions.push(eq(documentosFiscais.id, input.documentoId));
    }
    if (input.dataInicio) {
      conditions.push(gte(documentosFiscais.dataEmissao, input.dataInicio));
    }
    if (input.dataFim) {
      conditions.push(lte(documentosFiscais.dataEmissao, input.dataFim));
    }
    const documentos = await this.database.db
      .select({
        id: documentosFiscais.id,
        chaveAcesso: documentosFiscais.chaveAcesso,
        emitenteCnpjCpf: documentosFiscais.emitenteCnpjCpf,
        emitenteDados: documentosFiscais.emitenteDados,
        destinatarioCnpjCpf: documentosFiscais.destinatarioCnpjCpf,
        documentosReferenciados: documentosFiscais.documentosReferenciados,
        modelo: documentosFiscais.modelo,
        situacao: documentosFiscais.situacao,
        manifestacaoStatus: documentosFiscais.manifestacaoStatus,
        integridadeStatus: documentosFiscais.integridadeStatus,
        quantidadeItensDeclaradaXml:
          documentosFiscais.quantidadeItensDeclaradaXml,
        numeroDocumento: documentosFiscais.numeroDocumento,
        escrituracaoStatus: documentosFiscais.escrituracaoStatus,
        tpNfXml: documentosFiscais.tpNfXml,
        xmlKey: documentosFiscais.xmlKey,
        dataEmissaoFiscal: documentosFiscais.dataEmissaoFiscal,
        dataEmissao: documentosFiscais.dataEmissao,
        revisao: sql<string>`${documentosFiscais.atualizadoEm}::text`,
        criadoEm: documentosFiscais.criadoEm,
        xmlLeituraStatus: documentosFiscais.xmlLeituraStatus,
      })
      .from(documentosFiscais)
      .where(and(...conditions));
    if (limiteDocumentos !== undefined && documentos.length > limiteDocumentos)
      throw new UnprocessableEntityException(
        `O recorte ${descreverRecorte(input)} tem ${documentos.length} documentos e o máximo por prévia é ${limiteDocumentos}. Escolha um período menor, por exemplo um mês.`,
      );

    if (documentos.length === 0) {
      return {
        vazio: true as const,
        versao: versaoDoPlano(input, []),
        resultado: {
          documentosProcessados: 0,
          itensAtualizados: 0,
          itensParaRevisao: 0,
          documentosComTpNfInferido: 0,
          documentosComFalhaIntegridade: 0,
          ctesAtualizados: 0,
          ctesComFalha: 0,
          sucesso: true as const,
        },
      };
    }

    const itens = await this.database.db
      .select({
        id: documentosFiscaisItens.id,
        documentoFiscalId: documentosFiscaisItens.documentoFiscalId,
        numeroItem: documentosFiscaisItens.numeroItem,
        cfop: documentosFiscaisItens.cfop,
        cfopXml: documentosFiscaisItens.cfopXml,
        ncm: documentosFiscaisItens.ncm,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        descricao: documentosFiscaisItens.descricao,
        destinacaoMercadoria: documentosFiscaisItens.destinacaoMercadoria,
        cfopManual: documentosFiscaisItens.cfopManual,
        regraAplicadaId: documentosFiscaisItens.regraAplicadaId,
        cfopDecisaoFuturaId: documentosFiscaisItens.cfopDecisaoFuturaId,
        cfopRevisaoNecessaria: documentosFiscaisItens.cfopRevisaoNecessaria,
        cfopMotivosRevisao: documentosFiscaisItens.cfopMotivosRevisao,
        cfopSugerido: documentosFiscaisItens.cfopSugerido,
        tipoOperacaoEscriturada: documentosFiscaisItens.tipoOperacaoEscriturada,
        revisao: sql<string>`${documentosFiscaisItens.atualizadoEm}::text`,
        cstIcms: documentosFiscaisItens.cstIcms,
        csosnIcms: documentosFiscaisItens.csosnIcms,
        cstPis: documentosFiscaisItens.cstPis,
        cstCofins: documentosFiscaisItens.cstCofins,
      })
      .from(documentosFiscaisItens)
      .where(
        inArray(
          documentosFiscaisItens.documentoFiscalId,
          documentos.map((documento) => documento.id),
        ),
      );
    const itensPorDocumento = new Map<string, typeof itens>();
    for (const item of itens) {
      const current = itensPorDocumento.get(item.documentoFiscalId) ?? [];
      current.push(item);
      itensPorDocumento.set(item.documentoFiscalId, current);
    }
    // Regras que decidiram itens em execuções anteriores e hoje estão inativas
    // ou removidas: o item não pode mudar de decisão sem que isso fique visível.
    const idsDeRegra = [
      ...new Set(
        itens.flatMap((i) => (i.regraAplicadaId ? [i.regraAplicadaId] : [])),
      ),
    ];
    const regrasAtivas = new Set<string>(
      idsDeRegra.length
        ? (
            await this.database.db
              .select({ id: regrasFiscais.id })
              .from(regrasFiscais)
              .where(
                and(
                  inArray(regrasFiscais.id, idsDeRegra),
                  eq(regrasFiscais.ativo, true),
                ),
              )
          ).map((r) => r.id)
        : [],
    );
    const perfilCache: PerfilClassificacaoCache = new Map();
    // Decisões reaplicadas da empresa, carregadas uma vez para o plano.
    const versoesFuturas = await carregarVersoesDecisaoFutura(
      this.database.db,
      input.clienteId,
      itens.map((i) => i.codigoProduto),
    );
    const catalogoFuturas = await carregarCatalogoDestinos(
      this.database.db,
      versoesFuturas,
    );
    const regrasCache: RegrasFiscaisCache = new Map();
    const resolucaoCache = new Map<string, CfopResolvido>();
    const itensRecalculados = new Map<string, CfopResolvido>();
    const documentosPreparados: Array<{
      documento: DocumentoReprocessado;
      tpNfXml: '0' | '1';
      tipoOperacao: TipoOperacaoEscriturada;
      tpNfInferido: boolean;
      itens: Array<{
        id: string;
        revisao: string;
        cfopXml: string;
        /** Decisão futura ligada ao item antes do reprocessamento. */
        decisaoFuturaAnterior: string | null;
        resolvido: CfopResolvido;
        cstIcms: string | null;
        csosnIcms: string | null;
        cstPis: string | null;
        cstCofins: string | null;
      }>;
      parsed: ParsedDocumentoFiscal | null;
      leitura: LeituraXmlArmazenado;
    }> = [];
    const ctesPreparadas: Array<{
      documento: DocumentoReprocessado;
      parsed: ParsedDocumentoFiscal;
      preparada: Awaited<ReturnType<FiscalCteService['prepararEscrituracao']>>;
    }> = [];
    let ctesComFalha = 0;

    // O parse não modifica o banco. Lotes pequenos limitam downloads simultâneos
    // do R2; Promise.all preserva a posição original de cada documento.
    const leituras: LeituraXmlArmazenado[] = [];
    for (
      let inicio = 0;
      inicio < documentos.length;
      inicio += XML_PARSE_BATCH_SIZE
    ) {
      const lote = documentos.slice(inicio, inicio + XML_PARSE_BATCH_SIZE);
      leituras.push(
        ...(await Promise.all(lote.map((documento) => this.lerXml(documento)))),
      );
    }

    const lotes = documentos.map((documento, indice) => {
      const leitura = leituras[indice];
      // Só um XML íntegro e da mesma identidade alimenta a classificação.
      const parsed = leitura.estado === 'LIDO' ? leitura.parsed : null;
      const tpNfXml = isTpNf(documento.tpNfXml)
        ? documento.tpNfXml
        : (parsed?.tpNfXml ?? '1');
      return { documento, parsed, tpNfXml, leitura };
    });
    // As compras com tpNF=1 precisam ter a classificação calculada antes das
    // devoluções com tpNF=0 que as referenciam, dentro da mesma execução.
    const ordem = [
      ...lotes.filter(({ tpNfXml }) => tpNfXml === '1'),
      ...lotes.filter(({ tpNfXml }) => tpNfXml === '0'),
    ];
    for (const { documento, parsed, tpNfXml, leitura } of ordem) {
      if (documento.modelo === '57') {
        if (!parsed?.cteEscrituracao) {
          ctesComFalha += 1;
          continue;
        }
        ctesPreparadas.push({
          documento,
          parsed,
          preparada: await this.fiscalCteService.prepararEscrituracao({
            clienteId: input.clienteId,
            clienteCnpjCpf: cliente.cnpj,
            regimeTributario:
              (cliente.regimeTributario as RegimeTributario | null) ?? null,
            apuraIcms: cliente.apuraIcms ?? false,
            situacao: documento.situacao as
              'AUTORIZADA' | 'CANCELADA' | 'DENEGADA' | 'RESUMIDA',
            cte: parsed.cteEscrituracao,
            emitenteUf: parsed.emitente.uf || null,
          }),
        });
        continue;
      }
      // `tpNfXml` presumido (documento antigo sem dado recuperável) não é fato:
      // o sentido fica indeterminado em vez de assumir saída/entrada.
      const tpNfPresumido = !isTpNf(documento.tpNfXml) && !parsed;
      const sentido = this.cfopService.analisarSentidoOperacao(
        cliente.cnpj,
        documento.emitenteCnpjCpf,
        tpNfPresumido ? null : tpNfXml,
        documento.modelo === '55'
          ? (parsed?.destinatarioCnpjCpf ?? documento.destinatarioCnpjCpf)
          : undefined,
      );
      const tipoOperacao = sentido.tipo;
      const compras =
        tipoOperacao === 'SAIDA' && tpNfXml === '0'
          ? await this.cfopService.carregarCompraReferenciada({
              clienteId: input.clienteId,
              clienteCnpjCpf: cliente.cnpj,
              emitenteCnpjCpf: documento.emitenteCnpjCpf,
              documentosReferenciados:
                parsed?.documentosReferenciados ??
                documento.documentosReferenciados,
              itensRecalculados,
            })
          : null;
      const parsedItens = new Map(
        (parsed?.itens ?? []).map((item) => [item.numeroItem, item]),
      );
      const emitenteUf = parsed?.emitente.uf || readUf(documento.emitenteDados);
      const itensPreparados: (typeof documentosPreparados)[number]['itens'] =
        [];
      for (const item of itensPorDocumento.get(documento.id) ?? []) {
        const parsedItem = parsedItens.get(item.numeroItem);
        const cfopXml = item.cfopXml ?? parsedItem?.cfop ?? item.cfop;
        const cstIcmsXml = parsedItem?.cstIcms ?? item.cstIcms;
        const csosnXml = parsedItem?.csosnIcms ?? item.csosnIcms;
        const compraReferenciada = compras?.get(
          parsedItem?.codigoProduto ?? item.codigoProduto,
        );
        const parametros: ParametrosResolucaoCfop = {
          perfilCache,
          regrasCache,
          clienteId: input.clienteId,
          cfopXml,
          tipoOperacaoEscriturada: tipoOperacao,
          ncm: parsedItem?.ncm ?? item.ncm,
          itemId: item.id,
          codigoProduto: item.codigoProduto,
          descricao: item.descricao,
          destinacaoMercadoria:
            item.destinacaoMercadoria as DestinacaoMercadoria | null,
          emitenteCnpjCpf: documento.emitenteCnpjCpf,
          emitenteUf,
          cstIcmsXml,
          csosnXml,
          compraReferenciada,
        };
        const cacheKey = chaveDeResolucao(parametros);
        let resolvido = resolucaoCache.get(cacheKey);
        if (item.cfopManual) {
          if (
            tipoOperacao === 'SAIDA' &&
            tpNfXml === '0' &&
            /^[123]/.test(item.cfop)
          ) {
            resolvido = {
              cfop: item.cfop,
              revisaoNecessaria: true,
              origemResolucao: 'MANUAL',
              motivoResolucao:
                'O CFOP manual precisa ser revisto porque a operação é uma saída para a empresa.',
              motivosRevisao: ['DECISAO_MANUAL_INCOMPATIVEL'],
            };
          } else {
            try {
              const manual = await this.cfopService.resolverCfopManual({
                cfop: item.cfop,
                tipoOperacaoEscriturada: tipoOperacao,
              });
              resolvido = {
                cfop: manual.catalogo.codigo,
                revisaoNecessaria: false,
                origemResolucao: 'MANUAL',
                motivoResolucao: 'CFOP manual preservado no reprocessamento.',
              };
            } catch (erro) {
              // Código inativo ou de outro sentido: a decisão humana é mantida
              // como está, o item vai para revisão e o resto do lote segue.
              if (!(erro instanceof BadRequestException)) throw erro;
              const inativo = erro.message.includes('inativo');
              resolvido = {
                cfop: item.cfop,
                revisaoNecessaria: true,
                origemResolucao: 'MANUAL',
                motivoResolucao: `A decisão manual já não serve ao contexto: ${erro.message}`,
                motivosRevisao: [
                  inativo ? 'REGRA_INATIVA' : 'DECISAO_MANUAL_INCOMPATIVEL',
                ],
              };
            }
          }
        }
        if (!resolvido) {
          resolvido =
            await this.cfopService.resolverCfopEquivalenteDetalhado(parametros);
          resolucaoCache.set(cacheKey, resolvido);
        }
        if (tpNfXml === '1' && tipoOperacao === 'ENTRADA') {
          itensRecalculados.set(item.id, resolvido);
        }
        const marcado = this.aplicarMarcasDeContexto(resolvido, {
          sentido,
          manual: item.cfopManual,
          regraAnteriorInativa:
            Boolean(item.regraAplicadaId) &&
            !regrasAtivas.has(item.regraAplicadaId!) &&
            resolvido.regraAplicadaId !== item.regraAplicadaId,
        });
        itensPreparados.push({
          id: item.id,
          revisao: item.revisao,
          cfopXml,
          decisaoFuturaAnterior: item.cfopDecisaoFuturaId,
          resolvido: comDecisaoFutura(
            marcado,
            {
              codigoProduto: item.codigoProduto,
              ncm: parametros.ncm ?? null,
              cfopXml,
              tipoOperacao,
              cstIcms: cstIcmsXml,
              csosnIcms: csosnXml,
              revisaoNecessaria: marcado.revisaoNecessaria,
              motivos: marcado.motivosRevisao ?? [],
            },
            {
              clienteId: input.clienteId,
              modelo: documento.modelo,
              situacao: documento.situacao,
              // Estado gravado depois do reprocessamento.
              xmlLeituraStatus: leitura.estado,
              contraparteCnpjCpf: contraparteDoDocumento({
                tipoOperacaoEscriturada: tipoOperacao,
                modelo: documento.modelo,
                tpNfXml,
                emitenteCnpjCpf: documento.emitenteCnpjCpf,
                destinatarioCnpjCpf:
                  parsed?.destinatarioCnpjCpf ?? documento.destinatarioCnpjCpf,
              }),
              primeiraEntradaEm: documento.criadoEm,
              dataEmissaoFiscal:
                parsed?.dataEmissaoFiscal ?? documento.dataEmissaoFiscal,
              dataEmissao: documento.dataEmissao,
            },
            versoesFuturas,
            catalogoFuturas,
          ),
          cstIcms: parsedItem?.cstIcms ?? item.cstIcms,
          csosnIcms: parsedItem?.csosnIcms ?? item.csosnIcms,
          cstPis: parsedItem?.cstPis ?? item.cstPis,
          cstCofins: parsedItem?.cstCofins ?? item.cstCofins,
        });
      }
      documentosPreparados.push({
        documento,
        tpNfXml,
        tipoOperacao,
        tpNfInferido: !isTpNf(documento.tpNfXml) && !parsed,
        itens: itensPreparados,
        parsed,
        leitura,
      });
    }

    const cfopOriginalPorItem = new Map(itens.map((i) => [i.id, i.cfop]));
    return {
      vazio: false as const,
      versao: versaoDoPlano(input, [
        ...documentosPreparados.map((preparado) => [
          'nfe',
          preparado.documento.id,
          preparado.documento.revisao,
          preparado.leitura.estado,
          preparado.tipoOperacao,
          preparado.tpNfXml,
          preparado.itens.map((item) => [
            item.id,
            item.revisao,
            item.resolvido.cfop,
            item.resolvido.revisaoNecessaria,
            item.resolvido.origemResolucao,
            item.resolvido.motivosRevisao ?? [],
            item.resolvido.cfopSugerido ?? null,
            item.resolvido.regraAplicadaId ?? null,
            item.resolvido.cstIcmsEscriturado ?? null,
            item.resolvido.decisaoFuturaId ?? null,
            item.resolvido.csosnEscriturado ?? null,
          ]),
        ]),
        ...ctesPreparadas.map(({ documento, preparada }) => [
          'cte',
          documento.id,
          documento.revisao,
          // O que será gravado na escrituração do CT-e: é a decisão do plano.
          preparada,
        ]),
        ['cte-falhas', ctesComFalha],
      ]),
      documentos,
      itens,
      documentosPreparados,
      ctesPreparadas,
      ctesComFalha,
      cfopOriginalPorItem,
    };
  }

  /** Grava um plano já montado, sob os locks do protocolo e com revalidação. */
  private async aplicarPlano(
    input: ExecucaoReprocessamento,
    plano: PlanoComDados,
  ) {
    const { clienteId, actorUserId } = input;
    const {
      itens,
      documentosPreparados,
      ctesPreparadas,
      ctesComFalha,
      cfopOriginalPorItem,
    } = plano;
    let itensParaRevisao = 0;
    await this.database.db.transaction(async (tx) => {
      await this.travarEExigirPlanoVigente(tx, clienteId, {
        documentos: [
          ...documentosPreparados.map((preparado) => ({
            documento: preparado.documento,
            // Só sinaliza revisão pós-fechamento onde a escrituração muda.
            altera: preparado.itens.some(
              (item) =>
                item.resolvido.cfop !== cfopOriginalPorItem.get(item.id) ||
                item.resolvido.revisaoNecessaria,
            ),
          })),
          ...ctesPreparadas.map(({ documento }) => ({
            documento,
            altera: true,
          })),
        ],
      });
      for (const preparado of documentosPreparados) {
        for (const item of preparado.itens) {
          if (item.resolvido.revisaoNecessaria) itensParaRevisao += 1;
          const alterados = await tx
            .update(documentosFiscaisItens)
            .set({
              cfopXml: item.cfopXml,
              cfop: item.resolvido.cfop,
              ...(item.resolvido.origemResolucao === 'MANUAL'
                ? {}
                : camposClassificacao(item.resolvido.classificacao)),
              cfopOrigemResolucao: item.resolvido.origemResolucao,
              ...efeitoRegraDoItem(item.resolvido),
              cfopMotivoResolucao: item.resolvido.motivoResolucao ?? null,
              ...camposContratoItem(item.resolvido),
              cstIcms: item.resolvido.cstIcmsEscriturado
                ? item.resolvido.cstIcmsEscriturado
                : item.resolvido.csosnEscriturado
                  ? null
                  : item.cstIcms,
              csosnIcms: item.resolvido.csosnEscriturado
                ? item.resolvido.csosnEscriturado
                : item.resolvido.cstIcmsEscriturado
                  ? null
                  : item.csosnIcms,
              cstPis: item.resolvido.cstPisEscriturado ?? item.cstPis,
              cstCofins: item.resolvido.cstCofinsEscriturado ?? item.cstCofins,
              tipoOperacaoEscriturada: preparado.tipoOperacao,
              cfopRevisaoNecessaria: item.resolvido.revisaoNecessaria,
              cfopDecisaoFuturaId: item.resolvido.decisaoFuturaId ?? null,
              atualizadoEm: sql`clock_timestamp()`,
            })
            .where(
              and(
                eq(documentosFiscaisItens.id, item.id),
                sql`${documentosFiscaisItens.atualizadoEm}::text = ${item.revisao}`,
              ),
            )
            .returning({ id: documentosFiscaisItens.id });
          if (alterados.length !== 1)
            throw new ConflictException(
              'Um item foi alterado durante o reprocessamento. Tente novamente; nenhuma decisão foi sobrescrita.',
            );
          // Trilha da decisão futura quando ela passa a decidir o item.
          if (
            item.resolvido.origemResolucao === 'DECISAO_FUTURA' &&
            item.resolvido.decisaoFuturaId &&
            item.resolvido.decisaoFuturaId !== item.decisaoFuturaAnterior
          )
            await tx.insert(eventosAuditoria).values({
              atorUserId: null,
              acao: 'DOCUMENTO_FISCAL_ITEM_CFOP_DECISAO_FUTURA',
              entidadeTipo: 'DOCUMENTO_FISCAL_ITEM',
              entidadeId: item.id,
              dados: {
                clienteId,
                documentoId: preparado.documento.id,
                cfopAnterior: cfopOriginalPorItem.get(item.id) ?? null,
                cfopNovo: item.resolvido.cfop,
                decisaoFuturaId: item.resolvido.decisaoFuturaId,
                origem: 'REPROCESSAMENTO',
              },
            });
        }
        await tx
          .update(documentosFiscais)
          .set({
            tpNfXml: preparado.tpNfXml,
            tipoOperacaoEscriturada: preparado.tipoOperacao,
            ...(preparado.parsed
              ? buildDocumentoFiscalSpedMetadata(preparado.parsed)
              : preparado.leitura.estado === 'LIDO'
                ? {}
                : {
                    ...(integridadeParaLeituraFalha(preparado.leitura) ?? {}),
                    // A tentativa fica registrada à parte da integridade.
                    xmlLeituraStatus: preparado.leitura.estado,
                    xmlLeituraEm: new Date(),
                  }),
            atualizadoEm: sql`clock_timestamp()`,
          })
          .where(eq(documentosFiscais.id, preparado.documento.id));
        // A aptidão sai do estado gravado, pela mesma regra dos outros canais
        // e da prévia (`projetarAptidaoDocumento`).
        await reavaliarDocumentoPosReconciliacao(tx, preparado.documento.id);
      }
      for (const cte of ctesPreparadas) {
        await tx
          .update(documentosFiscais)
          .set({
            tpNfXml: '1',
            ...buildDocumentoFiscalSpedMetadata(cte.parsed),
            atualizadoEm: sql`clock_timestamp()`,
          })
          .where(eq(documentosFiscais.id, cte.documento.id));
        await this.fiscalCteService.persistirEscrituracao(tx, {
          documentoFiscalId: cte.documento.id,
          clienteId: clienteId,
          chaveAcesso: cte.documento.chaveAcesso,
          preparada: cte.preparada,
        });
      }
      if (
        actorUserId &&
        (documentosPreparados.length || ctesPreparadas.length)
      ) {
        await tx.insert(eventosAuditoria).values({
          atorUserId: actorUserId,
          acao: 'ESCRITURACAO_FISCAL_REPROCESSADA',
          entidadeTipo: 'CLIENTE',
          entidadeId: clienteId,
          dados: {
            documentoId: input.documentoId ?? null,
            dataInicio: input.dataInicio?.toISOString() ?? null,
            dataFim: input.dataFim?.toISOString() ?? null,
            versaoPlano: plano.versao,
            motivo: input.motivo?.trim() || null,
            documentosProcessados:
              documentosPreparados.length + ctesPreparadas.length,
            itensAtualizados: itens.length,
            itensParaRevisao,
            ctesAtualizados: ctesPreparadas.length,
            ctesComFalha,
          },
        });
      }
    });

    const contarLeituras = (estado: LeituraXmlArmazenado['estado']) =>
      documentosPreparados.filter((item) => item.leitura.estado === estado)
        .length;
    return {
      documentosProcessados:
        documentosPreparados.length + ctesPreparadas.length,
      itensAtualizados: itens.length,
      itensParaRevisao,
      documentosComTpNfInferido: documentosPreparados.filter(
        (item) => item.tpNfInferido,
      ).length,
      documentosComFalhaIntegridade: documentosPreparados.filter(
        (item) => !item.parsed,
      ).length,
      documentosComXmlIndisponivel: contarLeituras('XML_INDISPONIVEL'),
      documentosComXmlMalformado: contarLeituras('XML_MALFORMADO'),
      documentosComIdentidadeDivergente: contarLeituras(
        'IDENTIDADE_DIVERGENTE',
      ),
      documentosComIntegridadeDivergente: documentosPreparados.filter(
        (item) => item.parsed?.integridade.status === 'DIVERGENTE',
      ).length,
      ctesAtualizados: ctesPreparadas.length,
      ctesComFalha,
      sucesso: true as const,
    };
  }

  /**
   * Protocolo de locks (fiscal-lock-protocol.ts): todos os documentos do lote,
   * em ordem de chave, e depois os escopos de fechamento, em ordem de chave.
   * Com os locks, relê a revisão de cada documento: se outro canal (DF-e,
   * manifestação, edição, importação) alterou o documento depois do plano, o
   * lote inteiro é recusado sem gravar nada, em vez de combinar versões.
   */
  private async travarEExigirPlanoVigente(
    tx: Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0],
    clienteId: string,
    plano: {
      documentos: Array<{ documento: DocumentoReprocessado; altera: boolean }>;
    },
  ) {
    const ordenados = ordenarDocumentosParaLock(
      plano.documentos.map(({ documento }) => ({
        clienteId,
        chaveAcesso: documento.chaveAcesso,
      })),
    );
    for (const { chaveAcesso } of ordenados)
      await adquirirLockDocumento(tx, clienteId, chaveAcesso);
    const escopos = new Map<
      string,
      {
        escopo: NonNullable<
          ReturnType<typeof resolverEscopoFechamentoDocumento>
        >;
        altera: boolean;
      }
    >();
    for (const { documento, altera } of plano.documentos) {
      if (documento.modelo === 'NFSE') continue;
      const escopo = resolverEscopoFechamentoDocumento({
        clienteId,
        dataEmissaoFiscal: documento.dataEmissaoFiscal,
        dataEmissao: documento.dataEmissao,
      });
      if (!escopo) continue;
      const chave = FiscalClosingService.chaveLockEscopo(escopo);
      const atual = escopos.get(chave);
      escopos.set(chave, { escopo, altera: altera || Boolean(atual?.altera) });
    }
    for (const chave of [...escopos.keys()].sort()) {
      const { escopo, altera } = escopos.get(chave)!;
      await this.closing.withEscopoLock(tx, escopo, async () => {
        if (altera)
          await this.closing.sinalizarRevisaoPosFechamento(tx, escopo);
      });
    }
    if (plano.documentos.length === 0) return;
    const vigentes = await tx
      .select({
        id: documentosFiscais.id,
        revisao: sql<string>`${documentosFiscais.atualizadoEm}::text`,
      })
      .from(documentosFiscais)
      .where(
        inArray(
          documentosFiscais.id,
          plano.documentos.map(({ documento }) => documento.id),
        ),
      );
    const revisaoVigente = new Map(
      vigentes.map((row) => [row.id, row.revisao]),
    );
    const alterados = plano.documentos.filter(
      ({ documento }) => revisaoVigente.get(documento.id) !== documento.revisao,
    ).length;
    if (alterados > 0)
      throw new ConflictException(
        `${alterados} documento(s) foram alterados durante o reprocessamento. Nada foi gravado; execute novamente.`,
      );
  }
  /**
   * Marcas que dependem do contexto do documento e não entram no cache de
   * resolução: sentido indeterminado e regra anterior que deixou de valer.
   * Decisões manuais seguem a própria política e não são rebaixadas aqui.
   */
  private aplicarMarcasDeContexto(
    resolvido: CfopResolvido,
    contexto: {
      sentido: ReturnType<CfopService['analisarSentidoOperacao']>;
      manual: boolean;
      regraAnteriorInativa: boolean;
    },
  ): CfopResolvido {
    if (contexto.manual) return resolvido;
    let atual = resolvido;
    if (contexto.regraAnteriorInativa)
      atual = {
        ...atual,
        revisaoNecessaria: true,
        motivoResolucao:
          `A regra que decidiu este item foi inativada ou removida. ${atual.motivoResolucao ?? ''}`.trim(),
        motivosRevisao: unirMotivos(atual.motivosRevisao, ['REGRA_INATIVA']),
      };
    if (contexto.sentido.indeterminado)
      atual = marcarSentidoIndeterminado(atual, contexto.sentido.motivo);
    return atual;
  }
  private async lerXml(
    documento: DocumentoReprocessado,
  ): Promise<LeituraXmlArmazenado> {
    // Um storage lento ou um bucket sem o objeto não pode prender a prévia
    // inteira: cada leitura tem prazo e, vencido, conta como indisponível.
    const leitura = await lerXmlArmazenado(documento, (key) =>
      this.storage.download(key, {
        signal: AbortSignal.timeout(PRAZO_LEITURA_XML_MS),
      }),
    );
    // CT-e só aceita XML de CT-e; qualquer outro documento é conteúdo inválido.
    if (
      leitura.estado === 'LIDO' &&
      documento.modelo === '57' &&
      leitura.parsed.tipoDocumento !== 'CTE'
    )
      return { estado: 'XML_MALFORMADO' };
    return leitura;
  }
}
function readUf(value: Record<string, unknown> | null) {
  const uf = value?.uf;
  return typeof uf === 'string' && uf.trim() ? uf.trim().toUpperCase() : null;
}

function isTpNf(value: string | null): value is '0' | '1' {
  return value === '0' || value === '1';
}
