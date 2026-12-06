import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../database/schema';
import { aplicarDecisoesFuturasNoDocumento } from './aplicacao-decisao-cfop-futura';
import { CfopService } from './cfop.service';
import { FiscalClosingService } from './fiscal-closing.service';
import { FiscalPeriodSelectionService } from './fiscal-period-selection.service';
import { FiscalRuleEngineService } from './fiscal-rule-engine.service';
import { RegrasFiscaisService } from './regras-fiscais.service';
import { RevisaoCfopDecisoesService } from './revisao-cfop-decisoes.service';
import { RevisaoCfopLoteService } from './revisao-cfop-lote.service';
import { RevisaoCfopReaplicacaoService } from './revisao-cfop-reaplicacao.service';
import { RevisaoCfopService } from './revisao-cfop.service';

/**
 * Regras para notas futuras gravadas junto com a revisão (lote e item).
 * Habilite com ESCRITURACAO_TEST_URL (banco `kontabb_escrituracao_test`).
 */
const url = process.env.ESCRITURACAO_TEST_URL;
const suite = url ? describe : describe.skip;

suite(
  'reaplicação automática da revisão de CFOP com PostgreSQL isolado',
  () => {
    let client: ReturnType<typeof postgres>;
    let db: ReturnType<typeof drizzle<typeof schema>>;
    let decisoes: RevisaoCfopDecisoesService;
    let fila: RevisaoCfopService;
    let lote: RevisaoCfopLoteService;
    let reaplicacao: RevisaoCfopReaplicacaoService;
    let regras: RegrasFiscaisService;
    let cfopService: CfopService;
    let closing: FiscalClosingService;
    const clienteId = randomUUID();
    const ator = randomUUID();
    const FORNECEDOR = '12345678000195';
    let seq = 0;
    /** Produto próprio por teste: as decisões de um teste não alcançam outro. */
    const produto = () => `REAP-${++seq}-${randomUUID().slice(0, 6)}`;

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
        cnpj: String(Date.now() + 47)
          .padStart(14, '0')
          .slice(-14),
        razaoSocial: 'Empresa da reaplicação',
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
      reaplicacao = new RevisaoCfopReaplicacaoService(
        { db } as never,
        decisoes,
      );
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
        cfopOrigemResolucao: over.corrigido
          ? 'MANUAL'
          : 'PENDENTE_CLASSIFICACAO',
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

    const recorte = {
      clienteId,
      competencia: '2026-10',
      dataInicio: '2026-10-01',
      dataFim: '2026-10-31',
    };
    const ativas = (codigoProduto: string) =>
      db
        .select()
        .from(schema.fiscalDecisoesCfopFuturas)
        .where(
          and(
            eq(schema.fiscalDecisoesCfopFuturas.clienteId, clienteId),
            eq(schema.fiscalDecisoesCfopFuturas.codigoProduto, codigoProduto),
            eq(schema.fiscalDecisoesCfopFuturas.estado, 'ATIVA'),
          ),
        );
    it('a prévia lista as regras; o lote grava automáticas, substitui a diferente e não duplica na repetição', async () => {
      const [novo, existente, semNcm] = [produto(), produto(), produto()];
      // Regra antiga do mesmo produto, só como sugestão: não decidiu sozinha.
      const ref = await criarDocumento({ produto: existente, corrigido: true });
      const antiga = await ativar(ref.itemId, { modo: 'SUGERIR' });
      const a = await criarDocumento({ produto: novo });
      const b = await criarDocumento({ produto: novo });
      const c = await criarDocumento({ produto: existente });
      const d = await criarDocumento({ produto: semNcm, ncm: null });
      const previa = await lote.criarPrevia({
        ...recorte,
        actorUserId: ator,
        cfop: '1102',
        selecao: {
          tipo: 'IDS',
          itemIds: [a.itemId, b.itemId, c.itemId, d.itemId],
        },
      });
      const plano = await reaplicacao.planejarPrevia(previa.id);
      const porProduto = Object.fromEntries(
        plano.map((p) => [p.produto.codigo, p]),
      );
      expect(porProduto[novo]).toMatchObject({
        acao: 'CRIAR',
        modo: 'AUTOMATICO',
        itens: 2,
        cfop: '1102',
      });
      expect(porProduto[existente]).toMatchObject({
        acao: 'SUBSTITUIR',
        ativa: { id: antiga.id, cfop: '1102', modo: 'SUGERIR' },
      });
      expect(porProduto[semNcm]).toMatchObject({ acao: 'NAO_CRIAR' });
      expect(porProduto[semNcm].aviso).toContain('NCM');
      await lote.aplicar({
        previaId: previa.id,
        chaveIdempotencia: randomUUID(),
        actorUserId: ator,
      });
      const gravadas = await reaplicacao.reaplicarLote({
        loteId: previa.id,
        actorUserId: ator,
      });
      expect(gravadas).toMatchObject({
        criadas: 1,
        substituidas: 1,
        mantidas: 0,
        nao_criadas: 1,
      });
      const [regraNova] = await ativas(novo);
      expect(regraNova).toMatchObject({
        modo: 'AUTOMATICO',
        cfopDestino: '1102',
        dataInicio: '2026-10-01',
        origemLoteId: previa.id,
      });
      const [substituta] = await ativas(existente);
      expect(substituta).toMatchObject({
        versao: 2,
        grupoId: antiga.grupo_id,
        modo: 'AUTOMATICO',
      });
      // Repetir não grava de novo: devolve o desfecho guardado no lote.
      expect(
        await reaplicacao.reaplicarLote({
          loteId: previa.id,
          actorUserId: ator,
        }),
      ).toEqual(gravadas);
      expect(await ativas(novo)).toHaveLength(1);
      const [guardado] = await db
        .select({ resultado: schema.fiscalRevisaoCfopLotes.resultado })
        .from(schema.fiscalRevisaoCfopLotes)
        .where(eq(schema.fiscalRevisaoCfopLotes.id, previa.id));
      expect(guardado.resultado).toMatchObject({
        protocolo: previa.id,
        regras_futuras: { criadas: 1 },
      });
      // Nota nova do mesmo produto do mesmo fornecedor: decidida sozinha.
      const futura = await criarDocumento({
        produto: novo,
        emissao: '2026-10-20',
      });
      await aplicar(futura.id);
      expect(await item(futura.itemId)).toMatchObject({
        cfop: '1102',
        cfopOrigemResolucao: 'DECISAO_FUTURA',
        cfopDecisaoFuturaId: regraNova.id,
        cfopRevisaoNecessaria: false,
      });
      // Outro fornecedor com o mesmo código: fica na revisão.
      const outro = await criarDocumento({
        produto: novo,
        emitente: '11222333000181',
      });
      await aplicar(outro.id);
      expect(await item(outro.itemId)).toMatchObject({
        cfopRevisaoNecessaria: true,
      });
    });
    it('a correção unitária grava a regra do item; a repetição idêntica mantém a ativa', async () => {
      const p = produto();
      const pendente = await criarDocumento({ produto: p });
      const [linha] = (
        await fila.listar({
          ...recorte,
          filtros: { produto: p },
          pagination: { page: 1, pageSize: 10, offset: 0, limit: 10 },
        })
      ).data;
      await fila.corrigirItem({
        ...recorte,
        itemId: pendente.itemId,
        cfop: '1102',
        versao: linha.versao,
        actorUserId: ator,
      });
      const primeira = await reaplicacao.reaplicarItem({
        clienteId,
        itemId: pendente.itemId,
        cfop: '1102',
        dataInicio: recorte.dataInicio,
        actorUserId: ator,
      });
      expect(primeira).toMatchObject({ criadas: 1 });
      expect(primeira.regras[0]).toMatchObject({
        acao: 'CRIADA',
        modo: 'AUTOMATICO',
        versao: 1,
      });
      const segunda = await reaplicacao.reaplicarItem({
        clienteId,
        itemId: pendente.itemId,
        cfop: '1102',
        dataInicio: recorte.dataInicio,
        actorUserId: ator,
      });
      expect(segunda).toMatchObject({ criadas: 0, mantidas: 1 });
      expect(await ativas(p)).toHaveLength(1);
    });
  },
);
