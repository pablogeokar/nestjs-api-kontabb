import { sql } from 'drizzle-orm';
import {
  check,
  date,
  index,
  integer,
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
 * Decisão de CFOP reaplicada a itens futuros equivalentes de uma empresa.
 *
 * Cada linha é uma versão imutável; `grupo_id` reúne as versões da mesma
 * decisão. A vigência é prospectiva: vale para documentos cuja primeira
 * entrada no acervo (`documentos_fiscais.criado_em`) ocorreu entre
 * `ativada_em` e `encerrada_em` e cuja emissão fiscal é igual ou posterior a
 * `data_inicio`. Pausar ou substituir encerra a versão para novos documentos
 * e preserva as decisões já aplicadas dentro da sua janela.
 *
 * Os critérios são de igualdade exata. Nenhuma linha entra ativa por migração.
 */
export const fiscalDecisoesCfopFuturas = pgTable(
  'fiscal_decisoes_cfop_futuras',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    grupoId: uuid('grupo_id').notNull(),
    versao: integer('versao').notNull(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'cascade' }),
    // Critérios de equivalência (o estabelecimento declarante é a empresa).
    contraparteCnpjCpf: text('contraparte_cnpj_cpf').notNull(),
    codigoProduto: text('codigo_produto').notNull(),
    ncm: varchar('ncm', { length: 8 }).notNull(),
    cfopXml: varchar('cfop_xml', { length: 4 }).notNull(),
    tipoOperacao: varchar('tipo_operacao', { length: 7 }).notNull(),
    /** CST/CSOSN de ICMS do XML; nulo exige item sem o código. */
    cstIcmsOrigem: varchar('cst_icms_origem', { length: 3 }),
    csosnOrigem: varchar('csosn_origem', { length: 4 }),
    // Efeito e modo.
    cfopDestino: varchar('cfop_destino', { length: 4 }).notNull(),
    modo: varchar('modo', { length: 12 }).notNull(),
    // Vigência e estado.
    dataInicio: date('data_inicio').notNull(),
    ativadaEm: timestamp('ativada_em').notNull().defaultNow(),
    encerradaEm: timestamp('encerrada_em'),
    estado: varchar('estado', { length: 12 }).notNull().default('ATIVA'),
    /** Observação opcional; autoria e data ficam na trilha de auditoria. */
    justificativa: text('justificativa'),
    autorUserId: text('autor_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    encerradaPorUserId: text('encerrada_por_user_id').references(
      () => user.id,
      { onDelete: 'restrict' },
    ),
    motivoEncerramento: text('motivo_encerramento'),
    /** Item corrigido que originou a decisão. */
    origemItemId: uuid('origem_item_id'),
    origemLoteId: uuid('origem_lote_id'),
    criadoEm: timestamp('criado_em').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_decisoes_cfop_futuras_versao').on(
      table.grupoId,
      table.versao,
    ),
    // No máximo uma versão ativa por conjunto de critérios.
    uniqueIndex('uidx_decisoes_cfop_futuras_ativa')
      .on(
        table.clienteId,
        table.contraparteCnpjCpf,
        table.codigoProduto,
        table.ncm,
        table.cfopXml,
        table.tipoOperacao,
        sql`coalesce(${table.cstIcmsOrigem}, '')`,
        sql`coalesce(${table.csosnOrigem}, '')`,
      )
      .where(sql`${table.estado} = 'ATIVA'`),
    index('idx_decisoes_cfop_futuras_busca').on(
      table.clienteId,
      table.codigoProduto,
      table.ativadaEm,
    ),
    check(
      'chk_decisoes_cfop_futuras_modo',
      sql`${table.modo} IN ('SUGERIR', 'AUTOMATICO')`,
    ),
    check(
      'chk_decisoes_cfop_futuras_estado',
      sql`(${table.estado} = 'ATIVA' AND ${table.encerradaEm} IS NULL) OR (${table.estado} IN ('PAUSADA', 'SUBSTITUIDA') AND ${table.encerradaEm} IS NOT NULL)`,
    ),
    check(
      'chk_decisoes_cfop_futuras_operacao',
      sql`${table.tipoOperacao} IN ('ENTRADA', 'SAIDA')`,
    ),
    check(
      'chk_decisoes_cfop_futuras_cfops',
      sql`${table.cfopXml} ~ '^[1-7][0-9]{3}$' AND ${table.cfopDestino} ~ '^[1-7][0-9]{3}$'`,
    ),
    check('chk_decisoes_cfop_futuras_versao', sql`${table.versao} >= 1`),
  ],
);
