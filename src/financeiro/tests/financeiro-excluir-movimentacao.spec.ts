import { and, eq } from 'drizzle-orm';
import { getBahiaDate } from '../../common/document-status';
import { DatabaseService } from '../../database/database.service';
import {
  eventosAuditoria,
  financeiroBaixas,
  financeiroContratos,
  financeiroContratosItens,
  financeiroFaturas,
  financeiroLancamentos,
  financeiroTiposLancamento,
} from '../../database/schema';
import { FinanceiroBaixasService } from '../services/financeiro-baixas.service';
import { FinanceiroFaturasService } from '../services/financeiro-faturas.service';
import { FinanceiroLancamentosService } from '../services/financeiro-lancamentos.service';
import {
  criarClienteTeste,
  createTestDatabase,
  limparClientes,
  prepararTipos,
  testLogger,
} from './financeiro-test-db';

const url = process.env.TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;
const motivo = 'Refaturar após correção dos valores';
const ator = null as never;

describeDb('Exclusão de movimentação financeira (banco isolado)', () => {
  let database: DatabaseService;
  let faturas: FinanceiroFaturasService;
  let baixas: FinanceiroBaixasService;
  const clienteIds: string[] = [];
  const competencias = ['12/9876', '11/9876'];

  beforeAll(async () => {
    await prepararTipos(url!);
    database = createTestDatabase(url!);
    faturas = new FinanceiroFaturasService(database, testLogger as never);
    baixas = new FinanceiroBaixasService(database, testLogger as never);
  });

  afterAll(async () => {
    await limparClientes(database, clienteIds);
    for (const competencia of competencias) {
      await database.db
        .delete(eventosAuditoria)
        .where(
          and(
            eq(eventosAuditoria.entidadeTipo, 'FINANCEIRO_COMPETENCIA'),
            eq(eventosAuditoria.entidadeId, competencia),
          ),
        );
    }
    await database.onModuleDestroy();
  });

  async function cliente() {
    const id = await criarClienteTeste(database);
    clienteIds.push(id);
    return id;
  }

  async function contrato(clienteId: string, gera13o = false) {
    const [criado] = await database.db
      .insert(financeiroContratos)
      .values({
        clienteId,
        gera13o,
        mes13o: 12,
        valorMensalidade: '500.00',
      })
      .returning();
    return criado;
  }

  async function tipoId(codigo: string) {
    const [tipo] = await database.db
      .select()
      .from(financeiroTiposLancamento)
      .where(eq(financeiroTiposLancamento.codigo, codigo));
    return tipo.id;
  }

  function pagar(id: string, valorRecebido: number) {
    return baixas.registrarBaixa(
      id,
      {
        valorRecebido,
        dataPagamento: getBahiaDate(),
        formaPagamento: 'PIX',
      },
      ator,
    );
  }

  it('exclui cobranças sem baixa, preserva recebimentos e permite refaturar com nova numeração', async () => {
    const competencia = competencias[0];
    const clienteId = await cliente();
    const principal = await contrato(clienteId, true);
    await database.db.insert(financeiroContratosItens).values({
      contratoId: principal.id,
      tipoLancamentoId: await tipoId('DESCONTO_ABATIMENTO'),
      descricao: 'Desconto fixo',
      valor: '80.00',
    });
    const lancamentos = new FinanceiroLancamentosService(database);
    const pendente = await lancamentos.create(
      {
        clienteId,
        competencia,
        tipoLancamentoId: await tipoId('EMISSAO_CERTIDOES'),
        descricao: 'Certidão avulsa',
        valor: 25,
      },
      ator,
    );
    const { faturasIds: abertas } = await faturas.gerarFaturasCompetencia({
      competencia,
      clienteIds: [clienteId],
    });
    expect(abertas).toHaveLength(2);
    await database.db
      .update(financeiroFaturas)
      .set({ status: 'VENCIDA' })
      .where(eq(financeiroFaturas.id, abertas[0]));
    const { faturasIds: outroMes } = await faturas.gerarFaturasCompetencia({
      competencia: '10/9876',
      clienteIds: [clienteId],
    });

    const protegidas: string[] = [];
    for (const [valor, estornar] of [
      [500, false],
      [100, false],
      [500, true],
    ] as const) {
      const idProtegido = await cliente();
      await contrato(idProtegido);
      const {
        faturasIds: [id],
      } = await faturas.gerarFaturasCompetencia({
        competencia,
        clienteIds: [idProtegido],
      });
      await pagar(id, valor);
      if (estornar) {
        const [baixa] = await database.db
          .select()
          .from(financeiroBaixas)
          .where(eq(financeiroBaixas.faturaId, id));
        await baixas.estornarBaixa(
          baixa.id,
          { motivo: 'Estorno de teste' },
          ator,
        );
      }
      protegidas.push(id);
    }
    const clienteAvulsa = await cliente();
    const avulsa = await faturas.gerarFaturaAvulsa(
      {
        clienteId: clienteAvulsa,
        competencia,
        dataVencimento: '9877-01-10',
        itens: [
          {
            tipoLancamentoId: await tipoId('ABERTURA_EMPRESAS'),
            descricao: 'Serviço avulso',
            natureza: 'DEBITO',
            valor: 120,
          },
        ],
      },
      ator,
    );

    const dto = { competencia, motivo };
    await expect(
      faturas.excluirMovimentacao(dto, 'ator-inexistente'),
    ).rejects.toThrow();
    expect(await faturas.getById(abertas[0])).toBeDefined();
    const [aindaFaturado] = await database.db
      .select()
      .from(financeiroLancamentos)
      .where(eq(financeiroLancamentos.id, pendente.id));
    expect(aindaFaturado.status).toBe('FATURADO');

    const resultados = await Promise.all([
      faturas.excluirMovimentacao(dto, ator),
      faturas.excluirMovimentacao(dto, ator),
    ]);
    expect(resultados.map((r) => r.totalExcluidas).sort()).toEqual([0, 3]);
    expect(resultados.every((r) => r.totalPreservadas === 3)).toBe(true);
    for (const id of [...abertas, avulsa.id]) {
      await expect(faturas.getById(id)).rejects.toThrow(
        'Fatura não encontrada',
      );
    }
    for (const id of protegidas) {
      expect((await faturas.getById(id)).baixas).toHaveLength(1);
    }
    expect(await faturas.getById(outroMes[0])).toBeDefined();
    const [liberado] = await database.db
      .select()
      .from(financeiroLancamentos)
      .where(eq(financeiroLancamentos.id, pendente.id));
    expect(liberado).toMatchObject({ status: 'PENDENTE', faturaId: null });

    const refeitas = await faturas.gerarFaturasCompetencia({
      competencia,
      clienteIds: [clienteId, clienteAvulsa],
    });
    expect(refeitas.totalGeradas).toBe(3);
    const detalhes = await Promise.all(
      refeitas.faturasIds.map((id) => faturas.getById(id)),
    );
    expect(detalhes.map((f) => f.valorLiquido).sort()).toEqual([
      '120.00',
      '420.00',
      '445.00',
    ]);
    expect(
      detalhes.every(
        (f) =>
          Number(f.numero.split('-').at(-1)) >
          Number(avulsa.numero.split('-').at(-1)),
      ),
    ).toBe(true);
    const [evento] = await database.db
      .select()
      .from(eventosAuditoria)
      .where(
        and(
          eq(eventosAuditoria.acao, 'FINANCEIRO_MOVIMENTACAO_EXCLUIDA'),
          eq(eventosAuditoria.entidadeId, competencia),
        ),
      );
    expect(evento.dados).toMatchObject({
      motivo,
      totalExcluidas: 3,
      totalPreservadas: 3,
    });
  });

  it('serializa a exclusão com o registro de baixa da mesma fatura', async () => {
    const clienteId = await cliente();
    await contrato(clienteId);
    const competencia = competencias[1];
    const {
      faturasIds: [id],
    } = await faturas.gerarFaturasCompetencia({
      competencia,
      clienteIds: [clienteId],
    });
    const [pagamento, exclusao] = await Promise.allSettled([
      pagar(id, 100),
      faturas.excluirMovimentacao({ competencia, motivo }, ator),
    ]);
    expect(exclusao.status).toBe('fulfilled');
    if (pagamento.status === 'fulfilled') {
      expect(exclusao).toMatchObject({
        value: { totalExcluidas: 0, totalPreservadas: 1 },
      });
      expect((await faturas.getById(id)).baixas).toHaveLength(1);
    } else {
      expect(pagamento.reason).toMatchObject({
        message: 'Fatura não encontrada.',
      });
      expect(exclusao).toMatchObject({
        value: { totalExcluidas: 1, totalPreservadas: 0 },
      });
    }
  });
});
