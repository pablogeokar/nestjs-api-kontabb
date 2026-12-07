import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { nfseEmissoes } from './nfse_emissoes';
import { user } from './user';

// Evento oficial associado à NFS-e (cancelamento direto no piloto). A
// rejeição de um evento mantém a nota autorizada e fica registrada aqui.
export const nfseEventos = pgTable(
  'nfse_eventos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    emissaoId: uuid('emissao_id')
      .notNull()
      .references(() => nfseEmissoes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    chaveAcesso: varchar('chave_acesso', { length: 60 }).notNull(),
    tipo: varchar('tipo', { length: 30 }).notNull(),
    // Número sequencial do evento da mesma nota e tipo.
    sequencia: integer('sequencia').notNull().default(1),
    estado: varchar('estado', { length: 20 }).notNull().default('SOLICITADO'),
    motivoCodigo: varchar('motivo_codigo', { length: 5 }),
    motivo: text('motivo'),
    codigoOficial: text('codigo_oficial'),
    pedidoXmlKey: text('pedido_xml_key'),
    pedidoXmlHash: varchar('pedido_xml_hash', { length: 64 }),
    xmlKey: text('xml_key'),
    xmlHash: varchar('xml_hash', { length: 64 }),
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
    uniqueIndex('uidx_nfse_eventos_identidade').on(
      table.ambiente,
      table.chaveAcesso,
      table.tipo,
      table.sequencia,
    ),
    index('idx_nfse_eventos_emissao').on(table.emissaoId, table.criadoEm),
    check(
      'chk_nfse_eventos_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check('chk_nfse_eventos_tipo', sql`${table.tipo} IN ('CANCELAMENTO')`),
    check(
      'chk_nfse_eventos_estado',
      sql`${table.estado} IN ('SOLICITADO', 'ACEITO', 'REJEITADO')`,
    ),
    check('chk_nfse_eventos_sequencia', sql`${table.sequencia} >= 1`),
  ],
);
