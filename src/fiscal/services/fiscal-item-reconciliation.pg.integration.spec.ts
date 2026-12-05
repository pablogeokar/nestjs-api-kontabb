import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { reconciliarItensDocumento } from './fiscal-item-reconciliation';

/**
 * Reconciliação de itens contra PostgreSQL real e isolado.
 *
 * Habilite com ESCRITURACAO_TEST_URL apontando para um PostgreSQL local
 * descartável, com o banco `kontabb_escrituracao_test` já migrado
 * (`pnpm db:migrate`). Nunca usa DATABASE_URL.
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('reconciliação de itens com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const clienteId = randomUUID();

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_escrituracao_test.',
      );
    client = postgres(url!, { max: 4 });
    db = drizzle(client, { schema });
    await db.insert(schema.clientes).values({
      id: clienteId,
      cnpj: String(Date.now()).padStart(14, '0').slice(-14),
      razaoSocial: 'Cliente de teste',
    } as never);
  });

  afterAll(async () => {
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await client.end();
  });

  async function criarDocumento(
    itens: Array<{ numeroItem: number; codigoProduto: string }>,
  ) {
    const id = randomUUID();
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId,
      chaveAcesso: randomUUID().replace(/-/g, '').padEnd(44, '0'),
      nsu: 1,
      tipoDocumento: 'NFE',
      modelo: '55',
      numeroDocumento: '1',
      emitenteCnpjCpf: '12345678000195',
      destinatarioCnpjCpf: '98765432000110',
      dataEmissao: new Date('2026-10-05T12:00:00'),
      valorTotal: '100',
      xmlKey: 'x',
    } as never);
    const rows = itens.map((item) => ({
      id: randomUUID(),
      documentoFiscalId: id,
      clienteId,
      ...itemNovo(item),
    }));
    await db.insert(schema.documentosFiscaisItens).values(rows as never);
    return { id, rows };
  }

  function itemNovo(item: { numeroItem: number; codigoProduto: string }) {
    return {
      numeroItem: item.numeroItem,
      codigoProduto: item.codigoProduto,
      descricao: `Produto ${item.codigoProduto}`,
      cfop: '5102',
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10',
      valorBrutoProduto: '10',
      indTotal: '1',
    };
  }

  async function itensDoDocumento(documentoId: string) {
    return db
      .select()
      .from(schema.documentosFiscaisItens)
      .where(eq(schema.documentosFiscaisItens.documentoFiscalId, documentoId));
  }

  it('posição reusada por outro produto não colide e arquiva o item antigo com sua decisão', async () => {
    const { id, rows } = await criarDocumento([
      { numeroItem: 1, codigoProduto: 'A' },
      { numeroItem: 2, codigoProduto: 'B' },
    ]);
    const antigo = rows[1];
    await db
      .update(schema.documentosFiscaisItens)
      .set({ cfopManual: true, destinacaoMercadoria: 'USO_CONSUMO' })
      .where(eq(schema.documentosFiscaisItens.id, antigo.id));
    await db.insert(schema.classificacaoDestinacaoAprendizado).values({
      itemId: antigo.id,
      clienteId,
      fornecedor: 'F',
      codigoProduto: 'B',
      ncm: '84713012',
      destinacao: 'USO_CONSUMO',
    } as never);

    const resultado = await db.transaction((tx) =>
      reconciliarItensDocumento(tx, {
        documentoFiscalId: id,
        clienteId,
        itens: [
          itemNovo({ numeroItem: 1, codigoProduto: 'A' }),
          itemNovo({ numeroItem: 2, codigoProduto: 'C' }),
        ],
      }),
    );

    expect(resultado).toMatchObject({
      atualizados: 1,
      inseridos: 1,
      arquivados: 1,
      bloqueadosCiap: 0,
    });
    const correntes = await itensDoDocumento(id);
    expect(correntes.map((i) => i.codigoProduto).sort()).toEqual(['A', 'C']);
    const novo = correntes.find((i) => i.codigoProduto === 'C')!;
    expect(novo.id).not.toBe(antigo.id);
    expect(novo.cfopManual).toBe(false);
    expect(novo.destinacaoMercadoria).toBeNull();
    const historico = await db
      .select()
      .from(schema.documentosFiscaisItensHistorico)
      .where(eq(schema.documentosFiscaisItensHistorico.documentoFiscalId, id));
    expect(historico).toHaveLength(1);
    expect(historico[0]).toMatchObject({
      itemIdOriginal: antigo.id,
      motivo: 'POSICAO_REUSADA',
      codigoProduto: 'B',
    });
    const snapshot = historico[0].snapshot as {
      item: { cfopManual: boolean };
      aprendizado: unknown[];
    };
    expect(snapshot.item.cfopManual).toBe(true);
    expect(snapshot.aprendizado).toHaveLength(1);
    const aprendizadoNoNovo = await db
      .select()
      .from(schema.classificacaoDestinacaoAprendizado)
      .where(eq(schema.classificacaoDestinacaoAprendizado.itemId, novo.id));
    expect(aprendizadoNoNovo).toHaveLength(0);
  });

  it('item ausente deixa de compor o documento corrente e fica no histórico', async () => {
    const { id } = await criarDocumento([
      { numeroItem: 1, codigoProduto: 'A' },
      { numeroItem: 2, codigoProduto: 'B' },
    ]);
    const resultado = await db.transaction((tx) =>
      reconciliarItensDocumento(tx, {
        documentoFiscalId: id,
        clienteId,
        itens: [itemNovo({ numeroItem: 1, codigoProduto: 'A' })],
      }),
    );
    expect(resultado).toMatchObject({ ausentes: 1, arquivados: 1 });
    expect(await itensDoDocumento(id)).toHaveLength(1);
    const [h] = await db
      .select()
      .from(schema.documentosFiscaisItensHistorico)
      .where(eq(schema.documentosFiscaisItensHistorico.documentoFiscalId, id));
    expect(h.motivo).toBe('AUSENTE_NO_XML');
  });

  it('reimportação idêntica preserva ids e não arquiva nada', async () => {
    const { id, rows } = await criarDocumento([
      { numeroItem: 1, codigoProduto: 'A' },
    ]);
    const executar = () =>
      db.transaction((tx) =>
        reconciliarItensDocumento(tx, {
          documentoFiscalId: id,
          clienteId,
          itens: [itemNovo({ numeroItem: 1, codigoProduto: 'A' })],
        }),
      );
    await executar();
    await executar();
    const correntes = await itensDoDocumento(id);
    expect(correntes.map((i) => i.id)).toEqual([rows[0].id]);
    const historico = await db
      .select()
      .from(schema.documentosFiscaisItensHistorico)
      .where(eq(schema.documentosFiscaisItensHistorico.documentoFiscalId, id));
    expect(historico).toHaveLength(0);
  });

  it('item vinculado ao CIAP não é removido: fica em revisão', async () => {
    const { id, rows } = await criarDocumento([
      { numeroItem: 1, codigoProduto: 'A' },
      { numeroItem: 2, codigoProduto: 'B' },
    ]);
    await db.insert(schema.ciapAtivoPermanente).values({
      clienteId,
      documentoFiscalItemId: rows[1].id,
      codigoBem: `B-${id.slice(0, 8)}`,
      identificacaoBem: 'Bem',
      dataEntrada: '2026-10-05',
      valorIcmsTotal: '100',
      saldoCredorRestante: '100',
    } as never);
    const resultado = await db.transaction((tx) =>
      reconciliarItensDocumento(tx, {
        documentoFiscalId: id,
        clienteId,
        itens: [itemNovo({ numeroItem: 1, codigoProduto: 'A' })],
      }),
    );
    expect(resultado).toMatchObject({ arquivados: 0, bloqueadosCiap: 1 });
    const correntes = await itensDoDocumento(id);
    expect(correntes).toHaveLength(2);
    expect(
      correntes.find((i) => i.id === rows[1].id)?.cfopRevisaoNecessaria,
    ).toBe(true);
  });

  it('posição reusada sobre item com CIAP é conflito explícito e desfaz tudo', async () => {
    const { id, rows } = await criarDocumento([
      { numeroItem: 1, codigoProduto: 'A' },
    ]);
    await db.insert(schema.ciapAtivoPermanente).values({
      clienteId,
      documentoFiscalItemId: rows[0].id,
      codigoBem: `C-${id.slice(0, 8)}`,
      identificacaoBem: 'Bem',
      dataEntrada: '2026-10-05',
      valorIcmsTotal: '100',
      saldoCredorRestante: '100',
    } as never);
    await expect(
      db.transaction((tx) =>
        reconciliarItensDocumento(tx, {
          documentoFiscalId: id,
          clienteId,
          itens: [itemNovo({ numeroItem: 1, codigoProduto: 'Z' })],
        }),
      ),
    ).rejects.toThrow(ConflictException);
    const correntes = await itensDoDocumento(id);
    expect(correntes.map((i) => i.codigoProduto)).toEqual(['A']);
    const historico = await db
      .select()
      .from(schema.documentosFiscaisItensHistorico)
      .where(
        and(eq(schema.documentosFiscaisItensHistorico.documentoFiscalId, id)),
      );
    expect(historico).toHaveLength(0);
  });
});
