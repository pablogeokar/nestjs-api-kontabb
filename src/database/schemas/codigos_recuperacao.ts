import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { user } from './user';
// Códigos de recuperação de CLIENTE: só o sha256(userId:código) vai ao banco.
export const codigosRecuperacao = pgTable(
  'codigos_recuperacao',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    codigoHash: text('codigo_hash').notNull().unique(),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
    usadoEm: timestamp('usado_em'),
  },
  (table) => [index('idx_codigos_recuperacao_user').on(table.userId)],
);
