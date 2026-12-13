import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { navegadoresAutorizados } from './navegadores_autorizados';
import { user } from './user';

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    // Sessões LEGADA guardam o token cru; as novas guardam só `token_hash`.
    token: text('token').unique(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // LEGADA | WEB_STAFF | WEB_CLIENTE | EXTENSAO
    tipo: text('tipo').notNull().default('LEGADA'),
    tokenHash: text('token_hash').unique(),
    navegadorId: uuid('navegador_id'),
    versaoSeguranca: integer('versao_seguranca'),
    mfaConfirmadoEm: timestamp('mfa_confirmado_em'),
    sessaoOrigemId: text('sessao_origem_id'),
  },
  (table) => [
    unique('uq_session_id_user').on(table.id, table.userId),
    foreignKey({
      name: 'fk_session_navegador_titular',
      columns: [table.navegadorId, table.userId],
      foreignColumns: [
        navegadoresAutorizados.id,
        navegadoresAutorizados.userId,
      ],
    }),
    foreignKey({
      name: 'fk_session_origem_titular',
      columns: [table.sessaoOrigemId, table.userId],
      foreignColumns: [table.id, table.userId],
    }).onDelete('cascade'),
    index('idx_session_user').on(table.userId),
    index('idx_session_navegador').on(table.navegadorId),
    index('idx_session_origem').on(table.sessaoOrigemId),
    check(
      'chk_session_tipo',
      sql`${table.tipo} IN ('LEGADA', 'WEB_STAFF', 'WEB_CLIENTE', 'EXTENSAO')`,
    ),
    check(
      'chk_session_token_ou_hash',
      sql`${table.token} IS NOT NULL OR ${table.tokenHash} IS NOT NULL`,
    ),
    check(
      'chk_session_tipo_novo_exige_hash',
      sql`${table.tipo} = 'LEGADA' OR (${table.tokenHash} IS NOT NULL AND ${table.versaoSeguranca} IS NOT NULL)`,
    ),
    check(
      'chk_session_extensao_exige_origem',
      sql`${table.tipo} <> 'EXTENSAO' OR (${table.sessaoOrigemId} IS NOT NULL AND ${table.navegadorId} IS NOT NULL)`,
    ),
  ],
);
