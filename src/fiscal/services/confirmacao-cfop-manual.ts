import { eq, sql } from 'drizzle-orm';
import type { DatabaseService } from '../../database/database.service';
import {
  documentosFiscaisItens,
  eventosAuditoria,
} from '../../database/schema';
import { SEM_EFEITO_DE_REGRA } from './efeito-regra-item';
import { SEM_PENDENCIA_DE_ITEM } from './motivos-item-fiscal';

type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/** Canal que confirmou o CFOP, gravado na trilha de auditoria. */
export type OrigemConfirmacaoCfop =
  'DETALHE_DOCUMENTO' | 'REVISAO_CFOP' | 'REVISAO_CFOP_LOTE';

/**
 * Núcleo da confirmação manual de CFOP de um item, compartilhado pela edição
 * no detalhe, pela fila e pelo lote: grava a decisão humana (que substitui o
 * efeito de regra anterior e resolve a pendência de CFOP do item) e a trilha
 * de auditoria na mesma transação.
 *
 * Pressupõe que o chamador já validou o código no catálogo (sentido e
 * abrangência), adquiriu os locks do protocolo e releu o item sob lock. A
 * aptidão do documento é recalculada pelo chamador, uma vez por documento.
 */
export async function gravarCfopManualDoItem(
  tx: Tx,
  input: {
    item: {
      id: string;
      clienteId: string;
      documentoFiscalId: string;
      cfop: string;
    };
    codigo: string;
    actorUserId: string;
    motivo?: string | null;
    origem: OrigemConfirmacaoCfop;
    /** Identificador do lote, quando a decisão veio de uma confirmação em lote. */
    protocolo?: string;
  },
) {
  const [atualizado] = await tx
    .update(documentosFiscaisItens)
    .set({
      cfop: input.codigo,
      cfopManual: true,
      cfopOrigemResolucao: 'MANUAL',
      ...SEM_EFEITO_DE_REGRA,
      ...SEM_PENDENCIA_DE_ITEM,
      cfopMotivoResolucao: 'CFOP confirmado pelo responsável fiscal.',
      cfopRevisaoNecessaria: false,
      // Decisão humana: deixa de ser sugestão ou decisão reaplicada.
      cfopDecisaoFuturaId: null,
      atualizadoEm: sql`clock_timestamp()`,
    })
    .where(eq(documentosFiscaisItens.id, input.item.id))
    .returning();
  await tx.insert(eventosAuditoria).values({
    atorUserId: input.actorUserId,
    acao: 'DOCUMENTO_FISCAL_ITEM_CFOP_EDITADO',
    entidadeTipo: 'DOCUMENTO_FISCAL_ITEM',
    entidadeId: input.item.id,
    dados: {
      clienteId: input.item.clienteId,
      documentoId: input.item.documentoFiscalId,
      cfopAnterior: input.item.cfop,
      cfopNovo: input.codigo,
      motivo: input.motivo?.trim() || null,
      origem: input.origem,
      ...(input.protocolo ? { protocolo: input.protocolo } : {}),
    },
  });
  return atualizado;
}
