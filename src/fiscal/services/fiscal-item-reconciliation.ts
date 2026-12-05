import { ConflictException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  documentosFiscais,
  documentosFiscaisItens,
} from '../../database/schema';

import {
  arquivarItensObsoletos,
  type ItemParaArquivar,
  type MotivoArquivamentoItem,
} from './fiscal-item-archive';
type DatabaseExecutor =
  | DatabaseService['db']
  | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/**
 * Reconciliação idempotente de itens de documento fiscal (achado F01).
 *
 * Substitui o padrão destrutivo `delete + reinsert`, que apagava as identidades
 * dos itens (ids) e, por cascata, as decisões humanas de classificação
 * (`classificacao_destinacao_aprendizado.itemId ON DELETE CASCADE`) e o vínculo
 * com o ativo permanente (`ciap_ativo_permanente.documentoFiscalItemId`).
 *
 * A identidade estável do item dentro do documento é o par
 * `numeroItem` + `codigoProduto`. O `numeroItem` sozinho é a posição na nota
 * (uniqueIndex `uidx_item_doc_num`), mas usar também o `codigoProduto` evita
 * que uma reemissão que reordene/insira itens faça um item herdar a decisão
 * humana de outro produto que passou a ocupar a mesma posição.
 *
 * Regras de preservação (mantém / insere / marca-ausente; NUNCA deleta):
 *  - Itens existentes (mesma identidade) são ATUALIZADOS in-place, mantendo o
 *    `id` e as colunas de decisão humana.
 *  - Itens novos são INSERIDOS.
 *  - Itens que sumiram do XML, ou cuja posição passou a ser ocupada por outro
 *    produto, são ARQUIVADOS (snapshot do item, do aprendizado e das decisões
 *    em `documentos_fiscais_itens_historico`) e saem da tabela corrente, para
 *    não compor totais nem colidir com `uidx_item_doc_num`. Itens vinculados
 *    ao CIAP nunca são removidos: ficam em revisão e, se a posição for
 *    reusada, a reimportação é rejeitada com conflito explícito.
 *
 * Colunas NUNCA sobrescritas (decisão humana / identidade):
 *  - id, criadoEm (identidade e origem)
 *  - cfopManual, destinacaoMercadoria, destinacaoOrigem (override humano)
 *  - quando cfopManual é true: cfop, cfopOrigemResolucao,
 *    destinacaoInferida, destinacaoConfianca, destinacaoJustificativa,
 *    cstIcms, csosnIcms, cstPis, cstCofins (a decisão manual prevalece).
 *  - o motivo da decisão manual só é atualizado quando o sentido exige revisão.
 */

// Colunas que representam a decisão humana derivada de uma classificação/CFOP
// manual: quando o item foi marcado como manual, nenhuma delas é sobrescrita.
const CAMPOS_DECISAO_MANUAL = [
  'cfop',
  'cfopOrigemResolucao',
  'cfopMotivoResolucao',
  'destinacaoInferida',
  'destinacaoConfianca',
  'destinacaoJustificativa',
  'cstIcms',
  'csosnIcms',
  'cstPis',
  'cstCofins',
] as const;

// Colunas que nunca vêm do XML reimportado e representam decisão/identidade;
// removidas do patch de atualização em qualquer caso.
const CAMPOS_PROTEGIDOS = new Set<string>([
  'id',
  'documentoFiscalId',
  'clienteId',
  'criadoEm',
  'cfopManual',
  'destinacaoMercadoria',
  'destinacaoOrigem',
]);

// Aceita qualquer objeto de item de escrituração (o shape concreto varia entre
// os canais). Só exige a identidade estável `numeroItem` + `codigoProduto`.
type ItemInsert = {
  numeroItem?: number;
  codigoProduto?: string;
  tipoOperacaoEscriturada?: string;
};

interface ExistingItem {
  id: string;
  numeroItem: number;
  codigoProduto: string;
  cfopManual: boolean;
  cfop?: string;
}

export interface ReconciliacaoResultado {
  atualizados: number;
  inseridos: number;
  ausentes: number;
  arquivados: number;
  /** Itens ausentes mantidos por vínculo de CIAP, marcados para revisão. */
  bloqueadosCiap: number;
}

/**
 * Deriva a chave de identidade estável de um item dentro do documento a partir
 * do par `numeroItem` + `codigoProduto`. Exportada para teste unitário.
 */
