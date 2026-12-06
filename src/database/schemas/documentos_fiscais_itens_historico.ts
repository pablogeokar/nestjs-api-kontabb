import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';
import { documentosFiscais } from './documentos_fiscais';

// Histórico de itens retirados do documento corrente em uma reimportação.
//
// A reconciliação (fiscal-item-reconciliation.ts) mantém em
// `documentos_fiscais_itens` somente os itens do XML vigente. Um item ausente
// do novo XML, ou cuja posição (`numero_item`) passou a ser ocupada por outro
// produto, é arquivado aqui com o snapshot completo (linha do item, evidência
// de aprendizado e decisões por tributo) antes de sair da tabela corrente.
// Assim o total corrente do documento não inclui a linha obsoleta, o índice
// único documento + número do item não colide, e nenhuma decisão manual é
// transferida a outro produto. O histórico nunca é lido pelos consumidores
// fiscais correntes.
export const documentosFiscaisItensHistorico = pgTable(
  'documentos_fiscais_itens_historico',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentoFiscalId: uuid('documento_fiscal_id').notNull(),
    clienteId: uuid('cliente_id').notNull(),
    // Sem FK: o item original deixa de existir na tabela corrente.
    itemIdOriginal: uuid('item_id_original').notNull(),
    numeroItem: integer('numero_item').notNull(),
    codigoProduto: text('codigo_produto'),
    motivo: varchar('motivo', { length: 30 }).notNull(),
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    arquivadoEm: timestamp('arquivado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_item_historico_documento',
      columns: [table.documentoFiscalId],
      foreignColumns: [documentosFiscais.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_item_historico_cliente',
      columns: [table.clienteId],
      foreignColumns: [clientes.id],
    }).onDelete('cascade'),
    index('idx_item_historico_documento').on(table.documentoFiscalId),
    index('idx_item_historico_item_original').on(table.itemIdOriginal),
    check(
      'chk_item_historico_motivo',
      sql`${table.motivo} IN ('AUSENTE_NO_XML', 'POSICAO_REUSADA')`,
    ),
  ],
);
