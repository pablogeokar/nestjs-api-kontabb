import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * Referência a uma coluna sempre com o nome da tabela, derivada do schema.
 *
 * Num SELECT de uma única tabela, o Drizzle omite o nome da tabela das colunas
 * usadas nos campos selecionados (inclusive dentro de `sql`...``). Dentro de
 * uma subconsulta correlacionada, um `"id"` sem tabela passa a apontar para a
 * tabela da subconsulta. Use esta função para citar a tabela externa.
 */
export function colunaQualificada(coluna: AnyColumn): SQL {
  return sql`${coluna.table}.${sql.identifier(coluna.name)}`;
}
