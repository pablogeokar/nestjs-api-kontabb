import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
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
      // Entrada com o CFOP de saída do XML: só é aceito como pendente
      // (chk_item_cfop_sentido_definitivo).
      cfop: '5102',
      cfopXml: '5102',
      cfopRevisaoNecessaria: true,
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10',
      valorBrutoProduto: '10',
      indTotal: '1',
    } as never);
    return { id, chaveAcesso };
  }

  type Resolver = (params: { itemId?: string }) => Promise<unknown>;
  function criarReprocessador(
    download: () => Promise<Buffer>,
    cfopResolvido: () => string = () => '1102',
    opcoes: {
      /** Substitui a resolução; recebe a resolução padrão para delegar. */
      resolver?: (params: { itemId?: string }, padrao: Resolver) => unknown;
      limiteDocumentosPrevia?: number;
    } = {},
  ) {
    const padrao: Resolver = () =>
      Promise.resolve({
        cfop: cfopResolvido(),
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      });
    const cfopService = {
      determinarTipoOperacaoEscriturada: () => 'ENTRADA',
      analisarSentidoOperacao: () => ({
        tipo: 'ENTRADA',
        indeterminado: false,
      }),
      resolverCfopEquivalenteDetalhado: (params: { itemId?: string }) =>
        opcoes.resolver ? opcoes.resolver(params, padrao) : padrao(params),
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
      opcoes.limiteDocumentosPrevia,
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

  describe('prévia do reprocessamento', () => {
    const xmlIndisponivel = () => Promise.reject(new Error('XML indisponível'));
    const lerDoc = async (id: string) => {
      const [d] = await db
        .select()
        .from(schema.documentosFiscais)
        .where(eq(schema.documentosFiscais.id, id));
      const [i] = await db
        .select()
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, id));
      return { d, i };
    };

    it('não grava nada e descreve a mudança por documento e item, com a chave mascarada', async () => {
      const doc = await criarDocumento();
      const antes = await lerDoc(doc.id);
      const servico = criarReprocessador(xmlIndisponivel);
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      const depois = await lerDoc(doc.id);
      expect(depois.d.atualizadoEm).toEqual(antes.d.atualizadoEm);
      expect(depois.i).toEqual(antes.i);
      expect(previa.versao).toMatch(/^[a-f0-9]{32}$/);
      expect(previa.filtro.data_filtrada).toBe('EMISSAO');
      expect(previa.contagens).toMatchObject({
        documentos_analisados: 1,
        itens_analisados: 1,
        itens_alterados: 1,
        itens_inalterados: 0,
        documentos_com_xml_indisponivel: 1,
      });
      expect(previa.mudancas_por_tipo).toMatchObject({ CFOP: 1 });
      const [linha] = previa.documentos.itens as Array<{
        chave_mascarada: string;
        itens: Array<Record<string, unknown>>;
      }>;
      expect(linha.chave_mascarada).not.toContain(doc.chaveAcesso);
      expect(linha.chave_mascarada).toMatch(/^[a-f0-9]{6}…[a-f0-9]{4}$/);
      expect(linha.itens[0]).toMatchObject({
        numero_item: 1,
        cfop_antes: '5102',
        cfop_depois: '1102',
      });
      expect(JSON.stringify(previa)).not.toContain(doc.chaveAcesso);
    });

    it('aplica com a versão da prévia e recusa quando os dados mudaram depois dela', async () => {
      const doc = await criarDocumento();
      const servico = criarReprocessador(xmlIndisponivel);
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      // Alteração concorrente de um item depois da prévia.
      await db
        .update(schema.documentosFiscaisItens)
        .set({
          descricao: 'Produto editado',
          atualizadoEm: sql`clock_timestamp()`,
        })
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
      await expect(
        servico.reprocessar({
          clienteId,
          documentoId: doc.id,
          versaoPrevia: previa.versao,
        }),
      ).rejects.toThrow(ConflictException);
      expect((await lerDoc(doc.id)).i.cfop).toBe('5102');
      // Nova prévia, nova versão: agora aplica.
      const nova = await servico.previa({ clienteId, documentoId: doc.id });
      expect(nova.versao).not.toBe(previa.versao);
      await servico.reprocessar({
        clienteId,
        documentoId: doc.id,
        versaoPrevia: nova.versao,
      });
      expect((await lerDoc(doc.id)).i.cfop).toBe('1102');
    });

    it('mudança de regra depois da prévia também invalida a versão, sem mexer nos dados', async () => {
      const doc = await criarDocumento();
      let cfop = '1102';
      const servico = criarReprocessador(xmlIndisponivel, () => cfop);
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      cfop = '1403'; // uma regra passou a decidir de outro modo
      await expect(
        servico.reprocessar({
          clienteId,
          documentoId: doc.id,
          versaoPrevia: previa.versao,
        }),
      ).rejects.toThrow('Os dados mudaram desde a prévia');
      expect((await lerDoc(doc.id)).i.cfop).toBe('5102');
    });

    it('documento com manifestação bloqueante conta como bloqueado e continua bloqueado depois de aplicar', async () => {
      const doc = await criarDocumento({
        manifestacaoStatus: 'NAO_REALIZADA',
        escriturado: false,
        escrituracaoStatus: 'NAO_ESCRITURAVEL',
      });
      const servico = criarReprocessador(xmlIndisponivel);
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      expect(previa.contagens.documentos_bloqueados).toBe(1);
      await servico.reprocessar({
        clienteId,
        documentoId: doc.id,
        versaoPrevia: previa.versao,
      });
      expect((await lerDoc(doc.id)).d).toMatchObject({
        escriturado: false,
        escrituracaoStatus: 'NAO_ESCRITURAVEL',
      });
    });

    it('recusa intervalo invertido e data inválida antes de ler o banco', async () => {
      const servico = criarReprocessador(xmlIndisponivel);
      await expect(
        servico.previa({
          clienteId,
          dataInicio: new Date('2026-10-31'),
          dataFim: new Date('2026-10-01'),
        }),
      ).rejects.toThrow('posterior');
      await expect(
        servico.reprocessar({ clienteId, dataInicio: new Date('x') }),
      ).rejects.toThrow('inválida');
    });

    it('recorte acima do teto é recusado antes de ler qualquer XML, na prévia e na aplicação versionada', async () => {
      const docs = await Promise.all([criarDocumento(), criarDocumento()]);
      const download = jest.fn(xmlIndisponivel);
      const servico = criarReprocessador(download, undefined, {
        limiteDocumentosPrevia: 1,
      });
      await expect(servico.previa({ clienteId })).rejects.toThrow(
        'sem período (todas as datas)',
      );
      await expect(
        servico.previa({
          clienteId,
          dataInicio: new Date('2026-10-01'),
          dataFim: new Date('2026-10-31T23:59:59.999Z'),
        }),
      ).rejects.toThrow('de 01/10/2026 a 31/10/2026');
      await expect(
        servico.reprocessar({
          clienteId,
          versaoPrevia: 'a'.repeat(32),
        }),
      ).rejects.toThrow(UnprocessableEntityException);
      expect(download).not.toHaveBeenCalled();
      // O legado, sem prévia, continua sem teto e um documento cabe no limite.
      await expect(
        servico.previa({ clienteId, documentoId: docs[0].id }),
      ).resolves.toMatchObject({ contagens: { documentos_analisados: 1 } });
      await expect(
        servico.reprocessar({ clienteId, documentoId: docs[1].id }),
      ).resolves.toMatchObject({ documentosProcessados: 1 });
    });

    it('o período filtra a data de emissão: fora dele não há documentos analisados', async () => {
      await criarDocumento();
      const servico = criarReprocessador(xmlIndisponivel);
      const fora = await servico.previa({
        clienteId,
        dataInicio: new Date('2026-09-01'),
        dataFim: new Date('2026-09-30T23:59:59.999Z'),
      });
      expect(fora.contagens.documentos_analisados).toBe(0);
      const dentro = await servico.previa({
        clienteId,
        dataInicio: new Date('2026-10-01'),
        dataFim: new Date('2026-10-31T23:59:59.999Z'),
      });
      expect(dentro.contagens.documentos_analisados).toBeGreaterThan(0);
    });

    it('XML ausente sem mudança fica só na contagem, fora da lista', async () => {
      const doc = await criarDocumento();
      // Primeiro aplica, para que não haja mais mudança no item.
      await criarReprocessador(xmlIndisponivel).reprocessar({
        clienteId,
        documentoId: doc.id,
      });
      const servico = criarReprocessador(xmlIndisponivel);
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      expect(previa.contagens).toMatchObject({
        documentos_com_xml_indisponivel: 1,
        itens_alterados: 0,
        documentos_alterados: 0,
      });
      expect(previa.documentos.total).toBe(0);
    });

    it('separa mudança fiscal de mudança só de registro de motivo e filtra a lista', async () => {
      // Documento A: já pendente, com item em revisão sem motivo gravado
      // (anterior ao contrato). O reprocessamento só acrescenta o motivo.
      const a = await criarDocumento({
        escrituracaoStatus: 'PENDENTE_REVISAO',
      });
      await db
        .update(schema.documentosFiscaisItens)
        .set({
          cfop: '1102',
          // Produto próprio: a resolução é memorizada por contexto no lote.
          codigoProduto: 'PA',
          cfopRevisaoNecessaria: true,
          cfopMotivosRevisao: [],
        })
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, a.id));
      const [itemA] = await db
        .select({ id: schema.documentosFiscaisItens.id })
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, a.id));
      // Documento B: o CFOP muda de 5102 para 1102.
      const b = await criarDocumento();
      const servico = criarReprocessador(xmlIndisponivel, undefined, {
        resolver: (params, padrao) =>
          params.itemId === itemA.id
            ? Promise.resolve({
                cfop: '1102',
                revisaoNecessaria: true,
                origemResolucao: 'PENDENTE_CLASSIFICACAO',
                motivosRevisao: ['DESTINACAO_AMBIGUA'],
              })
            : padrao(params),
      });
      const filtro = {
        clienteId,
        dataInicio: new Date('2026-10-05T00:00:00'),
        dataFim: new Date('2026-10-05T23:59:59'),
      };
      const todos = await servico.previa({ ...filtro, tamanhoPagina: 100 });
      const fiscais = await servico.previa({
        ...filtro,
        tamanhoPagina: 100,
        somenteFiscais: true,
      });
      type Linha = { documento_id: string; mudanca_fiscal: boolean };
      const lista = (p: typeof todos) => p.documentos.itens as Linha[];
      expect(
        lista(todos).find((d) => d.documento_id === a.id)?.mudanca_fiscal,
      ).toBe(false);
      expect(
        lista(todos).find((d) => d.documento_id === b.id)?.mudanca_fiscal,
      ).toBe(true);
      // Mudança fiscal vem antes na lista.
      const ordem = lista(todos).map((d) => d.mudanca_fiscal);
      expect(ordem).toEqual([...ordem].sort((x, y) => Number(y) - Number(x)));
      // O filtro esconde só a lista; contagens e versão são as mesmas.
      expect(lista(fiscais).map((d) => d.documento_id)).not.toContain(a.id);
      expect(lista(fiscais).map((d) => d.documento_id)).toContain(b.id);
      expect(fiscais.contagens).toEqual(todos.contagens);
      expect(fiscais.versao).toBe(todos.versao);
      expect(todos.contagens.itens_so_registro).toBeGreaterThanOrEqual(1);
      expect(todos.contagens.itens_com_mudanca_fiscal).toBeGreaterThanOrEqual(
        1,
      );
    });

    it('item definitivo com CFOP do outro sentido é recusado pelo banco; pendente é aceito', async () => {
      const doc = await criarDocumento();
      const [item] = await db
        .select({ id: schema.documentosFiscaisItens.id })
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
      // Pendente com o código do XML (legado): permitido.
      await db
        .update(schema.documentosFiscaisItens)
        .set({ cfop: '6102', cfopRevisaoNecessaria: true })
        .where(eq(schema.documentosFiscaisItens.id, item.id));
      // Promover a definitivo sem corrigir o sentido: recusado.
      await expect(
        db
          .update(schema.documentosFiscaisItens)
          .set({ cfopRevisaoNecessaria: false })
          .where(eq(schema.documentosFiscaisItens.id, item.id)),
      ).rejects.toMatchObject({
        cause: expect.objectContaining({
          constraint_name: 'chk_item_cfop_sentido_definitivo',
        }),
      });
    });

    it('a prévia mostra e o reprocessamento corrige o provisório de saída gravado em entrada pendente', async () => {
      const doc = await criarDocumento();
      await db
        .update(schema.documentosFiscaisItens)
        .set({
          cfop: '6102',
          cfopXml: '6102',
          cfopRevisaoNecessaria: true,
          cfopOrigemResolucao: 'PENDENTE_CLASSIFICACAO',
        })
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
      const pendente = {
        cfop: '2949',
        revisaoNecessaria: true,
        origemResolucao: 'PENDENTE_CLASSIFICACAO',
        motivosRevisao: ['DESTINACAO_AMBIGUA'],
      };
      const servico = criarReprocessador(xmlIndisponivel, undefined, {
        resolver: () => Promise.resolve(pendente),
      });
      const previa = await servico.previa({ clienteId, documentoId: doc.id });
      const [linha] = previa.documentos.itens as Array<{
        itens: Array<Record<string, unknown>>;
      }>;
      expect(linha.itens[0]).toMatchObject({
        cfop_antes: '6102',
        cfop_depois: '2949',
        mudanca_fiscal: true,
      });
      await servico.reprocessar({
        clienteId,
        documentoId: doc.id,
        versaoPrevia: previa.versao,
      });
      const [depois] = await db
        .select()
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.documentoFiscalId, doc.id));
      expect(depois).toMatchObject({
        cfopXml: '6102',
        cfop: '2949',
        cfopRevisaoNecessaria: true,
        cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
      });
    });

    it('a paginação por documento é estável e informa o total', async () => {
      const docs = await Promise.all([
        criarDocumento(),
        criarDocumento(),
        criarDocumento(),
      ]);
      const servico = criarReprocessador(xmlIndisponivel);
      const filtro = {
        clienteId,
        dataInicio: new Date('2026-10-05T00:00:00'),
        dataFim: new Date('2026-10-05T23:59:59'),
      };
      const completa = await servico.previa({ ...filtro, tamanhoPagina: 100 });
      const p1 = await servico.previa({
        ...filtro,
        pagina: 1,
        tamanhoPagina: 2,
      });
      const p2 = await servico.previa({
        ...filtro,
        pagina: 2,
        tamanhoPagina: 2,
      });
      expect(completa.documentos.total).toBeGreaterThanOrEqual(docs.length);
      const ids = (x: typeof p1) =>
        (x.documentos.itens as Array<{ documento_id: string }>).map(
          (d) => d.documento_id,
        );
      expect(ids(p1)).toHaveLength(2);
      expect(ids(p1).filter((id) => ids(p2).includes(id))).toEqual([]);
      expect([...ids(p1), ...ids(p2)]).toEqual(
        ids(completa).slice(0, ids(p1).length + ids(p2).length),
      );
    });
  });
});
