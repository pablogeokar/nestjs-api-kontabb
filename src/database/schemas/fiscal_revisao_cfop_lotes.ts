import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { clientes } from './clientes';
import { user } from './user';

/**
 * Lote de revisão de CFOP: a prévia aprovada (conjunto exato de itens, com a
 * versão de cada um) e, depois de confirmada, o resultado gravado. A chave de
 * idempotência garante que repetir a confirmação devolve o mesmo resultado.
 */
export const fiscalRevisaoCfopLotes = pgTable(
  'fiscal_revisao_cfop_lotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'cascade' }),
    atorUserId: text('ator_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    competencia: varchar('competencia', { length: 7 }).notNull(),
    dataInicio: date('data_inicio').notNull(),
    dataFim: date('data_fim').notNull(),
    cfopDestino: varchar('cfop_destino', { length: 4 }).notNull(),
    justificativa: text('justificativa'),
    /** Como o conjunto foi escolhido (IDs ou filtros com exclusões). */
    criterio: jsonb('criterio').$type<Record<string, unknown>>().notNull(),
    /** Linhas da prévia: elegíveis (com versão) e bloqueadas (com motivo). */
    itens: jsonb('itens').$type<unknown[]>().notNull(),
    totais: jsonb('totais').$type<Record<string, unknown>>().notNull(),
    /** Identidade da prévia: muda se o conjunto, as versões ou o destino mudam. */
    versao: varchar('versao', { length: 64 }).notNull(),
    estado: varchar('estado', { length: 12 }).notNull().default('PREVIA'),
    chaveIdempotencia: varchar('chave_idempotencia', { length: 64 }),
    resultado: jsonb('resultado').$type<Record<string, unknown>>(),
    criadoEm: timestamp('criado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiraEm: timestamp('expira_em', { withTimezone: true }).notNull(),
    aplicadoEm: timestamp('aplicado_em', { withTimezone: true }),
  },
  (table) => [
    index('idx_revisao_cfop_lotes_cliente').on(table.clienteId, table.criadoEm),
    uniqueIndex('uidx_revisao_cfop_lotes_chave').on(table.chaveIdempotencia),
    check(
      'chk_revisao_cfop_lotes_estado',
      sql`${table.estado} IN ('PREVIA', 'APLICADA')`,
    ),
    check(
      'chk_revisao_cfop_lotes_aplicada',
      sql`(${table.estado} = 'PREVIA' AND ${table.chaveIdempotencia} IS NULL AND ${table.resultado} IS NULL AND ${table.aplicadoEm} IS NULL) OR (${table.estado} = 'APLICADA' AND ${table.chaveIdempotencia} IS NOT NULL AND ${table.resultado} IS NOT NULL AND ${table.aplicadoEm} IS NOT NULL)`,
    ),
    check(
      'chk_revisao_cfop_lotes_cfop',
      sql`${table.cfopDestino} ~ '^[1-7][0-9]{3}$'`,
    ),
  ],
);
