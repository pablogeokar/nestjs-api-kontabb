import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { CfopService } from './cfop.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';
import { FiscalRuleEngineService } from './fiscal-rule-engine.service';
import { RegrasFiscaisService } from './regras-fiscais.service';
import { bloqueioRevisaoCfop } from './revisao-cfop-elegibilidade';
import { RevisaoCfopService } from './revisao-cfop.service';

/**
 * Fila de revisão de CFOP contra PostgreSQL isolado.
 * Habilite com ESCRITURACAO_TEST_URL (banco `kontabb_escrituracao_test`).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('fila de revisão de CFOP com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let servico: RevisaoCfopService;
  const clienteId = randomUUID();
  const outroCliente = randomUUID();
  const ator = randomUUID();
  const recorte = {
    clienteId,
    competencia: '2026-10',
    dataInicio: '2026-10-01',
    dataFim: '2026-10-31',
  };
  const pagina = (page = 1, pageSize = 50) => ({
    page,
    pageSize,
    offset: (page - 1) * pageSize,
    limit: pageSize,
  });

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
    const cnpj = (n: number) =>
      String(Date.now() + n)
        .padStart(14, '0')
        .slice(-14);
    await db.insert(schema.clientes).values([
      { id: clienteId, cnpj: cnpj(11), razaoSocial: 'Empresa da fila' },
      { id: outroCliente, cnpj: cnpj(12), razaoSocial: 'Empresa vizinha' },
    ] as never);
    await db.insert(schema.user).values({
      id: ator,
      name: 'Equipe fiscal',
      email: `${ator}@teste.local`,
    } as never);
    const cfop = (
      codigo: string,
      tipoOperacao: string,
      abrangencia: string,
    ) => ({
      codigo,
      descricao: `CFOP ${codigo}`,
      tipoOperacao,
      abrangencia,
    });
    await db
      .insert(schema.cfops)
      .values([
        cfop('1102', 'ENTRADA', 'ESTADUAL'),
        cfop('1556', 'ENTRADA', 'ESTADUAL'),
        cfop('1949', 'ENTRADA', 'ESTADUAL'),
        cfop('2102', 'ENTRADA', 'INTERESTADUAL'),
        cfop('2949', 'ENTRADA', 'INTERESTADUAL'),
        cfop('5102', 'SAIDA', 'ESTADUAL'),
        cfop('6102', 'SAIDA', 'INTERESTADUAL'),
      ] as never)
      .onConflictDoNothing();
    const engine = new FiscalRuleEngineService({ db } as never);
    const cfopService = new CfopService({ db } as never, engine);
    const closing = new FiscalClosingService(
      { db } as never,
      new FiscalPeriodSelectionService(),
    );
    servico = new RevisaoCfopService(
      { db } as never,
      new RegrasFiscaisService({ db } as never, engine, cfopService, closing),
    );
  });

  afterAll(async () => {
    await db
      .delete(schema.eventosAuditoria)
      .where(eq(schema.eventosAuditoria.atorUserId, ator));
    for (const id of [clienteId, outroCliente])
      await db.delete(schema.clientes).where(eq(schema.clientes.id, id));
    await db.delete(schema.user).where(eq(schema.user.id, ator));
    await client.end();
  });

  async function criarDocumento(over: {
    cliente?: string;
    numero: string;
    dataEmissaoFiscal?: string | null;
    dataEmissao: string;
    situacao?: string;
    modelo?: string;
    integridadeStatus?: 'OK' | 'NAO_CONFERIDA';
    itens: Array<{
      revisao?: boolean;
      motivos?: string[];
      cfopXml?: string;
      cfop?: string;
      ncm?: string;
      produto?: string;
    }>;
  }) {
    const id = randomUUID();
    const conferida = over.integridadeStatus === 'OK';
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId: over.cliente ?? clienteId,
      chaveAcesso: randomUUID().replace(/-/g, '').padEnd(44, '0'),
      nsu: 1,
      tipoDocumento: over.modelo === '57' ? 'CTE' : 'NFE',
      modelo: over.modelo ?? '55',
      serie: '1',
      numeroDocumento: over.numero,
      emitenteCnpjCpf: '12345678000195',
      emitenteRazaoSocial: 'Fornecedor Exemplo',
      emitenteDados: { uf: 'SP' },
      destinatarioCnpjCpf: '98765432000110',
      dataEmissao: new Date(over.dataEmissao),
      dataEmissaoFiscal: over.dataEmissaoFiscal ?? null,
      valorTotal: '100',
      xmlKey: `fiscal/teste/${id}.xml`,
      situacao: over.situacao ?? 'AUTORIZADA',
      tipoOperacaoEscriturada: 'ENTRADA',
      escriturado: true,
      escrituracaoStatus: 'PENDENTE_REVISAO',
      integridadeConferida: conferida,
      integridadeStatus: over.integridadeStatus ?? 'NAO_CONFERIDA',
      quantidadeItensDeclaradaXml: over.itens.length,
    } as never);
    const itens = over.itens.map((item, i) => {
      const revisao = item.revisao ?? true;
      return {
        id: randomUUID(),
        documentoFiscalId: id,
        clienteId: over.cliente ?? clienteId,
        numeroItem: i + 1,
        codigoProduto: item.produto ?? `P${i + 1}`,
        descricao: `Produto ${item.produto ?? i + 1}`,
        ncm: item.ncm ?? '85044010',
        cfopXml: item.cfopXml ?? '5102',
        cfop: item.cfop ?? (revisao ? '1949' : '1102'),
        cfopRevisaoNecessaria: revisao,
        cfopMotivosRevisao: revisao
          ? (item.motivos ?? ['DESTINACAO_AMBIGUA'])
          : [],
        cfopOrigemResolucao: revisao ? 'PENDENTE_CLASSIFICACAO' : 'GLOBAL',
        tipoOperacaoEscriturada: 'ENTRADA',
        unidadeComercial: 'UN',
        quantidadeComercial: '1',
        valorUnitarioComercial: '10',
        valorBrutoProduto: '10',
        indTotal: '1',
      };
    });
    if (itens.length)
      await db.insert(schema.documentosFiscaisItens).values(itens as never);
    return { id, itens };
  }

  const item = async (id: string) =>
    (
      await db
        .select()
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.id, id))
    )[0];
  const documento = async (id: string) =>
    (
      await db
        .select()
        .from(schema.documentosFiscais)
        .where(eq(schema.documentosFiscais.id, id))
    )[0];

  let docA: Awaited<ReturnType<typeof criarDocumento>>;
  let docH: Awaited<ReturnType<typeof criarDocumento>>;
  let docE: Awaited<ReturnType<typeof criarDocumento>>;
  let docI: Awaited<ReturnType<typeof criarDocumento>>;

  beforeAll(async () => {
    // A: três itens pendentes (produtos distintos, mesmo CFOP e NCM) e um resolvido.
    docA = await criarDocumento({
      numero: '26804',
      dataEmissaoFiscal: '2026-10-05',
      dataEmissao: '2026-10-05T15:00:00Z',
      itens: [
        { produto: 'FONTE-12V' },
        { produto: 'FONTE-24V' },
        { produto: 'CARREGADOR' },
        { revisao: false },
      ],
    });
    // Legado sem data fiscal, 31/10 23:30 UTC: dentro.
    await criarDocumento({
      numero: '100',
      dataEmissao: '2026-10-31T23:30:00Z',
      itens: [{}],
    });
    // Legado sem data fiscal, 01/11 00:30 UTC (31/10 à noite em SP): fora.
    await criarDocumento({
      numero: '101',
      dataEmissao: '2026-11-01T00:30:00Z',
      itens: [{}],
    });
    // Data fiscal 31/10 com timestamp já em novembro (UTC): vale a data fiscal.
    await criarDocumento({
      numero: '102',
      dataEmissaoFiscal: '2026-10-31',
      dataEmissao: '2026-11-01T02:00:00Z',
      itens: [{}],
    });
    // Data fiscal 30/09 com timestamp em outubro: fora.
    await criarDocumento({
      numero: '103',
      dataEmissaoFiscal: '2026-09-30',
      dataEmissao: '2026-10-01T01:00:00Z',
      itens: [{}],
    });
    // Cancelada: pendência bloqueada.
    docE = await criarDocumento({
      numero: '104',
      dataEmissaoFiscal: '2026-10-10',
      dataEmissao: '2026-10-10T12:00:00Z',
      situacao: 'CANCELADA',
      itens: [{}],
    });
    // Devolução sem compra de origem: bloqueada.
    await criarDocumento({
      numero: '105',
      dataEmissaoFiscal: '2026-10-11',
      dataEmissao: '2026-10-11T12:00:00Z',
      itens: [{ motivos: ['REFERENCIA_PENDENTE', 'CFOP_SAIDA_PENDENTE'] }],
    });
    // Integridade OK e um só item: a correção libera o documento.
    docH = await criarDocumento({
      numero: '106',
      dataEmissaoFiscal: '2026-10-12',
      dataEmissao: '2026-10-12T12:00:00Z',
      integridadeStatus: 'OK',
      itens: [{}],
    });
    // Interestadual: destino estadual é recusado.
    docI = await criarDocumento({
      numero: '107',
      dataEmissaoFiscal: '2026-10-13',
      dataEmissao: '2026-10-13T12:00:00Z',
      itens: [{ cfopXml: '6102', cfop: '2949' }],
    });
    // CT-e e outra empresa: fora da fila.
    await criarDocumento({
      numero: '108',
      modelo: '57',
      dataEmissaoFiscal: '2026-10-14',
      dataEmissao: '2026-10-14T12:00:00Z',
      itens: [],
    });
    await criarDocumento({
      cliente: outroCliente,
      numero: '109',
      dataEmissaoFiscal: '2026-10-14',
      dataEmissao: '2026-10-14T12:00:00Z',
      itens: [{}],
    });
  });

  const listar = (filtros = {}, page = 1, pageSize = 50) =>
    servico.listar({ ...recorte, filtros, pagination: pagina(page, pageSize) });

  it('uma linha por item pendente, com totais de itens e documentos e limites de emissão inclusivos', async () => {
    const r = await listar();
    // A (3) + 100 + 102 + 104 + 105 + 106 + 107.
    expect(r.totais).toEqual({ itens: 9, documentos: 7, elegiveis: 7 });
    const numeros = r.data.map((l) => l.documento.numero);
    expect(numeros).not.toContain('101');
    expect(numeros).not.toContain('103');
    expect(numeros).not.toContain('108');
    expect(numeros).not.toContain('109');
    expect(numeros.filter((n) => n === '26804')).toHaveLength(3);
    // Ordem estável: emissão, documento, item.
    const datas = r.data.map((l) => l.documento.data_emissao);
    expect(datas).toEqual([...datas].sort());
    expect(
      r.data
        .filter((l) => l.documento.numero === '26804')
        .map((l) => l.numero_item),
    ).toEqual([1, 2, 3]);
    const legado = r.data.find((l) => l.documento.numero === '100');
    expect(legado?.documento.data_emissao).toBe('2026-10-31');
  });

  it('a linha distingue XML, CFOP provisório, NCM e motivo, com produtos identificáveis', async () => {
    const r = await listar({ numeroDocumento: '26804' });
    expect(r.data).toHaveLength(3);
    for (const linha of r.data)
      expect(linha).toMatchObject({
        cfop_xml: '5102',
        cfop_xml_descricao: 'CFOP 5102',
        cfop: '1949',
        cfop_provisorio: true,
        motivos_revisao: ['DESTINACAO_AMBIGUA'],
        elegivel: true,
        bloqueio: null,
        produto: { ncm: '85044010' },
        operacao: {
          tipo: 'ENTRADA',
          contraparte_nome: 'Fornecedor Exemplo',
          contraparte_uf: 'SP',
        },
      });
    expect(new Set(r.data.map((l) => l.produto.codigo)).size).toBe(3);
  });

  it('o bloqueio calculado no banco coincide com o predicado da aplicação', async () => {
    const bloqueados = await listar({ elegibilidade: 'BLOQUEADOS' });
    expect(bloqueados.data.map((l) => l.bloqueio).sort()).toEqual([
      'REFERENCIA_PENDENTE',
      'SITUACAO_IMPEDITIVA',
    ]);
    const todos = await listar();
    for (const linha of todos.data)
      expect(linha.bloqueio).toBe(
        bloqueioRevisaoCfop({
          modelo: linha.documento.modelo,
          situacao: linha.documento.situacao,
          xmlLeituraStatus: null,
          cfopRevisaoNecessaria: true,
          motivos: linha.motivos_revisao,
        }),
      );
    expect((await listar({ elegibilidade: 'ELEGIVEIS' })).total).toBe(7);
  });

  it('filtros por produto, NCM, CFOP e paginação estável', async () => {
    expect((await listar({ produto: 'fonte' })).total).toBe(2);
    expect((await listar({ cfopXml: '6102' })).total).toBe(1);
    expect((await listar({ ncm: '99999999' })).total).toBe(0);
    const p1 = await listar({}, 1, 4);
    const p2 = await listar({}, 2, 4);
    const p3 = await listar({}, 3, 4);
    const ids = [...p1.data, ...p2.data, ...p3.data].map((l) => l.id);
    expect(new Set(ids).size).toBe(9);
  });

  it('corrige uma linha pelo mesmo núcleo do detalhe, com trilha e aptidão do documento', async () => {
    const [linha] = (await listar({ numeroDocumento: '106' })).data;
    const r = await servico.corrigirItem({
      ...recorte,
      itemId: linha.id,
      cfop: '1102',
      versao: linha.versao,
      motivo: 'Revenda confirmada',
      actorUserId: ator,
    });
    expect(r).toMatchObject({
      cfop_anterior: '1949',
      cfop: '1102',
      escrituracao_status: 'ESCRITURADO',
    });
    expect(await item(linha.id)).toMatchObject({
      cfop: '1102',
      cfopXml: '5102',
      cfopManual: true,
      cfopRevisaoNecessaria: false,
      cfopMotivosRevisao: [],
    });
    expect((await documento(docH.id)).escrituracaoStatus).toBe('ESCRITURADO');
    const eventos = await db
      .select()
      .from(schema.eventosAuditoria)
      .where(eq(schema.eventosAuditoria.entidadeId, linha.id));
    expect(eventos).toHaveLength(1);
    expect(eventos[0].dados).toMatchObject({
      cfopAnterior: '1949',
      cfopNovo: '1102',
      motivo: 'Revenda confirmada',
      origem: 'REVISAO_CFOP',
    });
    // O item resolvido sai da fila.
    expect((await listar({ numeroDocumento: '106' })).total).toBe(0);
  });

  it('corrigir um item não libera a nota com outras pendências nem com integridade não conferida', async () => {
    const [linha] = (await listar({ numeroDocumento: '26804' })).data;
    await servico.corrigirItem({
      ...recorte,
      itemId: linha.id,
      cfop: '1102',
      versao: linha.versao,
      actorUserId: ator,
    });
    expect((await documento(docA.id)).escrituracaoStatus).toBe(
      'PENDENTE_REVISAO',
    );
    expect((await listar({ numeroDocumento: '26804' })).total).toBe(2);
  });

  it('versão desatualizada é recusada sem gravar', async () => {
    const [linha] = (await listar({ numeroDocumento: '26804' })).data;
    await db
      .update(schema.documentosFiscaisItens)
      .set({
        descricao: 'Alterado por outra operação',
        atualizadoEm: sql`clock_timestamp()`,
      })
      .where(eq(schema.documentosFiscaisItens.id, linha.id));
    await expect(
      servico.corrigirItem({
        ...recorte,
        itemId: linha.id,
        cfop: '1102',
        versao: linha.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow(ConflictException);
    expect(await item(linha.id)).toMatchObject({
      cfop: '1949',
      cfopRevisaoNecessaria: true,
    });
  });

  it('outra empresa ou fora do recorte responde como inexistente', async () => {
    const [linha] = (await listar({ numeroDocumento: '26804' })).data;
    await expect(
      servico.corrigirItem({
        ...recorte,
        clienteId: outroCliente,
        itemId: linha.id,
        cfop: '1102',
        versao: linha.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      servico.corrigirItem({
        ...recorte,
        dataInicio: '2026-10-20',
        itemId: linha.id,
        cfop: '1102',
        versao: linha.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('linha bloqueada e CFOP de outra abrangência são recusados', async () => {
    const [bloqueada] = (await listar({ numeroDocumento: '104' })).data;
    await expect(
      servico.corrigirItem({
        ...recorte,
        itemId: bloqueada.id,
        cfop: '1102',
        versao: bloqueada.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow(UnprocessableEntityException);
    expect((await item(docE.itens[0].id)).cfopRevisaoNecessaria).toBe(true);
    const [interestadual] = (await listar({ numeroDocumento: '107' })).data;
    await expect(
      servico.corrigirItem({
        ...recorte,
        itemId: interestadual.id,
        cfop: '1102',
        versao: interestadual.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      servico.corrigirItem({
        ...recorte,
        itemId: interestadual.id,
        cfop: '5102',
        versao: interestadual.versao,
        actorUserId: ator,
      }),
    ).rejects.toThrow('saída');
    expect((await item(docI.itens[0].id)).cfop).toBe('2949');
  });

  it('recorte inválido é recusado no servidor', async () => {
    await expect(
      servico.listar({
        ...recorte,
        dataFim: '2026-11-02',
        filtros: {},
        pagination: pagina(),
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
