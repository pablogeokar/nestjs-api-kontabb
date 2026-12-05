import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { decidirCreditoIcms } from './decisao-credito';
import { FiscalItensService } from './fiscal-itens.service';

/**
 * Paridade entre a decisão de crédito em TypeScript (builder da EFD) e a
 * condição SQL dos livros, sobre a mesma matriz de itens gravados.
 *
 * Habilite com ESCRITURACAO_TEST_URL (PostgreSQL local descartável
 * `kontabb_escrituracao_test`, já migrado).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

interface Caso {
  nome: string;
  cfop: string;
  cstIcms: string | null;
  csosnIcms: string | null;
  valorIcms: string | null;
  valorCreditoIcmsSn: string | null;
  regra: boolean | null;
}

const casos: Caso[] = [];
for (const regra of [null, true, false] as const) {
  for (const [cfop, cst] of [
    ['1102', '00'],
    ['1102', '20'],
    ['1556', '00'],
    ['1403', '00'],
    ['2403', '10'],
    ['1551', '00'],
    ['1102', '60'],
    ['1102', '40'],
  ] as const)
    casos.push({
      nome: `regime normal ${cfop} CST ${cst} regra=${regra}`,
      cfop,
      cstIcms: cst,
      csosnIcms: null,
      valorIcms: '18.00',
      valorCreditoIcmsSn: null,
      regra,
    });
  for (const csosn of ['101', '201', '102', '500'])
    casos.push({
      nome: `Simples CSOSN ${csosn} regra=${regra}`,
      cfop: '1102',
      cstIcms: null,
      csosnIcms: csosn,
      valorIcms: null,
      valorCreditoIcmsSn: '5.00',
      regra,
    });
}

suite('paridade de crédito de ICMS: função pura × SQL dos livros', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const clienteId = randomUUID();
  let documentoId: string;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_escrituracao_test.',
      );
    client = postgres(url!, { max: 2 });
    db = drizzle(client, { schema });
    await db.insert(schema.clientes).values({
      id: clienteId,
      cnpj: String(Date.now() + 2)
        .padStart(14, '0')
        .slice(-14),
      razaoSocial: 'Cliente de paridade',
    } as never);
    documentoId = randomUUID();
    await db.insert(schema.documentosFiscais).values({
      id: documentoId,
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
    await db.insert(schema.documentosFiscaisItens).values(
      casos.map((caso, indice) => ({
        documentoFiscalId: documentoId,
        clienteId,
        numeroItem: indice + 1,
        codigoProduto: `P${indice}`,
        descricao: caso.nome,
        cfop: caso.cfop,
        cstIcms: caso.cstIcms,
        csosnIcms: caso.csosnIcms,
        valorIcms: caso.valorIcms,
        valorCreditoIcmsSn: caso.valorCreditoIcmsSn,
        regraApropriaCreditoIcms: caso.regra,
        regraAplicadaId: caso.regra === null ? null : randomUUID(),
        unidadeComercial: 'UN',
        quantidadeComercial: '1',
        valorUnitarioComercial: '10',
        valorBrutoProduto: '10',
        indTotal: '1',
      })) as never,
    );
  });

  afterAll(async () => {
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await client.end();
  });

  it('todo item da matriz recebe o mesmo veredito na função pura e no SQL', async () => {
    const condicao = (
      Object.create(FiscalItensService.prototype) as unknown as {
        creditoIcmsPermitidoSql(): ReturnType<typeof sql>;
      }
    ).creditoIcmsPermitidoSql();
    const linhas = await db
      .select({
        numeroItem: schema.documentosFiscaisItens.numeroItem,
        permitido: sql<boolean>`${condicao}`,
      })
      .from(schema.documentosFiscaisItens)
      .where(eq(schema.documentosFiscaisItens.documentoFiscalId, documentoId));
    expect(linhas).toHaveLength(casos.length);
    const divergencias: string[] = [];
    for (const linha of linhas) {
      const caso = casos[linha.numeroItem - 1];
      const decisao = decidirCreditoIcms({
        cfop: caso.cfop,
        cstIcms: caso.cstIcms,
        csosnIcms: caso.csosnIcms,
        valorIcms: caso.valorIcms,
        valorCreditoIcmsSn: caso.valorCreditoIcmsSn,
        regra: { apropriaCreditoIcms: caso.regra },
      });
      const admitido =
        decisao.decisao === 'ADMITIDO' && decisao.valorAdmitido > 0n;
      // NULL em WHERE equivale a falso.
      const sqlPermite = linha.permitido === true;
      if (admitido !== sqlPermite)
        divergencias.push(
          `${caso.nome}: TS=${admitido} (${decisao.motivo}) SQL=${sqlPermite}`,
        );
    }
    expect(divergencias).toEqual([]);
  });

  it('a regra que veda derruba o crédito de itens que CFOP e CST habilitariam', async () => {
    const habilitados = casos.filter(
      (c) => c.cfop === '1102' && c.cstIcms === '00',
    );
    expect(habilitados.map((c) => c.regra).sort()).toEqual([false, null, true]);
    const decisoes = habilitados.map((c) =>
      decidirCreditoIcms({
        cfop: c.cfop,
        cstIcms: c.cstIcms,
        valorIcms: c.valorIcms,
        regra: { apropriaCreditoIcms: c.regra },
      }),
    );
    expect(decisoes.map((d) => d.decisao).sort()).toEqual([
      'ADMITIDO',
      'ADMITIDO',
      'VEDADO',
    ]);
  });
});
