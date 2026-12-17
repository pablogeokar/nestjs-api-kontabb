import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, desc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  clientes,
  documentosFiscais,
  documentosFiscaisCteEscrituracao,
  documentosFiscaisItens,
  eventosAuditoria,
  fiscalSimplesAnexos,
  fiscalSimplesApuracaoItens,
  fiscalSimplesApuracoes,
  fiscalSimplesFaixas,
  fiscalSimplesHistoricosMensais,
  fiscalSimplesSublimites,
  fiscalSimplesBeneficios,
  fiscalSimplesTabelas,
  folhasPagamento,
} from '../../database/schema';
import {
  monthsBetweenCompetencias,
  parseCompetenciaMensal,
} from '../fiscal-date.util';
import { fromScaledInteger, toScaledInteger } from '../sped/sped-decimal';
import {
  SimplesCalculadorService,
  type SimplesAnexo,
  type SimplesFaixaCalculo,
  type SimplesItemCalculoResult,
  type SimplesSegregacao,
} from './simples-calculador.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalGuiasService } from './fiscal-guias.service';
import {
  CFOPS_DEVOLUCAO_VENDA,
  chaveMercadoriaSimples,
  classificarOperacaoSimples,
  distribuirDevolucoesSimples,
  regimeCompetenciaParaApuracao,
  segregacaoMercadoriaSimples,
  valorReceitaSimples,
  consolidarReceitaMensal,
  decidirReceitaDoMes,
  type OrigemReceitaMes,
} from './simples-receita';
import { resolverSublimite } from './simples-sublimite';
import {
  assinaturaBeneficios,
  resolverBeneficioSimples,
} from './simples-beneficios';
import type { BeneficioIcmsAplicado } from './simples-beneficios';
import type {
  SalvarHistoricoSimplesDto,
  SalvarSimplesTabelaDto,
  SalvarSublimiteSimplesDto,
} from '../dto/simples-nacional.dto';

import { classificarServicoSimples } from './simples-servicos';
import {
  registrarPreferencia,
  type PreferenciaServico,
  type RegraAprendida,
} from './simples-preferencias-servico';
import {
  registrarPreferenciaMercadoria,
  type PreferenciaMercadoria,
  type IsencaoAprendida,
} from './simples-preferencias-mercadoria';
import { ConferenciaSimples } from './simples-conferencia';
import type {
  ApurarSimplesDto,
  RevisaoSimplesDto,
} from '../dto/simples-nacional.dto';

const SIMPLES_MOTOR_VERSAO = 'simples-nacional@16';
// CFOP que classifica a receita do item: o CFOP ajustado manualmente na tela
// prevalece; sem ajuste manual vale o CFOP original do XML.
const cfopApuracaoItem = sql`(case when ${documentosFiscaisItens.cfopManual} then ${documentosFiscaisItens.cfop} else coalesce(${documentosFiscaisItens.cfopXml}, ${documentosFiscaisItens.cfop}) end)`;
const UFS_SIMPLES = new Set(
  'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(
    ' ',
  ),
);

interface ReceitaAgrupada {
  cfopMercadoria?: string | null;
  indicio?: ReturnType<typeof segregacaoMercadoriaSimples>['indicio'];
  anexo: SimplesAnexo;
  segregacao: SimplesSegregacao;
  deducoes: Array<'ICMS' | 'ISS' | 'PIS' | 'COFINS'>;
  receita: bigint;
  issOutroMunicipio: boolean;
  transporteCte: boolean;
}

type AbatimentosPorMes = Map<string, { abatimentos: Map<string, bigint> }>;
type DocumentoDevolucaoPendente = { numero: string; competencia: string };
type ClassificacaoDevolucao = {
  numero: string;
  codigoProduto: string;
  valor: string;
  grupo: string;
  origem: 'NFE_REFERENCIADA' | 'PRODUTO_PROPRIO_MES' | 'CFOP_NFE_PROPRIA';
};

/** Base de cálculo mensal da receita bruta (decimais em texto). */
export interface ReceitaBrutaCompetencia {
  competencia: string;
  origem: OrigemReceitaMes;
  statusApuracao: string | null;
  /** A composição por tipo soma a receita bruta do mês. */
  detalhado: boolean;
  /** Vendas de mercadorias já líquidas das devoluções. */
  mercadorias: string;
  servicos: string;
  transportes: string;
  receitaBruta: string;
}
@Injectable()
export class SimplesNacionalService {
  constructor(
    private readonly database: DatabaseService,
    private readonly calculador: SimplesCalculadorService,
    private readonly closingService: FiscalClosingService,
    private readonly guiasService: FiscalGuiasService,
  ) {}

  async listarTabelas() {
    const tabelas = await this.database.db
      .select()
      .from(fiscalSimplesTabelas)
      .orderBy(desc(fiscalSimplesTabelas.vigenciaInicio));
    return Promise.all(
      tabelas.map(async (tabela) => ({
        id: tabela.id,
        versao: tabela.versao,
        descricao: tabela.descricao,
        vigencia_inicio: tabela.vigenciaInicio,
        vigencia_fim: tabela.vigenciaFim,
        ativo: tabela.ativo,
        anexos: await this.carregarAnexos(tabela.id),
      })),
    );
  }

  async criarTabela(input: SalvarSimplesTabelaDto) {
    return this.salvarTabela(null, input);
  }

  async editarTabela(tabelaId: string, input: SalvarSimplesTabelaDto) {
    return this.salvarTabela(tabelaId, input);
  }

  async listarSublimites() {
    return this.database.db
      .select()
      .from(fiscalSimplesSublimites)
      .orderBy(
        desc(fiscalSimplesSublimites.anoVigencia),
        asc(fiscalSimplesSublimites.uf),
      );
  }

