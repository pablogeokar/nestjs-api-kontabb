import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { nfseComandos } from './nfse_comandos';

// Trilha append-only de cada tentativa de um comando. Nunca guarda XML nem
// resposta fiscal bruta; apenas classificação e códigos públicos.
export const nfseComandoTentativas = pgTable(
  'nfse_comando_tentativas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    comandoId: uuid('comando_id')
      .notNull()
      .references(() => nfseComandos.id, { onDelete: 'restrict' }),
    numero: integer('numero').notNull(),
    resultado: varchar('resultado', { length: 20 }).notNull(),
    httpStatus: integer('http_status'),
    codigoOficial: text('codigo_oficial'),
    detalhe: jsonb('detalhe')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    iniciadoEm: timestamp('iniciado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
    concluidoEm: timestamp('concluido_em', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('uidx_nfse_comando_tentativas_numero').on(
      table.comandoId,
      table.numero,
    ),
    index('idx_nfse_comando_tentativas_comando').on(table.comandoId),
  ],
);
