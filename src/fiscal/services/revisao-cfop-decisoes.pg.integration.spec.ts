import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { aplicarDecisoesFuturasNoDocumento } from './aplicacao-decisao-cfop-futura';
import { CfopService } from './cfop.service';
import { EscrituracaoFiscalService } from './escrituracao-fiscal.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';
import { FiscalRuleEngineService } from './fiscal-rule-engine.service';
import { RegrasFiscaisService } from './regras-fiscais.service';
import { RevisaoCfopDecisoesService } from './revisao-cfop-decisoes.service';
import { RevisaoCfopLoteService } from './revisao-cfop-lote.service';
import { RevisaoCfopService } from './revisao-cfop.service';

/**
 * Decisões de CFOP reaplicadas a itens futuros contra PostgreSQL isolado.
 * Habilite com ESCRITURACAO_TEST_URL (banco `kontabb_escrituracao_test`).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite('decisões de CFOP futuras com PostgreSQL isolado', () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let decisoes: RevisaoCfopDecisoesService;
  let fila: RevisaoCfopService;
  let lote: RevisaoCfopLoteService;
  let regras: RegrasFiscaisService;
  let cfopService: CfopService;
  let closing: FiscalClosingService;
  const clienteId = randomUUID();
  const ator = randomUUID();
  const FORNECEDOR = '12345678000195';
  let seq = 0;
  /** Produto próprio por teste: as decisões de um teste não alcançam outro. */
  const produto = () => `PROD-${++seq}-${randomUUID().slice(0, 6)}`;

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
      cnpj: String(Date.now() + 31)
        .padStart(14, '0')
        .slice(-14),
      razaoSocial: 'Empresa das decisões',
    } as never);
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
        cfop('5102', 'SAIDA', 'ESTADUAL'),
      ] as never)
      .onConflictDoNothing();
    const engine = new FiscalRuleEngineService({ db } as never);
    cfopService = new CfopService({ db } as never, engine);
    closing = new FiscalClosingService(
      { db } as never,
      new FiscalPeriodSelectionService(),
    );
    regras = new RegrasFiscaisService(
      { db } as never,
      engine,
      cfopService,
      closing,
    );
    decisoes = new RevisaoCfopDecisoesService({ db } as never, cfopService);
    fila = new RevisaoCfopService({ db } as never, regras);
    lote = new RevisaoCfopLoteService({ db } as never, cfopService, closing);
  });

  afterAll(async () => {
    await db
      .delete(schema.eventosAuditoria)
      .where(eq(schema.eventosAuditoria.atorUserId, ator));
    await db
      .delete(schema.eventosAuditoria)
      .where(
        sql`${schema.eventosAuditoria.dados}->>'clienteId' = ${clienteId}`,
      );
    await db
      .delete(schema.fiscalRevisaoCfopLotes)
      .where(eq(schema.fiscalRevisaoCfopLotes.clienteId, clienteId));
    await db.delete(schema.clientes).where(eq(schema.clientes.id, clienteId));
    await db.delete(schema.user).where(eq(schema.user.id, ator));
    await client.end();
  });

  async function criarDocumento(over: {
    produto: string;
    emitente?: string;
    ncm?: string | null;
    emissao?: string;
    criadoEm?: Date;
    corrigido?: boolean;
  }) {
    const id = randomUUID();
    const emissao = over.emissao ?? '2026-10-15';
    await db.insert(schema.documentosFiscais).values({
      id,
      clienteId,
      chaveAcesso: randomUUID().replace(/-/g, '').padEnd(44, '0'),
      nsu: 1,
      tipoDocumento: 'NFE',
      modelo: '55',
      serie: '1',
      numeroDocumento: String(Math.floor(Math.random() * 1e6)),
      emitenteCnpjCpf: over.emitente ?? FORNECEDOR,
      emitenteRazaoSocial: 'Fornecedor',
      destinatarioCnpjCpf: '98765432000110',
      dataEmissao: new Date(`${emissao}T12:00:00Z`),
      dataEmissaoFiscal: emissao,
      valorTotal: '10',
      xmlKey: `fiscal/teste/${id}.xml`,
      situacao: 'AUTORIZADA',
      tipoOperacaoEscriturada: 'ENTRADA',
      escriturado: true,
      escrituracaoStatus: 'PENDENTE_REVISAO',
      integridadeConferida: true,
      integridadeStatus: 'OK',
      quantidadeItensDeclaradaXml: 1,
      ...(over.criadoEm ? { criadoEm: over.criadoEm } : {}),
    } as never);
    const itemId = randomUUID();
    await db.insert(schema.documentosFiscaisItens).values({
      id: itemId,
      documentoFiscalId: id,
      clienteId,
      numeroItem: 1,
      codigoProduto: over.produto,
      descricao: `Produto ${over.produto}`,
      ncm: over.ncm === undefined ? '85044010' : over.ncm,
      cstIcms: '00',
      cfopXml: '5102',
      cfop: over.corrigido ? '1102' : '1949',
      cfopManual: Boolean(over.corrigido),
      cfopRevisaoNecessaria: !over.corrigido,
      cfopMotivosRevisao: over.corrigido ? [] : ['DESTINACAO_AMBIGUA'],
      cfopOrigemResolucao: over.corrigido ? 'MANUAL' : 'PENDENTE_CLASSIFICACAO',
      tipoOperacaoEscriturada: 'ENTRADA',
      unidadeComercial: 'UN',
      quantidadeComercial: '1',
      valorUnitarioComercial: '10',
      valorBrutoProduto: '10',
      indTotal: '1',
    } as never);
    return { id, itemId };
  }
  const item = async (id: string) =>
    (
      await db
        .select()
        .from(schema.documentosFiscaisItens)
        .where(eq(schema.documentosFiscaisItens.id, id))
    )[0];
  const aplicar = (docId: string) =>
    db.transaction((tx) => aplicarDecisoesFuturasNoDocumento(tx, docId));
  const ativar = (itemId: string, over: Record<string, unknown> = {}) =>
    decisoes.criar({
      clienteId,
      itemId,
      modo: 'AUTOMATICO',
      dataInicio: '2026-10-01',
      justificativa: 'Revenda confirmada pelo contador',
      actorUserId: ator,
      ...over,
    });

  it('parte só de item corrigido, dispensa justificativa e não duplica a decisão ativa', async () => {
    const p = produto();
    const pendente = await criarDocumento({ produto: p });
    await expect(ativar(pendente.itemId)).rejects.toThrow(
      UnprocessableEntityException,
    );
    const ref = await criarDocumento({ produto: p, corrigido: true });
    // Sem justificativa: autoria e data ficam na trilha de auditoria.
    const v1 = await ativar(ref.itemId, { justificativa: undefined });
    expect(v1).toMatchObject({
      versao: 1,
      estado: 'ATIVA',
      cfop: '1102',
      justificativa: null,
    });
    await expect(ativar(ref.itemId)).rejects.toThrow(ConflictException);
    const v2 = await ativar(ref.itemId, {
      substituirAtiva: true,
      modo: 'SUGERIR',
    });
    expect(v2).toMatchObject({
      versao: 2,
      grupo_id: v1.grupo_id,
      modo: 'SUGERIR',
    });
    const [antiga] = await db
      .select()
      .from(schema.fiscalDecisoesCfopFuturas)
      .where(eq(schema.fiscalDecisoesCfopFuturas.id, v1.id));
    expect(antiga.estado).toBe('SUBSTITUIDA');
  });

  it('automático decide o item novo equivalente, rastreável e sem marcar como manual; reaplicar não duplica a trilha', async () => {
    const p = produto();
    const ref = await criarDocumento({ produto: p, corrigido: true });
    const v = await ativar(ref.itemId);
    const novo = await criarDocumento({ produto: p });
    expect(await aplicar(novo.id)).toEqual({
      automaticos: 1,
      sugeridos: 0,
      conflitos: 0,
    });
    expect(await item(novo.itemId)).toMatchObject({
      cfop: '1102',
      cfopXml: '5102',
      cfopManual: false,
      cfopRevisaoNecessaria: false,
      cfopOrigemResolucao: 'DECISAO_FUTURA',
      cfopDecisaoFuturaId: v.id,
    });
    // Reimportação: a reconciliação devolve o item a pendente; a decisão volta.
    await db
      .update(schema.documentosFiscaisItens)
      .set({
        cfop: '1949',
        cfopRevisaoNecessaria: true,
        cfopOrigemResolucao: 'PENDENTE_CLASSIFICACAO',
        cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
      })
      .where(eq(schema.documentosFiscaisItens.id, novo.itemId));
    await aplicar(novo.id);
    expect((await item(novo.itemId)).cfop).toBe('1102');
    const eventos = await db
      .select()
      .from(schema.eventosAuditoria)
      .where(
        and(
          eq(schema.eventosAuditoria.entidadeId, novo.itemId),
          eq(
            schema.eventosAuditoria.acao,
            'DOCUMENTO_FISCAL_ITEM_CFOP_DECISAO_FUTURA',
          ),
        ),
      );
    expect(eventos).toHaveLength(1);
    expect(eventos[0].dados).toMatchObject({
      decisaoFuturaId: v.id,
      versao: 1,
    });
  });

  it('modo sugestão: o item novo aparece na fila com o candidato e continua pendente', async () => {
    const p = produto();
    const ref = await criarDocumento({ produto: p, corrigido: true });
    const v = await ativar(ref.itemId, { modo: 'SUGERIR' });
    const novo = await criarDocumento({ produto: p });
    expect(await aplicar(novo.id)).toMatchObject({ sugeridos: 1 });
    const [linha] = (
      await fila.listar({
        clienteId,
        competencia: '2026-10',
        dataInicio: '2026-10-01',
        dataFim: '2026-10-31',
        filtros: { produto: p },
        pagination: { page: 1, pageSize: 10, offset: 0, limit: 10 },
      })
    ).data;
    expect(linha).toMatchObject({
      cfop_sugerido: '1102',
      cfop_sugerido_origem: 'DECISAO_FUTURA',
      decisao_futura_id: v.id,
      cfop_provisorio: true,
    });
  });

  it('não alcança outro produto, outra contraparte, nota antiga, nota já conhecida nem decisão pausada', async () => {
    const p = produto();
    const ref = await criarDocumento({ produto: p, corrigido: true });
    const v = await ativar(ref.itemId);
    const outroProduto = await criarDocumento({ produto: produto() });
    const outraContraparte = await criarDocumento({
      produto: p,
      emitente: '11222333000181',
    });
    const antiga = await criarDocumento({ produto: p, emissao: '2026-09-20' });
    const conhecida = await criarDocumento({
      produto: p,
      criadoEm: new Date(Date.now() - 86_400_000),
    });
    for (const d of [outroProduto, outraContraparte, antiga, conhecida]) {
      await aplicar(d.id);
      expect((await item(d.itemId)).cfopRevisaoNecessaria).toBe(true);
    }
    // Aplicada durante a vigência, a decisão se mantém depois da pausa.
    const durante = await criarDocumento({ produto: p });
    await aplicar(durante.id);
    await decisoes.pausar({
      id: v.id,
      clienteId,
      motivo: 'Fornecedor mudou a operação',
      actorUserId: ator,
    });
    await db
      .update(schema.documentosFiscaisItens)
      .set({
        cfopRevisaoNecessaria: true,
        cfop: '1949',
        cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
      })
      .where(eq(schema.documentosFiscaisItens.id, durante.itemId));
    await aplicar(durante.id);
    expect((await item(durante.itemId)).cfopOrigemResolucao).toBe(
      'DECISAO_FUTURA',
    );
    const depois = await criarDocumento({ produto: p });
    await aplicar(depois.id);
    expect((await item(depois.itemId)).cfopRevisaoNecessaria).toBe(true);
    // Reativar é nova versão, com nova janela.
    const v2 = await decisoes.novaVersao({
      id: v.id,
      clienteId,
      modo: 'AUTOMATICO',
      dataInicio: '2026-10-01',
      justificativa: 'Operação confirmada de novo',
      actorUserId: ator,
    });
    expect(v2).toMatchObject({ versao: 2, estado: 'ATIVA' });
    const lista = await decisoes.listar(clienteId);
    expect(
      lista.filter((d) => d.grupo_id === v.grupo_id).map((d) => d.estado),
    ).toEqual(['ATIVA', 'PAUSADA']);
  });

  it('simulação mostra critérios, vigência e exemplos históricos; identidade incompleta não ativa', async () => {
    const p = produto();
    const ref = await criarDocumento({ produto: p, corrigido: true });
    await criarDocumento({ produto: p });
    const sim = await decisoes.simular({
      clienteId,
      itemId: ref.itemId,
      modo: 'AUTOMATICO',
      dataInicio: '2026-11-01',
    });
    expect(sim).toMatchObject({
      completo: true,
      pode_automatico: true,
      criterios: {
        codigo_produto: p,
        ncm: '85044010',
        cfop_xml: '5102',
        tipo_operacao: 'ENTRADA',
        contraparte: { cnpj_cpf: FORNECEDOR },
      },
      cfop: { codigo: '1102' },
      exemplos_historicos: { total: 2 },
      versao_ativa: null,
    });
    expect(sim.vigencia).toContain('01/11/2026');
    const semNcm = await criarDocumento({
      produto: produto(),
      ncm: null,
      corrigido: true,
    });
    expect(
      await decisoes.simular({
        clienteId,
        itemId: semNcm.itemId,
        modo: 'SUGERIR',
        dataInicio: '2026-11-01',
      }),
    ).toMatchObject({ completo: false, faltam: ['NCM'] });
    await expect(ativar(semNcm.itemId)).rejects.toThrow(
      UnprocessableEntityException,
    );
  });

  it('um lote com contextos diferentes devolve um grupo por contexto', async () => {
    const [p1, p2] = [produto(), produto()];
    const a = await criarDocumento({ produto: p1 });
    const b = await criarDocumento({ produto: p1 });
    const c = await criarDocumento({ produto: p2 });
    const previa = await lote.criarPrevia({
      clienteId,
      competencia: '2026-10',
      dataInicio: '2026-10-01',
      dataFim: '2026-10-31',
      actorUserId: ator,
      cfop: '1102',
      selecao: { tipo: 'IDS', itemIds: [a.itemId, b.itemId, c.itemId] },
    });
    await lote.aplicar({
      previaId: previa.id,
      chaveIdempotencia: randomUUID(),
      actorUserId: ator,
    });
    const contextos = await decisoes.contextosDoLote({
      loteId: previa.id,
      actorUserId: ator,
    });
    expect(
      contextos.grupos
        .map((g) => [g.criterios?.codigoProduto, g.quantidade])
        .sort(),
    ).toEqual(
      [
        [p1, 2],
        [p2, 1],
      ].sort(),
    );
  });

  it('o reprocessamento aplica a decisão na prévia e na gravação, igual à importação', async () => {
    const p = produto();
    const ref = await criarDocumento({ produto: p, corrigido: true });
    const v = await ativar(ref.itemId);
    const novo = await criarDocumento({ produto: p, emissao: '2026-10-20' });
    const reprocessador = new EscrituracaoFiscalService(
      { db } as never,
      { download: () => Promise.reject(new Error('indisponível')) } as never,
      {
        analisarSentidoOperacao: () => ({
          tipo: 'ENTRADA',
          indeterminado: false,
        }),
        resolverCfopEquivalenteDetalhado: () =>
          Promise.resolve({
            cfop: '1949',
            revisaoNecessaria: true,
            origemResolucao: 'PENDENTE_CLASSIFICACAO',
            motivosRevisao: ['DESTINACAO_AMBIGUA'],
          }),
        carregarCompraReferenciada: () => Promise.resolve(null),
      } as never,
      {} as never,
      closing,
    );
    const filtro = { clienteId, documentoId: novo.id };
    const previa = await reprocessador.previa(filtro);
    const linha = (
      previa.documentos.itens as Array<{
        itens: Array<Record<string, unknown>>;
      }>
    )[0];
    expect(linha.itens[0]).toMatchObject({
      cfop_depois: '1102',
      origem_depois: 'DECISAO_FUTURA',
      revisao_depois: false,
    });
    await reprocessador.reprocessar({ ...filtro, versaoPrevia: previa.versao });
    expect(await item(novo.itemId)).toMatchObject({
      cfop: '1102',
      cfopOrigemResolucao: 'DECISAO_FUTURA',
      cfopDecisaoFuturaId: v.id,
      cfopManual: false,
    });
    // A decisão manual posterior desfaz o vínculo com a decisão futura.
    const [atual] = (
      await fila.listar({
        clienteId,
        competencia: '2026-10',
        dataInicio: '2026-10-01',
        dataFim: '2026-10-31',
        filtros: { produto: p },
        pagination: { page: 1, pageSize: 10, offset: 0, limit: 10 },
      })
    ).data;
    expect(atual).toBeUndefined();
    await regras.editarCfopItem({
      itemId: novo.itemId,
      cfop: '1556',
      actorUserId: ator,
    });
    expect(await item(novo.itemId)).toMatchObject({
      cfopManual: true,
      cfopDecisaoFuturaId: null,
    });
    const restantes = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.documentosFiscaisItens)
      .where(
        inArray(schema.documentosFiscaisItens.cfopDecisaoFuturaId, [v.id]),
      );
    expect(restantes[0].n).toBe(0);
  });
});
