import { eq } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service';
import { getBahiaDate } from '../../common/document-status';
import {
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
  loadDatabaseUrl,
  prepararTipos,
  testLogger,
} from './financeiro-test-db';

const url = loadDatabaseUrl();
const describeDb = url ? describe : describe.skip;

describeDb('FinanceiroFaturasService (banco)', () => {
  let database: DatabaseService;
  let faturas: FinanceiroFaturasService;
  let lancamentos: FinanceiroLancamentosService;
  const clienteIds: string[] = [];

  async function novoClienteComContrato(mes13o = 12, diaFechamento = 25) {
    const clienteId = await criarClienteTeste(database);
    clienteIds.push(clienteId);
    await database.db.insert(financeiroContratos).values({
      clienteId,
      valorMensalidade: '500.00',
      diaVencimento: 10,
      gera13o: true,
      mes13o,
      diaFechamento,
    });
    return clienteId;
  }

  async function tipoId(codigo: string) {
    const [tipo] = await database.db
      .select()
      .from(financeiroTiposLancamento)
      .where(eq(financeiroTiposLancamento.codigo, codigo));
    return tipo.id;
  }

  async function faturasDoCliente(clienteId: string) {
    return database.db
      .select()
      .from(financeiroFaturas)
      .where(eq(financeiroFaturas.clienteId, clienteId));
  }

  beforeAll(async () => {
    await prepararTipos(url as string);
    database = createTestDatabase(url as string);
    faturas = new FinanceiroFaturasService(database, testLogger as never);
    lancamentos = new FinanceiroLancamentosService(database);
  });

  afterAll(async () => {
    await limparClientes(database, clienteIds);
    await database.onModuleDestroy();
  });

  it('gera a fatura mensal com base no contrato do cliente', async () => {
    const clienteId = await novoClienteComContrato();

    const resumo = await faturas.gerarFaturasCompetencia({
      competencia: '03/2031',
      clienteIds: [clienteId],
    });

    expect(resumo).toMatchObject({
      totalProcessados: 1,
      totalGeradas: 1,
      totalPuladas: 0,
    });
    const [fatura] = await faturasDoCliente(clienteId);
    expect(fatura.valorLiquido).toBe('500.00');
    expect(fatura.status).toBe('PENDENTE');
    expect(fatura.dataVencimento).toBe('2031-04-10');
    expect(fatura.numero).toMatch(/^FAT-203103-\d{4}$/);
  });

  it('inclui lançamentos pendentes avulsos e os marca como FATURADO', async () => {
    const clienteId = await novoClienteComContrato();
    for (const [codigo, valor] of [
      ['EMISSAO_CERTIDOES', 80],
      ['ABERTURA_EMPRESAS', 300],
    ] as const) {
      await lancamentos.create(
        {
          clienteId,
          tipoLancamentoId: await tipoId(codigo),
          competencia: '03/2031',
          descricao: `Serviço ${codigo}`,
          valor,
        },
        null as never,
      );
    }

    await faturas.gerarFaturasCompetencia({
      competencia: '03/2031',
      clienteIds: [clienteId],
    });

    const [fatura] = await faturasDoCliente(clienteId);
    expect(fatura.valorBruto).toBe('880.00');
    expect(fatura.valorLiquido).toBe('880.00');
    const itens = await database.db
      .select()
      .from(financeiroLancamentos)
      .where(eq(financeiroLancamentos.faturaId, fatura.id));
    expect(itens).toHaveLength(3);
    expect(itens.every((item) => item.status === 'FATURADO')).toBe(true);
  });

  it('aplica créditos e descontos ao valor líquido', async () => {
    const clienteId = await novoClienteComContrato();
    await lancamentos.create(
      {
        clienteId,
        tipoLancamentoId: await tipoId('DESCONTO_ABATIMENTO'),
        competencia: '03/2031',
        descricao: 'Desconto comercial',
        valor: 100,
      },
      null as never,
    );

    await faturas.gerarFaturasCompetencia({
      competencia: '03/2031',
      clienteIds: [clienteId],
    });

    const [fatura] = await faturasDoCliente(clienteId);
    expect(fatura.valorBruto).toBe('500.00');
    expect(fatura.valorDescontos).toBe('100.00');
    expect(fatura.valorLiquido).toBe('400.00');
  });

  it('é idempotente: não duplica fatura para a mesma competência', async () => {
    const clienteId = await novoClienteComContrato();
    const dto = { competencia: '03/2031', clienteIds: [clienteId] };

    const primeira = await faturas.gerarFaturasCompetencia(dto);
    const segunda = await faturas.gerarFaturasCompetencia(dto);

    expect(primeira.totalGeradas).toBe(1);
    expect(segunda).toMatchObject({ totalGeradas: 0, totalPuladas: 1 });
    expect(await faturasDoCliente(clienteId)).toHaveLength(1);
    const lancs = await database.db
      .select()
      .from(financeiroLancamentos)
      .where(eq(financeiroLancamentos.clienteId, clienteId));
    expect(lancs).toHaveLength(1);
  });

  it('fatura o 13º separadamente no mês do contrato, mesmo com lotes concorrentes', async () => {
    const clienteId = await novoClienteComContrato(11);
    const dto = { competencia: '11/2031', clienteIds: [clienteId] };
    const [contrato] = await database.db
      .select()
      .from(financeiroContratos)
      .where(eq(financeiroContratos.clienteId, clienteId));
    const descontoId = await tipoId('DESCONTO_ABATIMENTO');
    await database.db.insert(financeiroContratosItens).values([
      {
        contratoId: contrato.id,
        tipoLancamentoId: descontoId,
        descricao: 'Desconto fixo',
        valor: '150.00',
        competenciaInicio: '11/2031',
      },
      {
        contratoId: contrato.id,
        tipoLancamentoId: await tipoId('EMISSAO_CERTIDOES'),
        descricao: 'Adicional fixo',
        valor: '40.00',
      },
      {
        contratoId: contrato.id,
        tipoLancamentoId: descontoId,
        descricao: 'Desconto encerrado',
        valor: '20.00',
        competenciaFim: '10/2031',
      },
    ]);
    await lancamentos.create(
      {
        clienteId,
        tipoLancamentoId: descontoId,
        competencia: dto.competencia,
        descricao: 'Desconto da mensalidade',
        valor: 100,
      },
      null as never,
    );

    const resumos = await Promise.all([
      faturas.gerarFaturasCompetencia(dto),
      faturas.gerarFaturasCompetencia(dto),
    ]);
    expect(resumos.map((r) => r.totalGeradas).sort()).toEqual([0, 2]);
    expect(resumos.every((r) => r.totalFalhas === 0)).toBe(true);

    const emitidas = await faturasDoCliente(clienteId);
    const regular = emitidas.find((f) => f.tipo === 'REGULAR')!;
    const extra = emitidas.find((f) => f.tipo === 'DECIMO_TERCEIRO')!;
    expect(regular.numero).not.toBe(extra.numero);
    expect(regular).toMatchObject({
      valorLiquido: '290.00',
      valorDescontos: '250.00',
    });
    expect(extra).toMatchObject({
      valorLiquido: '390.00',
      valorDescontos: '150.00',
      dataVencimento: '2031-12-10',
    });
    const detalhe = await faturas.getById(extra.id, clienteId);
    expect(detalhe.lancamentos.map((l) => l.descricao).sort()).toEqual([
      'Adicional fixo',
      'Desconto fixo',
      'Encerramento de exercício (13º) - 11/2031',
    ]);

    const baixas = new FinanceiroBaixasService(database, testLogger as never);
    await baixas.registrarBaixa(
      extra.id,
      {
        valorRecebido: 390,
        dataPagamento: getBahiaDate(),
        formaPagamento: 'PIX',
      },
      null as never,
    );
    expect(await faturas.getById(extra.id)).toMatchObject({
      status: 'PAGA',
      saldoAberto: '0.00',
    });
    expect(await faturas.getById(regular.id)).toMatchObject({
      status: 'PENDENTE',
      saldoAberto: '290.00',
    });
  });

  it('regera só a fatura cancelada e reaproveita a outra cobrança ativa', async () => {
    const clienteId = await novoClienteComContrato();
    const dto = { competencia: '12/2031', clienteIds: [clienteId] };
    await faturas.gerarFaturasCompetencia(dto);
    const originais = await faturasDoCliente(clienteId);
    const regular = originais.find((f) => f.tipo === 'REGULAR')!;
    const extra = originais.find((f) => f.tipo === 'DECIMO_TERCEIRO')!;

    for (const [cancelada, preservada] of [
      [extra, regular],
      [regular, extra],
    ]) {
      const ativa = (await faturasDoCliente(clienteId)).find(
        (f) => f.tipo === preservada.tipo && f.status !== 'CANCELADA',
      );
      const antes = await faturas.contarClientesSemFatura(dto.competencia);
      await faturas.cancelar(
        cancelada.id,
        { motivo: 'Teste de cancelamento' },
        null as never,
      );
      expect(await faturas.contarClientesSemFatura(dto.competencia)).toBe(
        antes + 1,
      );
      const refeita = await faturas.gerarFaturasCompetencia(dto);
      expect(refeita.totalGeradas).toBe(1);
      const ativas = (await faturasDoCliente(clienteId)).filter(
        (f) => f.status !== 'CANCELADA',
      );
      expect(ativas.map((f) => f.id)).toContain(ativa?.id);
      expect(ativas.find((f) => f.id === refeita.faturasIds[0])?.tipo).toBe(
        cancelada.tipo,
      );
    }
  });

  it('reconhece o 13º das faturas consolidadas emitidas anteriormente', async () => {
    const clienteId = await novoClienteComContrato();
    const dto = { competencia: '12/2032', clienteIds: [clienteId] };
    const [legada] = await database.db
      .insert(financeiroFaturas)
      .values({
        clienteId,
        competencia: dto.competencia,
        numero: 'FAT-203212-0001',
        dataEmissao: '2032-12-25',
        dataVencimento: '2033-01-10',
        valorBruto: '1000.00',
        valorLiquido: '1000.00',
      })
      .returning();
    for (const [codigo, descricao] of [
      ['MENSALIDADE', 'Honorários mensais'],
      ['ENCERRAMENTO_EXERCICIO', 'Encerramento de exercício (13º)'],
    ]) {
      await database.db.insert(financeiroLancamentos).values({
        clienteId,
        competencia: dto.competencia,
        faturaId: legada.id,
        tipoLancamentoId: await tipoId(codigo),
        descricao,
        valor: '500.00',
        dataLancamento: legada.dataEmissao,
        status: 'FATURADO',
      });
    }

    const resumo = await faturas.gerarFaturasCompetencia(dto);
    expect(resumo).toMatchObject({
      totalGeradas: 0,
      totalPuladas: 1,
      totalFalhas: 0,
    });
    expect(await faturasDoCliente(clienteId)).toEqual([legada]);
  });

  it('emite as duas faturas pelo fechamento automático do contrato', async () => {
    const clienteId = await novoClienteComContrato(12, 29);
    const resumo = await faturas.gerarFaturasFechamentoDoDia('2031-12-29');
    const emitidas = await faturasDoCliente(clienteId);
    expect(emitidas).toHaveLength(2);
    expect(emitidas.map((f) => f.tipo).sort()).toEqual([
      'DECIMO_TERCEIRO',
      'REGULAR',
    ]);
    for (const fatura of emitidas) {
      expect(resumo.faturasIds).toContain(fatura.id);
      expect(fatura.dataVencimento).toBe('2032-01-10');
    }
  });

  it('emite apenas a fatura regular se o contrato desabilitar o 13º', async () => {
    const clienteId = await novoClienteComContrato();
    await database.db
      .update(financeiroContratos)
      .set({ gera13o: false })
      .where(eq(financeiroContratos.clienteId, clienteId));

    const resumo = await faturas.gerarFaturasCompetencia({
      competencia: '12/2031',
      clienteIds: [clienteId],
    });
    expect(resumo.totalGeradas).toBe(1);
    expect(await faturasDoCliente(clienteId)).toEqual([
      expect.objectContaining({ tipo: 'REGULAR', valorLiquido: '500.00' }),
    ]);
  });

  it('cancelar libera os lançamentos e permite refaturar sem duplicar a mensalidade', async () => {
    const clienteId = await novoClienteComContrato();
    const dto = { competencia: '03/2031', clienteIds: [clienteId] };
    await faturas.gerarFaturasCompetencia(dto);
    const [original] = await faturasDoCliente(clienteId);

    await faturas.cancelar(
      original.id,
      { motivo: 'Teste de cancelamento' },
      null as never,
    );
    const refeita = await faturas.gerarFaturasCompetencia(dto);

    expect(refeita.totalGeradas).toBe(1);
    const todas = await faturasDoCliente(clienteId);
    expect(todas.filter((f) => f.status !== 'CANCELADA')).toHaveLength(1);
    expect(todas.find((f) => f.status !== 'CANCELADA')?.valorLiquido).toBe(
      '500.00',
    );
  });
});
