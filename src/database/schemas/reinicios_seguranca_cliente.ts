import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { user } from './user';
// Reinício da segurança de um CLIENTE por ADMIN. A justificativa fica só aqui;
// a auditoria referencia o id.
export const reiniciosSegurancaCliente = pgTable(
  'reinicios_seguranca_cliente',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteUserId: text('cliente_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    adminUserId: text('admin_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    justificativa: text('justificativa').notNull(),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    index('idx_reinicios_seguranca_cliente_user').on(table.clienteUserId),
  ],
);