export function chaveIdentidadeItem(item: {
  numeroItem?: number;
  codigoProduto?: string;
}): string | null {
  if (typeof item.numeroItem !== 'number') return null;
  if (typeof item.codigoProduto !== 'string' || item.codigoProduto === '') {
    return null;
  }
  return `${item.numeroItem}::${item.codigoProduto}`;
}

/**
 * Monta o patch de atualização de um item existente, removendo as colunas de
 * decisão humana. Exportada para teste unitário.
 */
export function montarPatchAtualizacao(
  item: ItemInsert,
  existente: Pick<ExistingItem, 'cfopManual' | 'cfop'>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [chave, valor] of Object.entries(
    item as Record<string, unknown>,
  )) {
    if (CAMPOS_PROTEGIDOS.has(chave)) continue;
    if (
      existente.cfopManual &&
      (CAMPOS_DECISAO_MANUAL as readonly string[]).includes(chave)
    ) {
      continue;
    }
    patch[chave] = valor;
  }
  if (mantemCfopManualNaSaida(item, existente)) {
    const incompativel = !/^[567]/.test(existente.cfop ?? '');
    patch.cfopRevisaoNecessaria = incompativel;
    if (incompativel) {
      patch.cfopMotivoResolucao =
        'O CFOP manual precisa ser revisto porque a operação é uma saída para a empresa.';
    }
  }
  return patch;
}

function mantemCfopManualNaSaida(
  item: ItemInsert,
  existente: Pick<ExistingItem, 'cfopManual' | 'cfop'>,
) {
  return (
    existente.cfopManual &&
    item.tipoOperacaoEscriturada === 'SAIDA' &&
    Boolean(existente.cfop)
  );
}

/**
 * Calcula o plano de reconciliação (quais itens atualizar, inserir e marcar
 * como ausentes) sem executar I/O. Função pura, exportada para teste unitário.
 *
 * NUNCA produz uma instrução de exclusão: itens existentes que não aparecem no
 * conjunto novo são devolvidos em `ausentes` para tratamento não destrutivo.
 */
export function planejarReconciliacao<T extends ItemInsert>(
  novos: T[],
  existentes: ExistingItem[],
): {
  atualizar: Array<{ existente: ExistingItem; item: T }>;
  inserir: T[];
  ausentes: ExistingItem[];
  arquivar: Array<{ existente: ExistingItem; motivo: MotivoArquivamentoItem }>;
} {
  const existentesPorChave = new Map<string, ExistingItem>();
  for (const e of existentes) {
    const chave = chaveIdentidadeItem(e);
    if (chave !== null) existentesPorChave.set(chave, e);
  }

  const chavesNovas = new Set<string>();
  const atualizar: Array<{ existente: ExistingItem; item: T }> = [];
  const inserir: T[] = [];

  for (const item of novos) {
    const chave = chaveIdentidadeItem(item);
    if (chave === null) {
      // Sem identidade estável: trata como inserção (não deveria ocorrer para
      // NF-e, cujo numeroItem/codigoProduto são obrigatórios).
      inserir.push(item);
      continue;
    }
    chavesNovas.add(chave);
    const existente = existentesPorChave.get(chave);
    if (existente) {
      atualizar.push({ existente, item });
    } else {
      inserir.push(item);
    }
  }

  const ausentes = existentes.filter((e) => {
    const chave = chaveIdentidadeItem(e);
    return chave === null || !chavesNovas.has(chave);
  });

  const posicoesNovas = new Set(
    inserir
      .map((item) => item.numeroItem)
      .filter((n): n is number => typeof n === 'number'),
  );
  const arquivar = ausentes.map((existente) => ({
    existente,
    motivo: posicoesNovas.has(existente.numeroItem)
      ? ('POSICAO_REUSADA' as const)
      : ('AUSENTE_NO_XML' as const),
  }));
  return { atualizar, inserir, ausentes, arquivar };
}

/**
 * Executa a reconciliação idempotente dos itens de um documento fiscal dentro
 * de uma transação. Preserva ids e decisões humanas dos itens que continuam no
 * XML. Os que saíram são arquivados antes de qualquer inserção, o que libera a
 * posição para o novo produto sem violar o índice único.
 */
