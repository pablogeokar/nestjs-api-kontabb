import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import {
  documentosFiscais,
  documentosFiscaisItens,
  fiscalDecisoesCfopFuturas,
  fiscalRevisaoCfopLotes,
} from '../../database/schema';
import {
  type CriteriosDecisaoFutura,
  criteriosDoItem,
  type ModoDecisaoFutura,
} from './decisao-cfop-futura';
import { contraparteCnpjCpf, contraparteNome } from './fiscal-itens.service';
import type {
  LinhaPrevia,
  ResultadoLoteRevisaoCfop,
} from './revisao-cfop-lote.service';
import { RevisaoCfopDecisoesService } from './revisao-cfop-decisoes.service';

/**
 * O que a revisão faria com as regras para notas futuras, por produto do
 * fornecedor: criar, substituir a ativa (que não foi acionada ou tem outro
 * CFOP), manter a ativa idêntica, ou não criar por falta de identidade.
 */
export type AcaoRegraFutura = 'CRIAR' | 'SUBSTITUIR' | 'MANTER' | 'NAO_CRIAR';

export interface RegraFuturaPlanejada {
  acao: AcaoRegraFutura;
  produto: { codigo: string; descricao: string; ncm: string | null };
  contraparte: { cnpj_cpf: string | null; nome: string | null };
  cfop_xml: string | null;
  tipo_operacao: string;
  cfop: string;
  modo: ModoDecisaoFutura;
  /** Itens da revisão neste contexto. */
  itens: number;
  item_representativo_id: string;
  ativa: { id: string; versao: number; cfop: string; modo: string } | null;
  /** Por que fica só como sugestão, ou por que não pode ser criada. */
  aviso: string | null;
  criterios: CriteriosDecisaoFutura | null;
}

export interface RegraFuturaGravada {
  acao: 'CRIADA' | 'SUBSTITUIDA' | 'MANTIDA' | 'NAO_CRIADA';
  produto: RegraFuturaPlanejada['produto'];
  contraparte: RegraFuturaPlanejada['contraparte'];
  cfop: string;
  modo: ModoDecisaoFutura;
  decisao_id: string | null;
  versao: number | null;
  aviso: string | null;
}

export interface ResultadoRegrasFuturas {
  criadas: number;
  substituidas: number;
  mantidas: number;
  nao_criadas: number;
  regras: RegraFuturaGravada[];
}

/** Máximo de contextos listados por revisão (um lote tem até 500 itens). */
const LIMITE_REGRAS = 500;

function mensagem(e: unknown) {
  const resposta = (e as { getResponse?: () => unknown })?.getResponse?.();
  if (resposta && typeof resposta === 'object' && 'message' in resposta) {
    const m = resposta.message;
    return Array.isArray(m) ? m.join(' ') : String(m);
  }
  return e instanceof Error ? e.message : 'Falha ao gravar a regra.';
}

/**
 * Reaplicação automática das revisões a notas futuras: cada correção (item ou
 * lote) pode virar regra para os mesmos produtos dos mesmos fornecedores. O
 * plano aparece na prévia; a gravação acontece depois da revisão confirmada,
 * pelo mesmo núcleo da ativação manual (`RevisaoCfopDecisoesService.criar`).
 */
@Injectable()
export class RevisaoCfopReaplicacaoService {
  constructor(
    private readonly database: DatabaseService,
    private readonly decisoes: RevisaoCfopDecisoesService,
  ) {}

