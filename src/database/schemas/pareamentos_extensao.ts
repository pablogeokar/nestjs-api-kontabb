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
import { navegadoresAutorizados } from './navegadores_autorizados';
import { session } from './session';
import { user } from './user';

export const pareamentosExtensao = pgTable(
  'pareamentos_extensao',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    sessaoOrigemId: text('sessao_origem_id').notNull(),
    navegadorId: uuid('navegador_id').notNull(),
    extensaoId: text('extensao_id').notNull(),
    // base64url(sha256(verificador)); o verificador nunca chega à API antes do resgate.
    desafio: text('desafio').notNull(),
    // Só o sha256 do código de uso único vai ao banco.
    codigoHash: text('codigo_hash').notNull().unique(),
    versaoSeguranca: integer('versao_seguranca').notNull(),
    expiraEm: timestamp('expira_em').notNull(),
    consumidoEm: timestamp('consumido_em'),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_pareamentos_extensao_sessao_titular',
      columns: [table.sessaoOrigemId, table.userId],
      foreignColumns: [session.id, session.userId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_pareamentos_extensao_navegador_titular',
      columns: [table.navegadorId, table.userId],
      foreignColumns: [
        navegadoresAutorizados.id,
        navegadoresAutorizados.userId,
      ],
    }).onDelete('cascade'),
    index('idx_pareamentos_extensao_sessao').on(table.sessaoOrigemId),
    index('idx_pareamentos_extensao_navegador').on(table.navegadorId),
    check(
      'chk_pareamentos_extensao_extensao_id',
      sql`${table.extensaoId} ~ '^[a-p]{32}$'`,
    ),
    check(
      'chk_pareamentos_extensao_desafio',
      sql`${table.desafio} ~ '^[A-Za-z0-9_-]{43}$'`,
    ),
  ],
);