  async salvarSublimite(input: SalvarSublimiteSimplesDto, actorUserId: string) {
    if (toScaledInteger(input.valorSublimite) <= 0n) {
      throw new BadRequestException('O sublimite deve ser maior que zero.');
    }
    if (!UFS_SIMPLES.has(input.uf)) {
      throw new BadRequestException('UF inválida.');
    }
    return this.database.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sublimite:${input.uf}:${input.anoVigencia}`}, 0))`,
      );
      const [anterior] = await tx
        .select()
        .from(fiscalSimplesSublimites)
        .where(
          and(
            eq(fiscalSimplesSublimites.uf, input.uf),
            eq(fiscalSimplesSublimites.anoVigencia, input.anoVigencia),
          ),
        )
        .limit(1);
      const [row] = await tx
        .insert(fiscalSimplesSublimites)
        .values(input)
        .onConflictDoUpdate({
          target: [
            fiscalSimplesSublimites.uf,
            fiscalSimplesSublimites.anoVigencia,
          ],
          set: {
            valorSublimite: input.valorSublimite,
            ativo: input.ativo,
          },
        })
        .returning();
      await tx.insert(eventosAuditoria).values({
        atorUserId: actorUserId,
        acao: 'SIMPLES_SUBLIMITE_SALVO',
        entidadeTipo: 'FISCAL_SIMPLES_SUBLIMITE',
        entidadeId: row.id,
        dados: {
          uf: input.uf,
          anoVigencia: input.anoVigencia,
          valorAnterior: anterior?.valorSublimite ?? null,
          valorAtual: input.valorSublimite,
          ativoAnterior: anterior?.ativo ?? null,
          ativoAtual: input.ativo,
        },
      });
      return row;
    });
  }

  async listarHistorico(input: {
    clienteId: string;
    competenciaFinal: string;
  }) {
    await this.buscarClienteSimples(input.clienteId);
    const meses = mesesAnteriores(
      input.competenciaFinal,
      input.competenciaFinal >= '2027-01' ? 13 : 12,
    );
    const inicio = `${meses[0]}-01`;
    const fim = `${meses[meses.length - 1]}-01`;
    const devolucoes = await this.carregarDevolucoesAte(
      input.clienteId,
      this.competenciaRange(meses[meses.length - 1])
        .fim.toISOString()
        .slice(0, 10),
    );
    const [receitas, folhas, manuais] = await Promise.all([
      this.carregarReceitasAutomaticasPeriodo(
        input.clienteId,
        inicio,
        fim,
        true,
        devolucoes.porMes,
      ),
      this.carregarFolhasAutomaticasPeriodo(input.clienteId, inicio, fim),
      this.database.db
        .select()
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, input.clienteId),
            sql`${fiscalSimplesHistoricosMensais.competencia} >= ${inicio}`,
            sql`${fiscalSimplesHistoricosMensais.competencia} <= ${fim}`,
          ),
        ),
    ]);
    const receitaPorMes = new Map(
      receitas.map((item) => [item.mes, item.valor]),
    );
    const folhaPorMes = new Map(folhas.map((item) => [item.mes, item.valor]));
    const manualPorMes = new Map(
      manuais.map((item) => [item.competencia.slice(0, 7), item]),
    );
    return meses.map((competencia) => {
      const manual = manualPorMes.get(competencia);
      const receitaAutomatica = receitaPorMes.get(competencia) ?? '0.00';
      const folhaAutomatica = folhaPorMes.get(competencia) ?? '0.00';
      return {
        id: manual?.id ?? null,
        competencia,
        receita_automatica: receitaAutomatica,
        receita_manual: manual?.receitaBruta ?? null,
        receita_efetiva: manual?.receitaBruta ?? receitaAutomatica,
        origem_receita:
          manual?.receitaBruta != null
            ? 'INFORMADO_MANUALMENTE'
            : 'DOCUMENTOS_FISCAIS',
        folha_automatica: folhaAutomatica,
        folha_manual: manual?.folhaSalariosEncargos ?? null,
        folha_efetiva: manual?.folhaSalariosEncargos ?? folhaAutomatica,
        origem_folha:
          manual?.folhaSalariosEncargos != null
            ? 'INFORMADO_MANUALMENTE'
            : 'FOLHAS_PAGAMENTO',
        observacao: manual?.observacao ?? null,
        atualizado_em: manual?.atualizadoEm?.toISOString() ?? null,
      };
    });
  }

  async salvarHistorico(input: SalvarHistoricoSimplesDto, actorUserId: string) {
    await this.buscarClienteSimples(input.clienteId);
    const competencias = new Set<string>();
    for (const item of input.itens) {
      this.competencia(item.competencia);
      if (competencias.has(item.competencia)) {
        throw new BadRequestException(
          `Competência duplicada no histórico: ${item.competencia}.`,
        );
      }
      competencias.add(item.competencia);
    }
    await this.database.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`simples-historico:${input.clienteId}`}, 0))`,
      );
      for (const item of input.itens) {
        if (item.receitaBruta == null && item.folhaSalariosEncargos == null) {
          await tx
            .delete(fiscalSimplesHistoricosMensais)
            .where(
              and(
                eq(fiscalSimplesHistoricosMensais.clienteId, input.clienteId),
                eq(
                  fiscalSimplesHistoricosMensais.competencia,
                  `${item.competencia}-01`,
                ),
              ),
            );
          continue;
        }
        await tx
          .insert(fiscalSimplesHistoricosMensais)
          .values({
            clienteId: input.clienteId,
            competencia: `${item.competencia}-01`,
            receitaBruta: item.receitaBruta ?? null,
            folhaSalariosEncargos: item.folhaSalariosEncargos ?? null,
            observacao: item.observacao?.trim() || null,
            informadoPor: actorUserId,
          })
          .onConflictDoUpdate({
            target: [
              fiscalSimplesHistoricosMensais.clienteId,
              fiscalSimplesHistoricosMensais.competencia,
            ],
            set: {
              receitaBruta: item.receitaBruta ?? null,
              folhaSalariosEncargos: item.folhaSalariosEncargos ?? null,
              observacao: item.observacao?.trim() || null,
              informadoPor: actorUserId,
              atualizadoEm: new Date(),
            },
          });
      }
    });
    const ultimaCompetencia = [...competencias].sort().at(-1)!;
    return this.listarHistorico({
      clienteId: input.clienteId,
      competenciaFinal: proximaCompetencia(ultimaCompetencia),
    });
  }

  /**
   * Base de cálculo da receita bruta de cada competência. Ordem de origem, por
   * mês (ver `decidirReceitaDoMes`):
   * 1. base informada manualmente (mês sem notas ou correção da contabilidade);
   * 2. apuração salva (a versão mais recente, a mesma exibida na apuração);
   * 3. documentos fiscais, com bonificações e demais saídas sem receita fora
   *    e as devoluções de vendas abatidas.
   */
  async receitaBrutaPorCompetencia(
    clienteId: string,
    inicio: string,
    fim: string,
  ): Promise<ReceitaBrutaCompetencia[]> {
    if (
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(inicio) ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(fim) ||
      fim < inicio
    )
      throw new BadRequestException('Informe o período em AAAA-MM.');
    const [cliente] = await this.database.db
      .select({ regimeCompetencia: clientes.regimeCompetencia })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const meses: string[] = [];
    for (
      let ano = Number(inicio.slice(0, 4)), mes = Number(inicio.slice(5));
      `${ano}-${String(mes).padStart(2, '0')}` <= fim;
      mes === 12 ? ((ano += 1), (mes = 1)) : (mes += 1)
    )
      meses.push(`${ano}-${String(mes).padStart(2, '0')}`);
    const ultimoDia = new Date(`${fim}-01T00:00:00.000Z`);
    ultimoDia.setUTCMonth(ultimoDia.getUTCMonth() + 1);
    ultimoDia.setUTCDate(0);
    const fimIso = ultimoDia.toISOString().slice(0, 10);
    const regimePorMes = new Map(
      meses.map((mes) => [
        mes,
        regimeCompetenciaParaApuracao(mes, cliente.regimeCompetencia),
      ]),
    );
    const temCaixa = [...regimePorMes.values()].some(
      (competencia) => !competencia,
    );
    const devolucoes = await this.carregarDevolucoesAte(clienteId, fimIso);
    const [porCompetencia, porCaixa, apuracoes, manuais] = await Promise.all([
      this.carregarReceitaConsolidadaPeriodo(
        clienteId,
        `${inicio}-01`,
        fim,
        true,
        devolucoes.porMes,
      ),
      // No regime de caixa a base não abate devoluções, como no cálculo do DAS.
      temCaixa
        ? this.carregarReceitaConsolidadaPeriodo(
            clienteId,
            `${inicio}-01`,
            fim,
            false,
          )
        : Promise.resolve([]),
      this.database.db
        .select({
          mes: sql<string>`to_char(${fiscalSimplesApuracoes.competencia}, 'YYYY-MM')`,
          versao: fiscalSimplesApuracoes.versao,
          receita: fiscalSimplesApuracoes.receitaBrutaMes,
          status: fiscalSimplesApuracoes.status,
        })
        .from(fiscalSimplesApuracoes)
        .where(
          and(
            eq(fiscalSimplesApuracoes.clienteId, clienteId),
            sql`${fiscalSimplesApuracoes.competencia} >= ${`${inicio}-01`}::date`,
            sql`${fiscalSimplesApuracoes.competencia} <= ${fimIso}::date`,
          ),
        ),
      this.database.db
        .select({
          mes: sql<string>`to_char(${fiscalSimplesHistoricosMensais.competencia}, 'YYYY-MM')`,
          receita: fiscalSimplesHistoricosMensais.receitaBruta,
        })
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
            sql`${fiscalSimplesHistoricosMensais.competencia} >= ${`${inicio}-01`}::date`,
            sql`${fiscalSimplesHistoricosMensais.competencia} <= ${fimIso}::date`,
            sql`${fiscalSimplesHistoricosMensais.receitaBruta} IS NOT NULL`,
          ),
        ),
    ]);
    const ultimaApuracao = new Map<
      string,
      { versao: number; receita: string; status: string }
    >();
    for (const apuracao of apuracoes) {
      const atual = ultimaApuracao.get(apuracao.mes);
      if (!atual || apuracao.versao > atual.versao)
        ultimaApuracao.set(apuracao.mes, apuracao);
    }
    const manualPorMes = new Map(
      manuais.flatMap((row) =>
        row.receita == null ? [] : [[row.mes, row.receita] as const],
      ),
    );
    const docsCompetencia = new Map(
      porCompetencia.map((row) => [row.mes, row]),
    );
    const docsCaixa = new Map(porCaixa.map((row) => [row.mes, row]));
    return meses.map((mes) => {
      const apuracao = ultimaApuracao.get(mes);
      const manual = manualPorMes.get(mes);
      const decisao = decidirReceitaDoMes({
        documentos: (regimePorMes.get(mes) ? docsCompetencia : docsCaixa).get(
          mes,
        ),
        apuracao:
          apuracao === undefined
            ? undefined
            : toScaledInteger(apuracao.receita),
        manual: manual === undefined ? undefined : toScaledInteger(manual),
      });
      return {
        competencia: mes,
        origem: decisao.origem,
        statusApuracao: apuracao?.status ?? null,
        detalhado: decisao.detalhado,
        mercadorias: fromScaledInteger(decisao.mercadorias),
        servicos: fromScaledInteger(decisao.servicos),
        transportes: fromScaledInteger(decisao.transportes),
        receitaBruta: fromScaledInteger(decisao.receita),
      };
    });
  }
  async obterApuracao(clienteId: string, competencia: string) {
    const competenciaDate = this.competencia(competencia);
    const [existente] = await this.database.db
      .select()
      .from(fiscalSimplesApuracoes)
      .where(
        and(
          eq(fiscalSimplesApuracoes.clienteId, clienteId),
          eq(fiscalSimplesApuracoes.competencia, competenciaDate),
        ),
      )
      .orderBy(desc(fiscalSimplesApuracoes.versao))
      .limit(1);
    if (existente) return this.carregarResposta(existente);
    return this.calcular(clienteId, competencia);
  }

  async apurar(input: ApurarSimplesDto, actorUserId?: string) {
    if (input.preferenciaServico && input.preferenciaMercadoria)
      throw new BadRequestException('Altere uma regra por vez.');
    if (
      (input.preferenciaServico || input.preferenciaMercadoria) &&
      input.versaoAnterior == null
    )
      throw new BadRequestException(
        'Informe a versão da apuração para alterar a regra.',
      );
    if (input.revisoes?.length && !actorUserId)
      throw new BadRequestException('Informe o responsável pela revisão.');
    const calculo = await this.calcular(
      input.clienteId,
      input.competencia,
      input.revisoes ?? [],
    );
    const preferenciaServico = input.preferenciaServico
      ? registrarPreferencia(
          input.preferenciaServico,
          input.competencia,
          calculo.memoria_calculo.classificacao.servicos,
        )
      : undefined;
    const preferenciaMercadoria = input.preferenciaMercadoria
      ? registrarPreferenciaMercadoria(
          input.preferenciaMercadoria,
          input.competencia,
          calculo.memoria_calculo.classificacao.mercadorias,
        )
      : undefined;
    const competenciaDate = this.competencia(input.competencia);
    const apuracao = await this.database.db.transaction(
      async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`simples:${input.clienteId}:${competenciaDate}`}, 0))`,
        );
        const [ultima] = await tx
          .select({ versao: fiscalSimplesApuracoes.versao })
          .from(fiscalSimplesApuracoes)
          .where(
            and(
              eq(fiscalSimplesApuracoes.clienteId, input.clienteId),
              eq(fiscalSimplesApuracoes.competencia, competenciaDate),
            ),
          )
          .orderBy(desc(fiscalSimplesApuracoes.versao))
          .limit(1);
        if (
          input.versaoAnterior != null &&
          input.versaoAnterior !== (ultima?.versao ?? 0)
        ) {
          throw new ConflictException(
            'A apuração já foi atualizada. Recarregue a página antes de revisar.',
          );
        }
        const versao = (ultima?.versao ?? 0) + 1;
        await tx
          .update(fiscalSimplesApuracoes)
          .set({
            status: 'RETIFICADO',
            corrente: false,
            atualizadoEm: new Date(),
          })
          .where(
            and(
              eq(fiscalSimplesApuracoes.clienteId, input.clienteId),
              eq(fiscalSimplesApuracoes.competencia, competenciaDate),
              eq(fiscalSimplesApuracoes.status, 'RASCUNHO'),
            ),
          );
        const [apuracao] = await tx
          .insert(fiscalSimplesApuracoes)
          .values({
            clienteId: input.clienteId,
            tabelaId: calculo.tabela_id,
            competencia: competenciaDate,
            versao,
            rbt12: calculo.rbt12,
            rbt12Proporcional: calculo.rbt12_proporcional,
            receitaBrutaMes: calculo.receita_bruta_mes,
            folhaSalarios12m: calculo.folha_salarios_12m,
            fatorR: calculo.fator_r,
            valorTotalDas: calculo.valor_total_das,
            status: 'RASCUNHO',
            corrente: false,
            origens: calculo.origens,
            memoriaCalculo: {
              ...calculo.memoria_calculo,
              ...(preferenciaServico && { preferenciaServico }),
              ...(preferenciaMercadoria && { preferenciaMercadoria }),
            },
          })
          .returning();
        if (calculo.itens.length) {
          await tx.insert(fiscalSimplesApuracaoItens).values(
            calculo.itens.map((item) => ({
              apuracaoId: apuracao.id,
              anexo: item.anexo,
              faixaEnquadrada: item.faixa_enquadrada,
              aliquotaNominal: item.aliquota_nominal,
              parcelaDeduzir: item.parcela_deduzir,
              aliquotaEfetiva: item.aliquota_efetiva,
              receitaBrutaAtividade: item.receita_bruta_atividade,
              segregacao: item.segregacao,
              aliquotaEfetivaAposDeducoes: item.aliquota_efetiva_apos_deducoes,
              valorDevido: item.valor_devido,
              tributosPartilhados: item.tributos_partilhados,
            })),
          );
        }
        if (input.revisoes?.length && actorUserId) {
          await tx.insert(eventosAuditoria).values({
            atorUserId: actorUserId,
            acao: 'SIMPLES_CLASSIFICACAO_REVISADA',
            entidadeTipo: 'FISCAL_SIMPLES_APURACAO',
            entidadeId: apuracao.id,
            dados: {
              competencia: input.competencia,
              quantidade: input.revisoes.length,
              ...(input.preferenciaServico && {
                preferenciaServico: input.preferenciaServico,
              }),
              ...(input.preferenciaMercadoria && {
                preferenciaMercadoria: input.preferenciaMercadoria,
              }),
              versao,
            },
          });
        }
        return apuracao;
      },
      { isolationLevel: 'repeatable read' },
    );
    // Carrega os itens somente após o commit, na conexão usada pela resposta.
    return this.carregarResposta(apuracao);
  }

  async fechar(input: {
    clienteId: string;
    competencia: string;
    apuracaoId?: string;
    actorUserId: string;
  }) {
    const competenciaDate = this.competencia(input.competencia);
    const conditions = [
      eq(fiscalSimplesApuracoes.clienteId, input.clienteId),
      eq(fiscalSimplesApuracoes.competencia, competenciaDate),
    ];
    if (input.apuracaoId)
      conditions.push(eq(fiscalSimplesApuracoes.id, input.apuracaoId));
    const [apuracaoInicial] = await this.database.db
      .select()
      .from(fiscalSimplesApuracoes)
      .where(and(...conditions))
      .orderBy(desc(fiscalSimplesApuracoes.versao))
      .limit(1);
    if (!apuracaoInicial)
      throw new NotFoundException(
        'Apuração do Simples Nacional não encontrada.',
      );
    if (apuracaoInicial.status === 'FECHADO')
      return this.carregarResposta(apuracaoInicial);
    if (apuracaoInicial.status !== 'RASCUNHO') {
      throw new ConflictException(
        'Somente uma apuração em rascunho pode ser fechada.',
      );
    }
    if (apuracaoInicial.memoriaCalculo.motorVersao !== SIMPLES_MOTOR_VERSAO) {
      throw new UnprocessableEntityException({
        code: 'APURACAO_SIMPLES_MOTOR_DESATUALIZADO',
        message:
          'Recalcule esta apuração com o motor fiscal atual antes do fechamento.',
      });
    }
    const clienteAtual = await this.buscarClienteSimples(input.clienteId);
    const beneficiosAtuais = await this.carregarBeneficios(clienteAtual.uf);
    if (
      apuracaoInicial.memoriaCalculo.beneficiosAssinatura !==
      assinaturaBeneficios(beneficiosAtuais)
    ) {
      throw new UnprocessableEntityException({
        code: 'APURACAO_SIMPLES_BENEFICIOS_ALTERADOS',
        message:
          'Os benefícios de ICMS foram alterados. Recalcule a apuração antes de fechar.',
      });
    }
    const regimeCompetenciaAtual = regimeCompetenciaParaApuracao(
      input.competencia,
      clienteAtual.regimeCompetencia,
    );
    if (
      apuracaoInicial.memoriaCalculo.regimeCompetencia !==
      regimeCompetenciaAtual
    ) {
      throw new UnprocessableEntityException({
        code: 'APURACAO_SIMPLES_REGIME_ALTERADO',
        message:
          'O regime de apuração do cliente mudou. Recalcule antes de fechar.',
      });
    }
    const pendencias = apuracaoInicial.memoriaCalculo.pendencias;
    if (Array.isArray(pendencias) && pendencias.length > 0) {
      throw new UnprocessableEntityException({
        code: 'APURACAO_SIMPLES_COM_PENDENCIAS',
        message:
          'Revise as pendências da memória de cálculo antes de fechar a apuração do Simples Nacional.',
        pendencias,
      });
    }

    // Reaplica somente as decisões deste rascunho. Uma nota alterada
    // invalida sua chave e exige nova conferência, inclusive após reabertura.
    const memoria = apuracaoInicial.memoriaCalculo;
    const classificacao = memoria.classificacao as
      | Omit<ReturnType<ConferenciaSimples['finalizar']>, 'pendencias'>
      | undefined;
    if (!classificacao)
      throw new UnprocessableEntityException(
        'Recalcule para conferir o enquadramento antes de fechar.',
      );
    const revisoes = [
      ...classificacao.servicos,
      ...classificacao.mercadorias,
    ].flatMap((linha) => (linha.revisao ? [linha.revisao] : []));
    const atual = await this.calcular(
      input.clienteId,
      input.competencia,
      revisoes,
    );
    const bases = [
      'folhaBaseFatorR',
      'receitaBaseFatorR',
      'periodoBaseFatorR',
      'classificacao',
      'sublimiteEstadual',
      'impedidoIcmsIss',
      'dataAberturaCnpj',
      'receitaAnoAnterior',
      'receitaAnoCorrente',
      'receitaIssOutroMunicipio',
      'beneficiosAssinatura',
      'assinaturaPartilha',
    ] as const;
    if (
      atual.memoria_calculo.pendencias.length ||
      atual.tabela_id !== apuracaoInicial.tabelaId ||
      atual.rbt12 !== apuracaoInicial.rbt12 ||
      atual.fator_r !== apuracaoInicial.fatorR ||
      atual.valor_total_das !== apuracaoInicial.valorTotalDas ||
      bases.some(
        (campo) =>
          !isDeepStrictEqual(memoria[campo], atual.memoria_calculo[campo]),
      )
    ) {
      throw new UnprocessableEntityException({
        code: 'APURACAO_SIMPLES_BASE_ALTERADA',
        message:
          'As bases ou classificações mudaram. Recalcule e confira a apuração antes de fechar.',
      });
    }

    let fechamentoId = apuracaoInicial.fechamentoId;
    if (!fechamentoId) {
      const itens = await this.carregarItens(apuracaoInicial.id);
      let fechamento = await this.closingService.abrir({
        clienteId: input.clienteId,
        obrigacao: 'DAS',
        competencia: input.competencia,
        entradas: {
          documentos: itens.map((item) => ({ ...item })),
          decisoes: [],
          regras: [
            {
              motorVersao: SIMPLES_MOTOR_VERSAO,
              tabelaId: apuracaoInicial.tabelaId,
            },
          ],
          parametros: {
            regime: 'SIMPLES_NACIONAL',
            rbt12: apuracaoInicial.rbt12,
            fatorR: apuracaoInicial.fatorR,
            origens: apuracaoInicial.origens,
          },
          saldos: {
            saldoApurado: apuracaoInicial.valorTotalDas,
            icmsRecolher: apuracaoInicial.valorTotalDas,
          },
        },
      });
      fechamento = await this.closingService.transicionar(
        fechamento.id,
        'PENDENTE',
      );
      fechamento = await this.closingService.transicionar(
        fechamento.id,
        'REVISADO',
      );
      fechamento = await this.closingService.fechar({
        fechamentoId: fechamento.id,
        aprovadoPor: input.actorUserId,
      });
      fechamentoId = fechamento.id;
      await this.database.db
        .update(fiscalSimplesApuracoes)
        .set({ fechamentoId, atualizadoEm: new Date() })
        .where(eq(fiscalSimplesApuracoes.id, apuracaoInicial.id));
    } else {
      // Fechamento reaberto: o mesmo registro volta a ser fechado.
      const existente = await this.closingService.obter(fechamentoId);
      if (existente.estado === 'REVISADO')
        await this.closingService.fechar({
          fechamentoId,
          aprovadoPor: input.actorUserId,
        });
    }

    let guiaId = apuracaoInicial.guiaId;
    if (!guiaId && toScaledInteger(apuracaoInicial.valorTotalDas) > 0n) {
      const [cliente] = await this.database.db
        .select({ uf: clientes.uf })
        .from(clientes)
        .where(eq(clientes.id, input.clienteId))
        .limit(1);
      if (!cliente?.uf)
        throw new UnprocessableEntityException(
          'A UF da empresa é obrigatória para gerar a guia DAS.',
        );
      const guia = await this.guiasService.criarGuia({
        clienteId: input.clienteId,
        competencia: input.competencia,
        tributo: 'DAS_SIMPLES',
        ufFavorecida: cliente.uf,
        tipoGuia: 'DAS',
        codigoReceita: 'DAS',
        dataVencimento: vencimentoDas(input.competencia),
        valorPrincipal: apuracaoInicial.valorTotalDas,
        origem: 'APURACAO',
        fechamentoId,
        idempotencyKey: `simples:${apuracaoInicial.id}:das`,
      });
      guiaId = guia.id;
    }

    await this.database.db.transaction(async (tx) => {
      await tx
        .update(fiscalSimplesApuracoes)
        .set({
          corrente: false,
          status: 'RETIFICADO',
          atualizadoEm: new Date(),
        })
        .where(
          and(
            eq(fiscalSimplesApuracoes.clienteId, input.clienteId),
            eq(fiscalSimplesApuracoes.competencia, competenciaDate),
            eq(fiscalSimplesApuracoes.corrente, true),
          ),
        );
      await tx
        .update(fiscalSimplesApuracoes)
        .set({
          status: 'FECHADO',
          corrente: true,
          fechamentoId,
          guiaId,
          atualizadoEm: new Date(),
        })
        .where(eq(fiscalSimplesApuracoes.id, apuracaoInicial.id));
    });
    const [fechada] = await this.database.db
      .select()
      .from(fiscalSimplesApuracoes)
      .where(eq(fiscalSimplesApuracoes.id, apuracaoInicial.id))
      .limit(1);
    return this.carregarResposta(fechada);
  }

  private async calcular(
    clienteId: string,
    competencia: string,
    revisoes: RevisaoSimplesDto[] = [],
  ) {
    const {
      competencia: competenciaDate,
      inicio,
      fim,
    } = this.competenciaRange(competencia);
    const [cliente, tabela] = await Promise.all([
      this.buscarClienteSimples(clienteId),
      this.buscarTabelaVigente(competenciaDate),
    ]);
    if (
      cliente.dataAberturaCnpj &&
      cliente.dataAberturaCnpj.slice(0, 7) > competencia
    ) {
      throw new BadRequestException(
        'A competência é anterior à abertura do CNPJ.',
      );
    }
    // O regime de caixa deixa de compor a base mensal a partir de 2027.
    const regimeCompetencia = regimeCompetenciaParaApuracao(
      competencia,
      cliente.regimeCompetencia,
    );
    // Res. CGSN 190/2026, arts. 22 e 26 da Res. 140. Em 2027, a
    // janela termina dois meses antes do PA. RBA continua no ano civil.
    const novaJanela = competencia >= '2027-01';
    const referencia = novaJanela
      ? mesesAnteriores(competencia, 1)[0]
      : competencia;
    const mesesBase = mesesAnteriores(referencia, 12);
    const fimIso = fim.toISOString().slice(0, 10);
    const devolucoes = await this.carregarDevolucoesAte(clienteId, fimIso);
    const devolucoesMes = devolucoes.porMes.get(competencia);
    const abatimentosMes = regimeCompetencia
      ? devolucoesMes?.abatimentos
      : undefined;
    const devolucoesAbatidas = [...(abatimentosMes?.values() ?? [])].reduce(
      (total, valor) => total + valor,
      0n,
    );
    const [
      receitasMensais,
      primeiraCompetencia,
      receitasAtividade,
      receitasMesApuracao,
      folha,
      sublimite,
      anexos,
      auditoriaReceitas,
      folhaMes,
    ] = await Promise.all([
      this.carregarReceitasMensais(
        clienteId,
        competenciaDate,
        devolucoes.porMes,
      ),
      this.carregarPrimeiraCompetenciaReceita(clienteId),
      this.carregarReceitasAtividade(
        clienteId,
        inicio,
        fim,
        regimeCompetencia,
        abatimentosMes,
        revisoes,
      ),
      regimeCompetencia
        ? Promise.resolve(null)
        : this.carregarReceitasAutomaticasPeriodo(
            clienteId,
            competenciaDate,
            competenciaDate,
            false,
          ),
      this.carregarFolha12m(
        clienteId,
        `${referencia}-01`,
        cliente.dataAberturaCnpj,
      ),
      this.carregarSublimite(cliente.uf, competencia.slice(0, 4)),
      this.carregarAnexosCalculo(tabela.id),
      this.auditarReceitasPeriodo(
        clienteId,
        `${mesesBase[0]}-01`,
        fim.toISOString().slice(0, 10),
        competencia,
        regimeCompetencia,
      ),
      this.carregarFolhaPeriodo(clienteId, competenciaDate, competenciaDate),
    ]);
    const receitaMesCompetencia =
      receitasMensais.rows.find((row) => row.mes === competencia)?.receita ??
      '0.00';
    const receitaMesDocumentos = regimeCompetencia
      ? receitaMesCompetencia
      : (receitasMesApuracao?.find((row) => row.mes === competencia)?.valor ??
        '0.00');
    const receitasPorMes = new Map(
      receitasMensais.rows.map((row) => [row.mes, row.receita]),
    );
    const mesAbertura = cliente.dataAberturaCnpj?.slice(0, 7);
    const anteriores = mesesBase.map((mes) =>
      mesAbertura && mes < mesAbertura
        ? '0.00'
        : (receitasPorMes.get(mes) ?? '0.00'),
    );
    const quantidadeMesesAnteriores = Math.max(
      0,
      monthsBetweenCompetencias(
        cliente.dataAberturaCnpj?.slice(0, 7) ??
          primeiraCompetencia ??
          competencia,
        competencia,
      ),
    );
    const inicioFixo = novaJanela && quantidadeMesesAnteriores < 2;
    const rbt = inicioFixo
      ? {
          rbt12: '0.00',
          proporcional: false,
          origem: 'PRIMEIRA_FAIXA_DOIS_PRIMEIROS_MESES',
        }
      : this.calculador.calcularRbt12({
          receitasAnteriores: anteriores,
          mesesAnteriores: quantidadeMesesAnteriores - Number(novaJanela),
          receitaPrimeiroMes: receitaMesCompetencia,
        });
    // A anualização define faixa/alíquota. O Fator R usa a receita real
    // dos mesmos meses da folha, inclusive nos primeiros 12 meses de atividade.
    const receitaBruta12mReal = fromScaledInteger(
      anteriores.reduce((total, valor) => total + toScaledInteger(valor), 0n),
    );
    const receitaBaseFatorR =
      quantidadeMesesAnteriores === 0
        ? receitaMesCompetencia
        : receitaBruta12mReal;
    const folhaBaseFatorR =
      quantidadeMesesAnteriores === 0 ? folhaMes.valor : folha.valor;
    const fatorR = receitasAtividade.grupos.some(
      (grupo) => grupo.anexo === 'ANEXO_V',
    )
      ? inicioFixo
        ? '0.2800'
        : this.calculador.calcularFatorR(
            folha.valor,
            receitaBruta12mReal,
            quantidadeMesesAnteriores === 0
              ? {
                  folhaMes: folhaMes.valor,
                  receitaMes: receitaMesCompetencia,
                }
              : undefined,
          )
      : null;
    const anoAtual = competencia.slice(0, 4);
    const anoAnterior = String(Number(anoAtual) - 1);
    const somarAno = (ano: string, ate: string) =>
      fromScaledInteger(
        receitasMensais.rows
          .filter((row) => row.mes.startsWith(ano) && row.mes <= ate)
          .reduce((sum, row) => sum + toScaledInteger(row.receita), 0n),
      );
    const rbaAnterior = somarAno(anoAnterior, `${anoAnterior}-12`);
    const rbaAntesPa = somarAno(anoAtual, mesesAnteriores(competencia, 1)[0]);
    const rbaAtePa = somarAno(anoAtual, competencia);
    const sublimiteAnoAnterior =
      toScaledInteger(rbaAnterior) > 0n
        ? await this.carregarSublimite(cliente.uf, anoAnterior)
        : null;
    const situacaoSublimite = resolverSublimite({
      competencia,
      dataAberturaCnpj: cliente.dataAberturaCnpj ?? null,
      sublimiteAnual: sublimite.valor,
      sublimiteAnoAnterior: sublimiteAnoAnterior?.valor,
      receitaAnoAnterior: rbaAnterior,
      receitaAnoCorrenteAntesPa: rbaAntesPa,
      receitaAnoCorrenteAtePa: rbaAtePa,
    });
    const excedeuSublimite = situacaoSublimite.impedido;
    const beneficios = await this.carregarBeneficios(cliente.uf);
    const beneficiosAplicados: BeneficioIcmsAplicado[] = [];
    const calculados: SimplesItemCalculoResult[] = [];
    const conferencia =
      receitasAtividade.conferencia ??
      new ConferenciaSimples(clienteId, competencia);
    // Abater devoluções por produto antes de juntar bases com a mesma
    // tributação. Arredondar por produto geraria diferenças de centavos.
    const consolidados = new Map<
      string,
      ReceitaAgrupada & {
        beneficio: ReturnType<typeof resolverBeneficioSimples>;
      }
    >();
    for (const receita of receitasAtividade.grupos) {
      const anexo =
        receita.anexo === 'ANEXO_V'
          ? this.calculador.resolverAnexoFatorR(fatorR)
          : receita.anexo;
      const atividadeBeneficio =
        anexo === 'ANEXO_I' || anexo === 'ANEXO_II' ? anexo : null;
      const beneficio =
        atividadeBeneficio &&
        !excedeuSublimite &&
        receita.segregacao !== 'ICMS_ST' &&
        !receita.deducoes.includes('ICMS')
          ? resolverBeneficioSimples(
              beneficios,
              {
                uf: cliente.uf!,
                competencia,
                rbt12Faixa: rbt.rbt12,
                rbt12Real: receitaBruta12mReal,
                rbaAtual: rbaAtePa,
                rbaAnterior,
                dataAberturaCnpj: cliente.dataAberturaCnpj ?? null,
                rbt12Proporcional: rbt.proporcional,
              },
              atividadeBeneficio,
            )
          : null;

      const grupo = { ...receita, anexo, beneficio };
      if (atividadeBeneficio) {
        const st = receita.segregacao === 'ICMS_ST';
        const situacao = conferencia.mercadoria(
          receita.indicio,
          anexo,
          receita.deducoes.includes('PIS'),
          cliente.uf,
          receita.receita,
          st
            ? 'st'
            : excedeuSublimite
              ? 'foraDas'
              : beneficio?.tipo === 'ISENCAO'
                ? 'isenta'
                : 'tributada',
          beneficio ? beneficio.codigo + ' v' + beneficio.versao : null,
          receita.cfopMercadoria ?? null,
        );
        if (situacao === 'isenta' && beneficio?.tipo !== 'ISENCAO') {
          grupo.beneficio = null;
          grupo.deducoes = [...receita.deducoes, 'ICMS'];
          grupo.segregacao = 'ICMS_ISENTO';
        }
      }
      const chave = JSON.stringify([
        receita.anexo,
        grupo.segregacao,
        grupo.deducoes,
        grupo.issOutroMunicipio,
        grupo.transporteCte,
        grupo.beneficio?.id,
      ]);
      const existente = consolidados.get(chave);
      if (existente) existente.receita += grupo.receita;
      else consolidados.set(chave, grupo);
    }
    const { pendencias: pendenciasClassificacao, ...classificacao } =
      conferencia.finalizar((regra) =>
        regra === 'FATOR_R'
          ? this.calculador.resolverAnexoFatorR(fatorR)
          : regra,
      );
    for (const receita of consolidados.values()) {
      const { anexo, beneficio } = receita;
      const faixas = anexos.get(anexo);
      if (!faixas)
        throw new UnprocessableEntityException(
          `Tabela do ${anexo} não encontrada.`,
        );
      const faixa = this.calculador.selecionarFaixa(rbt.rbt12, faixas);
      const faixasIcmsTransporte = receita.transporteCte
        ? anexos.get('ANEXO_I')
        : undefined;
      if (receita.transporteCte && !faixasIcmsTransporte) {
        throw new UnprocessableEntityException(
          'Tabela do Anexo I necessária para o ICMS do transporte não encontrada.',
        );
      }
      const faixaIcmsTransporte = faixasIcmsTransporte
        ? this.calculador.selecionarFaixa(rbt.rbt12, faixasIcmsTransporte)
        : undefined;
      const atividadeBeneficio =
        anexo === 'ANEXO_I' || anexo === 'ANEXO_II' ? anexo : null;
      const resultado = this.calculador.calcularItem({
        anexo,
        receita: fromScaledInteger(receita.receita),
        segregacao: receita.segregacao,
        faixa,
        rbt12: rbt.rbt12,
        excedeuSublimite,
        deducoesAdicionais: receita.deducoes,
        faixaIcmsTransporte,
        percentualReducaoIcms: beneficio?.percentualReducao,
      });
      if (beneficio && resultado.beneficioIcms && atividadeBeneficio) {
        beneficiosAplicados.push({
          ...beneficio,
          atividade: atividadeBeneficio,
          receitaBeneficiada: resultado.receitaBrutaAtividade,
          ...resultado.beneficioIcms,
        });
        if (
          beneficio.tipo === 'ISENCAO' &&
          resultado.segregacao === 'TRIBUTACAO_INTEGRAL'
        )
          resultado.segregacao = 'ICMS_ISENTO';
      }
      calculados.push(resultado);
    }
    const valorTotalDas = fromScaledInteger(
      calculados.reduce(
        (sum, item) => sum + toScaledInteger(item.valorDevido),
        0n,
      ),
    );
    const receitaClassificada = fromScaledInteger(
      receitasAtividade.grupos.reduce((sum, item) => sum + item.receita, 0n),
    );
    const pendencias = [
      ...receitasAtividade.pendencias,
      ...pendenciasClassificacao,
      ...auditoriaReceitas.pendencias,
    ];
    const pendenciasDevolucao: Record<string, DocumentoDevolucaoPendente> = {};
    const inicioAuditoria = [`${anoAnterior}-01`, mesesBase[0]].sort()[0];
    for (const [mes, ocorrencia] of devolucoes.ocorrencias) {
      if (mes >= inicioAuditoria && !receitasMensais.mesesManuais.has(mes)) {
        for (const [mensagem, documento] of ocorrencia.pendencias) {
          pendencias.push(mensagem);
          pendenciasDevolucao[mensagem] = documento;
        }
      }
    }
    const historicoComSaldoAConferir = [...devolucoes.porMes].some(
      ([mes, ajuste]) =>
        mes >= inicioAuditoria &&
        mes < competencia &&
        !receitasMensais.mesesManuais.has(mes) &&
        ajuste.saldoComHistoricoManual &&
        ajuste.abatimentos.size > 0,
    );
    if (devolucoesMes?.saldoComHistoricoManual || historicoComSaldoAConferir) {
      pendencias.push(
        'Confira o saldo de devoluções por atividade nas competências com receita manual antes do fechamento.',
      );
    }
    if (
      !regimeCompetencia &&
      (devolucoes.ocorrencias.has(competencia) ||
        (devolucoesMes?.saldo ?? 0n) > 0n ||
        (devolucoesMes?.abatimentos.size ?? 0) > 0)
    ) {
      pendencias.push(
        'No regime de caixa, confira o valor efetivamente restituído ao comprador e o saldo de devoluções antes do fechamento.',
      );
    }
    if (
      !cliente.dataAberturaCnpj &&
      (toScaledInteger(rbaAnterior) > 30_000_000n ||
        toScaledInteger(rbaAtePa) > 30_000_000n)
    ) {
      pendencias.push(
        'Informe a data de abertura do CNPJ para conferir o sublimite proporcional do ICMS/ISS.',
      );
    }
    if (
      toScaledInteger(receitaClassificada) !==
      toScaledInteger(receitaMesDocumentos)
    ) {
      pendencias.push(
        'O total classificado por itens e CT-e difere do faturamento documental do mês. Revise documentos, fretes, descontos e outras parcelas antes do fechamento.',
      );
    }
    return {
      id: null,
      cliente_id: clienteId,
      tabela_id: tabela.id,
      competencia: competenciaDate,
      versao: null,
      status: 'PREVIEW' as const,
      motor_versao_atual: SIMPLES_MOTOR_VERSAO,
      corrente: false,
      rbt12: rbt.rbt12,
      rbt12_proporcional: rbt.proporcional,
      receita_bruta_mes: receitaClassificada,
      folha_salarios_12m: folha.valor,
      fator_r: fatorR,
      valor_total_das: valorTotalDas,
      excedeu_sublimite: excedeuSublimite,
      sublimite_estadual: situacaoSublimite.sublimiteAplicavel,
      fechamento_id: null,
      guia_id: null,
      origens: {
        rbt12: `${rbt.origem}:${receitasMensais.origem}`,
        receita: regimeCompetencia
          ? 'ITENS_DE_VENDA_SERVICO_E_CTE_POR_COMPETENCIA'
          : 'ITENS_DE_VENDA_SERVICO_E_CTE_NFSE_POR_EMISSAO',
        folha: inicioFixo
          ? 'FATOR_FIXO_INICIO_ATIVIDADE'
          : quantidadeMesesAnteriores === 0
            ? folhaMes.origem
            : folha.origem,
        sublimite: `${sublimite.origem}:${situacaoSublimite.motivo}`,
        classificacaoAnexo:
          'CFOP_CTRIBNAC_NBS_LC116_CNAE_FATOR_R_TRANSPORTE_CTE',
      },
      memoria_calculo: {
        motorVersao: SIMPLES_MOTOR_VERSAO,
        regimeCompetencia,
        receitaMesCompetencia,
        receitaMesDocumentos,
        receitaClassificada,
        beneficiosAssinatura: assinaturaBeneficios(beneficios),
        beneficiosIcms: beneficiosAplicados,
        classificacao,
        assinaturaPartilha: createHash('sha256')
          .update(
            JSON.stringify(
              calculados.map((item) => JSON.stringify(item)).sort(),
            ),
          )
          .digest('hex'),
        receitaBruta12mReal,
        receitaBaseFatorR:
          fatorR !== null && !inicioFixo ? receitaBaseFatorR : null,
        folhaBaseFatorR:
          fatorR !== null && !inicioFixo ? folhaBaseFatorR : null,
        periodoBaseFatorR: inicioFixo
          ? 'INICIO_FIXO'
          : novaJanela
            ? 'ANTERIORES_AO_MES_ANTERIOR'
            : quantidadeMesesAnteriores === 0
              ? 'MES_ABERTURA'
              : 'MESES_ANTERIORES',
        mesesAnterioresAtividade: quantidadeMesesAnteriores,
        devolucoesDoMes: fromScaledInteger(
          devolucoes.ocorrencias.get(competencia)?.valor ?? 0n,
        ),
        devolucoesAbatidas: fromScaledInteger(devolucoesAbatidas),
        devolucoesClassificadas:
          devolucoes.ocorrencias.get(competencia)?.classificacoes ?? [],
        saldoDevolucoesCompetencia: fromScaledInteger(
          devolucoesMes?.saldo ?? 0n,
        ),
        folhaMesPrimeiroPeriodo:
          fatorR !== null && !inicioFixo && quantidadeMesesAnteriores === 0
            ? folhaMes.valor
            : null,
        bonificacoesExcluidas: auditoriaReceitas.bonificacoesExcluidas,
        operacoesSemReceitaExcluidas:
          auditoriaReceitas.operacoesSemReceitaExcluidas,
        sublimiteEstadual: situacaoSublimite.sublimiteAplicavel,
        sublimiteAnual: situacaoSublimite.sublimiteAnual,
        sublimiteSituacao: situacaoSublimite.motivo,
        impedidoIcmsIss: situacaoSublimite.impedido,
        receitaAnoAnterior: rbaAnterior,
        receitaAnoCorrente: rbaAtePa,
        dataAberturaCnpj: cliente.dataAberturaCnpj ?? null,
        receitaIssOutroMunicipio: fromScaledInteger(
          receitasAtividade.grupos
            .filter((item) => item.issOutroMunicipio)
            .reduce((sum, item) => sum + item.receita, 0n),
        ),
        receitasTransportePorMunicipioOrigem:
          receitasAtividade.receitasTransportePorMunicipio,
        pendencias,
        pendenciasDevolucao,
      },
      itens: calculados.map(toItemResponse),
    };
  }

  private async salvarTabela(
    tabelaId: string | null,
    input: SalvarSimplesTabelaDto,
  ) {
    this.validarPacoteTabela(input);
    const id = await this.database.db.transaction(
      async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('simples-tabelas-normativas', 0))`,
        );
        if (tabelaId) {
          const [existente] = await tx
            .select({ id: fiscalSimplesTabelas.id })
            .from(fiscalSimplesTabelas)
            .where(eq(fiscalSimplesTabelas.id, tabelaId))
            .limit(1);
          if (!existente)
            throw new NotFoundException(
              'Tabela do Simples Nacional não encontrada.',
            );
          const [uso] = await tx
            .select({ total: sql<number>`count(*)` })
            .from(fiscalSimplesApuracoes)
            .where(eq(fiscalSimplesApuracoes.tabelaId, tabelaId));
          if (Number(uso?.total ?? 0) > 0) {
            throw new ConflictException({
              code: 'TABELA_SIMPLES_IMUTAVEL',
              message:
                'Esta versão já foi usada em apurações e não pode ser alterada. Cadastre uma nova versão com outra vigência.',
            });
          }
        }
        const sobreposta = await tx
          .select({ id: fiscalSimplesTabelas.id })
          .from(fiscalSimplesTabelas)
          .where(
            and(
              eq(fiscalSimplesTabelas.ativo, true),
              ...(tabelaId
                ? [sql`${fiscalSimplesTabelas.id} <> ${tabelaId}`]
                : []),
              sql`${fiscalSimplesTabelas.vigenciaInicio} <= coalesce(${input.vigenciaFim ?? null}::date, 'infinity'::date)`,
              sql`coalesce(${fiscalSimplesTabelas.vigenciaFim}, 'infinity'::date) >= ${input.vigenciaInicio}::date`,
            ),
          )
          .limit(1);
        if (input.ativo && sobreposta.length > 0) {
          throw new ConflictException({
            code: 'VIGENCIA_SIMPLES_SOBREPOSTA',
            message:
              'Já existe uma tabela ativa com vigência sobreposta ao período informado.',
          });
        }

        let savedId = tabelaId;
        if (tabelaId) {
          await tx
            .update(fiscalSimplesTabelas)
            .set({
              versao: input.versao,
              descricao: input.descricao,
              vigenciaInicio: input.vigenciaInicio,
              vigenciaFim: input.vigenciaFim ?? null,
              ativo: input.ativo,
            })
            .where(eq(fiscalSimplesTabelas.id, tabelaId));
          await tx
            .delete(fiscalSimplesAnexos)
            .where(eq(fiscalSimplesAnexos.tabelaId, tabelaId));
        } else {
          const [created] = await tx
            .insert(fiscalSimplesTabelas)
            .values({
              versao: input.versao,
              descricao: input.descricao,
              vigenciaInicio: input.vigenciaInicio,
              vigenciaFim: input.vigenciaFim ?? null,
              ativo: input.ativo,
            })
            .returning({ id: fiscalSimplesTabelas.id });
          savedId = created.id;
        }
        for (const anexo of input.anexos) {
          const [createdAnexo] = await tx
            .insert(fiscalSimplesAnexos)
            .values({
              tabelaId: savedId!,
              anexo: anexo.anexo,
              descricao: anexo.descricao,
              tipoAtividade: anexo.tipoAtividade,
              permiteFatorR: anexo.permiteFatorR,
              recolheCppNoDas: anexo.recolheCppNoDas,
            })
            .returning({ id: fiscalSimplesAnexos.id });
          await tx.insert(fiscalSimplesFaixas).values(
            anexo.faixas.map((faixa) => ({
              anexoId: createdAnexo.id,
              ...faixa,
            })),
          );
        }
        return savedId!;
      },
      { isolationLevel: 'serializable' },
    );
    const tabelas = await this.listarTabelas();
    return tabelas.find((tabela) => tabela.id === id)!;
  }

  private validarPacoteTabela(input: SalvarSimplesTabelaDto) {
    if (input.vigenciaFim && input.vigenciaFim < input.vigenciaInicio) {
      throw new BadRequestException(
        'O fim da vigência não pode ser anterior ao início.',
      );
    }
    const anexos = new Set(input.anexos.map((item) => item.anexo));
    if (anexos.size !== 5 || input.anexos.length !== 5) {
      throw new BadRequestException(
        'A versão normativa deve conter uma vez cada Anexo I a V.',
      );
    }
    for (const anexo of input.anexos) {
      const faixas = new Set(anexo.faixas.map((item) => item.faixa));
      if (faixas.size !== 6 || anexo.faixas.length !== 6) {
        throw new BadRequestException(
          `${anexo.anexo} deve conter exatamente as faixas 1 a 6.`,
        );
      }
      for (const faixa of anexo.faixas) {
        const soma = [
          faixa.percentualIrpj,
          faixa.percentualCsll,
          faixa.percentualCofins,
          faixa.percentualPis,
          faixa.percentualCpp,
          faixa.percentualIpi,
          faixa.percentualIcms,
          faixa.percentualIss,
        ].reduce((total, valor) => total + toScaledInteger(valor, 4), 0n);
        if (soma !== 10_000n) {
          throw new BadRequestException(
            `${anexo.anexo}, faixa ${faixa.faixa}: a partilha deve somar 100%.`,
          );
        }
      }
    }
  }

  private async buscarClienteSimples(clienteId: string) {
    const [cliente] = await this.database.db
      .select({
        id: clientes.id,
        regimeTributario: clientes.regimeTributario,
        regimeCompetencia: clientes.regimeCompetencia,
        dataAberturaCnpj: clientes.dataAberturaCnpj,
        uf: clientes.uf,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    if (cliente.regimeTributario !== 'SIMPLES_NACIONAL') {
      throw new UnprocessableEntityException({
        code: 'EMPRESA_FORA_SIMPLES_NACIONAL',
        message:
          'A empresa selecionada não está enquadrada no Simples Nacional.',
      });
    }
    return cliente;
  }

  private async buscarTabelaVigente(competencia: string) {
    const [tabela] = await this.database.db
      .select()
      .from(fiscalSimplesTabelas)
      .where(
        and(
          eq(fiscalSimplesTabelas.ativo, true),
          sql`${fiscalSimplesTabelas.vigenciaInicio} <= ${competencia}`,
          sql`(${fiscalSimplesTabelas.vigenciaFim} IS NULL OR ${fiscalSimplesTabelas.vigenciaFim} >= ${competencia})`,
        ),
      )
      .orderBy(desc(fiscalSimplesTabelas.vigenciaInicio))
      .limit(1);
    if (!tabela) {
      throw new UnprocessableEntityException({
        code: 'TABELA_SIMPLES_NAO_CONFIGURADA',
        message:
          'Não existe tabela do Simples Nacional vigente. Execute o seed normativo.',
      });
    }
    return tabela;
  }

  private async carregarReceitasMensais(
    clienteId: string,
    competencia: string,
    abatimentosPorMes: AbatimentosPorMes,
  ) {
    const inicio =
      competencia >= '2027-01' && competencia.slice(5, 7) === '01'
        ? `${Number(competencia.slice(0, 4)) - 2}-12-01`
        : `${Number(competencia.slice(0, 4)) - 1}-01-01`;
    const automaticas = await this.carregarReceitasAutomaticasPeriodo(
      clienteId,
      inicio,
      competencia,
      true,
      abatimentosPorMes,
    );
    const manuais = await this.database.db
      .select({
        mes: sql<string>`to_char(${fiscalSimplesHistoricosMensais.competencia}, 'YYYY-MM')`,
        receita: fiscalSimplesHistoricosMensais.receitaBruta,
      })
      .from(fiscalSimplesHistoricosMensais)
      .where(
        and(
          eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
          sql`${fiscalSimplesHistoricosMensais.competencia} >= ${inicio}::date`,
          sql`${fiscalSimplesHistoricosMensais.competencia} < ${competencia}::date`,
          sql`${fiscalSimplesHistoricosMensais.receitaBruta} IS NOT NULL`,
        ),
      );
    const porMes = new Map(automaticas.map((row) => [row.mes, row.valor]));
    for (const manual of manuais) {
      if (manual.receita != null) porMes.set(manual.mes, manual.receita);
    }
    return {
      mesesManuais: new Set(manuais.map((row) => row.mes)),
      rows: [...porMes.entries()]
        .map(([mes, receita]) => ({ mes, receita }))
        .sort((a, b) => a.mes.localeCompare(b.mes)),
      origem:
        manuais.length > 0
          ? 'HISTORICO_MANUAL_COM_SOBRESCRITA_POR_COMPETENCIA'
          : 'DOCUMENTOS_FISCAIS',
    };
  }

  private async carregarPrimeiraCompetenciaReceita(clienteId: string) {
    const [documento, cte, manual] = await Promise.all([
      this.database.db
        .select({
          mes: sql<
            string | null
          >`to_char(min(coalesce(${documentosFiscais.competenciaDeclarada}, ${documentosFiscais.dataEmissaoFiscal}, ${documentosFiscais.dataEmissao}::date)), 'YYYY-MM')`,
        })
        .from(documentosFiscaisItens)
        .innerJoin(
          documentosFiscais,
          eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
        )
        .where(
          and(
            eq(documentosFiscais.clienteId, clienteId),
            ne(documentosFiscais.tipoDocumento, 'CTE'),
            eq(documentosFiscais.tipoOperacaoEscriturada, 'SAIDA'),
            eq(documentosFiscais.situacao, 'AUTORIZADA'),
            eq(documentosFiscaisItens.indTotal, '1'),
            sql`(${documentosFiscais.tipoDocumento} = 'NFSE' OR ${cfopApuracaoItem} ~ '^[567](10[1-9]|11[0-9]|12[0-5]|35[1-9]|360|40[1-5]|65[1-6])$')`,
          ),
        ),
      this.database.db
        .select({
          mes: sql<
            string | null
          >`to_char(min(coalesce(${documentosFiscais.competenciaDeclarada}, ${documentosFiscais.dataEmissaoFiscal}, ${documentosFiscais.dataEmissao}::date)), 'YYYY-MM')`,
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
          and(
            eq(documentosFiscais.clienteId, clienteId),
            eq(documentosFiscais.tipoDocumento, 'CTE'),
            eq(documentosFiscais.situacao, 'AUTORIZADA'),
            eq(documentosFiscaisCteEscrituracao.escrituravel, true),
            eq(
              documentosFiscaisCteEscrituracao.tipoOperacaoEscriturada,
              'SAIDA',
            ),
            sql`${documentosFiscaisCteEscrituracao.cfop} ~ '^[56](35[1-7]|360)$'`,
            sql`${documentosFiscaisCteEscrituracao.tpCte} <> '2'`,
          ),
        ),
      this.database.db
        .select({
          mes: sql<
            string | null
          >`to_char(min(${fiscalSimplesHistoricosMensais.competencia}), 'YYYY-MM')`,
        })
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
            sql`${fiscalSimplesHistoricosMensais.receitaBruta} IS NOT NULL`,
          ),
        ),
    ]);
    return (
      [documento[0]?.mes, cte[0]?.mes, manual[0]?.mes]
        .filter((value): value is string => Boolean(value))
        .sort()[0] ?? null
    );
  }

  private async carregarDevolucoesAte(clienteId: string, fim: string) {
    const dataDevolucao = sql`coalesce(
      ${documentosFiscais.competenciaDeclarada},
      ${documentosFiscais.dataEntradaSaidaFiscal},
      ${documentosFiscais.dataEmissaoFiscal},
      ${documentosFiscais.dataEmissao}::date
    )`;
    const entradas = await this.database.db
      .select({
        mes: sql<string>`to_char(${dataDevolucao}, 'YYYY-MM')`,
        numero: documentosFiscais.numeroDocumento,
        emitente: documentosFiscais.emitenteCnpjCpf,
        destinatario: documentosFiscais.destinatarioCnpjCpf,
        tpNfXml: documentosFiscais.tpNfXml,
        mesEmissao: sql<string>`to_char(coalesce(${documentosFiscais.dataEmissaoFiscal}, ${documentosFiscais.dataEmissao}::date), 'YYYY-MM')`,
        cnpjCliente: clientes.cnpj,
        referencias: documentosFiscais.documentosReferenciados,
        escrituracaoStatus: documentosFiscais.escrituracaoStatus,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        cfop: documentosFiscaisItens.cfop,
        csosn: documentosFiscaisItens.csosnIcms,
        cstIcms: documentosFiscaisItens.cstIcms,
        ncm: documentosFiscaisItens.ncm,
        codigoBeneficioFiscal: documentosFiscaisItens.codigoBeneficioFiscal,
        cstPis: documentosFiscaisItens.cstPis,
        cstCofins: documentosFiscaisItens.cstCofins,
        bruto: documentosFiscaisItens.valorBrutoProduto,
        frete: documentosFiscaisItens.valorFrete,
        seguro: documentosFiscaisItens.valorSeguro,
        desconto: documentosFiscaisItens.valorDesconto,
        outras: documentosFiscaisItens.valorOutrasDespesas,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .innerJoin(clientes, eq(clientes.id, documentosFiscais.clienteId))
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          eq(documentosFiscaisItens.clienteId, clienteId),
          eq(documentosFiscais.tipoDocumento, 'NFE'),
          eq(documentosFiscais.situacao, 'AUTORIZADA'),
          eq(documentosFiscais.tipoOperacaoEscriturada, 'ENTRADA'),
          eq(documentosFiscaisItens.tipoOperacaoEscriturada, 'ENTRADA'),
          eq(documentosFiscaisItens.indTotal, '1'),
          inArray(documentosFiscaisItens.cfop, CFOPS_DEVOLUCAO_VENDA),
          sql`${dataDevolucao} <= ${fim}::date`,
        ),
      )
      .orderBy(asc(dataDevolucao));

    const ocorrencias = new Map<
      string,
      {
        valor: bigint;
        pendencias: Map<string, DocumentoDevolucaoPendente>;
        classificacoes: ClassificacaoDevolucao[];
      }
    >();
    if (!entradas.length) {
      const porMes: ReturnType<typeof distribuirDevolucoesSimples> = new Map();
      return { porMes, ocorrencias };
    }

    const chavesPorEntrada = entradas.map((entrada) => [
      ...new Set(
        (entrada.referencias ?? []).flatMap(({ tipo, chaveAcesso }) =>
          tipo === 'NFE' && chaveAcesso ? [chaveAcesso] : [],
        ),
      ),
    ]);
    const chaves = [...new Set(chavesPorEntrada.flat())];
    const inicio = `${entradas[0].mes}-01`;
    const [vendas, originais, historicos] = await Promise.all([
      this.carregarItensReceitaPeriodo(clienteId, inicio, fim),
      this.carregarNfesReferenciadas(clienteId, chaves),
      this.database.db
        .select({
          mes: sql<string>`to_char(${fiscalSimplesHistoricosMensais.competencia}, 'YYYY-MM')`,
        })
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
            sql`${fiscalSimplesHistoricosMensais.competencia} >= ${inicio}::date`,
            sql`${fiscalSimplesHistoricosMensais.competencia} < ${`${fim.slice(0, 7)}-01`}::date`,
            sql`${fiscalSimplesHistoricosMensais.receitaBruta} IS NOT NULL`,
          ),
        ),
    ]);
    const originaisPorChave = new Map<string, typeof originais>();
    for (const original of originais) {
      const itens = originaisPorChave.get(original.chave) ?? [];
      itens.push(original);
      originaisPorChave.set(original.chave, itens);
    }
    const gruposVendaPorProduto = new Map<string, Set<string>>();
    for (const venda of vendas) {
      if (
        !venda.codigoProduto ||
        venda.indTotal !== '1' ||
        valorReceitaSimples(venda) <= 0n
      )
        continue;
      const grupo = chaveVendaDevolvida(
        venda.tipoDocumento,
        venda.cfopXml ?? venda.cfop,
        venda,
      );
      if (!grupo) continue;
      const chave = JSON.stringify([
        venda.emitente,
        venda.mes,
        venda.codigoProduto,
      ]);
      const grupos = gruposVendaPorProduto.get(chave) ?? new Set<string>();
      grupos.add(grupo);
      gruposVendaPorProduto.set(chave, grupos);
    }
    const devolucoes = entradas.flatMap((entrada, indice) => {
      const valor = valorReceitaSimples(entrada);
      if (valor === 0n) return [];
      const { mes, numero, cfop } = entrada;
      const referencia = chavesPorEntrada[indice];
      const itensOriginais = referencia.flatMap(
        (chave) => originaisPorChave.get(chave) ?? [],
      );
      const referenciasLocalizadas =
        referencia.length > 0 &&
        referencia.every((chave) => originaisPorChave.has(chave));

      // O CFOP de uma NF-e de entrada emitida pelo fornecedor descreve a
      // operação dele. Se o vínculo comprova uma compra da empresa, não há
      // devolução de receita de venda a conciliar no Simples da destinatária.
      const devolucaoDeCompra =
        entrada.tpNfXml === '0' &&
        entrada.emitente !== entrada.cnpjCliente &&
        entrada.destinatario === entrada.cnpjCliente &&
        referenciasLocalizadas &&
        itensOriginais.every(
          (item) =>
            item.tipoDocumento === 'NFE' &&
            item.situacao === 'AUTORIZADA' &&
            item.operacao === 'ENTRADA' &&
            item.tpNfXml === '1' &&
            item.emitente === entrada.emitente &&
            item.destinatario === entrada.destinatario,
        );
      if (devolucaoDeCompra) return [];

      const ocorrencia = ocorrencias.get(mes) ?? {
        valor: 0n,
        pendencias: new Map<string, DocumentoDevolucaoPendente>(),
        classificacoes: [],
      };
      ocorrencias.set(mes, ocorrencia);
      if (valor > 0n) ocorrencia.valor += valor;
      const anexo = /^[12](201|410)$/.test(cfop) ? 'ANEXO_II' : 'ANEXO_I';
      let grupo: string | null = null;
      let origem: ClassificacaoDevolucao['origem'] = 'NFE_REFERENCIADA';
      let produtoProprioAmbiguo = false;
      if (referenciasLocalizadas) {
        const mesmoProduto =
          entrada.emitente === entrada.cnpjCliente
            ? itensOriginais.filter(
                (item) => item.codigoProduto === entrada.codigoProduto,
              )
            : [];
        const itens = mesmoProduto.length ? mesmoProduto : itensOriginais;
        const grupos = new Set(
          itens.map((item) =>
            item.situacao === 'AUTORIZADA' &&
            item.operacao === 'SAIDA' &&
            item.indTotal === '1'
              ? chaveVendaDevolvida(item.tipoDocumento, item.cfop, item)
              : null,
          ),
        );
        if (grupos.size === 1) grupo = [...grupos][0];
      } else if (
        !itensOriginais.length &&
        entrada.emitente === entrada.cnpjCliente &&
        referencia.every(
          (chave) => chave.slice(6, 20) === entrada.cnpjCliente,
        ) &&
        /^[12](201|202|410|411)$/.test(cfop) &&
        (!/^[12]41[01]$/.test(cfop) || entrada.csosn === '500') &&
        ['101', '102', '103', '201', '202', '203', '500'].includes(
          entrada.csosn ?? '',
        )
      ) {
        // A NF-e própria pode trazer a tributação mesmo quando a venda antiga
        // ainda não está no acervo. A NF-e do cliente usa códigos dele.
        const { st, monofasico, indicio } = segregacaoMercadoriaSimples(
          cfop,
          entrada,
        );
        grupo = chaveMercadoriaSimples(anexo, st, monofasico, indicio);
        origem = 'CFOP_NFE_PROPRIA';
        if (!referencia.length && entrada.tpNfXml === '0') {
          // O código de produto é comparável somente nas NF-e da própria
          // empresa. Um CFOP 1202 pode estar escriturado em devolução de
          // produto vendido como produção própria (5101/6101). Preserva a
          // segregação comprovada pelas saídas do mesmo produto no mês.
          const gruposProduto =
            gruposVendaPorProduto.get(
              JSON.stringify([entrada.cnpjCliente, mes, entrada.codigoProduto]),
            ) ?? new Set<string>();
          if (gruposProduto.size === 1) {
            grupo = [...gruposProduto][0];
            origem = 'PRODUTO_PROPRIO_MES';
          } else if (gruposProduto.size > 1) {
            grupo = null;
            produtoProprioAmbiguo = true;
          }
        }
      }
      let motivo: string | null = null;
      if (valor < 0n) {
        motivo = 'Confira o valor líquido dos itens da devolução.';
      } else if (entrada.escrituracaoStatus !== 'ESCRITURADO') {
        motivo = 'Conclua a revisão da escrituração da devolução.';
      } else if (!/^[12](201|202|410|411|66[0-2])$/.test(cfop)) {
        motivo = 'Confira o CFOP escriturado da devolução.';
      } else if (!grupo) {
        motivo = produtoProprioAmbiguo
          ? 'O produto da NF-e própria possui vendas em mais de uma segregação no mês. Confira a NF-e original antes de definir o abatimento.'
          : !referencia.length
            ? 'O XML não informa a NF-e original. Confira a referência com o emitente.'
            : !referenciasLocalizadas
              ? 'A NF-e original não está no acervo da empresa. Importe o XML referenciado e recalcule.'
              : 'A referência não identifica uma venda com segregação única. Confira os itens e a operação da NF-e original.';
      }
      if (motivo) {
        ocorrencia.pendencias.set(
          `Devolução NF-e ${numero} (${mes}, CFOP ${cfop}). ${motivo}`,
          { numero, competencia: entrada.mesEmissao },
        );
        return [];
      }
      if (!grupo) return [];
      ocorrencia.classificacoes.push({
        numero,
        codigoProduto: entrada.codigoProduto,
        valor: fromScaledInteger(valor),
        grupo,
        origem,
      });
      return [{ mes, grupo, valor }];
    });
    const vendasSegregadas = vendas.flatMap((item) => {
      if (item.indTotal !== '1') return [];
      const grupo = chaveVendaDevolvida(
        item.tipoDocumento,
        item.cfopXml ?? item.cfop,
        item,
      );
      const valor = valorReceitaSimples(item);
      return grupo && valor > 0n ? [{ mes: item.mes, grupo, valor }] : [];
    });
    const porMes = distribuirDevolucoesSimples(
      vendasSegregadas,
      devolucoes,
      new Set(historicos.map(({ mes }) => mes)),
      fim.slice(0, 7),
    );
    return { porMes, ocorrencias };
  }

  private async carregarNfesReferenciadas(clienteId: string, chaves: string[]) {
    if (!chaves.length) return [];
    return this.database.db
      .select({
        chave: documentosFiscais.chaveAcesso,
        tipoDocumento: documentosFiscais.tipoDocumento,
        emitente: documentosFiscais.emitenteCnpjCpf,
        destinatario: documentosFiscais.destinatarioCnpjCpf,
        tpNfXml: documentosFiscais.tpNfXml,
        situacao: documentosFiscais.situacao,
        operacao: documentosFiscais.tipoOperacaoEscriturada,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        indTotal: documentosFiscaisItens.indTotal,
        cfop: sql<string | null>`${cfopApuracaoItem}`,
        csosn: documentosFiscaisItens.csosnIcms,
        cstIcms: documentosFiscaisItens.cstIcms,
        ncm: documentosFiscaisItens.ncm,
        codigoBeneficioFiscal: documentosFiscaisItens.codigoBeneficioFiscal,
        cstPis: documentosFiscaisItens.cstPis,
        cstCofins: documentosFiscaisItens.cstCofins,
      })
      .from(documentosFiscais)
      .leftJoin(
        documentosFiscaisItens,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          eq(documentosFiscais.clienteId, clienteId),
          sql`${documentosFiscais.chaveAcesso} = any(${sql.param(chaves)}::text[])`,
        ),
      );
  }

  private async carregarRegrasClassificacao(clienteId: string, inicio: string) {
    // Cada ação expressa pertence à sua versão, mesmo após um recálculo
    // ou uma revisão avulsa. A remoção anula todas as decisões anteriores.
    const a = fiscalSimplesApuracoes;
    const historico = await this.database.db
      .select({
        servico: sql<PreferenciaServico | null>`${a.memoriaCalculo} -> 'preferenciaServico'`,
        mercadoria: sql<PreferenciaMercadoria | null>`${a.memoriaCalculo} -> 'preferenciaMercadoria'`,
      })
      .from(a)
      .where(
        and(
          eq(a.clienteId, clienteId),
          lt(a.competencia, inicio),
          sql`${a.memoriaCalculo} ?| array['preferenciaServico','preferenciaMercadoria']`,
        ),
      )
      .orderBy(asc(a.competencia), asc(a.versao));
    const servicos = new Map<string, RegraAprendida>();
    const isencoes = new Map<string, IsencaoAprendida>();
    for (const { servico, mercadoria } of historico) {
      if (servico?.regra) servicos.set(servico.identidade, servico.regra);
      else if (servico) servicos.delete(servico.identidade);
      if (mercadoria?.regra)
        isencoes.set(mercadoria.identidade, mercadoria.regra);
      else if (mercadoria) isencoes.delete(mercadoria.identidade);
    }
    return { servicos, isencoes };
  }

  private async carregarReceitasAtividade(
    clienteId: string,
    inicio: Date,
    fim: Date,
    regimeCompetencia = true,
    abatimentos?: Map<string, bigint>,
    revisoes?: RevisaoSimplesDto[],
  ) {
    const dataInicio = inicio.toISOString().slice(0, 10);
    const rows = await this.carregarLinhasReceitaPeriodo(
      clienteId,
      dataInicio,
      fim.toISOString().slice(0, 10),
      regimeCompetencia,
    );
    const regras = rows.some(
      (row) =>
        row.tipoDocumento === 'NFSE' ||
        segregacaoMercadoriaSimples(row.cfopXml ?? row.cfop ?? '', row).indicio,
    )
      ? await this.carregarRegrasClassificacao(clienteId, dataInicio)
      : undefined;
    const conferencia = new ConferenciaSimples(
      clienteId,
      dataInicio.slice(0, 7),
      revisoes,
      regras?.servicos,
      regras?.isencoes,
    );
    const grupos = new Map<string, ReceitaAgrupada>();
    const pendencias = new Set<string>();
    const receitasTransportePorMunicipio = new Map<string, bigint>();
    for (const row of rows) {
      if (row.indTotal !== '1') continue;
      const cfop = row.cfopXml ?? row.cfop;
      const classificacao = classificarOperacaoSimples(row.tipoDocumento, cfop);
      if (classificacao === 'NAO_RECEITA') continue;
      if (classificacao === 'REVISAR') {
        pendencias.add(
          `CFOP ${cfop ?? 'ausente'} do documento ${row.numeroDocumento} sem classificação segura no Simples. Revise a operação antes de fechar.`,
        );
        continue;
      }
      if (row.tipoDocumento === 'CTE' && row.revisaoNecessaria) {
        pendencias.add(
          `CT-e ${row.numeroDocumento} exige revisão da escrituração antes do fechamento.`,
        );
      }
      const receita = valorReceitaSimples(row);
      if (receita < 0n && row.tipoDocumento !== 'CTE') {
        pendencias.add(
          `Item com valor líquido negativo na nota ${row.numeroDocumento}. Revise os descontos.`,
        );
        continue;
      }
      if (receita === 0n) continue;
      if (row.tipoDocumento === 'CTE') {
        if (!row.codigoMunicipioOrigem) {
          pendencias.add(
            `CT-e ${row.numeroDocumento} sem município de início da prestação. Informe a origem antes do fechamento do PGDAS-D.`,
          );
        } else {
          receitasTransportePorMunicipio.set(
            row.codigoMunicipioOrigem,
            (receitasTransportePorMunicipio.get(row.codigoMunicipioOrigem) ??
              0n) + receita,
          );
        }
      }
      const regra =
        row.tipoDocumento === 'NFSE'
          ? conferencia.servico(
              classificarServicoSimples(row),
              row.documentoId,
              row.numeroDocumento,
              receita,
            )
          : null;
      const anexo: SimplesAnexo =
        regra === 'FATOR_R'
          ? 'ANEXO_V'
          : (regra ??
            (row.tipoDocumento === 'CTE' ? 'ANEXO_III' : anexoPorCfop(cfop)));
      const { st, monofasico, indicio } = regra
        ? { st: false, monofasico: false, indicio: null }
        : segregacaoMercadoriaSimples(cfop, row);
      const segregacao: SimplesSegregacao = row.issRetido
        ? 'ISS_RETIDO'
        : st
          ? 'ICMS_ST'
          : monofasico
            ? 'PIS_COFINS_MONOFASICO'
            : 'TRIBUTACAO_INTEGRAL';
      const deducoes = [
        ...(row.issRetido ? (['ISS'] as const) : []),
        ...(st ? (['ICMS'] as const) : []),
        ...(monofasico ? (['PIS', 'COFINS'] as const) : []),
      ];
      const issOutroMunicipio = Boolean(
        row.tipoDocumento === 'NFSE' &&
        row.municipioIncidencia &&
        row.municipioPrestador &&
        row.municipioIncidencia !== row.municipioPrestador,
      );
      const transporteCte = row.tipoDocumento === 'CTE';
      const key = `${anexo}:${segregacao}:${issOutroMunicipio ? 'OUTRO_MUNICIPIO' : 'LOCAL'}:${deducoes.join('+') || 'INTEGRAL'}:${transporteCte ? 'CTE' : 'GERAL'}:${indicio ? JSON.stringify(indicio) : ''}`;
      const atual = grupos.get(key) ?? {
        anexo,
        segregacao,
        deducoes: [...deducoes],
        receita: 0n,
        issOutroMunicipio,
        transporteCte,
      };
      if (indicio) {
        // Vendas com CFOPs diferentes no mesmo grupo precisam de conferência.
        atual.cfopMercadoria =
          !atual.indicio || atual.cfopMercadoria === cfop ? cfop : null;
        atual.indicio = indicio;
      }
      atual.receita += receita;
      grupos.set(key, atual);
    }
    for (const [key, grupo] of grupos) {
      if (grupo.receita < 0n) {
        pendencias.add(
          'As anulações de CT-e superam as prestações da competência. Revise as referências e informe o ajuste fiscal antes de fechar.',
        );
        grupos.delete(key);
      }
      if (
        abatimentos &&
        (grupo.anexo === 'ANEXO_I' || grupo.anexo === 'ANEXO_II')
      ) {
        const chave = chaveMercadoriaSimples(
          grupo.anexo,
          grupo.deducoes.includes('ICMS'),
          grupo.deducoes.includes('PIS'),
          grupo.indicio,
        );
        const abatimento = abatimentos.get(chave);
        if (abatimento) {
          if (abatimento > grupo.receita) {
            pendencias.add(
              'A receita da atividade mudou durante a apuração. Recalcule para conferir o abatimento das devoluções.',
            );
            continue;
          }
          grupo.receita -= abatimento;
          if (grupo.receita === 0n) grupos.delete(key);
        }
      }
    }
    return {
      conferencia,
      grupos: [...grupos.values()],
      pendencias: [...pendencias],
      receitasTransportePorMunicipio: [...receitasTransportePorMunicipio]
        .filter(([, valor]) => valor !== 0n)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([codigoMunicipioOrigem, valor]) => ({
          codigoMunicipioOrigem,
          codigoUfOrigem: codigoMunicipioOrigem.slice(0, 2),
          receita: fromScaledInteger(valor),
        })),
    };
  }

  private async carregarItensReceitaPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
    regimeCompetencia = true,
  ) {
    const dataReceita = this.dataReceitaDocumento(regimeCompetencia);
    return this.database.db
      .select({
        documentoId: documentosFiscais.id,
        numeroDocumento: documentosFiscais.numeroDocumento,
        emitente: documentosFiscais.emitenteCnpjCpf,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        mes: sql<string>`to_char(${dataReceita}, 'YYYY-MM')`,
        documentoTotal: documentosFiscais.valorTotal,
        tipoDocumento: documentosFiscais.tipoDocumento,
        chaveAcesso: documentosFiscais.chaveAcesso,
        chaveCteReferenciado: sql<string | null>`null`,
        municipioPrestador: sql<
          string | null
        >`NULLIF(${documentosFiscais.emitenteDados} ->> 'codMun', '')`,
        cfop: documentosFiscaisItens.cfop,
        cfopXml: sql<string | null>`${cfopApuracaoItem}`,
        codigoMunicipioOrigem: sql<string | null>`null`,
        codigoTributacaoNacional: sql<
          string | null
        >`${documentosFiscais.nfseDados}->>'codigoTributacaoNacional'`,
        codigoNbs: sql<
          string | null
        >`${documentosFiscais.nfseDados}->>'codigoNbs'`,
        itemListaServico: documentosFiscaisItens.itemListaServico,
        cnae: documentosFiscaisItens.cnae,
        issRetido: documentosFiscaisItens.issRetido,
        municipioIncidencia: documentosFiscaisItens.municipioIncidencia,
        csosn: documentosFiscaisItens.csosnIcms,
        cstIcms: documentosFiscaisItens.cstIcms,
        ncm: documentosFiscaisItens.ncm,
        codigoBeneficioFiscal: documentosFiscaisItens.codigoBeneficioFiscal,
        cstPis: documentosFiscaisItens.cstPis,
        cstCofins: documentosFiscaisItens.cstCofins,
        revisaoNecessaria: sql<boolean>`false`,
        tpCte: sql<string | null>`null`,
        indTotal: documentosFiscaisItens.indTotal,
        bruto: documentosFiscaisItens.valorBrutoProduto,
        frete: documentosFiscaisItens.valorFrete,
        seguro: documentosFiscaisItens.valorSeguro,
        desconto: documentosFiscaisItens.valorDesconto,
        outras: documentosFiscaisItens.valorOutrasDespesas,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          eq(documentosFiscaisItens.clienteId, clienteId),
          eq(documentosFiscais.clienteId, clienteId),
          ne(documentosFiscais.tipoDocumento, 'CTE'),
          eq(documentosFiscaisItens.tipoOperacaoEscriturada, 'SAIDA'),
          eq(documentosFiscais.tipoOperacaoEscriturada, 'SAIDA'),
          eq(documentosFiscais.situacao, 'AUTORIZADA'),
          sql`${dataReceita} >= ${inicio}::date`,
          sql`${dataReceita} <= ${fim}::date`,
        ),
      );
  }

  private async carregarLinhasReceitaPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
    regimeCompetencia = true,
  ) {
    const dataReceita = this.dataReceitaDocumento(regimeCompetencia);
    const [itens, ctes] = await Promise.all([
      this.carregarItensReceitaPeriodo(
        clienteId,
        inicio,
        fim,
        regimeCompetencia,
      ),
      this.database.db
        .select({
          documentoId: documentosFiscais.id,
          numeroDocumento: documentosFiscais.numeroDocumento,
          mes: sql<string>`to_char(${dataReceita}, 'YYYY-MM')`,
          documentoTotal: documentosFiscais.valorTotal,
          tipoDocumento: documentosFiscais.tipoDocumento,
          chaveAcesso: documentosFiscais.chaveAcesso,
          chaveCteReferenciado:
            documentosFiscaisCteEscrituracao.chaveCteReferenciado,
          cfop: documentosFiscaisCteEscrituracao.cfop,
          cfopXml: sql<string | null>`${documentosFiscaisCteEscrituracao.cfop}`,
          codigoMunicipioOrigem:
            documentosFiscaisCteEscrituracao.codigoMunicipioOrigem,
          revisaoNecessaria: documentosFiscaisCteEscrituracao.revisaoNecessaria,
          tpCte: documentosFiscaisCteEscrituracao.tpCte,
          bruto: documentosFiscaisCteEscrituracao.valorTotalServico,
          csosn: documentosFiscaisCteEscrituracao.csosnIcms,
          cstIcms: documentosFiscaisCteEscrituracao.cstIcms,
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
          and(
            eq(documentosFiscais.clienteId, clienteId),
            eq(documentosFiscais.tipoDocumento, 'CTE'),
            eq(documentosFiscais.situacao, 'AUTORIZADA'),
            eq(documentosFiscaisCteEscrituracao.escrituravel, true),
            eq(
              documentosFiscaisCteEscrituracao.tipoOperacaoEscriturada,
              'SAIDA',
            ),
            sql`${dataReceita} >= ${inicio}::date`,
            sql`${dataReceita} <= ${fim}::date`,
          ),
        ),
    ]);
    return [
      ...itens,
      ...ctes.map((cte) => ({
        ...cte,
        municipioPrestador: null,
        codigoTributacaoNacional: null,
        codigoNbs: null,
        ncm: null,
        codigoBeneficioFiscal: null,
        codigoProduto: null,
        itemListaServico: null,
        cnae: null,
        issRetido: false,
        municipioIncidencia: null,
        cstPis: null,
        cstCofins: null,
        indTotal: '1',
        frete: null,
        seguro: null,
        desconto: null,
        outras: null,
      })),
    ];
  }

  private dataReceitaDocumento(regimeCompetencia: boolean) {
    const emissao = sql`coalesce(${documentosFiscais.dataEmissaoFiscal}, ${documentosFiscais.dataEmissao}::date)`;
    if (!regimeCompetencia) {
      return sql`CASE WHEN ${documentosFiscais.tipoDocumento} = 'NFSE' THEN ${emissao} ELSE coalesce(${documentosFiscais.competenciaDeclarada}, ${emissao}) END`;
    }
    return sql`coalesce(${documentosFiscais.competenciaDeclarada}, ${emissao})`;
  }

  private async auditarReceitasPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
    competencia: string,
    regimeCompetencia = true,
  ) {
    const dataReceita = this.dataReceitaDocumento(regimeCompetencia);
    const [documentos, itens, historicosManuais] = await Promise.all([
      this.database.db
        .select({
          id: documentosFiscais.id,
          numero: documentosFiscais.numeroDocumento,
          tipoDocumento: documentosFiscais.tipoDocumento,
          chaveAcesso: documentosFiscais.chaveAcesso,
          cteEscrituracaoId: documentosFiscaisCteEscrituracao.id,
          cteEscrituravel: documentosFiscaisCteEscrituracao.escrituravel,
          mes: sql<string>`to_char(${dataReceita}, 'YYYY-MM')`,
          total: documentosFiscais.valorTotal,
        })
        .from(documentosFiscais)
        .innerJoin(clientes, eq(clientes.id, documentosFiscais.clienteId))
        .leftJoin(
          documentosFiscaisCteEscrituracao,
          eq(
            documentosFiscaisCteEscrituracao.documentoFiscalId,
            documentosFiscais.id,
          ),
        )
        .where(
          and(
            eq(documentosFiscais.clienteId, clienteId),
            or(
              eq(documentosFiscais.tipoOperacaoEscriturada, 'SAIDA'),
              and(
                eq(documentosFiscais.tipoDocumento, 'CTE'),
                eq(documentosFiscais.emitenteCnpjCpf, clientes.cnpj),
              ),
            ),
            eq(documentosFiscais.situacao, 'AUTORIZADA'),
            sql`${dataReceita} >= ${inicio}::date`,
            sql`${dataReceita} <= ${fim}::date`,
          ),
        ),
      this.carregarLinhasReceitaPeriodo(
        clienteId,
        inicio,
        fim,
        regimeCompetencia,
      ),
      this.database.db
        .select({
          mes: sql<string>`to_char(${fiscalSimplesHistoricosMensais.competencia}, 'YYYY-MM')`,
        })
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
            sql`${fiscalSimplesHistoricosMensais.competencia} >= ${inicio}::date`,
            sql`${fiscalSimplesHistoricosMensais.competencia} <= ${fim}::date`,
            sql`${fiscalSimplesHistoricosMensais.receitaBruta} IS NOT NULL`,
          ),
        ),
    ]);
    const mesesComReceitaManual = new Set(
      historicosManuais.map((row) => row.mes),
    );
    const porDocumento = new Map<string, typeof itens>();
    for (const item of itens) {
      const grupo = porDocumento.get(item.documentoId) ?? [];
      grupo.push(item);
      porDocumento.set(item.documentoId, grupo);
    }
    const ctesPorChave = new Map(
      itens
        .filter((item) => item.tipoDocumento === 'CTE')
        .map((item) => [item.chaveAcesso, item] as const),
    );
    const pendencias: string[] = [];
    let bonificacoes = 0n;
    let demais = 0n;
    for (const documento of documentos) {
      if (
        documento.mes !== competencia &&
        regimeCompetencia &&
        mesesComReceitaManual.has(documento.mes)
      )
        continue;
      const linhas = porDocumento.get(documento.id) ?? [];
      if (linhas.length === 0) {
        if (documento.tipoDocumento === 'CTE') {
          if (!documento.cteEscrituracaoId) {
            pendencias.push(
              `CT-e ${documento.numero} (${documento.mes}) sem linha de escrituração. Reprocesse o XML antes de apurar o Simples.`,
            );
          } else if (documento.cteEscrituravel) {
            pendencias.push(
              `CT-e ${documento.numero} (${documento.mes}) não entrou na receita. Revise o sentido da escrituração e o CFOP.`,
            );
          }
          continue;
        }
        pendencias.push(
          `Nota ${documento.numero} (${documento.mes}) sem itens fiscais para avaliar a receita.`,
        );
        continue;
      }
      let totalElegivel = 0n;
      let somenteReceita = true;
      for (const linha of linhas) {
        if (linha.tipoDocumento === 'CTE' && linha.tpCte === '2') {
          const referenciado = linha.chaveCteReferenciado
            ? ctesPorChave.get(linha.chaveCteReferenciado)
            : null;
          if (!referenciado || referenciado.mes !== linha.mes) {
            pendencias.push(
              `CT-e ${documento.numero} (${documento.mes}): a anulação referencia prestação fora da competência. Revise o ajuste de receita.`,
            );
          }
        }
        if (linha.tipoDocumento === 'CTE' && linha.revisaoNecessaria) {
          pendencias.push(
            `CT-e ${documento.numero} (${documento.mes}) requer revisão fiscal.`,
          );
        }
        if (linha.indTotal !== '1') {
          somenteReceita = false;
          continue;
        }
        const cfop = linha.cfopXml ?? linha.cfop;
        const classificacao = classificarOperacaoSimples(
          linha.tipoDocumento,
          cfop,
        );
        const valor = valorReceitaSimples(linha);
        if (
          classificacao === 'REVISAR' ||
          (classificacao === 'RECEITA' &&
            valor < 0n &&
            linha.tipoDocumento !== 'CTE')
        ) {
          pendencias.push(
            `Nota ${documento.numero} (${documento.mes}): CFOP ${cfop ?? 'ausente'} ou valor líquido requer conferência.`,
          );
          somenteReceita = false;
        } else if (classificacao === 'RECEITA') {
          totalElegivel += valor;
        } else {
          somenteReceita = false;
          if (documento.mes === competencia && valor > 0n) {
            if (/^[567]91[01]$/.test(cfop)) bonificacoes += valor;
            else demais += valor;
          }
        }
      }
      if (
        somenteReceita &&
        (documento.tipoDocumento === 'CTE' && linhas[0]?.tpCte === '2'
          ? -totalElegivel !== toScaledInteger(documento.total)
          : totalElegivel !== toScaledInteger(documento.total))
      ) {
        pendencias.push(
          `Nota ${documento.numero} (${documento.mes}): itens de receita (${fromScaledInteger(totalElegivel)}) divergem do total da nota (${documento.total}). Confira tributos e parcelas antes de fechar.`,
        );
      }
    }
    const pendenciasUnicas = [...new Set(pendencias)];
    return {
      pendencias:
        pendenciasUnicas.length > 20
          ? [
              ...pendenciasUnicas.slice(0, 20),
              `Há mais ${pendenciasUnicas.length - 20} pendências documentais. Revise o histórico fiscal.`,
            ]
          : pendenciasUnicas,
      bonificacoesExcluidas: fromScaledInteger(bonificacoes),
      operacoesSemReceitaExcluidas: fromScaledInteger(demais),
    };
  }

  private async carregarFolha12m(
    clienteId: string,
    competencia: string,
    dataAberturaCnpj?: string | null,
  ) {
    const meses = mesesAnteriores(competencia.slice(0, 7), 12);
    const mesAbertura = dataAberturaCnpj?.slice(0, 7);
    const inicio = `${mesAbertura && mesAbertura > meses[0] ? mesAbertura : meses[0]}-01`;
    const fim = `${meses[meses.length - 1]}-01`;
    return this.carregarFolhaPeriodo(clienteId, inicio, fim);
  }

  private async carregarFolhaPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
  ) {
    const [automaticas, manuais] = await Promise.all([
      this.carregarFolhasAutomaticasPeriodo(clienteId, inicio, fim),
      this.database.db
        .select({
          mes: sql<string>`to_char(${fiscalSimplesHistoricosMensais.competencia}, 'YYYY-MM')`,
          valor: fiscalSimplesHistoricosMensais.folhaSalariosEncargos,
        })
        .from(fiscalSimplesHistoricosMensais)
        .where(
          and(
            eq(fiscalSimplesHistoricosMensais.clienteId, clienteId),
            sql`${fiscalSimplesHistoricosMensais.competencia} >= ${inicio}`,
            sql`${fiscalSimplesHistoricosMensais.competencia} <= ${fim}`,
            sql`${fiscalSimplesHistoricosMensais.folhaSalariosEncargos} IS NOT NULL`,
          ),
        ),
    ]);
    const porMes = new Map(automaticas.map((row) => [row.mes, row.valor]));
    for (const manual of manuais) {
      if (manual.valor != null) porMes.set(manual.mes, manual.valor);
    }
    return {
      valor: fromScaledInteger(
        [...porMes.values()].reduce(
          (sum, valor) => sum + toScaledInteger(valor),
          0n,
        ),
      ),
      origem:
        manuais.length > 0
          ? 'HISTORICO_MANUAL_COM_SOBRESCRITA_POR_COMPETENCIA'
          : 'FOLHAS_PAGAMENTO_TOTAL_BRUTO_MAIS_FGTS',
    };
  }

  private async carregarReceitasAutomaticasPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
    regimeCompetencia = true,
    abatimentosPorMes?: AbatimentosPorMes,
  ) {
    const consolidada = await this.carregarReceitaConsolidadaPeriodo(
      clienteId,
      inicio,
      fim,
      regimeCompetencia,
      abatimentosPorMes,
    );
    return consolidada.map((mes) => ({
      mes: mes.mes,
      valor: fromScaledInteger(mes.receita),
    }));
  }
  private async carregarReceitaConsolidadaPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
    regimeCompetencia = true,
    abatimentosPorMes?: AbatimentosPorMes,
  ) {
    const ultimoDia = new Date(`${fim.slice(0, 7)}-01T00:00:00.000Z`);
    ultimoDia.setUTCMonth(ultimoDia.getUTCMonth() + 1);
    ultimoDia.setUTCDate(0);
    const rows = await this.carregarLinhasReceitaPeriodo(
      clienteId,
      inicio,
      ultimoDia.toISOString().slice(0, 10),
      regimeCompetencia,
    );
    return consolidarReceitaMensal(rows, abatimentosPorMes);
  }
  private async carregarFolhasAutomaticasPeriodo(
    clienteId: string,
    inicio: string,
    fim: string,
  ) {
    return this.database.db
      .select({
        mes: sql<string>`to_char(to_date('01/' || ${folhasPagamento.competencia}, 'DD/MM/YYYY'), 'YYYY-MM')`,
        valor: sql<string>`coalesce(sum(${folhasPagamento.totalBruto} + ${folhasPagamento.totalFgts}), 0)::text`,
      })
      .from(folhasPagamento)
      .where(
        and(
          eq(folhasPagamento.clienteId, clienteId),
          sql`to_date('01/' || ${folhasPagamento.competencia}, 'DD/MM/YYYY') >= ${inicio}`,
          sql`to_date('01/' || ${folhasPagamento.competencia}, 'DD/MM/YYYY') <= ${fim}`,
        ),
      )
      .groupBy(
        sql`to_date('01/' || ${folhasPagamento.competencia}, 'DD/MM/YYYY')`,
      );
  }

  private async carregarBeneficios(uf: string | null) {
    if (!uf) return [];
    return this.database.db
      .select()
      .from(fiscalSimplesBeneficios)
      .where(
        and(
          eq(fiscalSimplesBeneficios.uf, uf),
          eq(fiscalSimplesBeneficios.atual, true),
          eq(fiscalSimplesBeneficios.ativo, true),
        ),
      );
  }

  private async carregarSublimite(uf: string | null, ano: string) {
    if (!uf)
      throw new UnprocessableEntityException({
        code: 'SIMPLES_UF_NAO_INFORMADA',
        message: 'Informe a UF da empresa para apurar o ICMS/ISS no DAS.',
      });
    const [row] = await this.database.db
      .select({ valor: fiscalSimplesSublimites.valorSublimite })
      .from(fiscalSimplesSublimites)
      .where(
        and(
          eq(fiscalSimplesSublimites.uf, uf),
          eq(fiscalSimplesSublimites.anoVigencia, Number(ano)),
          eq(fiscalSimplesSublimites.ativo, true),
        ),
      )
      .limit(1);
    if (!row)
      throw new UnprocessableEntityException({
        code: 'SIMPLES_SUBLIMITE_NAO_CONFIGURADO',
        message: `Configure o sublimite do Simples para ${uf}/${ano}.`,
      });
    return { valor: row.valor, origem: 'TABELA_SUBLIMITE_UF_ANO' };
  }

  private async carregarAnexosCalculo(tabelaId: string) {
    const rows = await this.database.db
      .select({
        anexo: fiscalSimplesAnexos.anexo,
        faixa: fiscalSimplesFaixas.faixa,
        rbt12De: fiscalSimplesFaixas.rbt12De,
        rbt12Ate: fiscalSimplesFaixas.rbt12Ate,
        aliquotaNominal: fiscalSimplesFaixas.aliquotaNominal,
        parcelaDeduzir: fiscalSimplesFaixas.parcelaDeduzir,
        percentualIrpj: fiscalSimplesFaixas.percentualIrpj,
        percentualCsll: fiscalSimplesFaixas.percentualCsll,
        percentualCofins: fiscalSimplesFaixas.percentualCofins,
        percentualPis: fiscalSimplesFaixas.percentualPis,
        percentualCpp: fiscalSimplesFaixas.percentualCpp,
        percentualIpi: fiscalSimplesFaixas.percentualIpi,
        percentualIcms: fiscalSimplesFaixas.percentualIcms,
        percentualIss: fiscalSimplesFaixas.percentualIss,
      })
      .from(fiscalSimplesAnexos)
      .innerJoin(
        fiscalSimplesFaixas,
        eq(fiscalSimplesFaixas.anexoId, fiscalSimplesAnexos.id),
      )
      .where(eq(fiscalSimplesAnexos.tabelaId, tabelaId))
      .orderBy(asc(fiscalSimplesAnexos.anexo), asc(fiscalSimplesFaixas.faixa));
    const result = new Map<SimplesAnexo, SimplesFaixaCalculo[]>();
    for (const row of rows) {
      const anexo = row.anexo as SimplesAnexo;
      const faixas = result.get(anexo) ?? [];
      faixas.push({
        faixa: row.faixa,
        rbt12De: row.rbt12De,
        rbt12Ate: row.rbt12Ate,
        aliquotaNominal: row.aliquotaNominal,
        parcelaDeduzir: row.parcelaDeduzir,
        partilha: {
          irpj: row.percentualIrpj,
          csll: row.percentualCsll,
          cofins: row.percentualCofins,
          pis: row.percentualPis,
          cpp: row.percentualCpp,
          ipi: row.percentualIpi,
          icms: row.percentualIcms,
          iss: row.percentualIss,
        },
      });
      result.set(anexo, faixas);
    }
    return result;
  }

  private async carregarAnexos(tabelaId: string) {
    const anexos = await this.database.db
      .select()
      .from(fiscalSimplesAnexos)
      .where(eq(fiscalSimplesAnexos.tabelaId, tabelaId))
      .orderBy(asc(fiscalSimplesAnexos.anexo));
    if (anexos.length === 0) return [];

    const faixas = await this.database.db
      .select()
      .from(fiscalSimplesFaixas)
      .where(
        inArray(
          fiscalSimplesFaixas.anexoId,
          anexos.map((anexo) => anexo.id),
        ),
      )
      .orderBy(asc(fiscalSimplesFaixas.faixa));
    const faixasPorAnexo = new Map<string, typeof faixas>();
    for (const faixa of faixas) {
      const grupo = faixasPorAnexo.get(faixa.anexoId) ?? [];
      grupo.push(faixa);
      faixasPorAnexo.set(faixa.anexoId, grupo);
    }

    return anexos.map((anexo) => ({
      id: anexo.id,
      anexo: anexo.anexo,
      descricao: anexo.descricao,
      tipo_atividade: anexo.tipoAtividade,
      permite_fator_r: anexo.permiteFatorR,
      recolhe_cpp_no_das: anexo.recolheCppNoDas,
      faixas: faixasPorAnexo.get(anexo.id) ?? [],
    }));
  }

  private async carregarItens(apuracaoId: string) {
    return this.database.db
      .select()
      .from(fiscalSimplesApuracaoItens)
      .where(eq(fiscalSimplesApuracaoItens.apuracaoId, apuracaoId))
      .orderBy(
        asc(fiscalSimplesApuracaoItens.anexo),
        asc(fiscalSimplesApuracaoItens.segregacao),
      );
  }

  private async carregarResposta(
    apuracao: typeof fiscalSimplesApuracoes.$inferSelect,
  ) {
    const itens = await this.carregarItens(apuracao.id);
    const sublimite =
      (apuracao.memoriaCalculo.sublimiteEstadual as string | undefined) ??
      '3600000.00';
    return {
      id: apuracao.id,
      cliente_id: apuracao.clienteId,
      tabela_id: apuracao.tabelaId,
      competencia: apuracao.competencia,
      versao: apuracao.versao,
      status: apuracao.status,
      motor_versao_atual: SIMPLES_MOTOR_VERSAO,
      corrente: apuracao.corrente,
      rbt12: apuracao.rbt12,
      rbt12_proporcional: apuracao.rbt12Proporcional,
      receita_bruta_mes: apuracao.receitaBrutaMes,
      folha_salarios_12m: apuracao.folhaSalarios12m,
      fator_r: apuracao.fatorR,
      valor_total_das: apuracao.valorTotalDas,
      excedeu_sublimite:
        typeof apuracao.memoriaCalculo.impedidoIcmsIss === 'boolean'
          ? apuracao.memoriaCalculo.impedidoIcmsIss
          : toScaledInteger(apuracao.rbt12) > toScaledInteger(sublimite),
      sublimite_estadual: sublimite,
      fechamento_id: apuracao.fechamentoId,
      guia_id: apuracao.guiaId,
      origens: apuracao.origens,
      memoria_calculo: apuracao.memoriaCalculo,
      itens: itens.map((item) => ({
        anexo: item.anexo,
        faixa_enquadrada: item.faixaEnquadrada,
        aliquota_nominal: item.aliquotaNominal,
        parcela_deduzir: item.parcelaDeduzir,
        aliquota_efetiva: item.aliquotaEfetiva,
        receita_bruta_atividade: item.receitaBrutaAtividade,
        segregacao: item.segregacao,
        aliquota_efetiva_apos_deducoes: item.aliquotaEfetivaAposDeducoes,
        valor_devido: item.valorDevido,
        tributos_partilhados: item.tributosPartilhados,
      })),
    };
  }

  private competencia(value: string) {
    return this.competenciaRange(value).competencia;
  }

  private competenciaRange(value: string) {
    try {
      return parseCompetenciaMensal(value);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Competência inválida.',
      );
    }
  }
}

function toItemResponse(item: SimplesItemCalculoResult) {
  return {
    anexo: item.anexo,
    faixa_enquadrada: item.faixaEnquadrada,
    aliquota_nominal: item.aliquotaNominal,
    parcela_deduzir: item.parcelaDeduzir,
    aliquota_efetiva: item.aliquotaEfetiva,
    receita_bruta_atividade: item.receitaBrutaAtividade,
    segregacao: item.segregacao,
    aliquota_efetiva_apos_deducoes: item.aliquotaEfetivaAposDeducoes,
    valor_devido: item.valorDevido,
    tributos_partilhados: item.tributosPartilhados,
    deducoes: item.deducoes,
  };
}

export function anexoPorCfop(cfop: string): SimplesAnexo {
  const operacao = cfop.slice(1);
  if (/^(101|103|105|109|111|116|118|122|124|125)$/.test(operacao))
    return 'ANEXO_II';
  if (/^(351|352|353|354|355|356|357|358|359|360)$/.test(operacao))
    return 'ANEXO_III';
  return 'ANEXO_I';
}

function chaveVendaDevolvida(
  tipoDocumento: string,
  cfop: string | null,
  item: Parameters<typeof segregacaoMercadoriaSimples>[1],
): string | null {
  if (
    (tipoDocumento !== 'NFE' && tipoDocumento !== 'NFCE') ||
    !cfop ||
    !/^[56]/.test(cfop) ||
    classificarOperacaoSimples(tipoDocumento, cfop) !== 'RECEITA'
  )
    return null;
  const anexo = anexoPorCfop(cfop);
  if (anexo !== 'ANEXO_I' && anexo !== 'ANEXO_II') return null;
  const { st, monofasico, indicio } = segregacaoMercadoriaSimples(cfop, item);
  return chaveMercadoriaSimples(anexo, st, monofasico, indicio);
}

/**
 * Classificação de serviços municipais para o Simples. O Anexo V é usado
 * como marcador das atividades sujeitas ao Fator R e é resolvido para III/V
 * depois que a folha e a RBT12 da competência estiverem disponíveis.
 */
export function anexoPorServico(
  itemListaServico: string | null,
  cnae: string | null,
): SimplesAnexo {
  const { regra } = classificarServicoSimples({ itemListaServico, cnae });
  return regra === 'FATOR_R' ? 'ANEXO_V' : regra;
}

export function vencimentoDas(competencia: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(competencia);
  if (!match) throw new BadRequestException('Competência inválida.');
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]), 20));
  while (!isDiaUtilBancario(date)) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function isDiaUtilBancario(date: Date) {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const key = `${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  return !new Set([
    '01-01',
    '04-21',
    '05-01',
    '09-07',
    '10-12',
    '11-02',
    '11-15',
    '11-20',
    '12-25',
  ]).has(key);
}

export function mesesAnteriores(
  competencia: string,
  quantidade: number,
): string[] {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(competencia);
  if (!match) throw new BadRequestException('Competência inválida.');
  const indiceBase = Number(match[1]) * 12 + Number(match[2]) - 1;
  return Array.from({ length: quantidade }, (_, index) => {
    const indice = indiceBase - quantidade + index;
    const ano = Math.floor(indice / 12);
    const mes = (indice % 12) + 1;
    return `${ano}-${String(mes).padStart(2, '0')}`;
  });
}

export function proximaCompetencia(competencia: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(competencia);
  if (!match) throw new BadRequestException('Competência inválida.');
  const indice = Number(match[1]) * 12 + Number(match[2]);
  return `${Math.floor(indice / 12)}-${String((indice % 12) + 1).padStart(2, '0')}`;
}
