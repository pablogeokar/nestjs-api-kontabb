import { Injectable, Optional } from '@nestjs/common';
import { and, asc, eq, isNull, or, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import { cfopEquivalencias, cfops, regrasFiscais } from '../../database/schema';
import type { AbrangenciaCfop, TipoOperacaoEscriturada } from './cfop.service';
import { cfopVedaCreditoIcms } from './decisao-credito';
import type { MotivoItemFiscal } from './motivos-item-fiscal';
import {
  convertDirection,
  ehVendaStComRetencaoAnterior,
} from './documento-fiscal-operacao';

import {
  ClassificacaoDestinacaoService,
  type DestinacaoInferida,
  type PerfilClassificacaoCache,
} from './classificacao-destinacao.service';

export type DestinacaoMercadoria =
  'REVENDA' | 'INDUSTRIALIZACAO' | 'USO_CONSUMO' | 'ATIVO_IMOBILIZADO';

export type CategoriaFiscalCfop =
  | 'COMPRA_REVENDA'
  | 'COMPRA_INSUMO'
  | 'USO_CONSUMO'
  | 'ATIVO_IMOBILIZADO'
  | 'DEVOLUCAO'
  | 'TRANSFERENCIA'
  | 'REMESSA_RETORNO'
  | 'PRESTACAO_SERVICO'
  | 'OUTRAS';

export type OrigemResolucaoRegra =
  | 'REGRA_CLIENTE'
  | 'REGRA_GLOBAL'
  | 'DESTINACAO_NCM'
  | 'MANTIDO'
  | 'EQUIVALENCIA'
  | 'ALGORITMO'
  | 'PENDENTE_CLASSIFICACAO';

/**
 * Regras ativas por empresa, carregadas uma vez por execução (lote de
 * importação, reprocessamento ou uma resolução avulsa). Mesmo ciclo de vida
 * do `perfilCache`: quem cria o lote cria o mapa.
 */
export type RegrasFiscaisCache = Map<string, Promise<RegraRow[]>>;

export interface RuleEvaluationInput {
  perfilCache?: PerfilClassificacaoCache;
  regrasCache?: RegrasFiscaisCache;
  clienteId: string;
  itemId?: string;
  codigoProduto?: string | null;
  descricao?: string | null;
  tipoOperacaoEscriturada: TipoOperacaoEscriturada;
  cfopXml: string;
  ncm?: string | null;
  destinacaoMercadoria?: DestinacaoMercadoria | null;
  emitenteCnpjCpf?: string | null;
  emitenteUf?: string | null;
  cstIcmsXml?: string | null;
  csosnXml?: string | null;
  valorIcmsXml?: string | null;
  valorIpiXml?: string | null;
}

export interface RuleEvaluationResult {
  classificacao?: DestinacaoInferida;
  bloqueiaFallback?: boolean;
  cfopEscriturado: string;
  cstIcmsEscriturado?: string | null;
  csosnEscriturado?: string | null;
  cstPisEscriturado?: string | null;
  cstCofinsEscriturado?: string | null;
  apropriaCreditoIcms: boolean;
  apropriaCreditoIpi: boolean;
  exigeCiap: boolean;
  exigeDifalEntrada: boolean;
  pendenteClassificacao: boolean;
  origemResolucao: OrigemResolucaoRegra;
  motivoResolucao: string;
  regraAplicadaId?: string;
  cfopSugerido?: string;
  /** Causa estruturada de a decisão não ser definitiva. */
  motivosRevisao?: MotivoItemFiscal[];
}

type CfopRow = typeof cfops.$inferSelect;
type RegraRow = typeof regrasFiscais.$inferSelect;

/**
 * Motor de regras fiscais. Substitui a conversão linear de CFOP (troca do 1º
 * dígito) por uma resolução contextual em cascata:
 *
 *   1. Regra específica do cliente (regras_fiscais.cliente_id = X)
 *   2. Regra global (regras_fiscais.cliente_id = NULL)
 *   3. Destinação econômica + NCM (mapa canônico por categoria)
 *   4. CFOP já no sentido correto (MANTIDO)
 *   5. Algoritmo de troca de dígito quando o destino existe no catálogo
 *   6. Alerta assistido / PENDENTE_CLASSIFICACAO (não altera cegamente)
 *
 * O direito a crédito de ICMS/IPI é derivado da categoria fiscal do CFOP
 * escriturado (uso/consumo e ST-substituído NÃO geram crédito — LC 87/96
 * art. 33, I e Convênio ICMS 142/18), salvo sobrescrita explícita por regra.
 * A vedação de crédito por CFOP usa a fonte única `cfopVedaCreditoIcms`
 * (decisao-credito.ts) — a MESMA consumida pelo builder SPED e pela
 * apuração/livros (R3.3, R7.1), para que simulador e apuração não divirjam.
 */
@Injectable()
export class FiscalRuleEngineService {
  constructor(
    private readonly database: DatabaseService,
    @Optional() private readonly classificacao?: ClassificacaoDestinacaoService,
  ) {}

  async evaluate(entrada: RuleEvaluationInput): Promise<RuleEvaluationResult> {
    // Sem cache do chamador, as regras ainda são lidas uma vez nesta avaliação.
    const input = { ...entrada, regrasCache: entrada.regrasCache ?? new Map() };
    const cfopXml = normalizeCfop(input.cfopXml);

    // Destinação manual é uma decisão, não um critério que regras podem substituir.
    if (
      input.destinacaoMercadoria &&
      input.tipoOperacaoEscriturada === 'ENTRADA'
    ) {
      const classificacao: DestinacaoInferida = {
        destinacao: input.destinacaoMercadoria,
        confianca: 1,
        origem: 'MANUAL',
        requerConfirmacao: false,
        justificativa: 'Destinação confirmada pelo responsável fiscal.',
      };
      const result = await this.resolvePorDestinacao(
        cfopXml,
        input.tipoOperacaoEscriturada,
        input.destinacaoMercadoria,
        temSt(input),
      );
      if (result) {
        const compativel = await this.findMatchingRule(input, cfopXml);
        if (compativel && compativel.cfopDestino === result.cfopEscriturado) {
          const destino = await this.getCfop(compativel.cfopDestino);
          if (destino?.ativo)
            return {
              ...this.buildFromRule(compativel, destino),
              classificacao,
            };
        }
      }
      return {
        ...(result ??
          pendente(
            cfopXml,
            'Destinação manual incompatível com a operação ou catálogo.',
            'DECISAO_MANUAL_INCOMPATIVEL',
          )),
        classificacao,
      };
    }

    // Hierarquia aprovada em 05/12/2026: o cadastro da própria empresa vence
    // o geral. Regra da empresa, depois equivalência da empresa, depois regra
    // global. Ver docs/fiscal-motor-de-regras-cfop.md.
    const candidatas = await this.carregarRegras(input);
    let escolha = this.escolherRegra(candidatas, input, cfopXml, 'CLIENTE');
    if (!escolha.regra) {
      const equivalenciaEmpresa = await this.resolverEquivalenciaDaEmpresa(
        input,
        cfopXml,
      );
      if (equivalenciaEmpresa) return equivalenciaEmpresa;
      escolha = this.escolherRegra(candidatas, input, cfopXml, 'GLOBAL');
    }
    const { regra, conflito, desempate } = escolha;
    if (regra) {
      const destino = await this.getCfop(regra.cfopDestino);
      if (
        !destino?.ativo ||
        tipoOperacaoFromCodigo(destino.codigo) !==
          input.tipoOperacaoEscriturada ||
        abrangenciaFromCodigo(destino.codigo) !== abrangenciaFromCodigo(cfopXml)
      ) {
        return pendente(
          cfopXml,
          'Regra fiscal aponta para CFOP inexistente, inativo ou incompatível.',
          'REGRA_INATIVA',
        );
      }
      const resultado = this.buildFromRule(regra, destino);
      if (conflito)
        return {
          ...resultado,
          pendenteClassificacao: true,
          motivoResolucao: `${resultado.motivoResolucao} Há outra regra de mesma prioridade e mesma especificidade com resultado diferente; revise as regras.`,
          motivosRevisao: ['REGRA_CONFLITANTE'],
        };
      return desempate
        ? {
            ...resultado,
            motivoResolucao: `${resultado.motivoResolucao} Escolhida por ser a mais específica entre regras de mesma prioridade com resultados diferentes.`,
          }
        : resultado;
    }

    // Não converter devoluções, transferências, remessas, combustíveis ou serviços
    // em compras genéricas. Regras com destinação são critérios, não treinamento.
    if (
      this.classificacao &&
      input.tipoOperacaoEscriturada === 'ENTRADA' &&
      compraClassificavel(cfopXml)
    ) {
      // A equivalência da empresa já foi consultada antes da regra global.
      // Equivalências globais legadas não anulam a evidência de destinação.
      const classificacao = await this.classificacao.classificar(input);
      if (classificacao.destinacao && !classificacao.requerConfirmacao) {
        const contextual = await this.findMatchingRule(
          { ...input, destinacaoMercadoria: classificacao.destinacao },
          cfopXml,
        );
        if (contextual) {
          const destino = await this.getCfop(contextual.cfopDestino);
          if (
            !destino?.ativo ||
            tipoOperacaoFromCodigo(destino.codigo) !==
              input.tipoOperacaoEscriturada ||
            abrangenciaFromCodigo(destino.codigo) !==
              abrangenciaFromCodigo(cfopXml)
          ) {
            return {
              ...pendente(
                cfopXml,
                'Regra contextual aponta para CFOP inválido.',
                'REGRA_INATIVA',
              ),
              classificacao,
            };
          }
          return { ...this.buildFromRule(contextual, destino), classificacao };
        }
        const result = await this.resolvePorDestinacao(
          cfopXml,
          input.tipoOperacaoEscriturada,
          classificacao.destinacao,
          temSt(input),
        );
        return {
          ...(result ??
            pendente(
              cfopXml,
              'CFOP da destinação não disponível no catálogo.',
              'CFOP_DESTINO_NAO_CADASTRADO',
            )),
          classificacao,
        };
      }
      const equivalenciaSt = await this.resolverRevendaStPorEquivalencia(
        input,
        cfopXml,
        classificacao,
      );
      if (equivalenciaSt) return equivalenciaSt;
      return {
        ...pendente(cfopXml, classificacao.justificativa, 'DESTINACAO_AMBIGUA'),
        classificacao,
      };
    }

    // 4. CFOP já está no sentido correto e ativo.
    if (
      tipoOperacaoFromCodigo(cfopXml) === input.tipoOperacaoEscriturada &&
      (await this.isCfopAtivo(cfopXml))
    ) {
      const row = await this.getCfop(cfopXml);
      return this.buildFromCatalog(
        cfopXml,
        row,
        'MANTIDO',
        'CFOP já compatível com o sentido da operação.',
      );
    }

    // A natureza da saída do cliente depende da operação original. Um CFOP
    // de entrada de terceiros não permite espelhar os três últimos dígitos.
    const convertido =
      input.tipoOperacaoEscriturada === 'SAIDA'
        ? cfopXml
        : convertDirection(cfopXml, input.tipoOperacaoEscriturada);
    if (convertido !== cfopXml && (await this.isCfopAtivo(convertido))) {
      const row = await this.getCfop(convertido);
      return this.buildFromCatalog(
        convertido,
        row,
        'ALGORITMO',
        `CFOP convertido de ${cfopXml} por equivalência de direção.`,
      );
    }

    // 6. Sem correspondência segura: marca para revisão, sem alterar cegamente.
    return {
      cfopEscriturado: fallbackCfop(cfopXml[0], input.tipoOperacaoEscriturada),
      apropriaCreditoIcms: false,
      apropriaCreditoIpi: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
      pendenteClassificacao: true,
      origemResolucao: 'PENDENTE_CLASSIFICACAO',
      motivoResolucao:
        'Nenhuma regra ou equivalência encontrada. Item requer classificação manual.',
      motivosRevisao: ['CLASSIFICACAO_PENDENTE'],
      cfopSugerido: convertido !== cfopXml ? convertido : undefined,
    };
  }

  /**
   * Deriva os efeitos tributários de um CFOP escolhido manualmente, sem
   * reaplicar regras que poderiam substituir a decisão explícita do contador.
   */
  async evaluateManualCfop(
    codigo: string,
  ): Promise<RuleEvaluationResult | null> {
    const normalized = normalizeCfop(codigo);
    const row = await this.getCfop(normalized);
    if (!row?.ativo) return null;
    return this.buildFromCatalog(
      normalized,
      row,
      'MANTIDO',
      'CFOP definido manualmente pelo responsável fiscal.',
    );
  }

  /**
   * Indica se uma regra da própria empresa casa com o item. Usado pela
   * hierarquia: só a regra da empresa precede a compra referenciada numa
   * devolução.
   */
  async regraDaEmpresaDecide(input: RuleEvaluationInput): Promise<boolean> {
    const candidatas = await this.carregarRegras(input);
    return Boolean(
      this.escolherRegra(
        candidatas,
        input,
        normalizeCfop(input.cfopXml),
        'CLIENTE',
      ).regra,
    );
  }

  private async findMatchingRule(
    input: RuleEvaluationInput,
    cfopXml: string,
  ): Promise<RegraRow | null> {
    const candidatas = await this.carregarRegras(input);
    return (
      this.escolherRegra(candidatas, input, cfopXml, 'CLIENTE').regra ??
      this.escolherRegra(candidatas, input, cfopXml, 'GLOBAL').regra
    );
  }

  /**
   * Regras ativas da empresa e globais, em ordem de prioridade e id. Com
   * `regrasCache`, a leitura acontece uma vez por empresa na execução.
   */
  private carregarRegras(input: RuleEvaluationInput): Promise<RegraRow[]> {
    const emCache = input.regrasCache?.get(input.clienteId);
    if (emCache) return emCache;
    const escopo: SQL = or(
      eq(regrasFiscais.clienteId, input.clienteId),
      isNull(regrasFiscais.clienteId),
    )!;
    const leitura = Promise.resolve(
      this.database.db
        .select()
        .from(regrasFiscais)
        .where(and(escopo, eq(regrasFiscais.ativo, true)))
        .orderBy(asc(regrasFiscais.prioridade), asc(regrasFiscais.id)),
    );
    input.regrasCache?.set(input.clienteId, leitura);
    return leitura;
  }

  /**
   * Escolhe a regra de um escopo. Vale a menor prioridade numérica. Entre
   * regras da mesma prioridade que casam com o item e chegam a resultados
   * diferentes (REGRA_CONFLITANTE), vence a mais específica, isto é, a que
   * tem mais critérios entre CFOP, NCM, fornecedor, UF e destinação. Empate
   * também na especificidade continua como conflito, para revisão.
   */
  private escolherRegra(
    candidatas: RegraRow[],
    input: RuleEvaluationInput,
    cfopXml: string,
    escopo: 'CLIENTE' | 'GLOBAL',
  ): { regra: RegraRow | null; conflito: boolean; desempate: boolean } {
    const doEscopo = candidatas
      .filter((r) =>
        escopo === 'CLIENTE'
          ? r.clienteId === input.clienteId
          : r.clienteId === null,
      )
      .filter((r) => this.ruleMatches(r, input, cfopXml))
      .sort((a, b) => a.prioridade - b.prioridade || (a.id < b.id ? -1 : 1));
    const primeira = doEscopo[0];
    if (!primeira) return { regra: null, conflito: false, desempate: false };
    const empatadas = doEscopo.filter(
      (r) => r.prioridade === primeira.prioridade,
    );
    if (!empatadas.some((r) => !mesmoResultado(r, primeira)))
      return { regra: primeira, conflito: false, desempate: false };
    const maior = Math.max(...empatadas.map(especificidadeDaRegra));
    const topo = empatadas.filter((r) => especificidadeDaRegra(r) === maior);
    const escolhida = topo[0];
    return {
      regra: escolhida,
      conflito: topo.some((r) => !mesmoResultado(r, escolhida)),
      desempate: true,
    };
  }

  /**
   * Equivalência cadastrada pela própria empresa para o CFOP do XML, no
   * sentido escriturado. Destino inativo ou incompatível vira REGRA_INATIVA.
   */
  private async resolverEquivalenciaDaEmpresa(
    input: RuleEvaluationInput,
    cfopXml: string,
  ): Promise<RuleEvaluationResult | null> {
    const equivalencias = await this.database.db
      .select()
      .from(cfopEquivalencias)
      .where(
        and(
          eq(cfopEquivalencias.ativo, true),
          eq(cfopEquivalencias.cfopOrigem, cfopXml),
          eq(
            cfopEquivalencias.tipoOperacao,
            input.tipoOperacaoEscriturada === 'ENTRADA'
              ? 'SAIDA_PARA_ENTRADA'
              : 'ENTRADA_PARA_SAIDA',
          ),
          eq(cfopEquivalencias.clienteId, input.clienteId),
        ),
      )
      .orderBy(asc(cfopEquivalencias.id));
    const equivalencia = equivalencias[0];
    if (!equivalencia) return null;
    const destino = await this.getCfop(equivalencia.cfopDestino);
    if (
      !destino?.ativo ||
      tipoOperacaoFromCodigo(destino.codigo) !==
        input.tipoOperacaoEscriturada ||
      abrangenciaFromCodigo(destino.codigo) !== abrangenciaFromCodigo(cfopXml)
    )
      return pendente(
        cfopXml,
        'Equivalência da empresa aponta para CFOP inativo ou incompatível.',
        'REGRA_INATIVA',
      );
    return this.buildFromCatalog(
      destino.codigo,
      destino,
      'EQUIVALENCIA',
      'Equivalência cadastrada pela empresa, aplicada antes das regras globais.',
    );
  }

  private ruleMatches(
    regra: RegraRow,
    input: RuleEvaluationInput,
    cfopXml: string,
  ): boolean {
    if (
      regra.tipoOperacaoOrigem &&
      regra.tipoOperacaoOrigem !== input.tipoOperacaoEscriturada
    ) {
      return false;
    }
    if (regra.cfopOrigem && normalizeCfop(regra.cfopOrigem) !== cfopXml) {
      return false;
    }
    if (regra.ncm && normalizeNcm(regra.ncm) !== normalizeNcm(input.ncm)) {
      return false;
    }
    if (
      regra.cstIcmsOrigem &&
      regra.cstIcmsOrigem !== normalizeCst(input.cstIcmsXml)
    ) {
      return false;
    }
    if (
      regra.csosnOrigem &&
      regra.csosnOrigem !== normalizeCst(input.csosnXml)
    ) {
      return false;
    }
    if (
      regra.fornecedorCnpjCpf &&
      normalizeTaxId(regra.fornecedorCnpjCpf) !==
        normalizeTaxId(input.emitenteCnpjCpf)
    ) {
      return false;
    }
    if (
      regra.ufOrigem &&
      regra.ufOrigem.toUpperCase() !== (input.emitenteUf ?? '').toUpperCase()
    ) {
      return false;
    }
    if (
      regra.destinacaoMercadoria &&
      regra.destinacaoMercadoria !== input.destinacaoMercadoria
    ) {
      return false;
    }
    return true;
  }

  private buildFromRule(
    regra: RegraRow,
    destino: CfopRow | null,
  ): RuleEvaluationResult {
    // A regra pode sobrescrever explicitamente o crédito; se não, usa a
    // categoria do CFOP de destino como fonte de verdade.
    const creditoIcms = regra.apropriaCreditoIcms;
    return {
      cfopEscriturado: regra.cfopDestino,
      cstIcmsEscriturado: regra.cstIcmsDestino,
      csosnEscriturado: regra.csosnDestino,
      cstPisEscriturado: regra.cstPisDestino,
      cstCofinsEscriturado: regra.cstCofinsDestino,
      apropriaCreditoIcms:
        creditoIcms &&
        Boolean(destino?.geraCreditoIcmsPadrao) &&
        !cfopVedaCreditoIcms(regra.cfopDestino),
      apropriaCreditoIpi: regra.apropriaCreditoIpi,
      exigeCiap: regra.exigeCiap,
      exigeDifalEntrada: regra.exigeDifalEntrada,
      pendenteClassificacao: false,
      origemResolucao: regra.clienteId ? 'REGRA_CLIENTE' : 'REGRA_GLOBAL',
      motivoResolucao: `Regra "${regra.nomeRegra}" aplicada.`,
      regraAplicadaId: regra.id,
    };
  }

  private async resolvePorDestinacao(
    cfopXml: string,
    tipoOperacao: TipoOperacaoEscriturada,
    destinacao: DestinacaoMercadoria,
    st = false,
  ): Promise<RuleEvaluationResult | null> {
    // Só aplicamos a destinação em ENTRADAS (compras). Em saídas, a destinação
    // do adquirente não é do emitente e não deve reescrever o CFOP.
    if (tipoOperacao !== 'ENTRADA' || !compraClassificavel(cfopXml))
      return null;

    const abrangencia = abrangenciaFromCodigo(cfopXml);
    const alvo = destinacaoParaCfop(destinacao, abrangencia, st);
    if (!alvo) return null;
    if (!(await this.isCfopAtivo(alvo))) return null;

    const row = await this.getCfop(alvo);
    return this.buildFromCatalog(
      alvo,
      row,
      'DESTINACAO_NCM',
      `Destinação ${destinacao} → CFOP ${alvo}.`,
    );
  }

  private async resolverRevendaStPorEquivalencia(
    input: RuleEvaluationInput,
    cfopXml: string,
    classificacao: DestinacaoInferida,
  ): Promise<RuleEvaluationResult | null> {
    // A equivalência cadastrada precisa concordar com o perfil de revenda
    // sem conflito e com a situação tributária do item no XML.
    if (
      !ehVendaStComRetencaoAnterior(cfopXml) ||
      classificacao.origem !== 'NCM_PERFIL' ||
      classificacao.destinacao !== 'REVENDA' ||
      classificacao.confianca < 0.65 ||
      (normalizeCst(input.cstIcmsXml).slice(-2) !== '60' &&
        normalizeCst(input.csosnXml) !== '500')
    )
      return null;

    const alvo = destinacaoParaCfop(
      'REVENDA',
      abrangenciaFromCodigo(cfopXml),
      true,
    );
    if (!alvo) return null;
    const [equivalencia] = await this.database.db
      .select({ id: cfopEquivalencias.id })
      .from(cfopEquivalencias)
      .where(
        and(
          isNull(cfopEquivalencias.clienteId),
          eq(cfopEquivalencias.ativo, true),
          eq(cfopEquivalencias.tipoOperacao, 'SAIDA_PARA_ENTRADA'),
          eq(cfopEquivalencias.cfopOrigem, cfopXml),
          eq(cfopEquivalencias.cfopDestino, alvo),
        ),
      )
      .limit(1);
    if (!equivalencia) return null;
    const destino = await this.getCfop(alvo);
    if (!destino?.ativo) return null;
    return {
      ...this.buildFromCatalog(
        alvo,
        destino,
        'EQUIVALENCIA',
        `Equivalência global ${cfopXml} → ${alvo} aplicada para revenda com ICMS-ST retido.`,
      ),
      classificacao,
    };
  }

  private buildFromCatalog(
    codigo: string,
    row: CfopRow | null,
    origem: OrigemResolucaoRegra,
    motivo: string,
  ): RuleEvaluationResult {
    const categoria = (row?.categoriaFiscal ?? 'OUTRAS') as CategoriaFiscalCfop;
    const creditoIcms =
      Boolean(row?.geraCreditoIcmsPadrao) && !cfopVedaCreditoIcms(codigo);
    return {
      cfopEscriturado: codigo,
      apropriaCreditoIcms: creditoIcms,
      // IPI: crédito nas entradas de insumo/revenda (RIPI). Uso/consumo e ativo
      // não geram crédito de IPI para não-industrial; deixamos conservador.
      apropriaCreditoIpi: false,
      exigeCiap:
        tipoOperacaoFromCodigo(codigo) === 'ENTRADA' &&
        categoria === 'ATIVO_IMOBILIZADO',
      exigeDifalEntrada:
        abrangenciaFromCodigo(codigo) === 'INTERESTADUAL' &&
        (categoria === 'USO_CONSUMO' || categoria === 'ATIVO_IMOBILIZADO'),
      pendenteClassificacao: false,
      origemResolucao: origem,
      motivoResolucao: motivo,
    };
  }

  private async getCfop(codigo: string): Promise<CfopRow | null> {
    const rows = await this.database.db
      .select()
      .from(cfops)
      .where(eq(cfops.codigo, normalizeCfop(codigo)))
      .limit(1);
    return rows[0] ?? null;
  }

  private async isCfopAtivo(codigo: string): Promise<boolean> {
    const rows = await this.database.db
      .select({ codigo: cfops.codigo })
      .from(cfops)
      .where(and(eq(cfops.codigo, codigo), eq(cfops.ativo, true)))
      .limit(1);
    return Boolean(rows[0]);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mapa canônico: destinação econômica → CFOP de entrada por abrangência.
// ─────────────────────────────────────────────────────────────────────────────

function destinacaoParaCfop(
  destinacao: DestinacaoMercadoria,
  abrangencia: AbrangenciaCfop,
  st = false,
): string | null {
  const prefixo =
    abrangencia === 'ESTADUAL'
      ? '1'
      : abrangencia === 'INTERESTADUAL'
        ? '2'
        : '3';
  const finais: Record<DestinacaoMercadoria, string> = {
    REVENDA: '102',
    INDUSTRIALIZACAO: '101',
    USO_CONSUMO: '556',
    ATIVO_IMOBILIZADO: '551',
  };
  if (st) {
    if (abrangencia === 'EXTERIOR') return null;
    Object.assign(finais, {
      REVENDA: '403',
      INDUSTRIALIZACAO: '401',
      USO_CONSUMO: '407',
      ATIVO_IMOBILIZADO: '406',
    });
  }
  return `${prefixo}${finais[destinacao]}`;
}

function normalizeCfop(value: string): string {
  const codigo = (value ?? '').replace(/\D/g, '');
  return codigo;
}

function normalizeNcm(value?: string | null): string {
  return (value ?? '').replace(/\D/g, '');
}

function normalizeCst(value?: string | null): string {
  return (value ?? '').replace(/\D/g, '');
}

function normalizeTaxId(value?: string | null): string {
  return (value ?? '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

function tipoOperacaoFromCodigo(codigo: string): TipoOperacaoEscriturada {
  return ['1', '2', '3'].includes(codigo[0]) ? 'ENTRADA' : 'SAIDA';
}

function abrangenciaFromCodigo(codigo: string): AbrangenciaCfop {
  if (['1', '5'].includes(codigo[0])) return 'ESTADUAL';
  if (['2', '6'].includes(codigo[0])) return 'INTERESTADUAL';
  return 'EXTERIOR';
}

function fallbackCfop(
  sourcePrefix: string,
  tipoOperacao: TipoOperacaoEscriturada,
): string {
  if (tipoOperacao === 'ENTRADA') {
    if (sourcePrefix === '6') return '2949';
    if (sourcePrefix === '7') return '3949';
    return '1949';
  }
  if (sourcePrefix === '2') return '6949';
  if (sourcePrefix === '3') return '7949';
  return '5949';
}

export function compraClassificavel(cfop: string): boolean {
  return (
    ehVendaStComRetencaoAnterior(cfop) ||
    /^[123567](101|102|401|403|405|406|407|551|556)$/.test(cfop)
  );
}
function temSt(input: RuleEvaluationInput): boolean {
  return (
    ['10', '30', '60', '70'].includes((input.cstIcmsXml ?? '').slice(-2)) ||
    ['201', '202', '203', '500'].includes(input.csosnXml ?? '') ||
    ehVendaStComRetencaoAnterior(input.cfopXml) ||
    /^[1256](401|403|405|406|407)$/.test(input.cfopXml)
  );
}
function pendente(
  cfop: string,
  motivo: string,
  codigo: MotivoItemFiscal = 'CLASSIFICACAO_PENDENTE',
): RuleEvaluationResult {
  return {
    cfopEscriturado: cfop,
    pendenteClassificacao: true,
    bloqueiaFallback: true,
    origemResolucao: 'PENDENTE_CLASSIFICACAO',
    motivoResolucao: motivo,
    motivosRevisao: [codigo],
    apropriaCreditoIcms: false,
    apropriaCreditoIpi: false,
    exigeCiap: false,
    exigeDifalEntrada: false,
  };
}

/**
 * Critérios que tornam uma regra mais específica no desempate de regras
 * conflitantes (decisão de 05/12/2026): CFOP, NCM, fornecedor, UF e destinação.
 */
export function especificidadeDaRegra(
  regra: Pick<
    RegraRow,
    | 'cfopOrigem'
    | 'ncm'
    | 'fornecedorCnpjCpf'
    | 'ufOrigem'
    | 'destinacaoMercadoria'
  >,
): number {
  return [
    regra.cfopOrigem,
    regra.ncm,
    regra.fornecedorCnpjCpf,
    regra.ufOrigem,
    regra.destinacaoMercadoria,
  ].filter((valor) => valor !== null && valor !== undefined && valor !== '')
    .length;
}

function mesmoResultado(a: RegraRow, b: RegraRow): boolean {
  return (
    a.cfopDestino === b.cfopDestino &&
    a.cstIcmsDestino === b.cstIcmsDestino &&
    a.csosnDestino === b.csosnDestino &&
    a.apropriaCreditoIcms === b.apropriaCreditoIcms
  );
}
