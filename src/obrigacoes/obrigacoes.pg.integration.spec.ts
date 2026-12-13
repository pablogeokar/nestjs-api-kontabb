import { ConfigService } from '@nestjs/config';
import { inArray } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import * as clock from '../common/document-status';
import { DatabaseService } from '../database/database.service';
import {
  clientes,
  folhasPagamento,
  funcionariosRh,
  guias,
  rescisoes,
} from '../database/schema';
import { ObrigacoesService } from './obrigacoes.service';

const testUrl = process.env.OBRIGACOES_TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !url.pathname.endsWith('_test')
  ) {
    throw new Error('Use um PostgreSQL local descartável com sufixo _test.');
  }
}

(testUrl ? describe : describe.skip)('mapa de obrigações em PostgreSQL', () => {
  let database: DatabaseService;
  let service: ObrigacoesService;
  let ids: Record<string, string> = {};
  const competencia = '2026-11';
  const periodo = '11/2026';
  const documentos: (typeof guias.$inferInsert)[] = [];

  function guia(
    clienteId: string,
    tipo: string,
    periodo: string,
    numeroParcelamento?: string,
  ) {
    documentos.push({
      clienteId,
      tipo,
      periodo,
      numeroParcelamento,
      arquivoNome: `${tipo}.pdf`,
      arquivoKey: 'dados-internos/guia',
      vencimento: '2026-12-10',
      valor: '103.52',
    });
  }

  function folha(clienteId: string, tipo: string, competencia: string) {
    return {
      clienteId,
      tipo,
      competencia,
      arquivoNome: `${tipo}.pdf`,
      arquivoKey: 'dados-internos/folha',
      periodoInicio: '2026-10-01',
      periodoFim: '2026-11-30',
      totalBruto: '10',
      totalDescontos: '0',
      totalLiquido: '10',
      totalFuncionarios: 1,
    };
  }

  beforeAll(async () => {
    database = new DatabaseService(
      new ConfigService({ DATABASE_URL: testUrl }),
    );
    service = new ObrigacoesService(database);
    await migrate(database.db, { migrationsFolder: './drizzle' });
    const hoje = new Date('2026-01-01T12:00:00Z');
    const rows = await database.db
      .insert(clientes)
      .values([
        {
          razaoSocial: 'Mapa Alfa',
          cnpj: '00111222000191',
          regimeTributario: 'SIMPLES_NACIONAL',
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Beta',
          cnpj: '00111222000291',
          regimeTributario: 'SIMPLES_NACIONAL',
          apuraIcms: true,
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Presumido',
          cnpj: '00111222000391',
          regimeTributario: 'LUCRO_PRESUMIDO',
          apuraIcms: true,
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Real',
          cnpj: '00111222000491',
          regimeTributario: 'LUCRO_REAL',
          apuraIcms: true,
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa PF',
          cnpj: '00111222009',
          cpf: '00111222009',
          tipoPessoa: 'PF',
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Sem DP',
          cnpj: '00111222000591',
          modulosHabilitados: [],
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Folhas Recentes',
          cnpj: '00111222000691',
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Recente',
          cnpj: '00111222000791',
          regimeTributario: 'SIMPLES_NACIONAL',
          criadoEm: new Date('2026-12-02T12:00:00Z'),
        },
        {
          razaoSocial: 'Mapa Suspenso',
          cnpj: '00111222000891',
          suspenso: true,
          suspensoEm: hoje,
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Historico',
          nomeFantasia: 'Arquivo Ano',
          cnpj: '00111222000991',
          modulosHabilitados: [],
          criadoEm: hoje,
        },
        {
          razaoSocial: 'Mapa Completo',
          cnpj: '00111222001091',
          regimeTributario: 'SIMPLES_NACIONAL',
          criadoEm: hoje,
        },
      ])
      .returning({ nome: clientes.razaoSocial, id: clientes.id });
    ids = Object.fromEntries(
      rows.map(({ nome, id }) => [nome.replace('Mapa ', ''), id]),
    );

    await database.db.insert(funcionariosRh).values(
      ['Beta', 'Sem DP'].map((nome) => ({
        clienteId: ids[nome],
        codigoFuncionario: '001',
        nomeCompleto: 'Funcionário de teste',
      })),
    );

    guia(ids.Alfa, 'FGTS', periodo);
    guia(ids.Alfa, 'FGTS', '10/2026');
    guia(ids.Alfa, 'FGTS', '09/2026');
    guia(ids.Alfa, 'ISS', '10/2026');
    guia(ids.Alfa, 'ISS', '06/2026');
    guia(ids.Alfa, 'DAS-COMPL', periodo);
    guia(ids.Alfa, 'DAS-COMPL', '10/2026');
    guia(ids.Alfa, 'DAS-COMPL', '09/2026');
    guia(ids.Beta, 'INSS', '10/2026');
    guia(ids.Beta, 'DARF', periodo);
    guia(ids.Beta, 'FOLHA-PAGAMENTO', periodo);
    guia(ids['Sem DP'], 'FOLHA-PAGAMENTO', periodo);
    guia(ids['Folhas Recentes'], 'DAS-PARCSN', '10/2026', '123');
    guia(ids['Folhas Recentes'], 'PGFN-SISPAR', '10/2026', '789');
    guia(ids['Folhas Recentes'], 'DAS-PARCSN', periodo, '123');
    guia(ids['Folhas Recentes'], 'DAS-PARCSN', periodo, '456');
    guia(ids.Presumido, 'CSLL', '09/2026');
    guia(ids.Presumido, 'CSLL', '06/2026');
    guia(ids.Historico, 'ISS', '10/2026');
    guia(ids.Historico, 'ISS', '12/2026');
    guia(ids.Historico, 'ISS', '04/2026');
    guia(ids.Completo, 'DAS', periodo);
    const [rescisao] = await database.db
      .insert(folhasPagamento)
      .values([
        folha(ids.Beta, 'RESCISAO', periodo),
        folha(ids.Beta, 'FOLHA_MENSAL', periodo),
        folha(ids['Folhas Recentes'], 'FERIAS', '10/2026'),
        folha(ids.Historico, 'FERIAS', '10/2026'),
        folha(ids.Historico, 'FERIAS', '09/2026'),
        folha(ids.Historico, 'FOLHA_MENSAL', '09/2026'),
        folha(ids.Historico, 'FOLHA_MENSAL', '08/2026'),
      ])
      .returning({ id: folhasPagamento.id });
    await database.db.insert(rescisoes).values({
      folhaId: rescisao.id,
      clienteId: ids.Beta,
      funcionarioNome: 'Funcionário de teste',
      funcionarioCpf: '00111222009',
      dataAdmissao: '2026-01-01',
      dataDesligamento: '2026-11-01',
    });
    await database.db.insert(guias).values(documentos);
  });

  afterAll(async () => {
    if (database) {
      try {
        const cadastrados = Object.values(ids);
        if (cadastrados.length)
          await database.db
            .delete(clientes)
            .where(inArray(clientes.id, cadastrados));
      } finally {
        await database.onModuleDestroy();
      }
    }
  });

  beforeEach(() =>
    jest.spyOn(clock, 'getBahiaDate').mockReturnValue('2026-12-21'),
  );
  afterEach(() => jest.restoreAllMocks());

  it('mostra 1/3 quando apenas o FGTS chegou, com alertas estimados e extras', async () => {
    const detalhe = await service.detalhe(ids.Alfa, competencia);
    expect(detalhe).toMatchObject({
      esperadas: 3,
      enviadas: 1,
      atrasadas: 2,
      statusGeral: 'CRITICO',
      extrasCount: 1,
    });
    expect(detalhe.itens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          codigo: 'DAS',
          status: 'ATRASADA',
          origemInferencia: 'CADASTRO',
        }),
        expect.objectContaining({
          codigo: 'ISS',
          status: 'ATRASADA',
          origemInferencia: 'HISTORICO',
        }),
        expect.objectContaining({
          codigo: 'FGTS',
          status: 'ENVIADA',
          entregas: [
            expect.objectContaining({
              statusDocumento: 'VENCIDO',
              valor: '103.52',
              fonte: 'GUIA',
            }),
          ],
        }),
      ]),
    );
    expect(detalhe.extras.map(({ codigo }) => codigo)).toEqual(['DAS-COMPL']);
    expect(JSON.stringify(detalhe)).not.toMatch(
      /arquivoKey|comprovanteKey|dados-internos/,
    );
  });

  it('aplica ICMS, impostos mensais e trimestrais ao regime correspondente', async () => {
    const codigos = async (id: string, mes: string) =>
      (await service.detalhe(id, mes)).itens.map((i) => i.codigo).sort();
    expect(await codigos(ids.Presumido, competencia)).toEqual([
      'COFINS',
      'ICMS',
      'PIS',
    ]);
    expect(await codigos(ids.Presumido, '2026-12')).toEqual([
      'COFINS',
      'CSLL',
      'ICMS',
      'IRPJ',
      'PIS',
    ]);
    expect(await codigos(ids.Real, competencia)).toEqual([
      'COFINS',
      'CSLL',
      'ICMS',
      'IRPJ',
      'PIS',
    ]);
    expect(await codigos(ids.PF, competencia)).toEqual([]);
    expect(await codigos(ids.Recente, competencia)).toEqual([]);
    expect(await codigos(ids.Recente, '2026-12')).toEqual(['DAS']);
  });

  it('usa folha oficial, aceita DARF no lugar de INSS e sinaliza encargos/rescisão', async () => {
    const dp = await service.detalhe(ids.Beta, competencia);
    expect(dp.itens.map(({ codigo }) => codigo)).toEqual(
      expect.arrayContaining(['FOLHA_MENSAL', 'FGTS', 'INSS', 'ICMS', 'DAS']),
    );
    expect(dp.itens.find(({ codigo }) => codigo === 'INSS')).toMatchObject({
      status: 'ENVIADA',
      entregas: [{ tipo: 'DARF' }],
    });
    expect(
      dp.itens.find(({ codigo }) => codigo === 'FOLHA_MENSAL')?.entregas,
    ).toMatchObject([{ fonte: 'RH' }]);
    expect(dp.alertas).toEqual(['FOLHA_SEM_ENCARGO', 'RESCISAO_CONFERIR_FGTS']);
    expect(dp.extras.map(({ codigo }) => codigo)).toEqual(['RESCISAO']);
    const legado = await service.detalhe(ids['Sem DP'], competencia);
    expect(legado.itens).toEqual([]);
    expect(legado.extras).toMatchObject([
      {
        codigo: 'FOLHA_MENSAL',
        entregas: [{ fonte: 'GUIA', tipo: 'FOLHA-PAGAMENTO' }],
      },
    ]);
  });

  it('infere pela janela móvel, separa eventuais e agrega parcelas do mesmo tipo', async () => {
    const alvo = await service.detalhe(ids['Folhas Recentes'], competencia);
    expect(
      alvo.itens.find(({ codigo }) => codigo === 'DAS-PARCSN'),
    ).toMatchObject({
      origemInferencia: 'HISTORICO',
      status: 'ENVIADA',
      entregas: expect.arrayContaining([
        expect.objectContaining({ numeroParcelamento: '123' }),
        expect.objectContaining({ numeroParcelamento: '456' }),
      ]) as unknown[],
    });
    expect(alvo.itens.map(({ codigo }) => codigo)).toEqual(
      expect.arrayContaining(['FOLHA_MENSAL', 'FGTS', 'DARF']),
    );
    const atual = await service.detalhe(ids['Folhas Recentes'], '2026-12');
    expect(
      atual.itens.find(({ codigo }) => codigo === 'DAS-PARCSN')?.status,
    ).toBe('PENDENTE');
    expect(
      alvo.itens.find(({ codigo }) => codigo === 'PGFN-SISPAR'),
    ).toMatchObject({
      origemInferencia: 'HISTORICO',
      status: 'PENDENTE',
    });
    const historico = await service.detalhe(ids.Historico, competencia);
    expect(historico.itens.map(({ codigo }) => codigo)).toEqual([
      'FOLHA_MENSAL',
    ]);
    expect(historico.itens[0].origemInferencia).toBe('HISTORICO');
  });

  it('filtra o tipo e status no mesmo mês antes de limitar e contar os resultados', async () => {
    const filtro = {
      competencia,
      status: 'ATRASADAS' as const,
      tipo: 'DAS',
      search: 'Mapa ',
      pageSize: 1,
    };
    const primeira = await service.painel(filtro);
    const segunda = await service.painel({ ...filtro, page: 2 });
    const vazia = await service.painel({ ...filtro, page: 3 });
    expect(primeira.pagination).toMatchObject({
      total: 2,
      totalPages: 2,
      hasNext: true,
    });
    expect(segunda.pagination).toMatchObject({
      total: 2,
      hasPrev: true,
      hasNext: false,
    });
    expect(vazia).toMatchObject({ pagination: { total: 2 }, data: [] });
    expect(primeira.data[0].cliente.id).toBe(ids.Beta);
    expect(segunda.data[0].cliente.id).toBe(ids.Alfa);
    expect(primeira.meses.map(({ competencia }) => competencia)).toEqual([
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
    ]);
    expect(primeira.data[0].historico['2026-11']).toMatchObject({
      extrasCount: 1,
      statusGeral: 'CRITICO',
    });

    expect(
      (
        await service.painel({
          competencia,
          status: 'COMPLETOS',
          regime: 'SIMPLES_NACIONAL',
          tipo: 'DAS',
        })
      ).data.map(({ cliente }) => cliente.id),
    ).toEqual([ids.Completo]);
    expect(
      (await service.painel({ search: '00.111.222/0001-91' })).data[0].cliente
        .id,
    ).toBe(ids.Alfa);
    expect(
      (await service.painel({ search: '001.112.220-09', regime: 'PF' })).data[0]
        .cliente.id,
    ).toBe(ids.PF);
    expect(
      (await service.painel({ search: 'Arquivo Ano', meses: '12' })).data[0]
        .cliente.id,
    ).toBe(ids.Historico);
    expect((await service.painel({ search: '%' })).pagination.total).toBe(0);
    await expect(
      service.detalhe(ids.Suspenso, competencia),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('usa a data da Bahia no fechamento e preserva as ações quando o resumo tem outro foco', async () => {
    jest.mocked(clock.getBahiaDate).mockReturnValue('2026-12-20');
    expect((await service.detalhe(ids.Alfa, competencia)).atrasadas).toBe(0);
    jest.mocked(clock.getBahiaDate).mockReturnValue('2026-12-21');
    expect(
      (await service.detalhe(ids.Presumido, competencia)).itens.find(
        (i) => i.codigo === 'PIS',
      )?.status,
    ).toBe('PENDENTE');
    expect(
      (await service.detalhe(ids.Alfa, '2026-10')).atrasadas,
    ).toBeGreaterThan(0);
    const resumo = await service.resumoCompetencia('2026-12');
    expect(resumo.fechamento.obrigacoes.atrasadas).toBe(0);
    expect(resumo.fechamento.competenciaPadrao).toBe(competencia);
    expect(resumo.clientesComAtraso).toBeGreaterThan(0);
    expect(resumo.clientesPrioritarios[0].cliente).toMatch(/^Mapa /);
  });
});
