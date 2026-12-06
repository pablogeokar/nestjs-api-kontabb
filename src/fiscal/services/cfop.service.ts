import {
  camposClassificacao,
  type DestinacaoInferida,
  type PerfilClassificacaoCache,
} from './classificacao-destinacao.service';
import { efeitoRegraDoItem } from './efeito-regra-item';
import {
  camposContratoItem,
  type MotivoAvisoImportacao,
  motivoDeAvisoNaImportacao,
  type MotivoItemFiscal,
  unirMotivos,
} from './motivos-item-fiscal';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  type SQL,
} from 'drizzle-orm';
import type { PaginationParams } from '../../common/types';
import { DatabaseService } from '../../database/database.service';
import {
  cfopEquivalencias,
  cfops,
  clientes,
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';
import {
  FiscalRuleEngineService,
  type DestinacaoMercadoria,
  type RegrasFiscaisCache,
} from './fiscal-rule-engine.service';
import {
  abrangenciaFromCodigo,
  cfopProvisorio,
  convertDirection,
  ehCfopDevolucaoVenda,
  ehVendaStComRetencaoAnterior,
} from './documento-fiscal-operacao';

export type TipoOperacaoEscriturada = 'ENTRADA' | 'SAIDA';
export type TipoEquivalencia = 'SAIDA_PARA_ENTRADA' | 'ENTRADA_PARA_SAIDA';
export type AbrangenciaCfop = 'ESTADUAL' | 'INTERESTADUAL' | 'EXTERIOR';

interface CompraReferenciada {
  cfop: string | null;
  destinacaoSugerida: string | null;
}

type ReferenciasDocumento =
  typeof documentosFiscais.$inferSelect.documentosReferenciados;

const CFOP_DEVOLUCAO_POR_COMPRA: Readonly<Record<string, string>> = {
  '101': '201',
  '102': '202',
  '126': '210',
  '128': '210',
  '401': '410',
  '403': '411',
  '406': '412',
  '407': '413',
  '551': '553',
  '556': '556',
};

export interface CfopResolvido {
  classificacao?: DestinacaoInferida;
  motivoResolucao?: string;
  cfop: string;
  revisaoNecessaria: boolean;
  origemResolucao:
    | 'EQUIVALENCIA'
    | 'MANUAL'
    | 'MANTIDO'
    | 'CLIENTE'
    | 'GLOBAL'
    | 'ALGORITMO'
    | 'PENDENTE_CLASSIFICACAO'
    | 'FALLBACK'
    | 'REGRA_CLIENTE'
    | 'REGRA_GLOBAL'
    | 'DESTINACAO_NCM'
    | 'DECISAO_FUTURA';
  cfopSugerido?: string;
  /** Causas estruturadas da revisão (contrato estável de motivos). */
  motivosRevisao?: MotivoItemFiscal[];
  // Efeitos tributários resolvidos pelo motor de regras (opcionais para
  // compatibilidade com chamadas legadas que só resolvem o código).
  apropriaCreditoIcms?: boolean;
  apropriaCreditoIpi?: boolean;
  exigeCiap?: boolean;
  exigeDifalEntrada?: boolean;
  regraAplicadaId?: string;
  cstIcmsEscriturado?: string | null;
  /** Versão da decisão futura que sugeriu ou decidiu este CFOP. */
  decisaoFuturaId?: string;
  csosnEscriturado?: string | null;
  cstPisEscriturado?: string | null;
  cstCofinsEscriturado?: string | null;
}

export type SentidoOperacao =
  | { tipo: TipoOperacaoEscriturada; indeterminado: false }
  | {
      tipo: TipoOperacaoEscriturada;
      indeterminado: true;
      motivo: 'TPNF_INVALIDO' | 'CLIENTE_NAO_PARTICIPA';
    };

/**
 * Sentido indeterminado nunca vira decisão definitiva: o item fica em revisão
 * com motivo estruturado, e o motivo original da resolução é preservado.
 */
export function marcarSentidoIndeterminado(
  resolvido: CfopResolvido,
  motivo: 'TPNF_INVALIDO' | 'CLIENTE_NAO_PARTICIPA',
): CfopResolvido {
  return {
    ...resolvido,
    revisaoNecessaria: true,
    motivosRevisao: unirMotivos(resolvido.motivosRevisao, [
      'SENTIDO_INDETERMINADO',
    ]),
    motivoResolucao:
      `Sentido da operação indeterminado (${motivo}). ${resolvido.motivoResolucao ?? ''}`.trim(),
  };
}

/** Parâmetros de `resolverCfopEquivalenteDetalhado`. */
export type ParametrosResolucaoCfop = Parameters<
  CfopService['resolverCfopEquivalenteDetalhado']
>[0];

/**
 * Chave de memorização de uma resolução dentro de um lote, derivada dos
 * mesmos parâmetros enviados ao resolvedor: um parâmetro novo entra na chave
 * sem manutenção paralela. Ficam de fora só:
 * - `perfilCache` e `regrasCache`, que são caches compartilhados do lote;
 * - `itemId`, usado apenas para excluir a evidência do próprio item no
 *   histórico. Essa exclusão não muda o resultado de um item memorizado: o
 *   histórico só conta itens com destinação manual igual à evidência, item com
 *   destinação manual não passa pelo histórico, e a destinação está na chave.
 */
export function chaveDeResolucao(parametros: ParametrosResolucaoCfop): string {
  const {
    perfilCache: _perfis,
    regrasCache: _regras,
    itemId: _item,
    ...contexto
  } = parametros;
  void _perfis;
  void _regras;
  void _item;
  // Ausente e nulo significam "não informado": ficam fora da chave.
  return JSON.stringify(
    Object.entries(contexto as Record<string, unknown>)
      .filter(([, valor]) => valor !== null && valor !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export interface CfopItemRevisao {
  numeroItem: number;
  descricao: string | null;
  cfopXml: string;
  cfopAplicado: string;
  cfopSugerido: string | null;
  motivo: MotivoAvisoImportacao;
}

interface CfopMutation {
  codigo: string;
  descricao: string;
  tipoOperacao: TipoOperacaoEscriturada;
  abrangencia: AbrangenciaCfop;
  grupo?: string | null;
  descricaoDetalhada?: string | null;
  ativo?: boolean;
}

interface EquivalenciaMutation {
  clienteId?: string | null;
  cfopOrigem: string;
  cfopDestino: string;
  tipoOperacao: TipoEquivalencia;
  descricao?: string | null;
  ativo?: boolean;
}

@Injectable()
export class CfopService {
  constructor(
    private readonly database: DatabaseService,
    private readonly ruleEngine: FiscalRuleEngineService,
  ) {}

  determinarTipoOperacaoEscriturada(
    clienteCnpjCpf: string,
    emitenteCnpjCpf: string,
    tpNfXml: string,
    destinatarioCnpjCpf?: string,
  ): TipoOperacaoEscriturada {
    const cliente = normalizeTaxId(clienteCnpjCpf);
    const emitente = normalizeTaxId(emitenteCnpjCpf);
    if (cliente && emitente === cliente) {
      return tpNfXml === '0' ? 'ENTRADA' : 'SAIDA';
    }
    const destinatario = normalizeTaxId(destinatarioCnpjCpf ?? '');
    return cliente && emitente && destinatario === cliente && tpNfXml === '0'
      ? 'SAIDA'
      : 'ENTRADA';
  }

  /**
   * Sentido da escrituração com a certeza da conclusão. O sentido só é
   * conclusivo quando o declarante participa do documento (emitente ou
   * destinatário) e `tpNF` é 0 ou 1. Fora disso o tipo devolvido é o padrão
   * legado (`determinarTipoOperacaoEscriturada`), mas marcado como
   * indeterminado, para que o pipeline exija revisão em vez de tratar a
   * suposição como fato.
   */
  analisarSentidoOperacao(
    clienteCnpjCpf: string,
    emitenteCnpjCpf: string,
    tpNfXml: string | null | undefined,
    destinatarioCnpjCpf?: string,
  ): SentidoOperacao {
    const tipo = this.determinarTipoOperacaoEscriturada(
      clienteCnpjCpf,
      emitenteCnpjCpf,
      tpNfXml ?? '',
      destinatarioCnpjCpf,
    );
    if (tpNfXml !== '0' && tpNfXml !== '1')
      return { tipo, indeterminado: true, motivo: 'TPNF_INVALIDO' };
    const cliente = normalizeTaxId(clienteCnpjCpf);
    const participa =
      cliente &&
      (normalizeTaxId(emitenteCnpjCpf) === cliente ||
        normalizeTaxId(destinatarioCnpjCpf ?? '') === cliente);
    if (!participa)
      return { tipo, indeterminado: true, motivo: 'CLIENTE_NAO_PARTICIPA' };
    return { tipo, indeterminado: false };
  }
  async prepararItensEscrituracao<
    T extends {
      cfop: string;
      codigoProduto?: string;
      numeroItem?: number;
      descricao?: string;
      ncm?: string | null;
      cstIcms?: string | null;
      csosnIcms?: string | null;
      cstPis?: string | null;
      cstCofins?: string | null;
    },
  >(params: {
    clienteId: string;
    clienteCnpjCpf: string;
    emitenteCnpjCpf: string;
    destinatarioCnpjCpf?: string;
    emitenteUf?: string | null;
    tpNfXml: string;
    documentosReferenciados?: ReferenciasDocumento;
    itens: T[];
  }) {
    const sentido = this.analisarSentidoOperacao(
      params.clienteCnpjCpf,
      params.emitenteCnpjCpf,
      params.tpNfXml,
      params.destinatarioCnpjCpf,
    );
    const tipoOperacaoEscriturada = sentido.tipo;
    const compras =
      tipoOperacaoEscriturada === 'SAIDA' && params.tpNfXml === '0'
        ? await this.carregarCompraReferenciada(params)
        : null;
    const perfilCache: PerfilClassificacaoCache = new Map();
    const regrasCache: RegrasFiscaisCache = new Map();
    const revisoes: CfopItemRevisao[] = [];
    const resolvidos = new Map<string, CfopResolvido>();
    const itens = [] as Array<
      T & {
        cfopXml: string;
        cfop: string;
        tipoOperacaoEscriturada: TipoOperacaoEscriturada;
        cfopRevisaoNecessaria: boolean;
      }
    >;
    for (const [index, item] of params.itens.entries()) {
      const parametros: ParametrosResolucaoCfop = {
        perfilCache,
        regrasCache,
        clienteId: params.clienteId,
        cfopXml: item.cfop,
        tipoOperacaoEscriturada,
        ncm: item.ncm,
        codigoProduto: item.codigoProduto,
        descricao: item.descricao,
        emitenteCnpjCpf: params.emitenteCnpjCpf,
        emitenteUf: params.emitenteUf,
        cstIcmsXml: item.cstIcms,
        csosnXml: item.csosnIcms,
        compraReferenciada: compras?.get(item.codigoProduto ?? ''),
      };
      const cacheKey = chaveDeResolucao(parametros);
      let resolvido = resolvidos.get(cacheKey);
      if (!resolvido) {
        resolvido = await this.resolverCfopEquivalenteDetalhado(parametros);
        resolvidos.set(cacheKey, resolvido);
      }
      if (sentido.indeterminado)
        resolvido = marcarSentidoIndeterminado(resolvido, sentido.motivo);
      const aviso = resolvido.revisaoNecessaria
        ? motivoDeAvisoNaImportacao(resolvido.motivosRevisao)
        : null;
      if (aviso) {
        revisoes.push({
          numeroItem: item.numeroItem ?? index + 1,
          descricao: item.descricao ?? null,
          cfopXml: item.cfop,
          cfopAplicado: resolvido.cfop,
          cfopSugerido: resolvido.cfopSugerido ?? null,
          motivo: aviso,
        });
      }
      itens.push({
        ...item,
        cfopXml: item.cfop,
        cfop: resolvido.cfop,
        ...camposClassificacao(resolvido.classificacao),
        cfopOrigemResolucao: resolvido.origemResolucao,
        cfopMotivoResolucao: resolvido.motivoResolucao ?? null,
        ...efeitoRegraDoItem(resolvido),
        ...camposContratoItem(resolvido),
        // Precedência dos códigos: regra do cliente > regra global > XML.
        ...(resolvido.cstIcmsEscriturado
          ? {
              cstIcms: resolvido.cstIcmsEscriturado,
              csosnIcms: null,
            }
          : resolvido.csosnEscriturado
            ? {
                cstIcms: null,
                csosnIcms: resolvido.csosnEscriturado,
              }
            : {}),
        ...(resolvido.cstPisEscriturado
          ? { cstPis: resolvido.cstPisEscriturado }
          : {}),
        ...(resolvido.cstCofinsEscriturado
          ? { cstCofins: resolvido.cstCofinsEscriturado }
          : {}),
        tipoOperacaoEscriturada,
        cfopRevisaoNecessaria: resolvido.revisaoNecessaria,
      });
    }

    return {
      tipoOperacaoEscriturada,
      sentido,
      itens,
      revisoes,
    };
  }

  async carregarCompraReferenciada(params: {
    clienteId: string;
    clienteCnpjCpf: string;
    emitenteCnpjCpf: string;
    documentosReferenciados?: ReferenciasDocumento;
    itensRecalculados?: ReadonlyMap<string, CfopResolvido>;
  }) {
    const chaves = [
      ...new Set(
        params.documentosReferenciados?.flatMap(({ tipo, chaveAcesso }) =>
          tipo === 'NFE' && chaveAcesso ? [chaveAcesso] : [],
        ),
      ),
    ];
    if (chaves.length === 0) return null;
    const itens = await this.database.db
      .select({
        id: documentosFiscaisItens.id,
        chaveAcesso: documentosFiscais.chaveAcesso,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        cfop: documentosFiscaisItens.cfop,
        revisao: documentosFiscaisItens.cfopRevisaoNecessaria,
        destinacaoInferida: documentosFiscaisItens.destinacaoInferida,
      })
      .from(documentosFiscais)
      .innerJoin(
        documentosFiscaisItens,
        and(
          eq(documentosFiscaisItens.documentoFiscalId, documentosFiscais.id),
          eq(documentosFiscaisItens.clienteId, params.clienteId),
        ),
      )
      .where(
        and(
          eq(documentosFiscais.clienteId, params.clienteId),
          inArray(documentosFiscais.chaveAcesso, chaves),
          eq(documentosFiscais.modelo, '55'),
          eq(documentosFiscais.situacao, 'AUTORIZADA'),
          eq(documentosFiscais.escriturado, true),
          eq(documentosFiscais.tpNfXml, '1'),
          eq(documentosFiscais.tipoOperacaoEscriturada, 'ENTRADA'),
          eq(documentosFiscaisItens.tipoOperacaoEscriturada, 'ENTRADA'),
          eq(
            documentosFiscais.emitenteCnpjCpf,
            normalizeTaxId(params.emitenteCnpjCpf),
          ),
          eq(
            documentosFiscais.destinatarioCnpjCpf,
            normalizeTaxId(params.clienteCnpjCpf),
          ),
        ),
      );
    if (new Set(itens.map((item) => item.chaveAcesso)).size !== chaves.length)
      return null;
    const compras = new Map<string, CompraReferenciada | null>();
    for (const item of itens) {
      if (!item.codigoProduto) continue;
      const recalculado = params.itensRecalculados?.get(item.id);
      const revisao = recalculado?.revisaoNecessaria ?? item.revisao;
      const destinacaoSugerida = recalculado
        ? (recalculado.classificacao?.destinacao ?? null)
        : item.destinacaoInferida;
      const compra = {
        cfop: revisao ? null : (recalculado?.cfop ?? item.cfop),
        destinacaoSugerida: revisao ? destinacaoSugerida : null,
      };
      const anterior = compras.get(item.codigoProduto);
      if (anterior === undefined) {
        compras.set(item.codigoProduto, compra);
      } else if (
        anterior?.cfop !== compra.cfop ||
        anterior?.destinacaoSugerida !== compra.destinacaoSugerida
      ) {
        compras.set(item.codigoProduto, null);
      }
    }
    return compras;
  }

  async resolverCfopEquivalente(params: {
    clienteId: string;
    cfopXml: string;
    tipoOperacaoEscriturada: TipoOperacaoEscriturada;
  }): Promise<string> {
    return (await this.resolverCfopEquivalenteDetalhado(params)).cfop;
  }

  async resolverCfopEquivalenteDetalhado(params: {
    clienteId: string;
    cfopXml: string;
    tipoOperacaoEscriturada: TipoOperacaoEscriturada;
    perfilCache?: PerfilClassificacaoCache;
    regrasCache?: RegrasFiscaisCache;
    itemId?: string;
    codigoProduto?: string | null;
    descricao?: string | null;
    // Contexto opcional para o motor de regras. Quando presente, a resolução
    // usa regras cadastradas + destinação econômica antes do algoritmo linear.
    ncm?: string | null;
    destinacaoMercadoria?: DestinacaoMercadoria | null;
    emitenteCnpjCpf?: string | null;
    emitenteUf?: string | null;
    cstIcmsXml?: string | null;
    csosnXml?: string | null;
    compraReferenciada?: CompraReferenciada | null;
  }): Promise<CfopResolvido> {
    // A devolução consulta as regras da empresa e depois o motor: as duas
    // consultas leem o mesmo conjunto de regras, uma vez.
    const regrasCache = params.regrasCache ?? (new Map() as RegrasFiscaisCache);
    // Hierarquia aprovada em 05/12/2026: numa devolução com a compra de origem
    // localizada e confirmada, a compra referenciada é evidência do próprio
    // documento e vem logo depois da regra da empresa, antes da equivalência
    // da empresa, da regra global e das demais correspondências.
    if (
      params.tipoOperacaoEscriturada === 'SAIDA' &&
      params.compraReferenciada
    ) {
      const pelaCompra = await this.resolverDevolucaoPorCompra(
        normalizeCfop(params.cfopXml),
        params.compraReferenciada,
      );
      if (
        pelaCompra &&
        !(await this.ruleEngine.regraDaEmpresaDecide({
          regrasCache,
          clienteId: params.clienteId,
          tipoOperacaoEscriturada: params.tipoOperacaoEscriturada,
          cfopXml: params.cfopXml,
          ncm: params.ncm,
          destinacaoMercadoria: params.destinacaoMercadoria,
          emitenteCnpjCpf: params.emitenteCnpjCpf,
          emitenteUf: params.emitenteUf,
          cstIcmsXml: params.cstIcmsXml,
          csosnXml: params.csosnXml,
        }))
      )
        return pelaCompra;
    }
    // Nova esteira: consulta o motor de regras (regras do cliente/global +
    // destinação econômica). Só recorre à cascata legada quando o motor não
    // encontra correspondência segura.
    const avaliacao = await this.ruleEngine.evaluate({
      perfilCache: params.perfilCache,
      regrasCache,
      itemId: params.itemId,
      codigoProduto: params.codigoProduto,
      descricao: params.descricao,
      clienteId: params.clienteId,
      tipoOperacaoEscriturada: params.tipoOperacaoEscriturada,
      cfopXml: params.cfopXml,
      ncm: params.ncm,
      destinacaoMercadoria: params.destinacaoMercadoria,
      emitenteCnpjCpf: params.emitenteCnpjCpf,
      emitenteUf: params.emitenteUf,
      cstIcmsXml: params.cstIcmsXml,
      csosnXml: params.csosnXml,
    });

    if (
      avaliacao.classificacao ||
      avaliacao.bloqueiaFallback ||
      avaliacao.origemResolucao === 'EQUIVALENCIA' ||
      avaliacao.origemResolucao === 'REGRA_CLIENTE' ||
      avaliacao.origemResolucao === 'REGRA_GLOBAL' ||
      avaliacao.origemResolucao === 'DESTINACAO_NCM'
    ) {
      // Resultado pendente nunca grava o CFOP do outro sentido: o código do
      // XML continua em `cfop_xml`, e o escriturado recebe o provisório
      // genérico do sentido e da abrangência corretos (x949), em revisão.
      const provisorioNoSentidoErrado =
        avaliacao.pendenteClassificacao &&
        !this.isDirectionCompatible(
          avaliacao.cfopEscriturado,
          params.tipoOperacaoEscriturada,
        );
      const pendenciaDeSaida =
        params.tipoOperacaoEscriturada === 'SAIDA' && provisorioNoSentidoErrado;
      const pendenciaDeCompraSt =
        params.tipoOperacaoEscriturada === 'ENTRADA' &&
        avaliacao.pendenteClassificacao &&
        ehVendaStComRetencaoAnterior(normalizeCfop(params.cfopXml));
      return {
        cfop:
          provisorioNoSentidoErrado || pendenciaDeCompraSt
            ? cfopProvisorio(
                normalizeCfop(params.cfopXml)[0],
                params.tipoOperacaoEscriturada,
              )
            : avaliacao.cfopEscriturado,
        classificacao: avaliacao.classificacao,
        motivoResolucao: avaliacao.motivoResolucao,
        revisaoNecessaria: avaliacao.pendenteClassificacao,
        ...(avaliacao.pendenteClassificacao
          ? {
              motivosRevisao: unirMotivos(
                avaliacao.motivosRevisao,
                pendenciaDeSaida ? ['CFOP_SAIDA_PENDENTE'] : undefined,
                pendenciaDeCompraSt ? ['DESTINACAO_AMBIGUA'] : undefined,
                !avaliacao.motivosRevisao?.length &&
                  !pendenciaDeSaida &&
                  !pendenciaDeCompraSt
                  ? ['CLASSIFICACAO_PENDENTE']
                  : undefined,
              ),
              cfopSugerido: avaliacao.cfopSugerido,
            }
          : {}),
        origemResolucao:
          avaliacao.origemResolucao as CfopResolvido['origemResolucao'],
        apropriaCreditoIcms: avaliacao.apropriaCreditoIcms,
        apropriaCreditoIpi: avaliacao.apropriaCreditoIpi,
        exigeCiap: avaliacao.exigeCiap,
        exigeDifalEntrada: avaliacao.exigeDifalEntrada,
        regraAplicadaId: avaliacao.regraAplicadaId,
        cstIcmsEscriturado: avaliacao.cstIcmsEscriturado,
        csosnEscriturado: avaliacao.csosnEscriturado,
        cstPisEscriturado: avaliacao.cstPisEscriturado,
        cstCofinsEscriturado: avaliacao.cstCofinsEscriturado,
      };
    }

    return this.resolverCascataLegada(params);
  }

  async resolverCfopManual(params: {
    cfop: string;
    tipoOperacaoEscriturada: TipoOperacaoEscriturada;
    /**
     * CFOP do XML do item. Quando informado, o destino precisa ter a mesma
     * abrangência (estadual, interestadual ou exterior) da operação.
     */
    cfopXml?: string | null;
  }) {
    const catalogo = await this.getCfop(params.cfop);
    if (!catalogo.ativo) {
      throw new BadRequestException(
        'O CFOP informado está inativo no catálogo.',
      );
    }
    if (catalogo.tipo_operacao !== params.tipoOperacaoEscriturada) {
      throw new BadRequestException(
        `O CFOP ${catalogo.codigo} é de ${catalogo.tipo_operacao === 'ENTRADA' ? 'entrada' : 'saída'} e não corresponde ao sentido escriturado.`,
      );
    }
    if (
      params.cfopXml &&
      /^[1-7]\d{3}$/.test(normalizeCfop(params.cfopXml)) &&
      abrangenciaFromCodigo(catalogo.codigo) !==
        abrangenciaFromCodigo(normalizeCfop(params.cfopXml))
    ) {
      const nome = {
        ESTADUAL: 'estadual',
        INTERESTADUAL: 'interestadual',
        EXTERIOR: 'com o exterior',
      };
      throw new BadRequestException(
        `O CFOP ${catalogo.codigo} é de operação ${nome[abrangenciaFromCodigo(catalogo.codigo)]}, e o XML (${normalizeCfop(params.cfopXml)}) é de operação ${nome[abrangenciaFromCodigo(normalizeCfop(params.cfopXml))]}.`,
      );
    }
    const efeitos = await this.ruleEngine.evaluateManualCfop(catalogo.codigo);
    if (!efeitos) {
      throw new BadRequestException(
        'O CFOP informado está inativo no catálogo.',
      );
    }
    return { catalogo, efeitos };
  }

  private async resolverCascataLegada(params: {
    clienteId: string;
    cfopXml: string;
    tipoOperacaoEscriturada: TipoOperacaoEscriturada;
    compraReferenciada?: CompraReferenciada | null;
  }): Promise<CfopResolvido> {
    const cfopXml = normalizeCfop(params.cfopXml);
    const primeiroDigito = cfopXml[0];
    const jaTemSentidoCorreto = this.isDirectionCompatible(
      cfopXml,
      params.tipoOperacaoEscriturada,
    );

    if (jaTemSentidoCorreto && (await this.isCfopAtivo(cfopXml))) {
      return {
        cfop: cfopXml,
        revisaoNecessaria: false,
        origemResolucao: 'MANTIDO',
      };
    }

    const tipoEquivalencia: TipoEquivalencia =
      params.tipoOperacaoEscriturada === 'ENTRADA'
        ? 'SAIDA_PARA_ENTRADA'
        : 'ENTRADA_PARA_SAIDA';
    const customizada = await this.findEquivalencia({
      clienteId: params.clienteId,
      cfopOrigem: cfopXml,
      tipoOperacao: tipoEquivalencia,
    });
    if (
      customizada &&
      this.isDirectionCompatible(customizada, params.tipoOperacaoEscriturada) &&
      abrangenciaFromCodigo(customizada) === abrangenciaFromCodigo(cfopXml) &&
      (await this.isCfopAtivo(customizada))
    ) {
      return {
        cfop: customizada,
        revisaoNecessaria: false,
        origemResolucao: 'CLIENTE',
      };
    }

    const global = await this.findEquivalencia({
      clienteId: null,
      cfopOrigem: cfopXml,
      tipoOperacao: tipoEquivalencia,
    });
    if (
      global &&
      this.isDirectionCompatible(global, params.tipoOperacaoEscriturada) &&
      abrangenciaFromCodigo(global) === abrangenciaFromCodigo(cfopXml) &&
      (await this.isCfopAtivo(global))
    ) {
      return {
        cfop: global,
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      };
    }

    if (params.tipoOperacaoEscriturada === 'SAIDA' && !jaTemSentidoCorreto) {
      return this.resolverSaidaDeTerceiro(cfopXml, params.compraReferenciada);
    }

    const convertido = convertDirection(
      cfopXml,
      params.tipoOperacaoEscriturada,
    );
    if (convertido !== cfopXml && (await this.isCfopAtivo(convertido))) {
      return {
        cfop: convertido,
        revisaoNecessaria: false,
        origemResolucao: 'ALGORITMO',
      };
    }

    return {
      cfop: cfopProvisorio(primeiroDigito, params.tipoOperacaoEscriturada),
      revisaoNecessaria: true,
      origemResolucao: 'FALLBACK',
      motivosRevisao: [
        convertido === cfopXml
          ? 'CFOP_NAO_CADASTRADO'
          : 'CFOP_DESTINO_NAO_CADASTRADO',
      ],
      cfopSugerido: convertido,
    };
  }

  /**
   * CFOP de devolução determinado pela compra de origem confirmada (ex.: compra
   * 1403 → devolução 5411). `null` quando não é devolução, a compra não foi
   * localizada, não tem correspondência ou o CFOP resultante está inativo.
   */
  private async resolverDevolucaoPorCompra(
    cfopXml: string,
    compra?: CompraReferenciada | null,
  ): Promise<CfopResolvido | null> {
    if (!ehCfopDevolucaoVenda(cfopXml)) return null;
    const cfopCompra = compra?.cfop;
    const sufixo =
      cfopCompra?.[0] === cfopXml[0]
        ? CFOP_DEVOLUCAO_POR_COMPRA[cfopCompra.slice(1)]
        : undefined;
    if (!sufixo) return null;
    const cfopConfirmado = `${cfopXml[0] === '2' ? '6' : '5'}${sufixo}`;
    const efeitos = await this.ruleEngine.evaluateManualCfop(cfopConfirmado);
    if (!efeitos) return null;
    return {
      cfop: cfopConfirmado,
      revisaoNecessaria: false,
      origemResolucao: 'EQUIVALENCIA',
      motivoResolucao: `CFOP de devolução determinado pela compra referenciada (${cfopCompra}).`,
      apropriaCreditoIcms: efeitos.apropriaCreditoIcms,
      apropriaCreditoIpi: efeitos.apropriaCreditoIpi,
      exigeCiap: efeitos.exigeCiap,
      exigeDifalEntrada: efeitos.exigeDifalEntrada,
    };
  }

  private async resolverSaidaDeTerceiro(
    cfopXml: string,
    compra?: CompraReferenciada | null,
  ): Promise<CfopResolvido> {
    const devolucao = ehCfopDevolucaoVenda(cfopXml);
    const prefixo = cfopXml[0] === '2' ? '6' : '5';
    const cfopCompra = compra?.cfop;
    const sufixo =
      cfopCompra?.[0] === cfopXml[0]
        ? CFOP_DEVOLUCAO_POR_COMPRA[cfopCompra.slice(1)]
        : undefined;
    const cfopConfirmado =
      devolucao && sufixo ? `${prefixo}${sufixo}` : undefined;
    const pelaCompra = await this.resolverDevolucaoPorCompra(cfopXml, compra);
    if (pelaCompra) return pelaCompra;

    const sugestaoRevenda =
      devolucao && compra?.destinacaoSugerida === 'REVENDA'
        ? `${prefixo}${cfopXml.slice(1, 3) === '41' ? '411' : '202'}`
        : undefined;
    const cfopSugerido = cfopConfirmado ?? sugestaoRevenda;
    return {
      cfop: cfopProvisorio(cfopXml[0], 'SAIDA'),
      revisaoNecessaria: true,
      origemResolucao: 'PENDENTE_CLASSIFICACAO',
      // Devolução: sem compra localizada é referência pendente; com compra, mas
      // sem destinação conclusiva, a destinação é ambígua. Nos dois casos o
      // CFOP de saída continua pendente.
      motivosRevisao: cfopConfirmado
        ? ['CFOP_DESTINO_NAO_CADASTRADO']
        : devolucao
          ? unirMotivos([
              compra ? 'DESTINACAO_AMBIGUA' : 'REFERENCIA_PENDENTE',
              'CFOP_SAIDA_PENDENTE',
            ])
          : ['CFOP_SAIDA_PENDENTE'],
      motivoResolucao: cfopConfirmado
        ? `CFOP ${cfopConfirmado} da devolução indisponível no catálogo.`
        : devolucao
          ? `Confirme a destinação da compra referenciada para classificar a devolução.${cfopSugerido ? ` Sugestão para revenda: ${cfopSugerido}.` : ''}`
          : 'A saída pela perspectiva do cliente requer uma equivalência fiscal ou um CFOP definido manualmente.',
      cfopSugerido,
    };
  }

  async listCfops(input: {
    q?: string;
    tipoOperacao?: TipoOperacaoEscriturada;
    abrangencia?: AbrangenciaCfop;
    ativo?: boolean;
    pagination: PaginationParams;
  }) {
    const conditions: SQL[] = [];
    const search = input.q?.trim();
    if (search) {
      conditions.push(
        or(
          ilike(cfops.codigo, `%${search}%`),
          ilike(cfops.descricao, `%${search}%`),
        )!,
      );
    }
    if (input.tipoOperacao) {
      conditions.push(eq(cfops.tipoOperacao, input.tipoOperacao));
    }
    if (input.abrangencia) {
      conditions.push(eq(cfops.abrangencia, input.abrangencia));
    }
    if (input.ativo !== undefined)
      conditions.push(eq(cfops.ativo, input.ativo));
    const where = conditions.length ? and(...conditions) : undefined;

    const [totalRows, rows] = await Promise.all([
      this.database.db.select({ count: count() }).from(cfops).where(where),
      this.database.db
        .select()
        .from(cfops)
        .where(where)
        .orderBy(asc(cfops.codigo))
        .limit(input.pagination.limit)
        .offset(input.pagination.offset),
    ]);
    return { data: rows.map(toCfopResponse), total: totalRows[0]?.count ?? 0 };
  }

  async getCfop(
    codigo: string,
    executor: Pick<DatabaseService['db'], 'select'> = this.database.db,
  ) {
    const normalized = normalizeCfop(codigo);
    const rows = await executor
      .select()
      .from(cfops)
      .where(eq(cfops.codigo, normalized))
      .limit(1);
    if (!rows[0]) throw new NotFoundException('CFOP não encontrado.');
    return toCfopResponse(rows[0]);
  }

  async createCfop(input: CfopMutation) {
    this.validateCfopClassification(input);
    try {
      const rows = await this.database.db
        .insert(cfops)
        .values(input)
        .returning();
      return toCfopResponse(rows[0]);
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Já existe um CFOP com este código.');
      }
      throw error;
    }
  }

  async updateCfop(
    codigo: string,
    input: Partial<Omit<CfopMutation, 'codigo'>>,
  ) {
    const normalized = normalizeCfop(codigo);
    const current = await this.getCfop(normalized);
    this.validateCfopClassification({
      codigo: normalized,
      descricao: input.descricao ?? current.descricao,
      tipoOperacao: input.tipoOperacao ?? current.tipo_operacao,
      abrangencia: input.abrangencia ?? current.abrangencia,
    });
    const rows = await this.database.db
      .update(cfops)
      .set({ ...input, atualizadoEm: new Date() })
      .where(eq(cfops.codigo, normalized))
      .returning();
    return toCfopResponse(rows[0]);
  }

  async listEquivalencias(input: {
    clienteId?: string;
    includeGlobal?: boolean;
    ativo?: boolean;
    pagination: PaginationParams;
  }) {
    const conditions: SQL[] = [];
    if (input.clienteId) {
      conditions.push(
        input.includeGlobal
          ? or(
              eq(cfopEquivalencias.clienteId, input.clienteId),
              isNull(cfopEquivalencias.clienteId),
            )!
          : eq(cfopEquivalencias.clienteId, input.clienteId),
      );
    }
    if (input.ativo !== undefined) {
      conditions.push(eq(cfopEquivalencias.ativo, input.ativo));
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [totalRows, rows] = await Promise.all([
      this.database.db
        .select({ count: count() })
        .from(cfopEquivalencias)
        .where(where),
      this.database.db
        .select({
          id: cfopEquivalencias.id,
          clienteId: cfopEquivalencias.clienteId,
          clienteNome: clientes.razaoSocial,
          cfopOrigem: cfopEquivalencias.cfopOrigem,
          cfopDestino: cfopEquivalencias.cfopDestino,
          tipoOperacao: cfopEquivalencias.tipoOperacao,
          descricao: cfopEquivalencias.descricao,
          ativo: cfopEquivalencias.ativo,
          criadoEm: cfopEquivalencias.criadoEm,
          atualizadoEm: cfopEquivalencias.atualizadoEm,
        })
        .from(cfopEquivalencias)
        .leftJoin(clientes, eq(clientes.id, cfopEquivalencias.clienteId))
        .where(where)
        .orderBy(
          desc(cfopEquivalencias.clienteId),
          asc(cfopEquivalencias.cfopOrigem),
        )
        .limit(input.pagination.limit)
        .offset(input.pagination.offset),
    ]);
    return {
      data: rows.map((row) => ({
        id: row.id,
        cliente_id: row.clienteId,
        cliente_nome: row.clienteNome,
        escopo: row.clienteId ? 'CLIENTE' : 'GLOBAL',
        cfop_origem: row.cfopOrigem,
        cfop_destino: row.cfopDestino,
        tipo_operacao: row.tipoOperacao,
        descricao: row.descricao,
        ativo: row.ativo,
        criado_em: row.criadoEm.toISOString(),
        atualizado_em: row.atualizadoEm.toISOString(),
      })),
      total: totalRows[0]?.count ?? 0,
    };
  }

  async createEquivalencia(input: EquivalenciaMutation) {
    await this.validateEquivalencia(input);
    try {
      const rows = await this.database.db
        .insert(cfopEquivalencias)
        .values({ ...input, clienteId: input.clienteId ?? null })
        .returning();
      return rows[0];
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Já existe uma equivalência para este CFOP e escopo.',
        );
      }
      throw error;
    }
  }

  async updateEquivalencia(id: string, input: Partial<EquivalenciaMutation>) {
    const currentRows = await this.database.db
      .select()
      .from(cfopEquivalencias)
      .where(eq(cfopEquivalencias.id, id))
      .limit(1);
    const current = currentRows[0];
    if (!current) throw new NotFoundException('Equivalência não encontrada.');
    const merged: EquivalenciaMutation = {
      clienteId:
        input.clienteId === undefined ? current.clienteId : input.clienteId,
      cfopOrigem: input.cfopOrigem ?? current.cfopOrigem,
      cfopDestino: input.cfopDestino ?? current.cfopDestino,
      tipoOperacao:
        input.tipoOperacao ?? (current.tipoOperacao as TipoEquivalencia),
      descricao:
        input.descricao === undefined ? current.descricao : input.descricao,
      ativo: input.ativo ?? current.ativo,
    };
    await this.validateEquivalencia(merged);
    try {
      const rows = await this.database.db
        .update(cfopEquivalencias)
        .set({ ...merged, atualizadoEm: new Date() })
        .where(eq(cfopEquivalencias.id, id))
        .returning();
      return rows[0];
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Já existe uma equivalência para este CFOP e escopo.',
        );
      }
      throw error;
    }
  }

  async deleteEquivalencia(id: string) {
    const rows = await this.database.db
      .delete(cfopEquivalencias)
      .where(eq(cfopEquivalencias.id, id))
      .returning({ id: cfopEquivalencias.id });
    if (!rows[0]) throw new NotFoundException('Equivalência não encontrada.');
  }

  private async findEquivalencia(input: {
    clienteId: string | null;
    cfopOrigem: string;
    tipoOperacao: TipoEquivalencia;
  }) {
    const scopeCondition = input.clienteId
      ? eq(cfopEquivalencias.clienteId, input.clienteId)
      : isNull(cfopEquivalencias.clienteId);
    const rows = await this.database.db
      .select({ cfopDestino: cfopEquivalencias.cfopDestino })
      .from(cfopEquivalencias)
      .where(
        and(
          scopeCondition,
          eq(cfopEquivalencias.cfopOrigem, input.cfopOrigem),
          eq(cfopEquivalencias.tipoOperacao, input.tipoOperacao),
          eq(cfopEquivalencias.ativo, true),
        ),
      )
      .limit(1);
    return rows[0]?.cfopDestino ?? null;
  }

  private async isCfopAtivo(codigo: string) {
    const rows = await this.database.db
      .select({ codigo: cfops.codigo })
      .from(cfops)
      .where(and(eq(cfops.codigo, codigo), eq(cfops.ativo, true)))
      .limit(1);
    return Boolean(rows[0]);
  }

  private isDirectionCompatible(
    codigo: string,
    tipoOperacao: TipoOperacaoEscriturada,
  ) {
    return tipoOperacao === tipoOperacaoFromCodigo(codigo);
  }

  private validateCfopClassification(input: CfopMutation) {
    const codigo = normalizeCfop(input.codigo);
    if (tipoOperacaoFromCodigo(codigo) !== input.tipoOperacao) {
      throw new BadRequestException(
        'O tipo da operação não corresponde ao primeiro dígito do CFOP.',
      );
    }
    if (abrangenciaFromCodigo(codigo) !== input.abrangencia) {
      throw new BadRequestException(
        'A abrangência não corresponde ao primeiro dígito do CFOP.',
      );
    }
  }

  private async validateEquivalencia(input: EquivalenciaMutation) {
    const origem = normalizeCfop(input.cfopOrigem);
    const destino = normalizeCfop(input.cfopDestino);
    if (origem === destino) {
      throw new BadRequestException(
        'Os CFOPs de origem e destino devem diferir.',
      );
    }
    const rows = await this.database.db
      .select({ codigo: cfops.codigo, tipoOperacao: cfops.tipoOperacao })
      .from(cfops)
      .where(or(eq(cfops.codigo, origem), eq(cfops.codigo, destino)))
      .orderBy(asc(cfops.codigo));
    const origemRow = rows.find((row) => row.codigo === origem);
    const destinoRow = rows.find((row) => row.codigo === destino);
    if (!origemRow || !destinoRow) {
      throw new BadRequestException(
        'Os CFOPs de origem e destino devem existir na tabela canônica.',
      );
    }
    const expected =
      input.tipoOperacao === 'SAIDA_PARA_ENTRADA'
        ? ['SAIDA', 'ENTRADA']
        : ['ENTRADA', 'SAIDA'];
    if (
      origemRow.tipoOperacao !== expected[0] ||
      destinoRow.tipoOperacao !== expected[1]
    ) {
      throw new BadRequestException(
        'A direção dos CFOPs é incompatível com o tipo da equivalência.',
      );
    }
    if (input.clienteId) {
      const clienteRows = await this.database.db
        .select({ id: clientes.id })
        .from(clientes)
        .where(eq(clientes.id, input.clienteId))
        .limit(1);
      if (!clienteRows[0])
        throw new BadRequestException('Empresa não encontrada.');
    }
  }
}

function normalizeTaxId(value: string) {
  return value.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

function normalizeCfop(value: string) {
  const codigo = value.replace(/\D/g, '');
  if (!/^[123567]\d{3}$/.test(codigo)) {
    throw new BadRequestException('CFOP deve conter quatro dígitos válidos.');
  }
  return codigo;
}

function tipoOperacaoFromCodigo(codigo: string): TipoOperacaoEscriturada {
  return ['1', '2', '3'].includes(codigo[0]) ? 'ENTRADA' : 'SAIDA';
}

function toCfopResponse(row: typeof cfops.$inferSelect) {
  return {
    codigo: row.codigo,
    descricao: row.descricao,
    tipo_operacao: row.tipoOperacao as TipoOperacaoEscriturada,
    abrangencia: row.abrangencia as AbrangenciaCfop,
    grupo: row.grupo,
    descricao_detalhada: row.descricaoDetalhada,
    ativo: row.ativo,
    criado_em: row.criadoEm.toISOString(),
    atualizado_em: row.atualizadoEm.toISOString(),
  };
}

function isUniqueViolation(error: unknown) {
  const candidate = error as {
    code?: string;
    cause?: { code?: string };
  } | null;
  return candidate?.code === '23505' || candidate?.cause?.code === '23505';
}
