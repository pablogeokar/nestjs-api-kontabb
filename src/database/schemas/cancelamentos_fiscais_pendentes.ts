import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';

/**
 * Evento de cancelamento (tpEvento 110111) importado manualmente cujo
 * documento ainda não existe para o cliente. É aplicado quando o XML do
 * documento (mesma chave) for importado, em qualquer ordem.
 */
export const cancelamentosFiscaisPendentes = pgTable(
  'cancelamentos_fiscais_pendentes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // null: evento importado sem cliente identificável (ex.: CT-e, em que o
    // cliente é o tomador); vale para qualquer cliente que importe a chave.
    clienteId: uuid('cliente_id').references(() => clientes.id, {
      onDelete: 'cascade',
    }),
    chaveAcesso: text('chave_acesso').notNull(),
    tipoDocumento: text('tipo_documento').notNull(),
    protocolo: text('protocolo'),
    dataEvento: timestamp('data_evento'),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_cancelamentos_pendentes_cliente_chave').on(
      table.clienteId,
      table.chaveAcesso,
    ),
    uniqueIndex('uidx_cancelamentos_pendentes_chave_global')
      .on(table.chaveAcesso)
      .where(sql`${table.clienteId} IS NULL`),
    index('idx_cancelamentos_pendentes_chave').on(table.chaveAcesso),
    check(
      'chk_cancelamentos_pendentes_chave',
      sql`length(${table.chaveAcesso}) = 44`,
    ),
    check(
      'chk_cancelamentos_pendentes_tipo',
      sql`${table.tipoDocumento} IN ('NFE', 'CTE')`,
    ),
  ],
);
