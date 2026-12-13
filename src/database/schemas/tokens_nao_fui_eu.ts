import {
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { navegadoresAutorizados } from './navegadores_autorizados';
import { user } from './user';
// Token do link "não fui eu" enviado ao titular: só o sha256 vai ao banco.
export const tokensNaoFuiEu = pgTable(
  'tokens_nao_fui_eu',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    navegadorId: uuid('navegador_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiraEm: timestamp('expira_em').notNull(),
    usadoEm: timestamp('usado_em'),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_tokens_nao_fui_eu_navegador_titular',
      columns: [table.navegadorId, table.userId],
      foreignColumns: [
        navegadoresAutorizados.id,
        navegadoresAutorizados.userId,
      ],
    }).onDelete('cascade'),
    index('idx_tokens_nao_fui_eu_navegador').on(table.navegadorId),
  ],
);
