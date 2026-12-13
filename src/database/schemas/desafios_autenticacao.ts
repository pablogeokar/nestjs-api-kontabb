import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { convitesSeguranca } from './convites_seguranca';
import { user } from './user';

export const desafiosAutenticacao = pgTable(
  'desafios_autenticacao',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    finalidade: text('finalidade').notNull().default('LOGIN_STAFF'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    segredoHash: text('segredo_hash').notNull().unique(),
    versaoSeguranca: integer('versao_seguranca').notNull(),
    segredoTotpPendenteCifrado: text('segredo_totp_pendente_cifrado'),
    conviteId: uuid('convite_id'),
    tentativas: integer('tentativas').notNull().default(0),
    expiraEm: timestamp('expira_em').notNull(),
    consumidoEm: timestamp('consumido_em'),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_desafios_autenticacao_convite_titular',
      columns: [table.conviteId, table.userId],
      foreignColumns: [convitesSeguranca.id, convitesSeguranca.userId],
    }),
    index('idx_desafios_autenticacao_user').on(table.userId),
    check(
      'chk_desafios_autenticacao_finalidade',
      sql`${table.finalidade} IN ('LOGIN_STAFF')`,
    ),
    check(
      'chk_desafios_autenticacao_tentativas',
      sql`${table.tentativas} >= 0`,
    ),
  ],
);
