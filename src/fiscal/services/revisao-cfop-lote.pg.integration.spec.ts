import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { CfopService } from './cfop.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';
import { FiscalRuleEngineService } from './fiscal-rule-engine.service';
import { RegrasFiscaisService } from './regras-fiscais.service';
import {
  LIMITE_ITENS_LOTE,
  RevisaoCfopLoteService,
} from './revisao-cfop-lote.service';
import { RevisaoCfopService } from './revisao-cfop.service';

/**
 * Revisão de CFOP em lote contra PostgreSQL isolado.
 * Habilite com ESCRITURACAO_TEST_URL (banco `kontabb_escrituracao_test`).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('revisão de CFOP em lote com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let lote: RevisaoCfopLoteService;
  let fila: RevisaoCfopService;
  const clienteId = randomUUID();
  const ator = randomUUID();
  const outroAtor = randomUUID();
  let competenciaSeq = 0;
  /** Cada teste usa uma competência própria para não ver itens dos outros. */
  const novoRecorte = () => {
    competenciaSeq += 1;
    const mes = String(competenciaSeq).padStart(2, '0');
    return {
      clienteId,
      competencia: `2025-${mes}`,
      dataInicio: `2025-${mes}-01`,
      dataFim: `2025-${mes}-28`,
    };
  };
  const pagina = { page: 1, pageSize: 100, offset: 0, limit: 100 };

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_escrituracao_test'
    )
      throw new Error(
        'Use exclusivamente PostgreSQL local descartável kontabb_escrituracao_test.',
      );
    client = postgres(url!, { max: 6 });
    db = drizzle(client, { schema });
    await db.insert(schema.clientes).values({
      id: clienteId,
      cnpj: String(Date.now() + 21)
        .padStart(14, '0')
        .slice(-14),
      razaoSocial: 'Empresa do lote',
    } as never);
    await db.insert(schema.user).values([
      { id: ator, name: 'Equipe fiscal', email: `${ator}@teste.local` },
      {
        id: outroAtor,
        name: 'Outra pessoa',
        email: `${outroAtor}@teste.local`,
      },
    ] as never);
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
        cfop('1949', 'ENTRADA', 'ESTADUAL'),
        cfop('2949', 'ENTRADA', 'INTERESTADUAL'),
        cfop('5102', 'SAIDA', 'ESTADUAL'),
        cfop('5949', 'SAIDA', 'ESTADUAL'),
        cfop('6102', 'SAIDA', 'INTERESTADUAL'),
      ] as never)
      .onConflictDoNothing();
    const engine = new FiscalRuleEngineService({ db } as never);
    const cfopService = new CfopService({ db } as never, engine);
    const closing = new FiscalClosingService(
      { db } as never,
      new FiscalPeriodSelectionService(),
    );
    lote = new RevisaoCfopLoteService({ db } as never, cfopService, closing);
    fila = new RevisaoCfopService(
      { db } as never,
      new RegrasFiscaisService({ db } as never, engine, cfopService, closing),
    );
  });

  afterAll(async () => {
    await db
      .delete(schema.eventosAuditoria)
      .where(inArray(schema.eventosAuditoria.atorUserId, [ator, outroAtor]));
    await db
      .delete(schema.fiscalRevisaoCfopLotes)
      .where(eq(schema.fiscalRevisaoCfopLotes.clienteId, clienteId));
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await db
      .delete(schema.user)
      .where(inArray(schema.user.id, [ator, outroAtor]));
    await client.end();
  });

  async function criarDocumento(
    recorte: { dataInicio: string },
    over: {
      numero?: string;
      situacao?: string;
      tipo?: 'ENTRADA' | 'SAIDA';
      emitente?: string;
      integridadeStatus?: 'OK' | 'NAO_CONFERIDA';
      itens: Array<{
        cfopXml?: string;
        cfop?: string;
        produto?: string;
        ncm?: string;
        motivos?: string[];
      }>;
    },
  ) {
    const id = randomUUID();
    const tipo = over.tipo ?? 'ENTRADA';
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId,
      chaveAcesso: randomUUID().replace(/-/g, '').padEnd(44, '0'),
      nsu: 1,
      tipoDocumento: 'NFE',
      modelo: '55',
      serie: '1',
      numeroDocumento: over.numero ?? String(Math.floor(Math.random() * 1e6)),
      emitenteCnpjCpf: over.emitente ?? '12345678000195',
      emitenteRazaoSocial: 'Fornecedor',
      destinatarioCnpjCpf: '98765432000110',
      dataEmissao: new Date(`${recorte.dataInicio}T12:00:00Z`),
      dataEmissaoFiscal: recorte.dataInicio,
      valorTotal: '100',
      xmlKey: `fiscal/teste/${id}.xml`,
      situacao: over.situacao ?? 'AUTORIZADA',
      tipoOperacaoEscriturada: tipo,
      escriturado: true,
      escrituracaoStatus: 'PENDENTE_REVISAO',
      integridadeConferida: over.integridadeStatus === 'OK',
      integridadeStatus: over.integridadeStatus ?? 'NAO_CONFERIDA',
      quantidadeItensDeclaradaXml: over.itens.length,
    } as never);
    const itens = over.itens.map((item, i) => ({
      id: randomUUID(),
      documentoFiscalId: id,
      clienteId,
      numeroItem: i + 1,
      codigoProduto: item.produto ?? `P${i + 1}`,
      descricao: `Produto ${item.produto ?? i + 1}`,
      ncm: item.ncm ?? '85044010',
      cfopXml: item.cfopXml ?? (tipo === 'ENTRADA' ? '5102' : '1202'),
      cfop: item.cfop ?? (tipo === 'ENTRADA' ? '1949' : '5949'),
      cfopRevisaoNecessaria: true,
      cfopMotivosRevisao: item.motivos ?? ['DESTINACAO_AMBIGUA'],
      cfopOrigemResolucao: 'PENDENTE_CLASSIFICACAO',
      tipoOperacaoEscriturada: tipo,
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10',
      valorBrutoProduto: '10',
      indTotal: '1',
    }));
    await db.insert(schema.documentosFiscaisItens).values(itens as never);
    return { id, itens: itens.map((i) => i.id) };
  }

  const itens = (ids: string[]) =>
    db
      .select()
      .from(schema.documentosFiscaisItens)
      .where(inArray(schema.documentosFiscaisItens.id, ids));
  const loteRow = async (id: string) =>
    (
      await db
        .select()
        .from(schema.fiscalRevisaoCfopLotes)
        .where(eq(schema.fiscalRevisaoCfopLotes.id, id))
    )[0];
  const chave = () => randomUUID();

  it('a prévia por IDs separa elegíveis, bloqueados, incompatíveis e confirmação do código atual', async () => {
    const r = novoRecorte();
    const a = await criarDocumento(r, { itens: [{}, {}, { cfop: '1102' }] });
    const cancelada = await criarDocumento(r, {
      situacao: 'CANCELADA',
      itens: [{}],
    });
    const saida = await criarDocumento(r, { tipo: 'SAIDA', itens: [{}] });
    const interestadual = await criarDocumento(r, {
      itens: [{ cfopXml: '6102', cfop: '2949' }],
    });
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: {
        tipo: 'IDS',
        itemIds: [
          ...a.itens,
          ...cancelada.itens,
          ...saida.itens,
          ...interestadual.itens,
          randomUUID(),
        ],
      },
    });
    expect(previa.estado).toBe('PREVIA');
    expect(previa.totais).toMatchObject({
      itens_selecionados: 6,
      documentos: 4,
      elegiveis: 3,
      documentos_elegiveis: 1,
      confirmam_codigo_atual: 1,
      bloqueados: 3,
      bloqueados_por_motivo: {
        SITUACAO_IMPEDITIVA: 1,
        CFOP_SENTIDO_INCOMPATIVEL: 1,
        CFOP_ABRANGENCIA_INCOMPATIVEL: 1,
      },
      fora_da_fila: 1,
    });
    // Nada é gravado na prévia.
    expect((await itens(a.itens)).every((i) => i.cfopRevisaoNecessaria)).toBe(
      true,
    );
  });

  it('a seleção por filtros com exclusões tem o mesmo universo da fila', async () => {
    const r = novoRecorte();
    const a = await criarDocumento(r, {
      itens: [{ ncm: '11111111' }, { ncm: '11111111' }, { ncm: '22222222' }],
    });
    const b = await criarDocumento(r, { itens: [{ ncm: '11111111' }] });
    const listagem = await fila.listar({
      ...r,
      filtros: { ncm: '11111111' },
      pagination: pagina,
    });
    expect(listagem.total).toBe(3);
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: {
        tipo: 'FILTROS',
        filtros: { ncm: '11111111' },
        excluidos: [b.itens[0]],
      },
    });
    expect(previa.totais).toMatchObject({
      itens_selecionados: 2,
      elegiveis: 2,
    });
    expect(previa.itens.map((i) => i.item_id).sort()).toEqual(
      a.itens.slice(0, 2).sort(),
    );
  });

  it('aplica exatamente os elegíveis, uma vez, com trilha e aptidão; repetir com a mesma chave devolve o resultado original', async () => {
    const r = novoRecorte();
    const a = await criarDocumento(r, {
      integridadeStatus: 'OK',
      itens: [{}, {}],
    });
    const b = await criarDocumento(r, { itens: [{}, { cfop: '1949' }] });
    const cancelada = await criarDocumento(r, {
      situacao: 'CANCELADA',
      itens: [{}],
    });
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      justificativa: 'Revenda confirmada pelo contador',
      selecao: {
        tipo: 'IDS',
        itemIds: [...a.itens, b.itens[0], ...cancelada.itens],
      },
    });
    const k = chave();
    const [primeira, segunda] = await Promise.all([
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: k,
        actorUserId: ator,
      }),
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: k,
        actorUserId: ator,
      }),
    ]);
    const resultados = [primeira, segunda].sort(
      (x, y) => Number(x.repetida) - Number(y.repetida),
    );
    expect(resultados.map((x) => x.repetida)).toEqual([false, true]);
    expect(resultados[1].protocolo).toBe(resultados[0].protocolo);
    expect(resultados[0]).toMatchObject({
      protocolo: previa.id,
      itens_alterados: 3,
      notas_alteradas: 2,
      notas_aptas: 1,
      notas_com_pendencias: 1,
      itens_pendentes_nessas_notas: 1,
      bloqueados_na_previa: 1,
    });
    const gravados = await itens([...a.itens, b.itens[0]]);
    expect(
      gravados.every(
        (i) => i.cfop === '1102' && i.cfopManual && !i.cfopRevisaoNecessaria,
      ),
    ).toBe(true);
    // Fora da prévia: intocados.
    expect(
      (await itens([b.itens[1], ...cancelada.itens])).every(
        (i) => i.cfopRevisaoNecessaria,
      ),
    ).toBe(true);
    const eventos = await db
      .select()
      .from(schema.eventosAuditoria)
      .where(
        inArray(schema.eventosAuditoria.entidadeId, [...a.itens, b.itens[0]]),
      );
    expect(eventos).toHaveLength(3);
    expect(eventos[0].dados).toMatchObject({
      origem: 'REVISAO_CFOP_LOTE',
      protocolo: previa.id,
      cfopNovo: '1102',
      motivo: 'Revenda confirmada pelo contador',
    });
    const [docA] = await db
      .select()
      .from(schema.documentosFiscais)
      .where(eq(schema.documentosFiscais.id, a.id));
    expect(docA.escrituracaoStatus).toBe('ESCRITURADO');
    // Outra chave na mesma prévia, ou a mesma chave noutra prévia: conflito.
    await expect(
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: chave(),
        actorUserId: ator,
      }),
    ).rejects.toThrow(ConflictException);
    const outra = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'IDS', itemIds: [b.itens[1]] },
    });
    await expect(
      lote.aplicar({
        previaId: outra.id,
        chaveIdempotencia: k,
        actorUserId: ator,
      }),
    ).rejects.toMatchObject({
      response: { code: 'REVISAO_CFOP_CHAVE_REUTILIZADA' },
    });
  });

  it('item alterado ou nota cancelada depois da prévia: nada é gravado', async () => {
    const r = novoRecorte();
    const a = await criarDocumento(r, { itens: [{}, {}] });
    const b = await criarDocumento(r, { itens: [{}] });
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'IDS', itemIds: [...a.itens, ...b.itens] },
    });
    await db
      .update(schema.documentosFiscaisItens)
      .set({ descricao: 'Mudou', atualizadoEm: sql`clock_timestamp()` })
      .where(eq(schema.documentosFiscaisItens.id, a.itens[1]));
    await expect(
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: chave(),
        actorUserId: ator,
      }),
    ).rejects.toMatchObject({
      response: { code: 'REVISAO_CFOP_PREVIA_DESATUALIZADA' },
    });
    expect(
      (await itens([...a.itens, ...b.itens])).every((i) => i.cfop === '1949'),
    ).toBe(true);
    expect((await loteRow(previa.id)).estado).toBe('PREVIA');

    const nova = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'IDS', itemIds: b.itens },
    });
    await db
      .update(schema.documentosFiscais)
      .set({ situacao: 'CANCELADA' })
      .where(eq(schema.documentosFiscais.id, b.id));
    await expect(
      lote.aplicar({
        previaId: nova.id,
        chaveIdempotencia: chave(),
        actorUserId: ator,
      }),
    ).rejects.toThrow(ConflictException);
    expect((await itens(b.itens))[0].cfop).toBe('1949');
  });

  it('prévia de outra pessoa, expirada ou com CFOP inexistente é recusada', async () => {
    const r = novoRecorte();
    const a = await criarDocumento(r, { itens: [{}] });
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'IDS', itemIds: a.itens },
    });
    await expect(
      lote.obterPrevia({
        previaId: previa.id,
        actorUserId: outroAtor,
        pagination: pagina,
      }),
    ).rejects.toThrow(NotFoundException);
    await expect(
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: chave(),
        actorUserId: outroAtor,
      }),
    ).rejects.toThrow(NotFoundException);
    await db
      .update(schema.fiscalRevisaoCfopLotes)
      .set({ expiraEm: new Date(Date.now() - 1000) })
      .where(eq(schema.fiscalRevisaoCfopLotes.id, previa.id));
    await expect(
      lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: chave(),
        actorUserId: ator,
      }),
    ).rejects.toMatchObject({
      response: { code: 'REVISAO_CFOP_PREVIA_EXPIRADA' },
    });
    await expect(
      lote.criarPrevia({
        ...r,
        actorUserId: ator,
        cfop: '1999',
        selecao: { tipo: 'IDS', itemIds: a.itens },
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  it('semelhantes: mesmo produto, NCM, CFOP do XML, sentido e contraparte', async () => {
    const r = novoRecorte();
    const ref = await criarDocumento(r, {
      itens: [{ produto: 'X' }, { produto: 'Y' }],
    });
    const mesmo = await criarDocumento(r, { itens: [{ produto: 'X' }] });
    await criarDocumento(r, {
      emitente: '11222333000181',
      itens: [{ produto: 'X' }],
    });
    const semelhantes = await fila.listar({
      ...r,
      filtros: { semelhanteA: ref.itens[0] },
      pagination: pagina,
    });
    expect(semelhantes.data.map((l) => l.id).sort()).toEqual(
      [ref.itens[0], mesmo.itens[0]].sort(),
    );
  });

  it('fila agrupada: o produto do fornecedor aparece uma vez, com as notas, e o grupo é corrigido de uma vez', async () => {
    const r = novoRecorte();
    const n1 = await criarDocumento(r, {
      itens: [{ produto: 'IOGURTE' }, { produto: 'LEITE' }],
    });
    const n2 = await criarDocumento(r, { itens: [{ produto: 'IOGURTE' }] });
    const cancelada = await criarDocumento(r, {
      situacao: 'CANCELADA',
      itens: [{ produto: 'IOGURTE' }],
    });
    // Mesmo produto com outro NCM ou de outro fornecedor: outras linhas.
    await criarDocumento(r, {
      itens: [{ produto: 'IOGURTE', ncm: '04039000' }],
    });
    await criarDocumento(r, {
      emitente: '11222333000181',
      itens: [{ produto: 'IOGURTE' }],
    });
    const grupos = await fila.listarGrupos({
      ...r,
      filtros: {},
      pagination: pagina,
    });
    expect(grupos.totais).toMatchObject({ itens: 6, grupos: 4 });
    const iogurte = grupos.data.find(
      (g) =>
        g.produto.codigo === 'IOGURTE' &&
        g.produto.ncm === '85044010' &&
        g.operacao.contraparte_cnpj_cpf === '12345678000195',
    )!;
    expect(iogurte).toMatchObject({
      itens: 3,
      documentos: 3,
      elegiveis: 2,
      bloqueios: ['SITUACAO_IMPEDITIVA'],
      cfops_atuais: ['1949'],
      motivos_revisao: ['DESTINACAO_AMBIGUA'],
      item_unico: null,
    });
    const leite = grupos.data.find((g) => g.produto.codigo === 'LEITE')!;
    expect(leite.item_unico).toMatchObject({ id: n1.itens[1] });
    // As notas do grupo saem da fila por item com a chave do grupo.
    const notas = await fila.listar({
      ...r,
      filtros: {
        codigoProduto: 'IOGURTE',
        contraparte: '12345678000195',
        ncm: '85044010',
        cfopXml: '5102',
        tipoOperacao: 'ENTRADA',
      },
      pagination: pagina,
    });
    expect(notas.data.map((l) => l.id).sort()).toEqual(
      [n1.itens[0], n2.itens[0], cancelada.itens[0]].sort(),
    );
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'GRUPOS', grupos: [iogurte.chave], filtros: {} },
    });
    expect(previa.totais).toMatchObject({
      itens_selecionados: 3,
      elegiveis: 2,
      bloqueados_por_motivo: { SITUACAO_IMPEDITIVA: 1 },
    });
    // Todos os produtos dos filtros, menos o iogurte: o conjunto é o resto.
    const semIogurte = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: {
        tipo: 'FILTROS',
        filtros: { elegibilidade: 'ELEGIVEIS' },
        excluidos: [],
        gruposExcluidos: [iogurte.chave],
      },
    });
    expect(semIogurte.totais).toMatchObject({ itens_selecionados: 3 });
    await lote.aplicar({
      previaId: previa.id,
      chaveIdempotencia: chave(),
      actorUserId: ator,
    });
    const depois = await fila.listarGrupos({
      ...r,
      filtros: {},
      pagination: pagina,
    });
    expect(depois.totais).toMatchObject({ itens: 4, grupos: 4 });
  });

  it(`lote de ${LIMITE_ITENS_LOTE} itens grava numa transação; acima do limite a prévia é recusada`, async () => {
    const r = novoRecorte();
    const docs = await Promise.all(
      Array.from({ length: 50 }, () =>
        criarDocumento(r, { itens: Array.from({ length: 10 }, () => ({})) }),
      ),
    );
    const ids = docs.flatMap((d) => d.itens);
    const previa = await lote.criarPrevia({
      ...r,
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'FILTROS', filtros: {}, excluidos: [] },
    });
    expect(previa.totais).toMatchObject({ elegiveis: LIMITE_ITENS_LOTE });
    const inicio = Date.now();
    const resultado = await lote.aplicar({
      previaId: previa.id,
      chaveIdempotencia: chave(),
      actorUserId: ator,
    });
    const duracao = Date.now() - inicio;
    // Registro da medição que fundamenta o limite.
    console.info(
      `lote de ${LIMITE_ITENS_LOTE} itens em 50 notas: ${duracao} ms`,
    );
    expect(resultado.itens_alterados).toBe(LIMITE_ITENS_LOTE);
    expect(duracao).toBeLessThan(30_000);
    const pendentes = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.documentosFiscaisItens)
      .where(
        and(
          inArray(schema.documentosFiscaisItens.id, ids),
          eq(schema.documentosFiscaisItens.cfopRevisaoNecessaria, true),
        ),
      );
    expect(pendentes[0].n).toBe(0);

    await criarDocumento(r, { itens: Array.from({ length: 10 }, () => ({})) });
    await Promise.all(
      Array.from({ length: 50 }, () =>
        criarDocumento(r, { itens: Array.from({ length: 10 }, () => ({})) }),
      ),
    );
    await expect(
      lote.criarPrevia({
        ...r,
        actorUserId: ator,
        cfop: '1102',
        selecao: { tipo: 'FILTROS', filtros: {}, excluidos: [] },
      }),
    ).rejects.toMatchObject({ response: { code: 'REVISAO_CFOP_LOTE_GRANDE' } });
  }, 120_000);
});
