import { eq, inArray } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  ciapAtivoPermanente,
  ciapMovimentos,
  classificacaoDestinacaoAprendizado,
  documentosFiscaisItens,
  documentosFiscaisItensHistorico,
  fiscalDecisoesItem,
} from '../../database/schema';

type DatabaseExecutor =
  | DatabaseService['db']
  | Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

export type MotivoArquivamentoItem = 'AUSENTE_NO_XML' | 'POSICAO_REUSADA';

export interface ItemParaArquivar {
  id: string;
  motivo: MotivoArquivamentoItem;
}

export interface ResultadoArquivamento {
  arquivados: number;
  /** Itens com vínculo de CIAP: permanecem na tabela corrente para revisão. */
  bloqueadosCiap: string[];
}

/**
 * Retira da tabela corrente os itens que o XML vigente não contém mais,
 * guardando o snapshot completo (item, evidência de aprendizado e decisões por
 * tributo) em `documentos_fiscais_itens_historico`. O snapshot preserva a
 * decisão humana original sem transferi-la a outro produto.
 *
 * Itens vinculados ao CIAP não são arquivados: remover a linha desfaria
 * silenciosamente o vínculo (FK `ON DELETE SET NULL`). Eles ficam em
 * `bloqueadosCiap` para tratamento explícito pelo chamador.
 */
export async function arquivarItensObsoletos(
  tx: DatabaseExecutor,
  params: {
    documentoFiscalId: string;
    clienteId: string;
    itens: ItemParaArquivar[];
  },
): Promise<ResultadoArquivamento> {
  if (params.itens.length === 0) return { arquivados: 0, bloqueadosCiap: [] };
  const ids = params.itens.map((item) => item.id);
  const [ativos, movimentos] = await Promise.all([
    tx
      .select({ itemId: ciapAtivoPermanente.documentoFiscalItemId })
      .from(ciapAtivoPermanente)
      .where(inArray(ciapAtivoPermanente.documentoFiscalItemId, ids)),
    tx
      .select({ itemId: ciapMovimentos.documentoFiscalItemId })
      .from(ciapMovimentos)
      .where(inArray(ciapMovimentos.documentoFiscalItemId, ids)),
  ]);
  const comCiap = new Set(
    [...ativos, ...movimentos]
      .map((row) => row.itemId)
      .filter((id): id is string => Boolean(id)),
  );
  const arquivaveis = params.itens.filter((item) => !comCiap.has(item.id));
  if (arquivaveis.length > 0) {
    const idsArquivaveis = arquivaveis.map((item) => item.id);
    const [linhas, aprendizado, decisoes] = await Promise.all([
      tx
        .select()
        .from(documentosFiscaisItens)
        .where(inArray(documentosFiscaisItens.id, idsArquivaveis)),
      tx
        .select()
        .from(classificacaoDestinacaoAprendizado)
        .where(
          inArray(classificacaoDestinacaoAprendizado.itemId, idsArquivaveis),
        ),
      tx
        .select()
        .from(fiscalDecisoesItem)
        .where(inArray(fiscalDecisoesItem.itemId, idsArquivaveis)),
    ]);
    const motivoPorId = new Map(arquivaveis.map((i) => [i.id, i.motivo]));
    await tx.insert(documentosFiscaisItensHistorico).values(
      linhas.map((linha) => ({
        documentoFiscalId: params.documentoFiscalId,
        clienteId: params.clienteId,
        itemIdOriginal: linha.id,
        numeroItem: linha.numeroItem,
        codigoProduto: linha.codigoProduto,
        motivo: motivoPorId.get(linha.id)!,
        snapshot: JSON.parse(
          JSON.stringify({
            item: linha,
            aprendizado: aprendizado.filter((a) => a.itemId === linha.id),
            decisoes: decisoes.filter((d) => d.itemId === linha.id),
          }),
        ) as Record<string, unknown>,
      })),
    );
    for (const id of idsArquivaveis)
      await tx
        .delete(documentosFiscaisItens)
        .where(eq(documentosFiscaisItens.id, id));
  }
  return {
    arquivados: arquivaveis.length,
    bloqueadosCiap: params.itens
      .filter((item) => comCiap.has(item.id))
      .map((item) => item.id),
  };
}
