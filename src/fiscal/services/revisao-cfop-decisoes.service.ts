import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
  fiscalDecisoesCfopFuturas,
  fiscalRevisaoCfopLotes,
  user,
} from '../../database/schema';
import { CfopService } from './cfop.service';
import {
  contraparteDoDocumento,
  type CriteriosDecisaoFutura,
  criteriosDoItem,
  type ModoDecisaoFutura,
} from './decisao-cfop-futura';
import { abrangenciaFromCodigo } from './documento-fiscal-operacao';
import { contraparteCnpjCpf } from './fiscal-itens.service';
import type { LinhaPrevia } from './revisao-cfop-lote.service';

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function erro(
  Tipo: typeof ConflictException | typeof UnprocessableEntityException,
  code: string,
  message: string,
) {
  return new Tipo({ code, message });
}

/** Duas ativações simultâneas dos mesmos critérios: a segunda perde. */
async function semCorrida<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const restricao = (e as { cause?: { constraint_name?: string } })?.cause
      ?.constraint_name;
    if (
      restricao === 'uidx_decisoes_cfop_futuras_ativa' ||
      restricao === 'uidx_decisoes_cfop_futuras_versao'
    )
      throw erro(
        ConflictException,
        'DECISAO_FUTURA_CONCORRENTE',
        'Outra alteração desta decisão foi gravada ao mesmo tempo. Recarregue e confira.',
      );
    throw e;
  }
}

function validarData(valor: string) {
  const data = new Date(`${valor}T00:00:00Z`);
  if (
    !DATA.test(valor) ||
    Number.isNaN(data.getTime()) ||
    data.toISOString().slice(0, 10) !== valor
  )
    throw new BadRequestException(
      'Informe a data fiscal de início no formato AAAA-MM-DD.',
    );
}

function validarJustificativa(valor: string | undefined) {
  const texto = valor?.trim() ?? '';
  if (texto.length < 10)
    throw new BadRequestException(
      'Descreva a justificativa da decisão (mínimo de 10 caracteres).',
    );
  return texto;
}

/** Regra de vigência em linguagem operacional, mostrada antes de ativar. */
export function descreverVigencia(dataInicio: string) {
  const [a, m, d] = dataInicio.split('-');
  return `Vale para notas que entrarem no sistema a partir da ativação e com emissão fiscal em ${d}/${m}/${a} ou depois. Notas já existentes, inclusive resumos recebidos antes, e notas antigas que chegarem depois continuam na revisão por período.`;
}

/**
 * Gestão das decisões de CFOP reaplicadas a itens futuros: simulação,
 * ativação, pausa e novas versões, sempre a partir de um item efetivamente
 * corrigido, com trilha de auditoria.
 */