  /** Regras que a revisão destes itens com o CFOP `cfop` gravaria. */
  async planejar(input: {
    clienteId: string;
    itemIds: string[];
    cfop: string;
  }): Promise<RegraFuturaPlanejada[]> {
    if (input.itemIds.length === 0) return [];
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
        contraparte: contraparteCnpjCpf,
        contraparteNome,
      })
      .from(documentosFiscaisItens)
      .innerJoin(
        documentosFiscais,
        eq(documentosFiscais.id, documentosFiscaisItens.documentoFiscalId),
      )
      .where(
        and(
          inArray(documentosFiscaisItens.id, input.itemIds),
          eq(documentosFiscais.clienteId, input.clienteId),
        ),
      );
    const planos = new Map<string, RegraFuturaPlanejada>();
    for (const item of itens) {
      const r = criteriosDoItem(item, item.contraparte);
      const chave = r.ok
        ? JSON.stringify(r.criterios)
        : `incompleto:${item.id}`;
      const atual = planos.get(chave);
      if (atual) {
        atual.itens += 1;
        continue;
      }
      planos.set(chave, {
        acao: r.ok ? 'CRIAR' : 'NAO_CRIAR',
        produto: {
          codigo: item.codigoProduto,
          descricao: item.descricao,
          ncm: item.ncm,
        },
        contraparte: { cnpj_cpf: item.contraparte, nome: item.contraparteNome },
        cfop_xml: item.cfopXml,
        tipo_operacao: item.tipoOperacao,
        cfop: input.cfop,
        modo: r.ok && r.podeAutomatico ? 'AUTOMATICO' : 'SUGERIR',
        itens: 1,
        item_representativo_id: item.id,
        ativa: null,
        aviso: r.ok
          ? r.podeAutomatico
            ? null
            : (r.avisos[0] ?? 'Este contexto só admite sugestão.')
          : `Faltam dados para reaplicar: ${r.faltam.join(', ')}.`,
        criterios: r.ok ? r.criterios : null,
      });
    }
    const lista = [...planos.values()].slice(0, LIMITE_REGRAS);
    const completos = lista.filter((p) => p.criterios);
    if (completos.length) {
      const ativas = await this.database.db
        .select()
        .from(fiscalDecisoesCfopFuturas)
        .where(
          and(
            eq(fiscalDecisoesCfopFuturas.clienteId, input.clienteId),
            eq(fiscalDecisoesCfopFuturas.estado, 'ATIVA'),
            inArray(fiscalDecisoesCfopFuturas.codigoProduto, [
              ...new Set(completos.map((p) => p.criterios!.codigoProduto)),
            ]),
          ),
        );
      for (const plano of completos) {
        const c = plano.criterios!;
        const ativa = ativas.find(
          (a) =>
            a.contraparteCnpjCpf === c.contraparteCnpjCpf &&
            a.codigoProduto === c.codigoProduto &&
            a.ncm === c.ncm &&
            a.cfopXml === c.cfopXml &&
            a.tipoOperacao === c.tipoOperacao &&
            (a.cstIcmsOrigem ?? null) === c.cstIcmsOrigem &&
            (a.csosnOrigem ?? null) === c.csosnOrigem,
        );
        if (!ativa) continue;
        plano.ativa = {
          id: ativa.id,
          versao: ativa.versao,
          cfop: ativa.cfopDestino,
          modo: ativa.modo,
        };
        // A ativa idêntica já cobre as notas futuras; qualquer diferença
        // (CFOP ou modo) significa que ela não resolveu e é substituída.
        plano.acao =
          ativa.cfopDestino === plano.cfop && ativa.modo === plano.modo
            ? 'MANTER'
            : 'SUBSTITUIR';
      }
    }
    return lista.sort((a, b) =>
      a.produto.descricao.localeCompare(b.produto.descricao, 'pt-BR'),
    );
  }

  /** Grava as regras do plano, uma a uma; a falha de uma não desfaz as outras. */
  async gravar(input: {
    clienteId: string;
    planos: RegraFuturaPlanejada[];
    dataInicio: string;
    loteId?: string;
    actorUserId: string;
  }): Promise<ResultadoRegrasFuturas> {
    const regras: RegraFuturaGravada[] = [];
    for (const plano of input.planos) {
      const base = {
        produto: plano.produto,
        contraparte: plano.contraparte,
        cfop: plano.cfop,
        modo: plano.modo,
      };
      if (plano.acao === 'NAO_CRIAR' || plano.acao === 'MANTER') {
        regras.push({
          ...base,
          acao: plano.acao === 'MANTER' ? 'MANTIDA' : 'NAO_CRIADA',
          decisao_id: plano.ativa?.id ?? null,
          versao: plano.ativa?.versao ?? null,
          aviso: plano.aviso,
        });
        continue;
      }
      try {
        const criada = await this.decisoes.criar({
          clienteId: input.clienteId,
          itemId: plano.item_representativo_id,
          cfop: plano.cfop,
          modo: plano.modo,
          dataInicio: input.dataInicio,
          substituirAtiva: true,
          loteId: input.loteId,
          actorUserId: input.actorUserId,
        });
        regras.push({
          ...base,
          acao: criada.versao > 1 ? 'SUBSTITUIDA' : 'CRIADA',
          decisao_id: criada.id,
          versao: criada.versao,
          aviso: plano.aviso,
        });
      } catch (e) {
        regras.push({
          ...base,
          acao: 'NAO_CRIADA',
          decisao_id: null,
          versao: null,
          aviso: mensagem(e),
        });
      }
    }
    const conta = (acao: RegraFuturaGravada['acao']) =>
      regras.filter((r) => r.acao === acao).length;
    return {
      criadas: conta('CRIADA'),
      substituidas: conta('SUBSTITUIDA'),
      mantidas: conta('MANTIDA'),
      nao_criadas: conta('NAO_CRIADA'),
      regras,
    };
  }

  /** Regras do plano de uma prévia (itens elegíveis, CFOP do lote). */
  async planejarPrevia(previaId: string) {
    const [lote] = await this.database.db
      .select()
      .from(fiscalRevisaoCfopLotes)
      .where(eq(fiscalRevisaoCfopLotes.id, previaId))
      .limit(1);
    if (!lote) return [];
    return this.planejar({
      clienteId: lote.clienteId,
      cfop: lote.cfopDestino,
      itemIds: (lote.itens as LinhaPrevia[])
        .filter((i) => i.status === 'ELEGIVEL')
        .map((i) => i.item_id),
    });
  }

  /**
   * Depois do lote aplicado: grava as regras dos itens que continuam com o
   * CFOP do lote e guarda o resultado no próprio lote, para que a repetição
   * da confirmação devolva o mesmo desfecho sem gravar de novo.
   */
  async reaplicarLote(input: { loteId: string; actorUserId: string }) {
    const [lote] = await this.database.db
      .select()
      .from(fiscalRevisaoCfopLotes)
      .where(eq(fiscalRevisaoCfopLotes.id, input.loteId))
      .limit(1);
    const resultado = lote?.resultado as
      | (ResultadoLoteRevisaoCfop & { regras_futuras?: ResultadoRegrasFuturas })
      | null;
    if (!lote || lote.estado !== 'APLICADA' || !resultado) return null;
    if (resultado.regras_futuras) return resultado.regras_futuras;
    const ids = (lote.itens as LinhaPrevia[])
      .filter((i) => i.status === 'ELEGIVEL')
      .map((i) => i.item_id);
    // Só os itens que continuam com a decisão do lote.
    const corrigidos = ids.length
      ? await this.database.db
          .select({ id: documentosFiscaisItens.id })
          .from(documentosFiscaisItens)
          .where(
            and(
              inArray(documentosFiscaisItens.id, ids),
              eq(documentosFiscaisItens.cfop, lote.cfopDestino),
              eq(documentosFiscaisItens.cfopManual, true),
              eq(documentosFiscaisItens.cfopRevisaoNecessaria, false),
            ),
          )
      : [];
    const planos = await this.planejar({
      clienteId: lote.clienteId,
      cfop: lote.cfopDestino,
      itemIds: corrigidos.map((c) => c.id),
    });
    const regras = await this.gravar({
      clienteId: lote.clienteId,
      planos,
      dataInicio: lote.dataInicio,
      loteId: lote.id,
      actorUserId: input.actorUserId,
    });
    await this.database.db
      .update(fiscalRevisaoCfopLotes)
      .set({
        resultado: sql`${fiscalRevisaoCfopLotes.resultado} || ${JSON.stringify({ regras_futuras: regras })}::jsonb`,
      })
      .where(
        and(
          eq(fiscalRevisaoCfopLotes.id, lote.id),
          isNull(sql`${fiscalRevisaoCfopLotes.resultado} -> 'regras_futuras'`),
        ),
      );
    return regras;
  }

  /** Depois de uma correção unitária: regra do item corrigido. */
  async reaplicarItem(input: {
    clienteId: string;
    itemId: string;
    cfop: string;
    dataInicio: string;
    actorUserId: string;
  }) {
    const planos = await this.planejar({
      clienteId: input.clienteId,
      itemIds: [input.itemId],
      cfop: input.cfop,
    });
    return this.gravar({
      clienteId: input.clienteId,
      planos,
      dataInicio: input.dataInicio,
      actorUserId: input.actorUserId,
    });
  }
}
