import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  like,
  lte,
  ne,
  or,
  sql,
  type SQL,
  isNull,
  isNotNull,
} from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  clientes,
  eventosAuditoria,
  financeiroBaixas,
  financeiroContratos,
  financeiroContratosItens,
  financeiroFaturas,
  financeiroLancamentos,
  financeiroTiposLancamento,
} from '../../database/schema';
import { AppLogger } from '../../common/logger.service';
import { MailService } from '../../mail/mail.service';
import { normalizarModulos } from '../../clientes/clientes.modulos';
import { getBahiaDate } from '../../common/document-status';
import type { PaginationParams } from '../../common/types';
import {
  calcularVencimento,
  competenciaNaVigencia,
  derivarStatusFatura,
  fromCents,
  isUniqueViolation,
  isValidCivilDate,
  principalAbatidoCents,
  saldoAbertoSql,
  toCents,
  competenciaDeData,
  competenciaIndex,
} from '../financeiro.utils';
import type {
  CancelarFaturaDto,
  ExcluirMovimentacaoDto,
  FiltroFaturasDto,
  GerarFaturaAvulsaDto,
  GerarFaturasLoteDto,
} from '../dto/fatura.dto';
import { estadoNaCompetencia } from '../contrato-historico';

type Database = DatabaseService['db'];
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type LancamentoNovo = typeof financeiroLancamentos.$inferInsert;

export const TIPO_MENSALIDADE = 'MENSALIDADE';
export const TIPO_ENCERRAMENTO = 'ENCERRAMENTO_EXERCICIO';
const ACAO_MOVIMENTACAO_EXCLUIDA = 'FINANCEIRO_MOVIMENTACAO_EXCLUIDA';
const ENTIDADE_COMPETENCIA = 'FINANCEIRO_COMPETENCIA';

const descricaoMensalidade = (competencia: string) =>
  `Honorários contábeis - ${competencia}`;
const descricaoDecimoTerceiro = (competencia: string) =>
  `Encerramento de exercício (13º) - ${competencia}`;

export interface ResumoGeracaoFaturas {
  totalProcessados: number;
  totalGeradas: number;
  totalPuladas: number;
  totalFalhas: number;
  faturasIds: string[];
}

interface ItemCalculo {
  natureza: string;
  valor: string;
}

function cobraDecimoTerceiro(
  contrato:
    | Pick<
        typeof financeiroContratos.$inferSelect,
        'gera13o' | 'mes13o' | 'valorMensalidade'
      >
    | undefined,
  competencia: string,
): boolean {
  return (
    !!contrato?.gera13o &&
    contrato.mes13o === Number(competencia.slice(0, 2)) &&
    toCents(contrato.valorMensalidade) > 0
  );
}

function totalizar(itens: ItemCalculo[]) {
  let bruto = 0;
  let descontos = 0;
  for (const item of itens) {
    if (item.natureza === 'CREDITO') descontos += toCents(item.valor);
    else bruto += toCents(item.valor);
  }
  return { bruto, descontos, liquido: Math.max(0, bruto - descontos) };
}

@Injectable()
export class FinanceiroFaturasService {
  constructor(
    private readonly database: DatabaseService,
    private readonly logger: AppLogger,
    @Optional() private readonly mail?: MailService,
  ) {}

  private get db() {
    return this.database.db;
  }

  // ───────────────────────────── Geração em lote ─────────────────────────────

  async gerarFaturasCompetencia(
    dto: GerarFaturasLoteDto,
    userId?: string,
    requestId?: string,
    fechamentoEm?: string,
  ): Promise<ResumoGeracaoFaturas> {
    const [mesStr, anoStr] = dto.competencia.split('/');
    if (
      !mesStr ||
      !anoStr ||
      !/^(0[1-9]|1[0-2])\/[0-9]{4}$/.test(dto.competencia)
    ) {
      throw new BadRequestException('Competência inválida. Use MM/AAAA.');
    }
    const hoje = getBahiaDate();
    const elegiveis = await this.resolverClientesElegiveis(
      dto.competencia,
      dto.clienteIds,
    );

    const resumo: ResumoGeracaoFaturas = {
      totalProcessados: 0,
      totalGeradas: 0,
      totalPuladas: 0,
      totalFalhas: 0,
      faturasIds: [],
    };

    for (const { clienteId } of elegiveis) {
      resumo.totalProcessados += 1;

      try {
        const faturasIds = await this.db.transaction((tx) =>
          this.gerarFaturasCliente(
            tx,
            clienteId,
            dto.competencia,
            hoje,
            userId,
            fechamentoEm,
          ),
        );
        if (!faturasIds.length) resumo.totalPuladas += 1;
        resumo.totalGeradas += faturasIds.length;
        resumo.faturasIds.push(...faturasIds);
        for (const id of faturasIds) void this.notificarFaturaDisponivel(id);
      } catch (error) {
        if (isUniqueViolation(error)) {
          // Outra execução concorrente gerou a fatura: idempotência preservada.
          resumo.totalPuladas += 1;
          continue;
        }
        resumo.totalFalhas += 1;
        this.logger.error('financeiro_fatura_falha', error, {
          requestId,
          operation: 'gerar_faturas_competencia',
          entityType: 'CLIENTE',
          entityId: clienteId,
          competencia: dto.competencia,
        });
      }
    }

    this.logger.info('financeiro_faturas_geradas', {
      requestId,
      userId,
      operation: 'gerar_faturas_competencia',
      competencia: dto.competencia,
      totalProcessados: resumo.totalProcessados,
      totalGeradas: resumo.totalGeradas,
      totalPuladas: resumo.totalPuladas,
      totalFalhas: resumo.totalFalhas,
    });
    return resumo;
  }

