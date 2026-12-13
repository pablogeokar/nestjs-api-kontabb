import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from './user';

export const convitesSeguranca = pgTable(
  'convites_seguranca',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    finalidade: text('finalidade').notNull(),
    // Só o sha256 do convite vai ao banco.
    segredoHash: text('segredo_hash').notNull().unique(),
    expiraEm: timestamp('expira_em').notNull(),
    consumidoEm: timestamp('consumido_em'),
    operador: text('operador').notNull(),
    justificativa: text('justificativa').notNull(),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    unique('uq_convites_seguranca_id_user').on(table.id, table.userId),
    index('idx_convites_seguranca_user_finalidade').on(
      table.userId,
      table.finalidade,
    ),
    check(
      'chk_convites_seguranca_finalidade',
      sql`${table.finalidade} IN ('ATIVACAO_TOTP', 'CADASTRO_NAVEGADOR')`,
    ),
  ],
);
