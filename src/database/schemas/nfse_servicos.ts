import {
  boolean,
  check,
  date,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';
import { user } from './user';

// Catálogo de serviços aprovados pela contabilidade para emissão de NFS-e.
// Os códigos nunca são derivados do CNAE; só entram aqui após revisão.
export const nfseServicos = pgTable(
  'nfse_servicos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    // Textos para preservar zeros à esquerda.
    codigoTributacaoNacional: varchar('codigo_tributacao_nacional', {
      length: 6,
    }).notNull(),
    codigoTributacaoMunicipal: varchar('codigo_tributacao_municipal', {
      length: 3,
    }),
    codigoNbs: varchar('codigo_nbs', { length: 9 }),
    descricao: text('descricao').notNull(),
    // Alíquota do ISS em %, com 2 casas (regra de incidência revisada).
    aliquotaIss: numeric('aliquota_iss', { precision: 5, scale: 2 }),
    retencaoIss: varchar('retencao_iss', { length: 20 })
      .notNull()
      .default('NAO_RETIDO'),
    // Classificação IBS/CBS revisada (CST, cClassTrib e cIndOp do Anexo VII).
    ibscbsCst: varchar('ibscbs_cst', { length: 3 }),
    ibscbsClassTrib: varchar('ibscbs_class_trib', { length: 6 }),
    ibscbsIndOp: varchar('ibscbs_ind_op', { length: 6 }),
    // Somente serviços homologados liberam transmissão.
    homologado: boolean('homologado').notNull().default(false),
    vigenciaInicio: date('vigencia_inicio').notNull(),
    vigenciaFim: date('vigencia_fim'),
    fonte: text('fonte').notNull(),
    ativo: boolean('ativo').notNull().default(true),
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
    uniqueIndex('uidx_nfse_servicos_codigo_vigencia')
      .on(
        table.clienteId,
        table.ambiente,
        table.codigoTributacaoNacional,
        table.vigenciaInicio,
      )
      .where(sql`${table.ativo}`),
    index('idx_nfse_servicos_cliente').on(table.clienteId, table.ambiente),
    check(
      'chk_nfse_servicos_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check(
      'chk_nfse_servicos_ctribnac',
      sql`${table.codigoTributacaoNacional} ~ '^[0-9]{6}$'`,
    ),
    check(
      'chk_nfse_servicos_ctribmun',
      sql`${table.codigoTributacaoMunicipal} IS NULL OR ${table.codigoTributacaoMunicipal} ~ '^[0-9]{3}$'`,
    ),
    check(
      'chk_nfse_servicos_nbs',
      sql`${table.codigoNbs} IS NULL OR ${table.codigoNbs} ~ '^[0-9]{9}$'`,
    ),
    check(
      'chk_nfse_servicos_descricao',
      sql`char_length(${table.descricao}) BETWEEN 1 AND 2000`,
    ),
    check(
      'chk_nfse_servicos_aliquota',
      sql`${table.aliquotaIss} IS NULL OR (${table.aliquotaIss} >= 0 AND ${table.aliquotaIss} <= 100)`,
    ),
    check(
      'chk_nfse_servicos_retencao',
      sql`${table.retencaoIss} IN ('NAO_RETIDO', 'RETIDO_TOMADOR')`,
    ),
    check(
      'chk_nfse_servicos_ibscbs',
      sql`(${table.ibscbsCst} IS NULL OR ${table.ibscbsCst} ~ '^[0-9]{3}$') AND (${table.ibscbsClassTrib} IS NULL OR ${table.ibscbsClassTrib} ~ '^[0-9]{6}$') AND (${table.ibscbsIndOp} IS NULL OR ${table.ibscbsIndOp} ~ '^[0-9]{6}$')`,
    ),
    check(
      'chk_nfse_servicos_vigencia',
      sql`${table.vigenciaFim} IS NULL OR ${table.vigenciaFim} >= ${table.vigenciaInicio}`,
    ),
  ],
);