export async function reconciliarItensDocumento<T extends ItemInsert>(
  tx: DatabaseExecutor,
  params: {
    documentoFiscalId: string;
    clienteId: string;
    itens: T[];
  },
  arquivador: typeof arquivarItensObsoletos = arquivarItensObsoletos,
): Promise<ReconciliacaoResultado> {
  const existentes: ExistingItem[] = await tx
    .select({
      id: documentosFiscaisItens.id,
      numeroItem: documentosFiscaisItens.numeroItem,
      codigoProduto: documentosFiscaisItens.codigoProduto,
      cfopManual: documentosFiscaisItens.cfopManual,
      cfop: documentosFiscaisItens.cfop,
    })
    .from(documentosFiscaisItens)
    .where(
      eq(documentosFiscaisItens.documentoFiscalId, params.documentoFiscalId),
    );

  const { atualizar, inserir, ausentes, arquivar } = planejarReconciliacao(
    params.itens,
    existentes,
  );

  const arquivamento = await arquivador(tx, {
    documentoFiscalId: params.documentoFiscalId,
    clienteId: params.clienteId,
    itens: arquivar.map(({ existente, motivo }): ItemParaArquivar => ({
      id: existente.id,
      motivo,
    })),
  });
  if (arquivamento.bloqueadosCiap.length > 0) {
    const bloqueados = new Set(arquivamento.bloqueadosCiap);
    const posicoesNovas = new Set(inserir.map((item) => item.numeroItem));
    const colisao = arquivar.find(
      ({ existente }) =>
        bloqueados.has(existente.id) && posicoesNovas.has(existente.numeroItem),
    );
    if (colisao)
      throw new ConflictException(
        `O item ${colisao.existente.numeroItem} está vinculado ao CIAP e a reimportação trouxe outro produto nessa posição. Resolva o vínculo antes de reimportar.`,
      );
    await tx
      .update(documentosFiscaisItens)
      .set({
        cfopRevisaoNecessaria: true,
        cfopMotivoResolucao:
          'Item ausente no XML reimportado e vinculado ao CIAP; requer revisão.',
        atualizadoEm: new Date(),
      })
      .where(inArray(documentosFiscaisItens.id, arquivamento.bloqueadosCiap));
    await tx
      .update(documentosFiscais)
      .set({
        escrituracaoStatus: sql`CASE WHEN ${documentosFiscais.escriturado} THEN 'PENDENTE_REVISAO' ELSE ${documentosFiscais.escrituracaoStatus} END`,
      })
      .where(eq(documentosFiscais.id, params.documentoFiscalId));
  }
  for (const { existente, item } of atualizar) {
    const patch = montarPatchAtualizacao(item, existente);
    patch.atualizadoEm = new Date();
    await tx
      .update(documentosFiscaisItens)
      .set(patch)
      .where(eq(documentosFiscaisItens.id, existente.id));
  }

  for (let offset = 0; offset < inserir.length; offset += 300) {
    const lote = inserir.slice(offset, offset + 300).map((item) => ({
      ...(item as object),
      documentoFiscalId: params.documentoFiscalId,
      clienteId: params.clienteId,
    })) as (typeof documentosFiscaisItens.$inferInsert)[];
    await tx.insert(documentosFiscaisItens).values(lote);
  }

  if (
    atualizar.some(({ existente, item }) =>
      mantemCfopManualNaSaida(item, existente),
    )
  ) {
    await tx
      .update(documentosFiscais)
      .set({
        escrituracaoStatus: sql`CASE
        WHEN ${documentosFiscais.integridadeStatus} <> 'OK' OR EXISTS (
          SELECT 1 FROM ${documentosFiscaisItens}
          WHERE ${documentosFiscaisItens.documentoFiscalId} = ${documentosFiscais.id}
            AND ${documentosFiscaisItens.cfopRevisaoNecessaria}
        ) THEN 'PENDENTE_REVISAO' ELSE 'ESCRITURADO' END`,
      })
      .where(
        and(
          eq(documentosFiscais.id, params.documentoFiscalId),
          eq(documentosFiscais.escriturado, true),
        ),
      );
  }

  return {
    atualizados: atualizar.length,
    inseridos: inserir.length,
    ausentes: ausentes.length,
    arquivados: arquivamento.arquivados,
    bloqueadosCiap: arquivamento.bloqueadosCiap.length,
  };
}
