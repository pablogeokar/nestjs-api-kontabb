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

export const navegadoresAutorizados = pgTable(
  'navegadores_autorizados',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    nome: text('nome').notNull(),
    // sha256 hex de 32 bytes aleatórios; o segredo cru vive só no cookie.
    segredoHash: text('segredo_hash').notNull().unique(),
    criadoVia: text('criado_via').notNull(),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
    ultimoLoginEm: timestamp('ultimo_login_em'),
    // null = sem expiração (ADMIN e CLIENTE).
    expiraEm: timestamp('expira_em'),
    revogadoEm: timestamp('revogado_em'),
    revogadoPor: text('revogado_por').references(() => user.id, {
      onDelete: 'set null',
    }),
    motivoRevogacao: text('motivo_revogacao'),
  },
  (table) => [
    unique('uq_navegadores_autorizados_id_user').on(table.id, table.userId),
    index('idx_navegadores_autorizados_user').on(table.userId),
    check(
      'chk_navegadores_autorizados_criado_via',
      sql`${table.criadoVia} IN ('PRIMEIRO', 'APROVACAO', 'CONVITE', 'ATIVACAO_CLIENTE', 'RECUPERACAO')`,
    ),
  ],
);
