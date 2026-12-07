import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { nfseEmissoes } from './nfse_emissoes';
import { user } from './user';

// Trilha append-only das transições de estado da emissão.
export const nfseEmissaoHistorico = pgTable(
  'nfse_emissao_historico',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    emissaoId: uuid('emissao_id')
      .notNull()
      .references(() => nfseEmissoes.id, { onDelete: 'restrict' }),
    estadoAnterior: varchar('estado_anterior', { length: 30 }),
    estadoNovo: varchar('estado_novo', { length: 30 }).notNull(),
    atorUserId: text('ator_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),
    dados: jsonb('dados')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    criadoEm: timestamp('criado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_nfse_emissao_historico').on(table.emissaoId, table.criadoEm),
  ],
);
