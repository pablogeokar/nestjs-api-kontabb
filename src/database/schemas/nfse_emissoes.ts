import {
  bigint,
  check,
  date,
  index,
  integer,
  jsonb,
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
import { nfseEmissorConfiguracoes } from './nfse_emissor_configuracoes';
import { user } from './user';

// Rascunho e documento de NFS-e. FK `restrict`: dados sujeitos a guarda
// fiscal não são apagados por exclusão cadastral. O snapshot é gravado ao
// reservar a DPS e não muda depois. Referências a XML apontam para storage
// privado; o conteúdo nunca fica nesta tabela.
export const nfseEmissoes = pgTable(
  'nfse_emissoes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    estado: varchar('estado', { length: 30 }).notNull().default('RASCUNHO'),
    // Revisão otimista: incrementa a cada alteração aceita.
    revisao: integer('revisao').notNull().default(1),
    competencia: date('competencia'),
    valorServico: numeric('valor_servico', { precision: 15, scale: 2 }),
    tomadorNome: text('tomador_nome'),
    // Campos editáveis do rascunho (tomador, serviço, valores).
    dados: jsonb('dados')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    // Dados fiscais congelados na confirmação.
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
    configuracaoId: uuid('configuracao_id').references(
      () => nfseEmissorConfiguracoes.id,
      { onDelete: 'restrict' },
    ),
    versaoLeiaute: varchar('versao_leiaute', { length: 10 }),
    serie: varchar('serie', { length: 5 }),
    numeroDps: bigint('numero_dps', { mode: 'number' }),
    dpsId: varchar('dps_id', { length: 45 }),
    chaveAcesso: varchar('chave_acesso', { length: 60 }),
    numeroNfse: varchar('numero_nfse', { length: 20 }),
    statusOficial: text('status_oficial'),
    dpsXmlKey: text('dps_xml_key'),
    dpsXmlHash: varchar('dps_xml_hash', { length: 64 }),
    nfseXmlKey: text('nfse_xml_key'),
    nfseXmlHash: varchar('nfse_xml_hash', { length: 64 }),
    danfseKey: text('danfse_key'),
    // Projeção do XML autorizado de produção em documentos_fiscais.
    projecaoEstado: varchar('projecao_estado', { length: 20 })
      .notNull()
      .default('NAO_APLICAVEL'),
    documentoFiscalId: uuid('documento_fiscal_id'),
    // Novo rascunho derivado de uma rejeição confirmada.
    derivadoDeId: uuid('derivado_de_id'),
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
    index('idx_nfse_emissoes_lista').on(
      table.clienteId,
      table.ambiente,
      table.estado,
      table.competencia,
    ),
    uniqueIndex('uidx_nfse_emissoes_numero_dps')
      .on(table.clienteId, table.ambiente, table.serie, table.numeroDps)
      .where(sql`${table.numeroDps} IS NOT NULL`),
    uniqueIndex('uidx_nfse_emissoes_dps_id')
      .on(table.ambiente, table.dpsId)
      .where(sql`${table.dpsId} IS NOT NULL`),
    uniqueIndex('uidx_nfse_emissoes_chave')
      .on(table.ambiente, table.chaveAcesso)
      .where(sql`${table.chaveAcesso} IS NOT NULL`),
    check(
      'chk_nfse_emissoes_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check(
      'chk_nfse_emissoes_estado',
      sql`${table.estado} IN ('RASCUNHO', 'EM_PROCESSAMENTO', 'EM_CONSULTA', 'AUTORIZADA', 'REJEITADA', 'CANCELAMENTO_EM_ANDAMENTO', 'CANCELADA')`,
    ),
    check(
      'chk_nfse_emissoes_projecao',
      sql`${table.projecaoEstado} IN ('NAO_APLICAVEL', 'PENDENTE', 'CONCLUIDA', 'CONFLITO')`,
    ),
    check('chk_nfse_emissoes_revisao', sql`${table.revisao} >= 1`),
    check(
      'chk_nfse_emissoes_valor',
      sql`${table.valorServico} IS NULL OR ${table.valorServico} >= 0`,
    ),
    // Fora do rascunho, a DPS já foi reservada e o snapshot congelado.
    check(
      'chk_nfse_emissoes_reserva',
      sql`${table.estado} = 'RASCUNHO' OR (${table.snapshot} IS NOT NULL AND ${table.numeroDps} IS NOT NULL AND ${table.dpsId} IS NOT NULL)`,
    ),
  ],
);
