import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { DistribuicaoDfeService } from './distribuicao-dfe.service';
import { EscrituracaoFiscalService } from './escrituracao-fiscal.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';
import {
  adquirirLockDocumento,
  ordenarDocumentosParaLock,
} from './fiscal-lock-protocol';

/**
 * Protocolo de locks contra PostgreSQL real, com sessões independentes.
 *
 * Habilite com ESCRITURACAO_TEST_URL apontando para um PostgreSQL local
 * descartável, com o banco `kontabb_escrituracao_test` já migrado.
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

type Db = ReturnType<typeof drizzle<typeof schema>>;

function portao() {
  let abrir!: () => void;
  const promessa = new Promise<void>((resolve) => (abrir = resolve));
  return { promessa, abrir };
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

suite('protocolo de locks com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: Db;
  const clienteId = randomUUID();
  const cnpjCliente = String(Date.now() + 1)
    .padStart(14, '0')
    .slice(-14);

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_escrituracao_test.',
      );
    client = postgres(url!, { max: 10 });
    db = drizzle(client, { schema });
    await db.insert(schema.clientes).values({
      id: clienteId,
      cnpj: cnpjCliente,
      razaoSocial: 'Cliente de locks',
    } as never);
  });

  afterAll(async () => {
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await client.end();
  });

  async function advisoryEsperando(): Promise<number> {
    const rows = await db.execute(
      sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`,
    );
    return Number((rows as unknown as Array<{ n: number }>)[0].n);
  }

  async function aguardarEspera(esperado: number, limiteMs = 4000) {
    const inicio = Date.now();
    while (Date.now() - inicio < limiteMs) {
      if ((await advisoryEsperando()) >= esperado) return true;
      await esperar(25);
    }
    return false;
  }

  async function criarDocumento(over: Record<string, unknown> = {}) {
    const id = randomUUID();
    const chaveAcesso = randomUUID().replace(/-/g, '').padEnd(44, '0');
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId,
      chaveAcesso,
      nsu: 1,
      tipoDocumento: 'NFE',
      modelo: '55',
      numeroDocumento: '1',
      emitenteCnpjCpf: '12345678000195',
      destinatarioCnpjCpf: cnpjCliente,
      dataEmissao: new Date('2026-10-05T12:00:00'),
      valorTotal: '100',
      xmlKey: 'x',
      situacao: 'AUTORIZADA',
      tpNfXml: '1',
      escriturado: true,
      escrituracaoStatus: 'ESCRITURADO',
      ...over,
    } as never);
    await db.insert(schema.documentosFiscaisItens).values({
      documentoFiscalId: id,
      clienteId,
      numeroItem: 1,
      codigoProduto: 'P1',
      descricao: 'Produto',
      cfop: '5102',
      cfopXml: '5102',
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10',
      valorBrutoProduto: '10',
      indTotal: '1',
    } as never);
    return { id, chaveAcesso };
  }

  function criarReprocessador(download: () => Promise<Buffer>) {
    const cfopService = {
      determinarTipoOperacaoEscriturada: () => 'ENTRADA',
      analisarSentidoOperacao: () => ({
        tipo: 'ENTRADA',
        indeterminado: false,
      }),
      resolverCfopEquivalenteDetalhado: () =>
        Promise.resolve({
          cfop: '1102',
          revisaoNecessaria: false,
          origemResolucao: 'GLOBAL',
        }),
      carregarCompraReferenciada: () => Promise.resolve(null),
    };
    const closing = new FiscalClosingService(
      { db } as never,
      new FiscalPeriodSelectionService(),
    );
    return new EscrituracaoFiscalService(
      { db } as never,
      { download } as never,
      cfopService as never,
      {} as never,
      closing,
    );
  }

  it('segunda sessão espera o lock do mesmo documento e não bloqueia outro documento', async () => {
    const a = await criarDocumento();
    const b = await criarDocumento();
    const liberar = portao();
    const seguro = portao();
    const sessaoA = db.transaction(async (tx) => {
      await adquirirLockDocumento(tx, clienteId, a.chaveAcesso);
      seguro.abrir();
      await liberar.promessa;
    });
    await seguro.promessa;

    // Outro documento: não espera.
    await db.transaction((tx) =>
      adquirirLockDocumento(tx, clienteId, b.chaveAcesso),
    );

    let adquiriu = false;
    const sessaoB = db
      .transaction((tx) => adquirirLockDocumento(tx, clienteId, a.chaveAcesso))
      .then(() => (adquiriu = true));
    expect(await aguardarEspera(1)).toBe(true);
    expect(adquiriu).toBe(false);
    liberar.abrir();
    await Promise.all([sessaoA, sessaoB]);
    expect(adquiriu).toBe(true);
  });

  it('aquisição em ordem canônica não gera deadlock com listas em ordens opostas', async () => {
    const docs = await Promise.all([
      criarDocumento(),
      criarDocumento(),
      criarDocumento(),
    ]);
    const lista = docs.map((d) => ({ clienteId, chaveAcesso: d.chaveAcesso }));
    const adquirir = (ordemEntrada: typeof lista) =>
      db.transaction(async (tx) => {
        for (const d of ordenarDocumentosParaLock(ordemEntrada))
          await adquirirLockDocumento(tx, d.clienteId, d.chaveAcesso);
        await esperar(50);
      });
    await expect(
      Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          adquirir(i % 2 ? [...lista].reverse() : lista),
        ),
      ),
    ).resolves.toHaveLength(6);
  });

  it('reprocessamento recusa o plano quando a manifestação muda depois da leitura do XML', async () => {
    const doc = await criarDocumento();
    const lido = portao();
    const prosseguir = portao();
    const servico = criarReprocessador(async () => {
      lido.abrir();
      await prosseguir.promessa;
      throw new Error('XML indisponível');
    });
    const execucao = servico.reprocessar({ clienteId, documentoId: doc.id });
    await lido.promessa;

    // Sessão concorrente: manifestação "operação não realizada" confirmada
    // depois que o plano do reprocessamento já foi montado.
    await db.transaction(async (tx) => {
      await adquirirLockDocumento(tx, clienteId, doc.chaveAcesso);
      await tx
        .update(schema.documentosFiscais)
        .set({
          manifestacaoStatus: 'NAO_REALIZADA',
          escriturado: false,
          escrituracaoStatus: 'NAO_ESCRITURAVEL',
          atualizadoEm: sql`clock_timestamp()`,
        })
        .where(eq(schema.documentosFiscais.id, doc.id));
    });
    prosseguir.abrir();

    await expect(execucao).rejects.toThrow(ConflictException);
    const [depois] = await db
      .select()
      .from(schema.documentosFiscais)
      .where(eq(schema.documentosFiscais.id, doc.id));
    expect(depois).toMatchObject({
      manifestacaoStatus: 'NAO_REALIZADA',
      escriturado: false,
      escrituracaoStatus: 'NAO_ESCRITURAVEL',
    });
    const [item] = await db
      .select()
      .from(schema.documentosFiscaisItens)
      .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
    expect(item.cfop).toBe('5102');
  });

  it('reprocessamento sem interferência grava o plano', async () => {
    const doc = await criarDocumento();
    const servico = criarReprocessador(() =>
      Promise.reject(new Error('XML indisponível')),
    );
    await expect(
      servico.reprocessar({ clienteId, documentoId: doc.id }),
    ).resolves.toMatchObject({ documentosProcessados: 1 });
    const [item] = await db
      .select()
      .from(schema.documentosFiscaisItens)
      .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
    expect(item.cfop).toBe('1102');
  });

  it('reprocessamento espera uma escrita em curso no mesmo documento e conclui depois dela', async () => {
    const doc = await criarDocumento();
    const liberar = portao();
    const seguro = portao();
    const escritor = db.transaction(async (tx) => {
      await adquirirLockDocumento(tx, clienteId, doc.chaveAcesso);
      seguro.abrir();
      await liberar.promessa;
      // Escrita que não altera o documento: a revisão do plano continua vigente.
    });
    await seguro.promessa;
    const servico = criarReprocessador(() =>
      Promise.reject(new Error('XML indisponível')),
    );
    let terminou = false;
    const execucao = servico
      .reprocessar({ clienteId, documentoId: doc.id })
      .then((r) => {
        terminou = true;
        return r;
      });
    expect(await aguardarEspera(1)).toBe(true);
    expect(terminou).toBe(false);
    liberar.abrir();
    await escritor;
    await expect(execucao).resolves.toMatchObject({ documentosProcessados: 1 });
  });

  it('a tentativa de leitura do XML é registrada e a listagem expõe o motivo sem perder a conferência', async () => {
    const doc = await criarDocumento({
      integridadeConferida: true,
      integridadeStatus: 'OK',
    });
    const servico = criarReprocessador(() =>
      Promise.reject(new Error('XML indisponível')),
    );
    await servico.reprocessar({ clienteId, documentoId: doc.id });
    const [gravado] = await db
      .select()
      .from(schema.documentosFiscais)
      .where(eq(schema.documentosFiscais.id, doc.id));
    expect(gravado).toMatchObject({
      xmlLeituraStatus: 'XML_INDISPONIVEL',
      integridadeStatus: 'OK',
    });
    expect(gravado.xmlLeituraEm).toBeInstanceOf(Date);

    const distribuicao = new DistribuicaoDfeService(
      { db } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const lista = await distribuicao.listDocumentosFiscais({
      clienteId,
      pagination: { page: 1, limit: 50, offset: 0 },
    } as never);
    const linha = lista.data.find((d) => d.id === doc.id)!;
    expect(linha.integridade_status).toBe('OK');
    expect(linha.xml).toMatchObject({
      leitura_status: 'XML_INDISPONIVEL',
      motivos: [
        {
          codigo: 'XML_INDISPONIVEL',
          conferencia_anterior_preservada: true,
        },
      ],
    });
  });

  it('XML de outra chave marca divergência e a listagem a descreve', async () => {
    const doc = await criarDocumento({
      integridadeConferida: true,
      integridadeStatus: 'DIVERGENTE',
      xmlLeituraStatus: 'IDENTIDADE_DIVERGENTE',
      integridadeDetalhes: {
        status: 'DIVERGENTE',
        verificacoes: [{ grande: 'x'.repeat(50) }],
        divergencias: [
          { codigo: 'IDENTIDADE_XML_DIVERGENTE', campo: 'chaveAcesso' },
        ],
      },
    });
    const distribuicao = new DistribuicaoDfeService(
      { db } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const lista = await distribuicao.listDocumentosFiscais({
      clienteId,
      pagination: { page: 1, limit: 50, offset: 0 },
    } as never);
    const linha = lista.data.find((d) => d.id === doc.id)!;
    expect(linha.xml.motivos).toEqual([
      {
        codigo: 'XML_DIVERGENTE',
        detalhes: [
          'Identidade: a chave de acesso do XML não é a do documento.',
        ],
        conferencia_anterior_preservada: false,
      },
    ]);
  });
});
