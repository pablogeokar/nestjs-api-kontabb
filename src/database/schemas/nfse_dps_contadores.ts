import {
  bigint,
  check,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';

// Último número de DPS reservado por empresa, ambiente e série. A reserva usa
// INSERT ... ON CONFLICT DO UPDATE (atômico); lacunas são preservadas e o
// número nunca é reciclado.
export const nfseDpsContadores = pgTable(
  'nfse_dps_contadores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    serie: varchar('serie', { length: 5 }).notNull(),
    ultimoNumero: bigint('ultimo_numero', { mode: 'number' }).notNull(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_nfse_dps_contadores_escopo').on(
      table.clienteId,
      table.ambiente,
      table.serie,
    ),
    check(
      'chk_nfse_dps_contadores_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check(
      'chk_nfse_dps_contadores_numero',
      sql`${table.ultimoNumero} >= 1 AND ${table.ultimoNumero} <= 999999999999999`,
    ),
  ],
);
