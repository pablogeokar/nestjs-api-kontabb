import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { navegadoresAutorizados } from './navegadores_autorizados';
import { user } from './user';

export const solicitacoesNavegador = pgTable(
  'solicitacoes_navegador',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    segredoHash: text('segredo_hash').notNull().unique(),
    codigoHash: text('codigo_hash').notNull(),
    tentativasCodigo: integer('tentativas_codigo').notNull().default(0),
    nome: text('nome').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    estado: text('estado').notNull().default('PENDENTE'),
    aprovadorId: text('aprovador_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    viaAprovacao: text('via_aprovacao'),
    decididaEm: timestamp('decidida_em'),
    expiraEm: timestamp('expira_em').notNull(),
    consumidaEm: timestamp('consumida_em'),
    navegadorId: uuid('navegador_id'),
    criadaEm: timestamp('criada_em').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'fk_solicitacoes_navegador_navegador',
      columns: [table.navegadorId, table.userId],
      foreignColumns: [
        navegadoresAutorizados.id,
        navegadoresAutorizados.userId,
      ],
    }),
    uniqueIndex('uidx_solicitacoes_navegador_pendente_usuario')
      .on(table.userId)
      .where(sql`${table.estado} = 'PENDENTE'`),
    index('idx_solicitacoes_navegador_user').on(table.userId),
    check(
      'chk_solicitacoes_navegador_estado',
      sql`${table.estado} IN ('PENDENTE', 'APROVADA', 'RECUSADA', 'CONSUMIDA', 'CANCELADA')`,
    ),
    check(
      'chk_solicitacoes_navegador_via',
      sql`${table.viaAprovacao} IS NULL OR ${table.viaAprovacao} IN ('SESSAO', 'CONVITE')`,
    ),
    check(
      'chk_solicitacoes_navegador_tentativas',
      sql`${table.tentativasCodigo} >= 0`,
    ),
  ],
);