  /**
   * Pré-gera as faturas da competência corrente dos contratos cujo dia de
   * fechamento é hoje (ou, no último dia do mês, os com fechamento posterior).
   */
  async gerarFaturasFechamentoDoDia(
    hoje = getBahiaDate(),
    requestId?: string,
  ): Promise<ResumoGeracaoFaturas & { competencia: string }> {
    const ano = Number(hoje.slice(0, 4));
    const mes = Number(hoje.slice(5, 7));
    const dia = Number(hoje.slice(8, 10));
    const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const competencia = `${hoje.slice(5, 7)}/${hoje.slice(0, 4)}`;

    const cadastrados = await this.db.select().from(financeiroContratos);
    const contratos: Array<{ clienteId: string }> = [];
    for (const cadastrado of cadastrados) {
      const estado = await estadoNaCompetencia(
        this.db,
        cadastrado.id,
        competencia,
      );
      const vigente = estado?.contrato ?? cadastrado;
      if (
        vigente.ativo &&
        (vigente.diaFechamento === dia ||
          (dia === ultimoDia && vigente.diaFechamento > dia))
      )
        contratos.push({ clienteId: cadastrado.clienteId });
    }

    if (contratos.length === 0) {
      return {
        competencia,
        totalProcessados: 0,
        totalGeradas: 0,
        totalPuladas: 0,
        totalFalhas: 0,
        faturasIds: [],
      };
    }
    const resumo = await this.gerarFaturasCompetencia(
      { competencia, clienteIds: contratos.map((c) => c.clienteId) },
      undefined,
      requestId,
      hoje,
    );
    return { competencia, ...resumo };
  }

  /** Clientes elegíveis que ainda têm alguma cobrança a gerar na competência. */
  async contarClientesSemFatura(competencia: string): Promise<number> {
    const elegiveis = await this.resolverClientesElegiveis(competencia);
    if (elegiveis.length === 0) return 0;
    const faturadas = await this.buscarFaturasAtivas(
      this.db,
      competencia,
      elegiveis.map(({ clienteId }) => clienteId),
    );
    const regulares = new Set<string>();
    const decimosTerceiros = new Set<string>();
    for (const fatura of faturadas) {
      if (fatura.tipo === 'REGULAR') regulares.add(fatura.clienteId);
      if (fatura.cobreDecimoTerceiro) decimosTerceiros.add(fatura.clienteId);
    }
    return elegiveis.filter(
      ({ clienteId, temDecimoTerceiro }) =>
        !regulares.has(clienteId) ||
        (temDecimoTerceiro && !decimosTerceiros.has(clienteId)),
    ).length;
  }

  private buscarFaturasAtivas(
    db: Database | Tx,
    competencia: string,
    clienteIds: string[],
  ) {
    // Cobranças antigas podem conter o 13º na fatura regular.
    const lancamentoDecimoTerceiro = db
      .select({ id: financeiroLancamentos.id })
      .from(financeiroLancamentos)
      .innerJoin(
        financeiroTiposLancamento,
        eq(
          financeiroLancamentos.tipoLancamentoId,
          financeiroTiposLancamento.id,
        ),
      )
      .where(
        and(
          eq(financeiroLancamentos.faturaId, financeiroFaturas.id),
          eq(financeiroLancamentos.status, 'FATURADO'),
          eq(financeiroLancamentos.natureza, 'DEBITO'),
          isNull(financeiroLancamentos.contratoItemId),
          eq(financeiroTiposLancamento.codigo, TIPO_ENCERRAMENTO),
        ),
      );
    return db
      .select({
        clienteId: financeiroFaturas.clienteId,
        tipo: financeiroFaturas.tipo,
        cobreDecimoTerceiro: sql<boolean>`
          ${financeiroFaturas.tipo} = 'DECIMO_TERCEIRO' OR EXISTS (${lancamentoDecimoTerceiro})
        `,
      })
      .from(financeiroFaturas)
      .where(
        and(
          eq(financeiroFaturas.competencia, competencia),
          ne(financeiroFaturas.status, 'CANCELADA'),
          inArray(financeiroFaturas.clienteId, clienteIds),
        ),
      );
  }

  private async resolverClientesElegiveis(
    competencia: string,
    clienteIds?: string[],
  ) {
    const filtroClientes = clienteIds?.length
      ? inArray(clientes.id, clienteIds)
      : undefined;

    const comContrato = this.db
      .select({ id: financeiroContratos.clienteId })
      .from(financeiroContratos);
    const comPendentes = this.db
      .select({ id: financeiroLancamentos.clienteId })
      .from(financeiroLancamentos)
      .where(
        and(
          eq(financeiroLancamentos.competencia, competencia),
          eq(financeiroLancamentos.status, 'PENDENTE'),
        ),
      );

    const rows = await this.db
      .select({ id: clientes.id })
      .from(clientes)
      .where(
        and(
          eq(clientes.suspenso, false),
          filtroClientes,
          or(
            inArray(clientes.id, comContrato),
            inArray(clientes.id, comPendentes),
          ),
        ),
      )
      .orderBy(asc(clientes.razaoSocial));
    const elegiveis: { clienteId: string; temDecimoTerceiro: boolean }[] = [];
    for (const row of rows) {
      const [pendente] = await this.db
        .select({ id: financeiroLancamentos.id })
        .from(financeiroLancamentos)
        .where(
          and(
            eq(financeiroLancamentos.clienteId, row.id),
            eq(financeiroLancamentos.competencia, competencia),
            eq(financeiroLancamentos.status, 'PENDENTE'),
          ),
        )
        .limit(1);
      const [atual] = await this.db
        .select()
        .from(financeiroContratos)
        .where(eq(financeiroContratos.clienteId, row.id))
        .limit(1);
      const estado = atual
        ? await estadoNaCompetencia(this.db, atual.id, competencia)
        : null;
      const vigente = estado?.contrato ?? atual;
      if (
        !vigente?.ativo ||
        (vigente.dataInicio &&
          competenciaIndex(competencia) <
            competenciaIndex(competenciaDeData(vigente.dataInicio)))
      ) {
        if (pendente)
          elegiveis.push({ clienteId: row.id, temDecimoTerceiro: false });
        continue;
      }
      if (pendente || toCents(vigente.valorMensalidade) > 0) {
        elegiveis.push({
          clienteId: row.id,
          temDecimoTerceiro: cobraDecimoTerceiro(vigente, competencia),
        });
        continue;
      }
      const itens: Array<{
        ativo: boolean;
        competenciaInicio: string | null;
        competenciaFim: string | null;
      }> =
        estado?.itens ??
        (await this.db
          .select()
          .from(financeiroContratosItens)
          .where(
            and(
              eq(financeiroContratosItens.contratoId, vigente.id),
              isNull(financeiroContratosItens.removidoEm),
            ),
          ));
      if (
        itens.some(
          (item) =>
            item.ativo &&
            competenciaNaVigencia(
              competencia,
              item.competenciaInicio,
              item.competenciaFim,
            ),
        )
      )
        elegiveis.push({ clienteId: row.id, temDecimoTerceiro: false });
    }
    return elegiveis;
  }

