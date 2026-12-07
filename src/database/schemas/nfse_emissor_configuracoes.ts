import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientes } from './clientes';
import { user } from './user';

// Configuração fiscal do emissor de NFS-e por empresa, ambiente e vigência.
// Revisada pela contabilidade (ADMIN). Nunca apagada: `ativo = false` preserva
// a trilha. FK `restrict`: a exclusão cadastral não apaga dados sujeitos a
// guarda fiscal.
export const nfseEmissorConfiguracoes = pgTable(
  'nfse_emissor_configuracoes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    ambiente: varchar('ambiente', { length: 12 }).notNull(),
    autorizador: varchar('autorizador', { length: 30 })
      .notNull()
      .default('SEFIN_NACIONAL'),
    versaoLeiaute: varchar('versao_leiaute', { length: 10 }).notNull(),
    // O cadastro registra só SIMPLES_NACIONAL; MEI é distinguido aqui.
    // Perfil, município emissor (codigo_municipio_ibge) e IM vêm de `clientes`
    // e do histórico `clientes_perfis_fiscais`, nunca de cópias nesta tabela.
    optanteMei: boolean('optante_mei').notNull().default(false),
    // regApTribSN da DPS (ME/EPP): 1 = SN; 2 = federais SN e ISSQN fora;
    // 3 = federais e ISSQN fora do SN. Obrigatório para SIMPLES_ME_EPP.
    regimeApuracaoSn: smallint('regime_apuracao_sn'),
    // Cancelamento direto pela API só quando a regra municipal aprovada
    // permite; caso contrário a WEB mostra a orientação operacional.
    cancelamentoDireto: boolean('cancelamento_direto').notNull().default(false),
    orientacaoCancelamento: text('orientacao_cancelamento'),
    // Série aprovada (até 5 dígitos) e primeiro número a reservar.
    serie: varchar('serie', { length: 5 }).notNull(),
    numeroInicial: integer('numero_inicial').notNull().default(1),
    vigenciaInicio: date('vigencia_inicio').notNull(),
    vigenciaFim: date('vigencia_fim'),
    // Proveniência e prova de homologação (referência, nunca segredo).
    fonte: text('fonte').notNull(),
    evidenciaHomologacao: text('evidencia_homologacao'),
    ativo: boolean('ativo').notNull().default(true),
    criadoPor: text('criado_por').references(() => user.id, {
      onDelete: 'set null',
    }),
    atualizadoPor: text('atualizado_por').references(() => user.id, {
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
    uniqueIndex('uidx_nfse_emissor_cfg_vigencia')
      .on(table.clienteId, table.ambiente, table.vigenciaInicio)
      .where(sql`${table.ativo}`),
    index('idx_nfse_emissor_cfg_cliente').on(table.clienteId, table.ambiente),
    check(
      'chk_nfse_emissor_cfg_ambiente',
      sql`${table.ambiente} IN ('SIMULACAO', 'HOMOLOGACAO', 'PRODUCAO')`,
    ),
    check('chk_nfse_emissor_cfg_serie', sql`${table.serie} ~ '^[0-9]{1,5}$'`),
    check(
      'chk_nfse_emissor_cfg_reg_ap_sn',
      sql`${table.regimeApuracaoSn} IS NULL OR ${table.regimeApuracaoSn} BETWEEN 1 AND 3`,
    ),
    check('chk_nfse_emissor_cfg_numero', sql`${table.numeroInicial} >= 1`),
    check(
      'chk_nfse_emissor_cfg_vigencia',
      sql`${table.vigenciaFim} IS NULL OR ${table.vigenciaFim} >= ${table.vigenciaInicio}`,
    ),
  ],
);
