import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Singleton: marca que o auto-cadastro do primeiro navegador já ocorreu.
// Sem FK de propósito: a linha sobrevive à exclusão de usuário/navegador, então
// revogar, expirar ou apagar tudo nunca reabre o auto-cadastro.
export const navegadoresPrimeiroCadastro = pgTable(
  'navegadores_primeiro_cadastro',
  {
    id: boolean('id').primaryKey().default(true),
    navegadorId: uuid('navegador_id').notNull(),
    userId: text('user_id').notNull(),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    check('chk_navegadores_primeiro_cadastro_singleton', sql`${table.id}`),
  ],
);
