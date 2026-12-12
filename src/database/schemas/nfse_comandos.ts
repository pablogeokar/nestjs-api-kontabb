import {
  boolean,
  check,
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
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';
import { nfseEmissoes } from './nfse_emissoes';
import { user } from './user';

// Comando durável de emissão ou cancelamento, consumido por worker com lease.
export const nfseComandos = pgTable(
  'nfse_comandos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    emissaoId: uuid('emissao_id')
      .notNull()
      .references(() => nfseEmissoes.id, { onDelete: 'restrict' }),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    tipo: varchar('tipo', { length: 20 }).notNull(),
    chaveIdempotencia: varchar('chave_idempotencia', { length: 100 }).notNull(),
    hashConteudo: varchar('hash_conteudo', { length: 64 }).notNull(),
    estado: varchar('estado', { length: 20 }).notNull().default('PENDENTE'),
    versaoLeiaute: varchar('versao_leiaute', { length: 10 }).notNull(),
    tentativas: integer('tentativas').notNull().default(0),
    // Envio com efeito fiscal confirmado pelo usuário (exigido em produção).
    confirmacaoReal: boolean('confirmacao_real').notNull().default(false),
    // Comando de cancelamento aponta o evento que transmite.
    eventoId: uuid('evento_id'),
    // Motivo público da última falha/pendência (sem dados sensíveis).
    ultimoCodigo: text('ultimo_codigo'),
    limiteEm: timestamp('limite_em', { withTimezone: true }),
    proximaTentativaEm: timestamp('proxima_tentativa_em', {
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
    leaseId: uuid('lease_id'),
    leaseAte: timestamp('lease_ate', { withTimezone: true }),
    resposta: jsonb('resposta').$type<Record<string, unknown>>(),
    criadoPor: text('criado_por').references(() => user.id, {
      onDelete: 'set null',
    }),
    criadoEm: timestamp('criado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
    atualizadoEm: timestamp('atualizado_em', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_nfse_comandos_idempotencia').on(
      table.clienteId,
      table.ambiente,
      table.tipo,
      table.chaveIdempotencia,
    ),
    // Uma única emissão por documento; cancelamento pode repetir após rejeição.
    uniqueIndex('uidx_nfse_comandos_emissao_unica')
      .on(table.emissaoId)
      .where(sql`${table.tipo} = 'EMISSAO'`),
    index('idx_nfse_comandos_fila')
      .on(table.estado, table.proximaTentativaEm)
      .where(sql`${table.estado} IN ('PENDENTE', 'EM_EXECUCAO', 'INCERTO')`),
    check(
      'chk_nfse_comandos_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check(
      'chk_nfse_comandos_tipo',
      sql`${table.tipo} IN ('EMISSAO', 'CANCELAMENTO')`,
    ),
    check(
      'chk_nfse_comandos_estado',
      sql`${table.estado} IN ('PENDENTE', 'EM_EXECUCAO', 'INCERTO', 'CONCLUIDO', 'FALHOU', 'SUSPENSO')`,
    ),
    check('chk_nfse_comandos_tentativas', sql`${table.tentativas} >= 0`),
  ],
);