  private async obterTiposPorCodigo(tx: Tx, codigos: string[]) {
    const rows = await tx
      .select()
      .from(financeiroTiposLancamento)
      .where(inArray(financeiroTiposLancamento.codigo, codigos));
    return new Map(rows.map((row) => [row.codigo, row]));
  }

  private async gerarFaturasCliente(
    tx: Tx,
    clienteId: string,
    competencia: string,
    hoje: string,
    userId?: string,
    fechamentoEm?: string,
  ): Promise<string[]> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`financeiro_contrato:${clienteId}`}))`,
    );

    const [cadastrado] = await tx
      .select()
      .from(financeiroContratos)
      .where(eq(financeiroContratos.clienteId, clienteId))
      .limit(1);
    const estado = cadastrado
      ? await estadoNaCompetencia(tx, cadastrado.id, competencia)
      : null;
    const efetivo = estado?.contrato ?? cadastrado;
    const contrato =
      efetivo?.ativo &&
      (!efetivo.dataInicio ||
        competenciaIndex(competencia) >=
          competenciaIndex(competenciaDeData(efetivo.dataInicio)))
        ? efetivo
        : undefined;
    if (fechamentoEm) {
      const dia = Number(fechamentoEm.slice(8, 10));
      const ultimoDia = new Date(
        Date.UTC(
          Number(fechamentoEm.slice(0, 4)),
          Number(fechamentoEm.slice(5, 7)),
          0,
        ),
      ).getUTCDate();
      if (
        !contrato ||
        !(
          contrato.diaFechamento === dia ||
          (dia === ultimoDia && contrato.diaFechamento > dia)
        )
      )
        return [];
    }

    const ativas = await this.buscarFaturasAtivas(tx, competencia, [clienteId]);
    const gerarRegular = !ativas.some((f) => f.tipo === 'REGULAR');
    const temDecimoTerceiro = cobraDecimoTerceiro(contrato, competencia);
    const gerarDecimoTerceiro =
      temDecimoTerceiro && !ativas.some((f) => f.cobreDecimoTerceiro);
    if (!gerarRegular && !gerarDecimoTerceiro) return [];

    const pendentes = await tx
      .select()
      .from(financeiroLancamentos)
      .where(
        and(
          eq(financeiroLancamentos.clienteId, clienteId),
          eq(financeiroLancamentos.competencia, competencia),
          eq(financeiroLancamentos.status, 'PENDENTE'),
        ),
      )
      .for('update');

    const mensalidadeCents = toCents(contrato?.valorMensalidade);
    const gerarMensalidade = gerarRegular && mensalidadeCents > 0;
    const tipos = await this.obterTiposPorCodigo(tx, [
      ...(gerarMensalidade ? [TIPO_MENSALIDADE] : []),
      ...(temDecimoTerceiro ? [TIPO_ENCERRAMENTO] : []),
    ]);
    const encerramento = tipos.get(TIPO_ENCERRAMENTO);
    const ehDecimoTerceiro = (l: LancamentoNovo) =>
      l.tipoLancamentoId === encerramento?.id &&
      !l.contratoItemId &&
      l.natureza === 'DEBITO';
    const base = {
      clienteId,
      competencia,
      natureza: 'DEBITO',
      valor: fromCents(mensalidadeCents),
      dataLancamento: hoje,
      status: 'PENDENTE',
      criadoPor: userId ?? null,
    };
    const automaticos: LancamentoNovo[] = [];
    if (gerarMensalidade) {
      const mensalidade = tipos.get(TIPO_MENSALIDADE);
      if (!mensalidade) {
        throw new BadRequestException(
          'Tipo de lançamento MENSALIDADE não cadastrado. Execute o seed financeiro.',
        );
      }
      if (!pendentes.some((l) => l.tipoLancamentoId === mensalidade.id)) {
        automaticos.push({
          ...base,
          tipoLancamentoId: mensalidade.id,
          descricao: descricaoMensalidade(competencia),
        });
      }
    }

    const fixosVigentes: LancamentoNovo[] = [];
    if (contrato) {
      const fixos = estado
        ? estado.itens
            .filter((item) => item.ativo)
            .map((item) => ({ item, natureza: item.natureza }))
        : await tx
            .select({
              item: financeiroContratosItens,
              natureza: financeiroTiposLancamento.natureza,
            })
            .from(financeiroContratosItens)
            .innerJoin(
              financeiroTiposLancamento,
              eq(
                financeiroTiposLancamento.id,
                financeiroContratosItens.tipoLancamentoId,
              ),
            )
            .where(
              and(
                eq(financeiroContratosItens.contratoId, contrato.id),
                eq(financeiroContratosItens.ativo, true),
                isNull(financeiroContratosItens.removidoEm),
              ),
            )
            .orderBy(asc(financeiroContratosItens.criadoEm));
      for (const { item, natureza } of fixos) {
        if (
          !competenciaNaVigencia(
            competencia,
            item.competenciaInicio,
            item.competenciaFim,
          )
        ) {
          continue;
        }
        fixosVigentes.push({
          clienteId,
          competencia,
          tipoLancamentoId: item.tipoLancamentoId,
          contratoItemId: item.id,
          descricao: item.descricao,
          natureza,
          valor: item.valor,
          dataLancamento: hoje,
          status: 'PENDENTE',
          criadoPor: userId ?? null,
        });
      }
    }

    const dadosFatura = {
      clienteId,
      competencia,
      dataEmissao: hoje,
      dataVencimento: calcularVencimento(
        competencia,
        contrato?.diaVencimento ?? 10,
      ),
      criadoPor: userId ?? null,
    };
    const ids: string[] = [];
    if (gerarRegular) {
      const id = await this.persistirFatura(
        tx,
        { ...dadosFatura, tipo: 'REGULAR' },
        pendentes.filter((l) => !ehDecimoTerceiro(l)),
        [
          ...automaticos,
          ...fixosVigentes.filter(
            (fixo) =>
              !pendentes.some((l) => l.contratoItemId === fixo.contratoItemId),
          ),
        ],
      );
      if (id) ids.push(id);
    }
    if (gerarDecimoTerceiro) {
      if (!encerramento) {
        throw new BadRequestException(
          'Tipo de lançamento ENCERRAMENTO_EXERCICIO não cadastrado. Execute o seed financeiro.',
        );
      }
      const pendentesDecimoTerceiro = pendentes.filter(ehDecimoTerceiro);
      const itensDecimoTerceiro = [...fixosVigentes];
      if (!pendentesDecimoTerceiro.length) {
        itensDecimoTerceiro.unshift({
          ...base,
          tipoLancamentoId: encerramento.id,
          descricao: descricaoDecimoTerceiro(competencia),
        });
      }
      const id = await this.persistirFatura(
        tx,
        { ...dadosFatura, tipo: 'DECIMO_TERCEIRO' },
        pendentesDecimoTerceiro,
        itensDecimoTerceiro,
      );
      if (id) ids.push(id);
    }
    return ids;
  }

  private async persistirFatura(
    tx: Tx,
    dados: Pick<
      typeof financeiroFaturas.$inferSelect,
      | 'clienteId'
      | 'competencia'
      | 'tipo'
      | 'dataEmissao'
      | 'dataVencimento'
      | 'criadoPor'
    >,
    pendentes: Array<
      Pick<
        typeof financeiroLancamentos.$inferSelect,
        'id' | 'natureza' | 'valor'
      >
    >,
    automaticos: LancamentoNovo[],
  ): Promise<string | null> {
    const itens = [...pendentes, ...automaticos].map((l) => ({
      natureza: l.natureza ?? 'DEBITO',
      valor: String(l.valor),
    }));
    const totais = totalizar(itens);
    if (itens.length === 0 || totais.liquido === 0) return null;

    const numero = await this.proximoNumero(tx, dados.competencia);

    const [fatura] = await tx
      .insert(financeiroFaturas)
      .values({
        ...dados,
        numero,
        valorBruto: fromCents(totais.bruto),
        valorDescontos: fromCents(totais.descontos),
        valorLiquido: fromCents(totais.liquido),
        status:
          dados.dataVencimento < dados.dataEmissao ? 'VENCIDA' : 'PENDENTE',
      })
      .returning({ id: financeiroFaturas.id });

    const criados = automaticos.length
      ? await tx
          .insert(financeiroLancamentos)
          .values(automaticos)
          .returning({ id: financeiroLancamentos.id })
      : [];
    const lancamentoIds = [
      ...pendentes.map((l) => l.id),
      ...criados.map((l) => l.id),
    ];

    await tx
      .update(financeiroLancamentos)
      .set({
        status: 'FATURADO',
        faturaId: fatura.id,
        atualizadoEm: sql`NOW()`,
      })
      .where(inArray(financeiroLancamentos.id, lancamentoIds));

    return fatura.id;
  }

  /**
   * Avisa o cliente por e-mail que a fatura está disponível na Área do Cliente.
   * Nunca lança: falha de envio não pode desfazer a geração da fatura.
   */
  private async notificarFaturaDisponivel(faturaId: string): Promise<void> {
    if (!this.mail) return;
    try {
      const [fatura] = await this.db
        .select({
          numero: financeiroFaturas.numero,
          tipo: financeiroFaturas.tipo,
          competencia: financeiroFaturas.competencia,
          dataVencimento: financeiroFaturas.dataVencimento,
          valorLiquido: financeiroFaturas.valorLiquido,
          status: financeiroFaturas.status,
          clienteId: financeiroFaturas.clienteId,
          razaoSocial: clientes.razaoSocial,
          emails: clientes.emails,
          suspenso: clientes.suspenso,
          modulos: clientes.modulosHabilitados,
        })
        .from(financeiroFaturas)
        .innerJoin(clientes, eq(clientes.id, financeiroFaturas.clienteId))
        .where(eq(financeiroFaturas.id, faturaId))
        .limit(1);
      if (!fatura || fatura.status === 'CANCELADA') return;
      // Clientes suspensos não recebem e-mails; sem o módulo Financeiro
      // habilitado a fatura não ficaria visível no painel.
      if (fatura.suspenso) return;
      if (!normalizarModulos(fatura.modulos).includes('FINANCEIRO')) return;
      const emails = (fatura.emails ?? []).filter(Boolean);
      if (emails.length === 0) return;
      const enviado = await this.mail.sendFaturaDisponivelEmail({
        to: emails,
        clientName: fatura.razaoSocial,
        numero: fatura.numero,
        competencia: fatura.competencia,
        dataVencimento: fatura.dataVencimento,
        valorLiquido: fatura.valorLiquido,
        decimoTerceiro: fatura.tipo === 'DECIMO_TERCEIRO',
      });
      this.logger.info('financeiro_fatura_notificacao', {
        operation: 'notificar_fatura_disponivel',
        entityType: 'FATURA',
        entityId: faturaId,
        result: enviado ? 'sent' : 'not_sent',
      });
    } catch (error) {
      this.logger.error('financeiro_fatura_notificacao_falhou', error, {
        operation: 'notificar_fatura_disponivel',
        entityType: 'FATURA',
        entityId: faturaId,
      });
    }
  }

  /** Número sequencial por competência: FAT-AAAAMM-0001 (serializado por lock). */
  private async proximoNumero(tx: Tx, competencia: string): Promise<string> {
    const prefixo = await this.travarNumeracao(tx, competencia);
    const [row] = await tx
      .select({
        maximo: sql<
          number | null
        >`max(substring(${financeiroFaturas.numero} from '[0-9]+$')::int)`,
      })
      .from(financeiroFaturas)
      .where(like(financeiroFaturas.numero, `${prefixo}-%`));
    const [excluidas] = await tx
      .select({
        maximo: sql<
          number | null
        >`max((${eventosAuditoria.dados}->>'ultimaSequencia')::int)`,
      })
      .from(eventosAuditoria)
      .where(
        and(
          eq(eventosAuditoria.entidadeTipo, ENTIDADE_COMPETENCIA),
          eq(eventosAuditoria.entidadeId, competencia),
          eq(eventosAuditoria.acao, ACAO_MOVIMENTACAO_EXCLUIDA),
        ),
      );
    const sequencia = Math.max(row?.maximo ?? 0, excluidas?.maximo ?? 0) + 1;
    return `${prefixo}-${String(sequencia).padStart(4, '0')}`;
  }

  private async travarNumeracao(tx: Tx, competencia: string): Promise<string> {
    const [mes, ano] = competencia.split('/');
    const prefixo = `FAT-${ano}${mes}`;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`financeiro_fatura_numero:${prefixo}`}))`,
    );
    return prefixo;
  }

  // ───────────────────────────── Fatura avulsa ─────────────────────────────

  async gerarFaturaAvulsa(dto: GerarFaturaAvulsaDto, userId: string) {
    const hoje = getBahiaDate();
    if (!isValidCivilDate(dto.dataVencimento)) {
      throw new BadRequestException('Data de vencimento inválida.');
    }
    const [cliente] = await this.db
      .select({ id: clientes.id })
      .from(clientes)
      .where(eq(clientes.id, dto.clienteId))
      .limit(1);
    if (!cliente) throw new NotFoundException('Cliente não encontrado.');

    const tipoIds = [
      ...new Set(dto.itens.map((item) => item.tipoLancamentoId)),
    ];
    const tipos = await this.db
      .select()
      .from(financeiroTiposLancamento)
      .where(inArray(financeiroTiposLancamento.id, tipoIds));
    if (tipos.length !== tipoIds.length) {
      throw new NotFoundException('Tipo de lançamento não encontrado.');
    }
    if (tipos.some((tipo) => !tipo.ativo)) {
      throw new BadRequestException('Há itens com tipo de lançamento inativo.');
    }

    const itens = dto.itens.map((item) => ({
      tipoLancamentoId: item.tipoLancamentoId,
      descricao: item.descricao.trim(),
      natureza: item.natureza,
      valor: fromCents(toCents(item.valor)),
    }));
    const totais = totalizar(itens);
    if (totais.liquido === 0) {
      throw new BadRequestException(
        'O valor líquido da fatura deve ser maior que zero.',
      );
    }

    try {
      const faturaId = await this.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${`financeiro_contrato:${dto.clienteId}`}))`,
        );
        const [existente] = await tx
          .select({ id: financeiroFaturas.id })
          .from(financeiroFaturas)
          .where(
            and(
              eq(financeiroFaturas.clienteId, dto.clienteId),
              eq(financeiroFaturas.competencia, dto.competencia),
              eq(financeiroFaturas.tipo, 'REGULAR'),
              ne(financeiroFaturas.status, 'CANCELADA'),
            ),
          )
          .limit(1);
        if (existente) throw new ConflictException(MSG_FATURA_EXISTENTE);

        const numero = await this.proximoNumero(tx, dto.competencia);
        const [fatura] = await tx
          .insert(financeiroFaturas)
          .values({
            numero,
            clienteId: dto.clienteId,
            competencia: dto.competencia,
            dataEmissao: hoje,
            dataVencimento: dto.dataVencimento,
            valorBruto: fromCents(totais.bruto),
            valorDescontos: fromCents(totais.descontos),
            valorLiquido: fromCents(totais.liquido),
            status: dto.dataVencimento < hoje ? 'VENCIDA' : 'PENDENTE',
            observacoes: dto.observacoes?.trim() || null,
            criadoPor: userId,
          })
          .returning({ id: financeiroFaturas.id });

        await tx.insert(financeiroLancamentos).values(
          itens.map((item) => ({
            clienteId: dto.clienteId,
            tipoLancamentoId: item.tipoLancamentoId,
            faturaId: fatura.id,
            competencia: dto.competencia,
            descricao: item.descricao,
            natureza: item.natureza,
            valor: item.valor,
            dataLancamento: hoje,
            status: 'FATURADO',
            criadoPor: userId,
          })),
        );
        return fatura.id;
      });
      void this.notificarFaturaDisponivel(faturaId);
      return this.getById(faturaId);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException(MSG_FATURA_EXISTENTE);
      throw error;
    }
  }

  // ───────────────────────────── Consultas ─────────────────────────────

  private condicaoStatus(status: string, hoje: string): SQL | undefined {
    const emAberto = (alvo: string) =>
      and(
        eq(financeiroFaturas.status, alvo),
        gte(financeiroFaturas.dataVencimento, hoje),
      );
    switch (status) {
      case 'VENCIDA':
        return or(
          eq(financeiroFaturas.status, 'VENCIDA'),
          and(
            inArray(financeiroFaturas.status, [
              'PENDENTE',
              'PARCIALMENTE_PAGA',
            ]),
            sql`${financeiroFaturas.dataVencimento} < ${hoje}`,
          ),
        );
      case 'PENDENTE':
      case 'PARCIALMENTE_PAGA':
        return emAberto(status);
      default:
        return eq(financeiroFaturas.status, status);
    }
  }

  /** Soma do saldo em aberto das faturas não pagas e não canceladas do cliente. */
  async totalEmAberto(clienteId: string) {
    const [row] = await this.db
      .select({
        total: sql<string>`COALESCE(SUM(${saldoAbertoSql}), 0)`,
        quantidade: sql<number>`count(*)::int`,
      })
      .from(financeiroFaturas)
      .where(
        and(
          eq(financeiroFaturas.clienteId, clienteId),
          inArray(financeiroFaturas.status, [
            'PENDENTE',
            'PARCIALMENTE_PAGA',
            'VENCIDA',
          ]),
        ),
      );
    return { total: String(row.total), quantidade: row.quantidade };
  }

  async list(
    filtro: FiltroFaturasDto,
    pagination: PaginationParams,
    escopoClienteId?: string,
  ) {
    const hoje = getBahiaDate();
    const conditions: SQL[] = [];
    const clienteId = escopoClienteId ?? filtro.clienteId;
    if (clienteId) conditions.push(eq(financeiroFaturas.clienteId, clienteId));
    if (filtro.competencia) {
      conditions.push(eq(financeiroFaturas.competencia, filtro.competencia));
    }
    if (filtro.status) {
      const condition = this.condicaoStatus(filtro.status, hoje);
      if (condition) conditions.push(condition);
    }
    if (filtro.vencimentoInicio) {
      conditions.push(
        gte(financeiroFaturas.dataVencimento, filtro.vencimentoInicio),
      );
    }
    if (filtro.vencimentoFim) {
      conditions.push(
        lte(financeiroFaturas.dataVencimento, filtro.vencimentoFim),
      );
    }
    // O cliente não enxerga faturas canceladas.
    if (escopoClienteId)
      conditions.push(ne(financeiroFaturas.status, 'CANCELADA'));
    const where = conditions.length ? and(...conditions) : undefined;

    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          fatura: financeiroFaturas,
          clienteRazaoSocial: clientes.razaoSocial,
          saldoAberto: saldoAbertoSql,
        })
        .from(financeiroFaturas)
        .innerJoin(clientes, eq(clientes.id, financeiroFaturas.clienteId))
        .where(where)
        .orderBy(
          desc(financeiroFaturas.dataVencimento),
          desc(financeiroFaturas.numero),
        )
        .limit(pagination.limit)
        .offset(pagination.offset),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(financeiroFaturas)
        .where(where),
    ]);

    return {
      data: rows.map((row) => ({
        ...this.omitirDadosInternos(row.fatura, escopoClienteId !== undefined),
        status: derivarStatusFatura(
          row.fatura.status,
          row.fatura.dataVencimento,
          hoje,
        ),
        clienteRazaoSocial: row.clienteRazaoSocial,
        saldoAberto: row.saldoAberto,
      })),
      total,
    };
  }

  private omitirDadosInternos<T extends { criadoPor: string | null }>(
    fatura: T,
    paraCliente: boolean,
  ) {
    if (!paraCliente) return fatura;
    const { criadoPor, ...rest } = fatura;
    void criadoPor;
    return rest;
  }

  async getById(id: string, escopoClienteId?: string) {
    const hoje = getBahiaDate();
    const [row] = await this.db
      .select({
        fatura: financeiroFaturas,
        clienteRazaoSocial: clientes.razaoSocial,
      })
      .from(financeiroFaturas)
      .innerJoin(clientes, eq(clientes.id, financeiroFaturas.clienteId))
      .where(
        and(
          eq(financeiroFaturas.id, id),
          escopoClienteId
            ? eq(financeiroFaturas.clienteId, escopoClienteId)
            : undefined,
          escopoClienteId
            ? ne(financeiroFaturas.status, 'CANCELADA')
            : undefined,
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundException('Fatura não encontrada.');

    const paraCliente = escopoClienteId !== undefined;
    const [lancamentos, baixas] = await Promise.all([
      this.db
        .select({
          id: financeiroLancamentos.id,
          descricao: financeiroLancamentos.descricao,
          natureza: financeiroLancamentos.natureza,
          valor: financeiroLancamentos.valor,
          dataLancamento: financeiroLancamentos.dataLancamento,
          tipoCodigo: financeiroTiposLancamento.codigo,
          tipoNome: financeiroTiposLancamento.nome,
        })
        .from(financeiroLancamentos)
        .innerJoin(
          financeiroTiposLancamento,
          eq(
            financeiroTiposLancamento.id,
            financeiroLancamentos.tipoLancamentoId,
          ),
        )
        .where(eq(financeiroLancamentos.faturaId, id))
        .orderBy(asc(financeiroLancamentos.criadoEm)),
      this.db
        .select()
        .from(financeiroBaixas)
        .where(
          and(
            eq(financeiroBaixas.faturaId, id),
            paraCliente ? eq(financeiroBaixas.estornado, false) : undefined,
          ),
        )
        .orderBy(
          asc(financeiroBaixas.dataPagamento),
          asc(financeiroBaixas.criadoEm),
        ),
    ]);

    const abatido = baixas
      .filter((b) => !b.estornado)
      .reduce((acc, b) => acc + principalAbatidoCents(b), 0);
    const saldoAberto = Math.max(0, toCents(row.fatura.valorLiquido) - abatido);

    return {
      ...this.omitirDadosInternos(row.fatura, paraCliente),
      status: derivarStatusFatura(
        row.fatura.status,
        row.fatura.dataVencimento,
        hoje,
      ),
      clienteRazaoSocial: row.clienteRazaoSocial,
      saldoAberto: fromCents(saldoAberto),
      lancamentos,
      baixas: paraCliente
        ? baixas.map((b) => ({
            id: b.id,
            valorRecebido: b.valorRecebido,
            dataPagamento: b.dataPagamento,
            formaPagamento: b.formaPagamento,
            valorMulta: b.valorMulta,
            valorJuros: b.valorJuros,
            valorDesconto: b.valorDesconto,
          }))
        : baixas,
    };
  }

  /** Extrato de serviços lançados e faturados nos últimos `meses` meses. */
  async extrato(clienteId: string, meses = 12, pagination: PaginationParams) {
    const hoje = getBahiaDate();
    const total = Math.min(60, Math.max(1, meses));
    const ano = Number(hoje.slice(0, 4));
    const mes = Number(hoje.slice(5, 7)) - total;
    const inicio = new Date(Date.UTC(ano, mes - 1, 1))
      .toISOString()
      .slice(0, 10);

    const where = and(
      eq(financeiroLancamentos.clienteId, clienteId),
      ne(financeiroLancamentos.status, 'CANCELADO'),
      gte(financeiroLancamentos.dataLancamento, inicio),
    );

    const [data, [{ count }]] = await Promise.all([
      this.db
        .select({
          id: financeiroLancamentos.id,
          competencia: financeiroLancamentos.competencia,
          descricao: financeiroLancamentos.descricao,
          natureza: financeiroLancamentos.natureza,
          valor: financeiroLancamentos.valor,
          dataLancamento: financeiroLancamentos.dataLancamento,
          status: financeiroLancamentos.status,
          tipoNome: financeiroTiposLancamento.nome,
          faturaId: financeiroFaturas.id,
          faturaNumero: financeiroFaturas.numero,
        })
        .from(financeiroLancamentos)
        .innerJoin(
          financeiroTiposLancamento,
          eq(
            financeiroTiposLancamento.id,
            financeiroLancamentos.tipoLancamentoId,
          ),
        )
        .leftJoin(
          financeiroFaturas,
          eq(financeiroFaturas.id, financeiroLancamentos.faturaId),
        )
        .where(where)
        .orderBy(
          desc(financeiroLancamentos.dataLancamento),
          desc(financeiroLancamentos.criadoEm),
        )
        .limit(pagination.limit)
        .offset(pagination.offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(financeiroLancamentos)
        .where(where),
    ]);
    return { data, total: count };
  }

  // ─────────────────────── Exclusão e cancelamento ─────────────────────────

  async excluirMovimentacao(
    { competencia, motivo }: ExcluirMovimentacaoDto,
    userId: string,
    requestId?: string,
  ) {
    const resultado = await this.db.transaction(async (tx) => {
      const prefixo = await this.travarNumeracao(tx, competencia);
      // As baixas usam o mesmo bloqueio por fatura antes de registrar pagamentos.
      const ativas = await tx
        .select({
          id: financeiroFaturas.id,
          numero: financeiroFaturas.numero,
          clienteId: financeiroFaturas.clienteId,
          tipo: financeiroFaturas.tipo,
          status: financeiroFaturas.status,
          valorLiquido: financeiroFaturas.valorLiquido,
          valorPago: financeiroFaturas.valorPago,
        })
        .from(financeiroFaturas)
        .where(
          and(
            eq(financeiroFaturas.competencia, competencia),
            ne(financeiroFaturas.status, 'CANCELADA'),
          ),
        )
        .orderBy(asc(financeiroFaturas.id))
        .for('update');

      const emAberto = ativas.filter(
        (f) =>
          (f.status === 'PENDENTE' || f.status === 'VENCIDA') &&
          toCents(f.valorPago) === 0,
      );
      const baixas = emAberto.length
        ? await tx
            .selectDistinct({ faturaId: financeiroBaixas.faturaId })
            .from(financeiroBaixas)
            .where(
              inArray(
                financeiroBaixas.faturaId,
                emAberto.map((f) => f.id),
              ),
            )
        : [];
      const comHistoricoDeBaixa = new Set(
        baixas.map((baixa) => baixa.faturaId),
      );
      const excluidas = emAberto.filter((f) => !comHistoricoDeBaixa.has(f.id));
      const resumo = {
        competencia,
        totalExcluidas: excluidas.length,
        totalPreservadas: ativas.length - excluidas.length,
      };
      if (!excluidas.length) return resumo;

      const ids = excluidas.map((f) => f.id);
      const automaticos = await this.obterTiposPorCodigo(tx, [
        TIPO_MENSALIDADE,
        TIPO_ENCERRAMENTO,
      ]);
      const mensalidade = automaticos.get(TIPO_MENSALIDADE);
      const encerramento = automaticos.get(TIPO_ENCERRAMENTO);
      const lancamentosDasFaturas = inArray(
        financeiroLancamentos.faturaId,
        ids,
      );
      // Os lançamentos base legados são identificados pelo tipo e pela descrição da geração.
      await tx
        .delete(financeiroLancamentos)
        .where(
          and(
            lancamentosDasFaturas,
            or(
              isNotNull(financeiroLancamentos.contratoItemId),
              mensalidade
                ? and(
                    eq(financeiroLancamentos.tipoLancamentoId, mensalidade.id),
                    eq(
                      financeiroLancamentos.descricao,
                      descricaoMensalidade(competencia),
                    ),
                  )
                : undefined,
              encerramento
                ? and(
                    eq(financeiroLancamentos.tipoLancamentoId, encerramento.id),
                    eq(
                      financeiroLancamentos.descricao,
                      descricaoDecimoTerceiro(competencia),
                    ),
                  )
                : undefined,
            ),
          ),
        );
      await tx
        .update(financeiroLancamentos)
        .set({ status: 'PENDENTE', faturaId: null, atualizadoEm: sql`NOW()` })
        .where(
          and(
            lancamentosDasFaturas,
            eq(financeiroLancamentos.status, 'FATURADO'),
          ),
        );
      await tx
        .delete(financeiroFaturas)
        .where(inArray(financeiroFaturas.id, ids));

      let ultimaSequencia = 0;
      for (const { numero } of excluidas) {
        const sufixo = numero.slice(prefixo.length + 1);
        if (numero.startsWith(`${prefixo}-`) && /^\d+$/.test(sufixo)) {
          ultimaSequencia = Math.max(ultimaSequencia, Number(sufixo));
        }
      }
      await tx.insert(eventosAuditoria).values({
        atorUserId: userId,
        acao: ACAO_MOVIMENTACAO_EXCLUIDA,
        entidadeTipo: ENTIDADE_COMPETENCIA,
        entidadeId: competencia,
        dados: { ...resumo, motivo, ultimaSequencia, faturas: excluidas },
      });
      return resumo;
    });
    this.logger.info('financeiro_movimentacao_excluida', {
      requestId,
      userId,
      operation: 'excluir_movimentacao_financeira',
      ...resultado,
    });
    return resultado;
  }

  async cancelar(id: string, dto: CancelarFaturaDto, userId: string) {
    await this.db.transaction(async (tx) => {
      const [fatura] = await tx
        .select()
        .from(financeiroFaturas)
        .where(eq(financeiroFaturas.id, id))
        .for('update')
        .limit(1);
      if (!fatura) throw new NotFoundException('Fatura não encontrada.');
      if (fatura.status === 'CANCELADA') {
        throw new BadRequestException('Fatura já cancelada.');
      }

      const [{ ativas }] = await tx
        .select({ ativas: sql<number>`count(*)::int` })
        .from(financeiroBaixas)
        .where(
          and(
            eq(financeiroBaixas.faturaId, id),
            eq(financeiroBaixas.estornado, false),
          ),
        );
      if (ativas > 0) {
        throw new BadRequestException(
          'Não é possível cancelar uma fatura com baixas ativas. Estorne as baixas antes.',
        );
      }

      const motivo = dto.motivo.trim();
      await tx
        .update(financeiroFaturas)
        .set({
          status: 'CANCELADA',
          observacoes: [fatura.observacoes, `Cancelada: ${motivo}`]
            .filter(Boolean)
            .join('\n'),
          atualizadoEm: sql`NOW()`,
        })
        .where(eq(financeiroFaturas.id, id));

      // Lançamentos automáticos (mensalidade/13º) são descartados; os demais
      // voltam a ficar pendentes para a próxima fatura.
      const automaticos = await tx
        .select({ id: financeiroTiposLancamento.id })
        .from(financeiroTiposLancamento)
        .where(
          inArray(financeiroTiposLancamento.codigo, [
            TIPO_MENSALIDADE,
            TIPO_ENCERRAMENTO,
          ]),
        );
      const automaticoIds = automaticos.map((tipo) => tipo.id);
      await tx
        .update(financeiroLancamentos)
        .set({
          status: 'CANCELADO',
          atualizadoEm: sql`NOW()`,
        })
        .where(
          and(
            eq(financeiroLancamentos.faturaId, id),
            or(
              automaticoIds.length
                ? inArray(financeiroLancamentos.tipoLancamentoId, automaticoIds)
                : undefined,
              sql`${financeiroLancamentos.contratoItemId} IS NOT NULL`,
            ),
          ),
        );
      await tx
        .update(financeiroLancamentos)
        .set({
          status: 'PENDENTE',
          faturaId: null,
          atualizadoEm: sql`NOW()`,
        })
        .where(
          and(
            eq(financeiroLancamentos.faturaId, id),
            eq(financeiroLancamentos.status, 'FATURADO'),
          ),
        );

      await tx.insert(eventosAuditoria).values({
        atorUserId: userId,
        acao: 'FINANCEIRO_FATURA_CANCELADA',
        entidadeTipo: 'FINANCEIRO_FATURA',
        entidadeId: id,
        dados: { numero: fatura.numero, clienteId: fatura.clienteId, motivo },
      });
    });
    return this.getById(id);
  }

  // ───────────────────────────── Vencidas ─────────────────────────────

  /** Persiste o status VENCIDA nas faturas em aberto com vencimento passado. */
  async marcarFaturasVencidas(hoje = getBahiaDate()): Promise<number> {
    const rows = await this.db
      .update(financeiroFaturas)
      .set({ status: 'VENCIDA', atualizadoEm: sql`NOW()` })
      .where(
        and(
          inArray(financeiroFaturas.status, ['PENDENTE', 'PARCIALMENTE_PAGA']),
          sql`${financeiroFaturas.dataVencimento} < ${hoje}`,
        ),
      )
      .returning({ id: financeiroFaturas.id });
    return rows.length;
  }
}

const MSG_FATURA_EXISTENTE =
  'Já existe uma fatura ativa para este cliente nesta competência.';