@Injectable()
export class RevisaoCfopDecisoesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly cfopService: CfopService,
  ) {}

  /** Item corrigido, seu documento e os critérios de equivalência. */
  private async contextoDoItem(clienteId: string, itemId: string) {
    const [linha] = await this.database.db
      .select({
        item: {
          id: documentosFiscaisItens.id,
          clienteId: documentosFiscaisItens.clienteId,
          codigoProduto: documentosFiscaisItens.codigoProduto,
          descricao: documentosFiscaisItens.descricao,
          ncm: documentosFiscaisItens.ncm,
          cfopXml: documentosFiscaisItens.cfopXml,
          cfop: documentosFiscaisItens.cfop,
          tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
          cstIcms: documentosFiscaisItens.cstIcms,
          csosnIcms: documentosFiscaisItens.csosnIcms,
          cfopManual: documentosFiscaisItens.cfopManual,
          revisaoNecessaria: documentosFiscaisItens.cfopRevisaoNecessaria,
        },
        doc: {
          id: documentosFiscais.id,
          modelo: documentosFiscais.modelo,
          numero: documentosFiscais.numeroDocumento,
          tipoOperacaoEscriturada: documentosFiscais.tipoOperacaoEscriturada,
          tpNfXml: documentosFiscais.tpNfXml,
          emitenteCnpjCpf: documentosFiscais.emitenteCnpjCpf,
          emitenteRazaoSocial: documentosFiscais.emitenteRazaoSocial,
          destinatarioCnpjCpf: documentosFiscais.destinatarioCnpjCpf,
          destinatarioRazaoSocial: documentosFiscais.destinatarioRazaoSocial,
        },
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          eq(documentosFiscaisItens.id, itemId),
          eq(documentosFiscais.clienteId, clienteId),
        ),
      )
      .limit(1);
    if (!linha) throw new NotFoundException('Item fiscal não encontrado.');
    if (!linha.item.cfopManual || linha.item.revisaoNecessaria)
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_ITEM_NAO_CORRIGIDO',
        'A decisão futura parte de um item já corrigido e confirmado pela equipe fiscal.',
      );
    const contraparte = contraparteDoDocumento(linha.doc);
    const ehEmitente = contraparte === linha.doc.emitenteCnpjCpf;
    const criterios = criteriosDoItem(linha.item, contraparte);
    return {
      ...linha,
      contraparte: {
        cnpj_cpf: contraparte,
        nome: ehEmitente
          ? linha.doc.emitenteRazaoSocial
          : linha.doc.destinatarioRazaoSocial,
      },
      criterios,
    };
  }

  private async validarDestino(
    cfop: string,
    criterios: CriteriosDecisaoFutura,
  ) {
    const destino = await this.cfopService.getCfop(cfop).catch(() => null);
    if (!destino?.ativo)
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_CFOP_INVALIDO',
        `O CFOP ${cfop} não existe ou está inativo no catálogo.`,
      );
    if (destino.tipo_operacao !== criterios.tipoOperacao)
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_CFOP_INVALIDO',
        `O CFOP ${cfop} é de ${destino.tipo_operacao === 'ENTRADA' ? 'entrada' : 'saída'} e a operação é de ${criterios.tipoOperacao === 'ENTRADA' ? 'entrada' : 'saída'}.`,
      );
    if (destino.abrangencia !== abrangenciaFromCodigo(criterios.cfopXml))
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_CFOP_INVALIDO',
        `O CFOP ${cfop} tem abrangência diferente da operação do XML (${criterios.cfopXml}).`,
      );
    return destino;
  }

  private condicaoCriterios(c: CriteriosDecisaoFutura, clienteId: string) {
    return and(
      eq(documentosFiscais.clienteId, clienteId),
      eq(documentosFiscaisItens.codigoProduto, c.codigoProduto),
      eq(documentosFiscaisItens.ncm, c.ncm),
      eq(documentosFiscaisItens.cfopXml, c.cfopXml),
      eq(documentosFiscaisItens.tipoOperacaoEscriturada, c.tipoOperacao),
      sql`${documentosFiscaisItens.cstIcms} IS NOT DISTINCT FROM ${c.cstIcmsOrigem}`,
      sql`${documentosFiscaisItens.csosnIcms} IS NOT DISTINCT FROM ${c.csosnOrigem}`,
      sql`${contraparteCnpjCpf} = ${c.contraparteCnpjCpf}`,
    );
  }

  private versaoAtivaDosCriterios(
    c: CriteriosDecisaoFutura,
    clienteId: string,
  ) {
    return this.database.db
      .select()
      .from(fiscalDecisoesCfopFuturas)
      .where(
        and(
          eq(fiscalDecisoesCfopFuturas.clienteId, clienteId),
          eq(fiscalDecisoesCfopFuturas.estado, 'ATIVA'),
          eq(
            fiscalDecisoesCfopFuturas.contraparteCnpjCpf,
            c.contraparteCnpjCpf,
          ),
          eq(fiscalDecisoesCfopFuturas.codigoProduto, c.codigoProduto),
          eq(fiscalDecisoesCfopFuturas.ncm, c.ncm),
          eq(fiscalDecisoesCfopFuturas.cfopXml, c.cfopXml),
          eq(fiscalDecisoesCfopFuturas.tipoOperacao, c.tipoOperacao),
          c.cstIcmsOrigem === null
            ? isNull(fiscalDecisoesCfopFuturas.cstIcmsOrigem)
            : eq(fiscalDecisoesCfopFuturas.cstIcmsOrigem, c.cstIcmsOrigem),
          c.csosnOrigem === null
            ? isNull(fiscalDecisoesCfopFuturas.csosnOrigem)
            : eq(fiscalDecisoesCfopFuturas.csosnOrigem, c.csosnOrigem),
        ),
      )
      .limit(1);
  }

  /**
   * Contextos distintos de um lote aplicado: cada grupo de critérios precisa
   * de escolha explícita antes de virar decisão futura.
   */
  async contextosDoLote(input: { loteId: string; actorUserId: string }) {
    const [lote] = await this.database.db
      .select()
      .from(fiscalRevisaoCfopLotes)
      .where(eq(fiscalRevisaoCfopLotes.id, input.loteId))
      .limit(1);
    if (!lote || lote.atorUserId !== input.actorUserId)
      throw new NotFoundException('Lote não encontrado.');
    if (lote.estado !== 'APLICADA')
      throw erro(
        ConflictException,
        'DECISAO_FUTURA_LOTE_NAO_APLICADO',
        'Só um lote já aplicado pode originar decisões futuras.',
      );
    const ids = (lote.itens as LinhaPrevia[])
      .filter((i) => i.status === 'ELEGIVEL')
      .map((i) => i.item_id);
    const grupos = new Map<
      string,
      {
        chave: string;
        item_representativo_id: string;
        quantidade: number;
        criterios: CriteriosDecisaoFutura | null;
        faltam: string[];
        produto: string;
      }
    >();
    if (ids.length === 0)
      return { lote_id: lote.id, cfop: lote.cfopDestino, grupos: [] };
    const itens = await this.database.db
      .select({
        id: documentosFiscaisItens.id,
        codigoProduto: documentosFiscaisItens.codigoProduto,
        descricao: documentosFiscaisItens.descricao,
        ncm: documentosFiscaisItens.ncm,
        cfopXml: documentosFiscaisItens.cfopXml,
        tipoOperacao: documentosFiscaisItens.tipoOperacaoEscriturada,
        cstIcms: documentosFiscaisItens.cstIcms,
        csosnIcms: documentosFiscaisItens.csosnIcms,
        cfopManual: documentosFiscaisItens.cfopManual,
        cfop: documentosFiscaisItens.cfop,
        contraparte: contraparteCnpjCpf,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          inArray(documentosFiscaisItens.id, ids),
          eq(documentosFiscais.clienteId, lote.clienteId),
        ),
      )
      .orderBy(asc(documentosFiscaisItens.codigoProduto));
    for (const item of itens) {
      // Só os que continuam com a decisão do lote.
      if (!item.cfopManual || item.cfop !== lote.cfopDestino) continue;
      const r = criteriosDoItem(item, item.contraparte);
      const chave = r.ok
        ? JSON.stringify(r.criterios)
        : `incompleto:${item.id}`;
      const atual = grupos.get(chave);
      if (atual) atual.quantidade += 1;
      else
        grupos.set(chave, {
          chave,
          item_representativo_id: item.id,
          quantidade: 1,
          criterios: r.ok ? r.criterios : null,
          faltam: r.ok ? [] : r.faltam,
          produto: item.descricao,
        });
    }
    return {
      lote_id: lote.id,
      cfop: lote.cfopDestino,
      grupos: [...grupos.values()].map(({ chave: _c, ...g }) => {
        void _c;
        return g;
      }),
    };
  }

  /** O que a decisão faria: critérios, vigência e exemplos (simulação). */
  async simular(input: {
    clienteId: string;
    itemId: string;
    cfop?: string;
    modo: ModoDecisaoFutura;
    dataInicio: string;
  }) {
    validarData(input.dataInicio);
    const contexto = await this.contextoDoItem(input.clienteId, input.itemId);
    if (!contexto.criterios.ok)
      return {
        item_id: input.itemId,
        completo: false,
        faltam: contexto.criterios.faltam,
        pode_automatico: false,
        avisos: [
          'Identidade incompleta: sem esses dados, a decisão não pode ser reaplicada. Os casos seguem pela revisão humana.',
        ],
      };
    const criterios = contexto.criterios.criterios;
    const cfop = input.cfop ?? contexto.item.cfop;
    const destino = await this.validarDestino(cfop, criterios);
    const condicao = this.condicaoCriterios(criterios, input.clienteId);
    const [total] = await this.database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(condicao);
    const exemplos = await this.database.db
      .select({
        item_id: documentosFiscaisItens.id,
        documento_numero: documentosFiscais.numeroDocumento,
        data_emissao: sql<string>`COALESCE(${documentosFiscais.dataEmissaoFiscal}, (${documentosFiscais.dataEmissao} AT TIME ZONE 'UTC')::date)::text`,
        numero_item: documentosFiscaisItens.numeroItem,
        descricao: documentosFiscaisItens.descricao,
        cfop: documentosFiscaisItens.cfop,
        revisao_necessaria: documentosFiscaisItens.cfopRevisaoNecessaria,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(condicao)
      .orderBy(desc(documentosFiscais.dataEmissao))
      .limit(8);
    const [ativa] = await this.versaoAtivaDosCriterios(
      criterios,
      input.clienteId,
    );
    const avisos = [...contexto.criterios.avisos];
    if (input.modo === 'AUTOMATICO' && !contexto.criterios.podeAutomatico)
      avisos.push('O modo automático não está disponível para este contexto.');
    return {
      item_id: input.itemId,
      completo: true,
      faltam: [],
      pode_automatico: contexto.criterios.podeAutomatico,
      avisos,
      criterios: {
        estabelecimento: 'A própria empresa (CNPJ do cadastro)',
        contraparte: contexto.contraparte,
        codigo_produto: criterios.codigoProduto,
        produto: contexto.item.descricao,
        ncm: criterios.ncm,
        cfop_xml: criterios.cfopXml,
        tipo_operacao: criterios.tipoOperacao,
        abrangencia: abrangenciaFromCodigo(criterios.cfopXml),
        cst_icms_origem: criterios.cstIcmsOrigem,
        csosn_origem: criterios.csosnOrigem,
      },
      cfop: { codigo: destino.codigo, descricao: destino.descricao },
      modo: input.modo,
      data_inicio: input.dataInicio,
      vigencia: descreverVigencia(input.dataInicio),
      // Itens que já existem no acervo: só simulação, a decisão não os altera.
      exemplos_historicos: { total: Number(total?.n ?? 0), itens: exemplos },
      versao_ativa: ativa
        ? {
            id: ativa.id,
            versao: ativa.versao,
            cfop: ativa.cfopDestino,
            modo: ativa.modo,
          }
        : null,
    };
  }

  /** Ativa uma decisão nova, ou nova versão quando já há uma ativa igual. */
  async criar(input: {
    clienteId: string;
    itemId: string;
    cfop?: string;
    modo: ModoDecisaoFutura;
    dataInicio: string;
    justificativa: string;
    substituirAtiva?: boolean;
    loteId?: string;
    actorUserId: string;
  }) {
    validarData(input.dataInicio);
    const justificativa = validarJustificativa(input.justificativa);
    const contexto = await this.contextoDoItem(input.clienteId, input.itemId);
    if (!contexto.criterios.ok)
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_IDENTIDADE_INCOMPLETA',
        `Faltam dados para reaplicar a decisão: ${contexto.criterios.faltam.join(', ')}.`,
      );
    const criterios = contexto.criterios.criterios;
    if (input.modo === 'AUTOMATICO' && !contexto.criterios.podeAutomatico)
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_AUTOMATICO_INDISPONIVEL',
        'Este contexto só admite o modo de sugestão.',
      );
    const destino = await this.validarDestino(
      input.cfop ?? contexto.item.cfop,
      criterios,
    );
    return semCorrida(() =>
      this.database.db.transaction(async (tx) => {
        const [ativa] = await tx
          .select()
          .from(fiscalDecisoesCfopFuturas)
          .where(
            and(
              eq(fiscalDecisoesCfopFuturas.clienteId, input.clienteId),
              eq(fiscalDecisoesCfopFuturas.estado, 'ATIVA'),
              eq(
                fiscalDecisoesCfopFuturas.contraparteCnpjCpf,
                criterios.contraparteCnpjCpf,
              ),
              eq(
                fiscalDecisoesCfopFuturas.codigoProduto,
                criterios.codigoProduto,
              ),
              eq(fiscalDecisoesCfopFuturas.ncm, criterios.ncm),
              eq(fiscalDecisoesCfopFuturas.cfopXml, criterios.cfopXml),
              eq(
                fiscalDecisoesCfopFuturas.tipoOperacao,
                criterios.tipoOperacao,
              ),
              criterios.cstIcmsOrigem === null
                ? isNull(fiscalDecisoesCfopFuturas.cstIcmsOrigem)
                : eq(
                    fiscalDecisoesCfopFuturas.cstIcmsOrigem,
                    criterios.cstIcmsOrigem,
                  ),
              criterios.csosnOrigem === null
                ? isNull(fiscalDecisoesCfopFuturas.csosnOrigem)
                : eq(
                    fiscalDecisoesCfopFuturas.csosnOrigem,
                    criterios.csosnOrigem,
                  ),
            ),
          )
          .for('update')
          .limit(1);
        if (ativa && !input.substituirAtiva)
          throw erro(
            ConflictException,
            'DECISAO_FUTURA_JA_ATIVA',
            `Já existe uma decisão ativa para estes critérios (versão ${ativa.versao}, CFOP ${ativa.cfopDestino}). Confirme a substituição por uma nova versão.`,
          );
        if (ativa)
          await tx
            .update(fiscalDecisoesCfopFuturas)
            .set({
              estado: 'SUBSTITUIDA',
              encerradaEm: sql`now()`,
              encerradaPorUserId: input.actorUserId,
              motivoEncerramento: justificativa,
            })
            .where(eq(fiscalDecisoesCfopFuturas.id, ativa.id));
        const [criada] = await tx
          .insert(fiscalDecisoesCfopFuturas)
          .values({
            grupoId: ativa?.grupoId ?? randomUUID(),
            versao: (ativa?.versao ?? 0) + 1,
            clienteId: input.clienteId,
            ...criterios,
            cfopDestino: destino.codigo,
            modo: input.modo,
            dataInicio: input.dataInicio,
            justificativa,
            autorUserId: input.actorUserId,
            origemItemId: input.itemId,
            origemLoteId: input.loteId ?? null,
          })
          .returning();
        await tx.insert(eventosAuditoria).values({
          atorUserId: input.actorUserId,
          acao: ativa
            ? 'DECISAO_CFOP_FUTURA_NOVA_VERSAO'
            : 'DECISAO_CFOP_FUTURA_ATIVADA',
          entidadeTipo: 'FISCAL_DECISAO_CFOP_FUTURA',
          entidadeId: criada.id,
          dados: {
            clienteId: input.clienteId,
            grupoId: criada.grupoId,
            versao: criada.versao,
            cfop: criada.cfopDestino,
            modo: criada.modo,
            dataInicio: criada.dataInicio,
            criterios,
            justificativa,
            origemItemId: input.itemId,
            origemLoteId: input.loteId ?? null,
            substituiu: ativa?.id ?? null,
          },
        });
        return this.paraResposta(criada);
      }),
    );
  }

  async listar(clienteId: string) {
    const autor = sql<
      string | null
    >`(SELECT ${user.name} FROM ${user} WHERE ${user.id} = ${fiscalDecisoesCfopFuturas.autorUserId})`;
    const linhas = await this.database.db
      .select({
        decisao: fiscalDecisoesCfopFuturas,
        autorNome: autor,
        itensDecididos: sql<number>`(SELECT count(*)::int FROM ${documentosFiscaisItens} WHERE ${documentosFiscaisItens.cfopDecisaoFuturaId} = ${fiscalDecisoesCfopFuturas.id} AND ${documentosFiscaisItens.cfopOrigemResolucao} = 'DECISAO_FUTURA')`,
      })
      .from(fiscalDecisoesCfopFuturas)
      .where(eq(fiscalDecisoesCfopFuturas.clienteId, clienteId))
      .orderBy(
        asc(fiscalDecisoesCfopFuturas.codigoProduto),
        asc(fiscalDecisoesCfopFuturas.grupoId),
        desc(fiscalDecisoesCfopFuturas.versao),
      );
    return linhas.map((l) => ({
      ...this.paraResposta(l.decisao),
      autor_nome: l.autorNome,
      itens_decididos: Number(l.itensDecididos ?? 0),
    }));
  }

  /** Pausa a versão ativa: novos documentos deixam de recebê-la. */
  async pausar(input: {
    id: string;
    clienteId: string;
    motivo: string;
    actorUserId: string;
  }) {
    const motivo = validarJustificativa(input.motivo);
    return this.database.db.transaction(async (tx) => {
      const [versao] = await tx
        .select()
        .from(fiscalDecisoesCfopFuturas)
        .where(
          and(
            eq(fiscalDecisoesCfopFuturas.id, input.id),
            eq(fiscalDecisoesCfopFuturas.clienteId, input.clienteId),
          ),
        )
        .for('update')
        .limit(1);
      if (!versao) throw new NotFoundException('Decisão não encontrada.');
      if (versao.estado !== 'ATIVA')
        throw erro(
          ConflictException,
          'DECISAO_FUTURA_NAO_ATIVA',
          'Só uma versão ativa pode ser pausada.',
        );
      const [pausada] = await tx
        .update(fiscalDecisoesCfopFuturas)
        .set({
          estado: 'PAUSADA',
          encerradaEm: sql`now()`,
          encerradaPorUserId: input.actorUserId,
          motivoEncerramento: motivo,
        })
        .where(eq(fiscalDecisoesCfopFuturas.id, versao.id))
        .returning();
      await tx.insert(eventosAuditoria).values({
        atorUserId: input.actorUserId,
        acao: 'DECISAO_CFOP_FUTURA_PAUSADA',
        entidadeTipo: 'FISCAL_DECISAO_CFOP_FUTURA',
        entidadeId: versao.id,
        dados: {
          clienteId: versao.clienteId,
          grupoId: versao.grupoId,
          versao: versao.versao,
          motivo,
        },
      });
      return this.paraResposta(pausada);
    });
  }

  /**
   * Nova versão a partir da mais recente do grupo (ativa ou pausada), com os
   * mesmos critérios. Encerra a ativa e começa nova janela de vigência.
   */
  async novaVersao(input: {
    id: string;
    clienteId: string;
    cfop?: string;
    modo: ModoDecisaoFutura;
    dataInicio: string;
    justificativa: string;
    actorUserId: string;
  }) {
    validarData(input.dataInicio);
    const justificativa = validarJustificativa(input.justificativa);
    const [base] = await this.database.db
      .select()
      .from(fiscalDecisoesCfopFuturas)
      .where(
        and(
          eq(fiscalDecisoesCfopFuturas.id, input.id),
          eq(fiscalDecisoesCfopFuturas.clienteId, input.clienteId),
        ),
      )
      .limit(1);
    if (!base) throw new NotFoundException('Decisão não encontrada.');
    const criterios: CriteriosDecisaoFutura = {
      contraparteCnpjCpf: base.contraparteCnpjCpf,
      codigoProduto: base.codigoProduto,
      ncm: base.ncm,
      cfopXml: base.cfopXml,
      tipoOperacao: base.tipoOperacao as 'ENTRADA' | 'SAIDA',
      cstIcmsOrigem: base.cstIcmsOrigem,
      csosnOrigem: base.csosnOrigem,
    };
    const podeAutomatico = criteriosDoItem(
      {
        ...criterios,
        cstIcms: criterios.cstIcmsOrigem,
        csosnIcms: criterios.csosnOrigem,
      },
      criterios.contraparteCnpjCpf,
    );
    if (
      input.modo === 'AUTOMATICO' &&
      (!podeAutomatico.ok || !podeAutomatico.podeAutomatico)
    )
      throw erro(
        UnprocessableEntityException,
        'DECISAO_FUTURA_AUTOMATICO_INDISPONIVEL',
        'Este contexto só admite o modo de sugestão.',
      );
    const destino = await this.validarDestino(
      input.cfop ?? base.cfopDestino,
      criterios,
    );
    return semCorrida(() =>
      this.database.db.transaction(async (tx) => {
        const versoes = await tx
          .select()
          .from(fiscalDecisoesCfopFuturas)
          .where(eq(fiscalDecisoesCfopFuturas.grupoId, base.grupoId))
          .orderBy(desc(fiscalDecisoesCfopFuturas.versao))
          .for('update');
        const ultima = versoes[0];
        if (ultima.id !== base.id)
          throw erro(
            ConflictException,
            'DECISAO_FUTURA_VERSAO_DESATUALIZADA',
            'Existe uma versão mais recente desta decisão. Recarregue antes de alterar.',
          );
        if (ultima.estado === 'ATIVA')
          await tx
            .update(fiscalDecisoesCfopFuturas)
            .set({
              estado: 'SUBSTITUIDA',
              encerradaEm: sql`now()`,
              encerradaPorUserId: input.actorUserId,
              motivoEncerramento: justificativa,
            })
            .where(eq(fiscalDecisoesCfopFuturas.id, ultima.id));
        const [criada] = await tx
          .insert(fiscalDecisoesCfopFuturas)
          .values({
            grupoId: base.grupoId,
            versao: ultima.versao + 1,
            clienteId: base.clienteId,
            ...criterios,
            cfopDestino: destino.codigo,
            modo: input.modo,
            dataInicio: input.dataInicio,
            justificativa,
            autorUserId: input.actorUserId,
            origemItemId: base.origemItemId,
            origemLoteId: base.origemLoteId,
          })
          .returning();
        await tx.insert(eventosAuditoria).values({
          atorUserId: input.actorUserId,
          acao: 'DECISAO_CFOP_FUTURA_NOVA_VERSAO',
          entidadeTipo: 'FISCAL_DECISAO_CFOP_FUTURA',
          entidadeId: criada.id,
          dados: {
            clienteId: base.clienteId,
            grupoId: base.grupoId,
            versao: criada.versao,
            anterior: {
              id: ultima.id,
              versao: ultima.versao,
              estado: ultima.estado,
            },
            cfop: criada.cfopDestino,
            modo: criada.modo,
            dataInicio: criada.dataInicio,
            justificativa,
          },
        });
        return this.paraResposta(criada);
      }),
    );
  }

  private paraResposta(d: typeof fiscalDecisoesCfopFuturas.$inferSelect) {
    return {
      id: d.id,
      grupo_id: d.grupoId,
      versao: d.versao,
      estado: d.estado,
      modo: d.modo,
      cfop: d.cfopDestino,
      criterios: {
        contraparte_cnpj_cpf: d.contraparteCnpjCpf,
        codigo_produto: d.codigoProduto,
        ncm: d.ncm,
        cfop_xml: d.cfopXml,
        tipo_operacao: d.tipoOperacao,
        cst_icms_origem: d.cstIcmsOrigem,
        csosn_origem: d.csosnOrigem,
      },
      data_inicio: d.dataInicio,
      vigencia: descreverVigencia(d.dataInicio),
      ativada_em: d.ativadaEm.toISOString(),
      encerrada_em: d.encerradaEm?.toISOString() ?? null,
      justificativa: d.justificativa,
      motivo_encerramento: d.motivoEncerramento,
      autor_user_id: d.autorUserId,
    };
  }
}
