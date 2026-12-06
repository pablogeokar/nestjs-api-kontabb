import { sql } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import { colunaQualificada } from './coluna-qualificada';
import { documentosFiscais } from './schema';

describe('colunaQualificada', () => {
  it('mantém o nome da tabela mesmo nos campos de um SELECT de tabela única', () => {
    const { sql: texto } = new QueryBuilder()
      .select({
        sem: sql`${documentosFiscais.id}`,
        com: sql`${colunaQualificada(documentosFiscais.id)}`,
      })
      .from(documentosFiscais)
      .toSQL();
    expect(texto).toContain('select "id", "documentos_fiscais"."id"');
  });
});
