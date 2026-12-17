import { BadRequestException } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  SimplesNacionalService,
  anexoPorServico,
  mesesAnteriores,
  proximaCompetencia,
  vencimentoDas,
} from './simples-nacional.service';
import { SimplesCalculadorService } from './simples-calculador.service';
import {
  consolidarReceitaMensal,
  chaveMercadoriaSimples,
  segregacaoMercadoriaSimples,
} from './simples-receita';
import { SIMPLES_ANEXOS_SEED } from '../../database/seeds/simples-nacional.seed';
import { assinaturaBeneficios, BENEFICIO_BA_2026 } from './simples-beneficios';

describe('utilitários do SimplesNacionalService', () => {
  it('gera os 12 meses anteriores em ordem cronológica e cruza o ano', () => {
    expect(mesesAnteriores('2026-03', 12)).toEqual([
      '2025-03',
      '2025-04',
      '2025-05',
      '2025-06',
      '2025-07',
      '2025-08',
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
    ]);
  });

  it('avança a competência de dezembro para janeiro', () => {
    expect(proximaCompetencia('2026-12')).toBe('2027-01');
  });

  it('antecipa o DAS quando o dia 20 cair no fim de semana', () => {
    expect(vencimentoDas('2026-05')).toBe('2026-06-19');
  });

  it('rejeita competência inválida', () => {
    expect(() => mesesAnteriores('2026-13', 12)).toThrow(BadRequestException);
  });

  it('classifica psicologia como atividade sujeita ao Fator R', () => {
    expect(anexoPorServico('0416', '8650003')).toBe('ANEXO_V');
  });

  it('classifica construção, limpeza e vigilância no Anexo IV', () => {
    expect(anexoPorServico('0702', '4120400')).toBe('ANEXO_IV');
    expect(anexoPorServico('0710', '8121400')).toBe('ANEXO_IV');
    expect(anexoPorServico('1102', '8011101')).toBe('ANEXO_IV');
  });

  it('mantém serviços gerais no Anexo III direto', () => {
    expect(anexoPorServico('1401', '4520001')).toBe('ANEXO_III');
  });
});

describe('integração da receita do Simples entre atividade e RBT12', () => {
  function prepararInicioAtividade(dataAberturaCnpj = '2026-03-20') {
    const service = new SimplesNacionalService(
      null!,
      new SimplesCalculadorService(),
      null!,
      null!,
    );
    const mock = (name: string, value: unknown) =>
      Object.defineProperty(service, name, {
        configurable: true,
        value: jest.fn().mockResolvedValue(value),
      });
    mock('carregarRegrasClassificacao', {
      servicos: new Map(),
      isencoes: new Map(),
    });
    mock('buscarClienteSimples', {
      uf: 'BA',
      regimeCompetencia: true,
      dataAberturaCnpj,
    });
    mock('buscarTabelaVigente', { id: 'tabela' });
    mock('carregarDevolucoesAte', {
      porMes: new Map(),
      ocorrencias: new Map(),
    });
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [
        { mes: '2026-09', receita: '4460.95' },
        { mes: '2026-10', receita: '8845.56' },
      ],
      origem: 'DOCUMENTOS_FISCAIS',
    });
    mock('carregarPrimeiraCompetenciaReceita', '2026-09');
    mock('carregarFolha12m', { valor: '2000.00', origem: 'HISTORICO_MANUAL' });
    mock('carregarFolhaPeriodo', { valor: '0.00', origem: 'FOLHA' });
    mock('carregarBeneficios', []);
    mock('carregarSublimite', { valor: '3600000.00', origem: 'TABELA' });
    mock(
      'carregarAnexosCalculo',
      new Map(
        SIMPLES_ANEXOS_SEED.map((anexo) => [
          anexo.anexo,
          [
            {
              faixa: 1,
              rbt12De: '0.00',
              rbt12Ate: '180000.00',
              aliquotaNominal: anexo.faixas[0].aliquota,
              parcelaDeduzir: anexo.faixas[0].deducao,
              partilha: anexo.faixas[0].partilha,
            },
          ],
        ]),
      ),
    );
    mock('auditarReceitasPeriodo', {
      pendencias: [],
      bonificacoesExcluidas: '0.00',
      operacoesSemReceitaExcluidas: '0.00',
    });
    const linha = {
      mes: '2026-10',
      indTotal: '1',
      frete: null,
      seguro: null,
      outras: null,
      desconto: null,
    };
    mock('carregarLinhasReceitaPeriodo', [
      { ...linha, tipoDocumento: 'NFE', cfop: '5102', bruto: '140.00' },
      { ...linha, tipoDocumento: 'NFSE', cnae: '8591100', bruto: '8705.56' },
    ]);
    return { service, mock };
  }

  it.each([
    ['27.99', 'ANEXO_V'],
    ['28.00', 'ANEXO_III'],
  ])('separa apoio de tradução com folha %s', async (folha, anexo) => {
    const { service, mock } = prepararInicioAtividade();
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [
        { mes: '2026-09', receita: '100.00' },
        { mes: '2026-10', receita: '200.00' },
      ],
    });
    mock('carregarFolha12m', { valor: folha });
    const base = {
      tipoDocumento: 'NFSE',
      itemListaServico: '17.02',
      indTotal: '1',
      bruto: '100.00',
    };
    mock('carregarLinhasReceitaPeriodo', [
      {
        ...base,
        documentoId: 'a',
        numeroDocumento: '1',
        codigoTributacaoNacional: '170202',
        codigoNbs: '118064000',
      },
      {
        ...base,
        documentoId: 'b',
        numeroDocumento: '2',
        codigoTributacaoNacional: '170205',
        codigoNbs: '114110000',
        issRetido: true,
      },
    ]);
    const resultado = await service['calcular']('empresa', '2026-10');
    expect(resultado.memoria_calculo.pendencias).toEqual([]);
    expect(
      resultado.memoria_calculo.classificacao.servicos.map((s) => s.anexo),
    ).toEqual(['ANEXO_III', anexo]);
    expect(resultado.itens[1]).toMatchObject({
      anexo,
      segregacao: 'ISS_RETIDO',
      tributos_partilhados: { iss: '0.00' },
    });
  });

  it('resolve divergência por nota sem permitir escolha direta do V ou reuso em outra empresa', async () => {
    const { service, mock } = prepararInicioAtividade();
    mock('carregarLinhasReceitaPeriodo', [
      {
        tipoDocumento: 'NFSE',
        documentoId: 'a',
        numeroDocumento: '1',
        codigoTributacaoNacional: '170202',
        codigoNbs: '114110000',
        indTotal: '1',
        bruto: '8845.56',
      },
    ]);
    const previa = await service['calcular']('empresa', '2026-10');
    expect(previa.memoria_calculo.pendencias).toHaveLength(1);
    const { chave } = previa.memoria_calculo.classificacao.servicos[0];
    const decisao = {
      chave,
      tratamento: 'FATOR_R' as const,
      fundamento: 'Serviço de tradução confirmado pelo contrato',
    };
    const revisada = await service['calcular']('empresa', '2026-10', [decisao]);
    expect(revisada.memoria_calculo.pendencias).toEqual([]);
    expect(revisada.fator_r).toEqual('0.4400');
    expect(revisada.memoria_calculo.classificacao.servicos[0]).toMatchObject({
      anexo: 'ANEXO_III',
      revisao: decisao,
    });
    await expect(
      service['calcular']('outra', '2026-10', [decisao]),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service['calcular']('empresa', '2026-10', [
        { ...decisao, tratamento: 'ICMS_ISENTO' },
      ]),
    ).rejects.toThrow(BadRequestException);
  });

  it('segrega só a receita líquida confirmada, preserva monofásico e não duplica devoluções', async () => {
    const { service, mock } = prepararInicioAtividade();
    const venda = {
      tipoDocumento: 'NFE',
      cfop: '5102',
      indTotal: '1',
      bruto: '100.00',
      cstPis: null,
      cstCofins: null,
      csosn: '102',
    };
    const isenta = {
      ...venda,
      csosn: '103',
      codigoProduto: 'P1',
      ncm: '12345678',
      frete: '12.00',
      desconto: '2.00',
      cstPis: '04',
      cstCofins: '04',
    };
    const { indicio } = segregacaoMercadoriaSimples('5102', isenta);
    const grupo = chaveMercadoriaSimples('ANEXO_I', false, true, indicio);
    mock('carregarDevolucoesAte', {
      porMes: new Map([
        ['2026-10', { abatimentos: new Map([[grupo, 1000n]]) }],
      ]),
      ocorrencias: new Map(),
    });
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [
        { mes: '2026-09', receita: '100.00' },
        { mes: '2026-10', receita: '300.00' },
      ],
    });
    mock('carregarLinhasReceitaPeriodo', [
      venda,
      isenta,
      { ...venda, cfop: '5405', csosn: '500' },
    ]);
    const previa = await service['calcular']('empresa', '2026-10');
    expect(previa.memoria_calculo.pendencias).toHaveLength(1);
    expect(previa.memoria_calculo.classificacao.basesIcms).toMatchObject({
      tributada: '200.00',
      revisao: '100.00',
      st: '100.00',
      isenta: '0.00',
    });
    const { chave, chaveRegra } =
      previa.memoria_calculo.classificacao.mercadorias[0];
    const revisada = await service['calcular']('empresa', '2026-10', [
      {
        chave,
        tratamento: 'ICMS_ISENTO',
        fundamento: 'Fundamento específico de teste',
      },
    ]);
    expect(revisada.memoria_calculo.pendencias).toEqual([]);
    expect(revisada.receita_bruta_mes).toBe('300.00');
    expect(revisada.memoria_calculo.classificacao.basesIcms).toMatchObject({
      tributada: '100.00',
      revisao: '0.00',
      isenta: '100.00',
      st: '100.00',
    });
    expect(revisada.itens[1]).toMatchObject({
      segregacao: 'ICMS_ISENTO',
      tributos_partilhados: {
        icms: '0.00',
        pis: '0.00',
        cofins: '0.00',
        irpj: '0.22',
      },
    });
    expect(revisada.itens[0].tributos_partilhados.icms).toBe('1.36');
    expect(chaveRegra).toBeTruthy();
    const regraAprendida = {
      competenciaOrigem: '2026-09',
      tratamento: 'ICMS_ISENTO',
      fundamento: 'Norma específica de teste',
    };
    mock('carregarRegrasClassificacao', {
      servicos: new Map(),
      isencoes: new Map([[chaveRegra, regraAprendida]]),
    });
    const automatica = await service['calcular']('empresa', '2026-10');
    expect(automatica.itens).toEqual(revisada.itens);
    expect(automatica.memoria_calculo.classificacao.mercadorias).toMatchObject([
      {
        regraAprendida,
        revisao: null,
        receita: '100.00',
        tratamento: 'isenta',
      },
    ]);
    mock('carregarBeneficios', [
      { ...BENEFICIO_BA_2026, id: 'ba', versao: 1, atual: true },
    ]);
    const estadual = await service['calcular']('empresa', '2026-10');
    expect(estadual.memoria_calculo.pendencias).toEqual([]);
    expect(
      estadual.memoria_calculo.classificacao.mercadorias[0].regraAprendida,
    ).toBeUndefined();
    expect(estadual.memoria_calculo.classificacao.basesIcms).toMatchObject({
      isenta: '200.00',
      st: '100.00',
      revisao: '0.00',
    });
  });

  it('em janeiro de 2027 inclui dezembro de 2025 e exclui dezembro de 2026 da janela', async () => {
    const { service, mock } = prepararInicioAtividade('2024-03-01');
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [
        { mes: '2025-12', receita: '10000.00' },
        { mes: '2026-12', receita: '100.00' },
        { mes: '2027-01', receita: '8845.56' },
      ],
    });
    const resultado = await service['calcular']('empresa', '2027-01');
    expect(service['carregarFolha12m']).toHaveBeenCalledWith(
      'empresa',
      '2026-12-01',
      '2024-03-01',
    );
    expect(resultado).toMatchObject({
      rbt12: '10000.00',
      fator_r: '0.2000',
      memoria_calculo: { receitaAnoAnterior: '100.00' },
    });
  });
  it.each(['2027-01-01', '2026-12-01'])(
    'primeira faixa e fator fixo em janeiro de 2027 para abertura %s',
    async (data) => {
      const { service } = prepararInicioAtividade(data);
      expect(await service['calcular']('empresa', '2027-01')).toMatchObject({
        rbt12: '0.00',
        fator_r: '0.2800',
        memoria_calculo: {
          receitaBaseFatorR: null,
          folhaBaseFatorR: null,
          periodoBaseFatorR: 'INICIO_FIXO',
        },
      });
    },
  );
  it('reproduz integralmente o PGDAS-D de 10/2026, com comércio e serviço sujeito ao Fator R', async () => {
    const { service } = prepararInicioAtividade();
    const apuracao = await service['calcular']('cliente', '2026-10');
    expect(apuracao).toMatchObject({
      rbt12: '7647.34',
      rbt12_proporcional: true,
      folha_salarios_12m: '2000.00',
      fator_r: '0.4400',
      receita_bruta_mes: '8845.56',
      valor_total_das: '527.91',
      sublimite_estadual: '3000000.00',
      excedeu_sublimite: false,
      memoria_calculo: {
        receitaBruta12mReal: '4460.95',
        receitaBaseFatorR: '4460.95',
        folhaBaseFatorR: '2000.00',
        mesesAnterioresAtividade: 7,
        receitaAnoCorrente: '13306.51',
        pendencias: [],
      },
    });
    expect(
      apuracao.itens.map((item) => [item.anexo, item.valor_devido]),
    ).toEqual([
      ['ANEXO_I', '5.59'],
      ['ANEXO_III', '522.32'],
    ]);
    expect(apuracao.itens[0].tributos_partilhados).toEqual({
      irpj: '0.31',
      csll: '0.20',
      cofins: '0.71',
      pis: '0.15',
      cpp: '2.32',
      icms: '1.90',
      ipi: '0.00',
      iss: '0.00',
    });
    expect(apuracao.itens[1].tributos_partilhados).toEqual({
      irpj: '20.89',
      csll: '18.28',
      cofins: '66.96',
      pis: '14.52',
      cpp: '226.69',
      icms: '0.00',
      ipi: '0.00',
      iss: '174.98',
    });
  });

  it('usa a folha efetiva do PA no mês de abertura e mantém a folha histórica separada', async () => {
    const { service, mock } = prepararInicioAtividade('2026-10-20');
    mock('carregarFolha12m', { valor: '0.00', origem: 'FOLHA' });
    mock('carregarFolhaPeriodo', {
      valor: '2500.00',
      origem: 'HISTORICO_MANUAL_COM_SOBRESCRITA_POR_COMPETENCIA',
    });
    const apuracao = await service['calcular']('cliente', '2026-10');
    expect(apuracao).toMatchObject({
      fator_r: '0.2800',
      rbt12: '106146.72',
      folha_salarios_12m: '0.00',
      memoria_calculo: {
        folhaMesPrimeiroPeriodo: '2500.00',
        receitaBruta12mReal: '0.00',
        receitaBaseFatorR: '8845.56',
        folhaBaseFatorR: '2500.00',
        periodoBaseFatorR: 'MES_ABERTURA',
      },
    });
    expect(apuracao.origens.folha).toContain('HISTORICO_MANUAL');
  });

  it('aplica o benefício da BA apenas ao comércio e mantém o Fator R e o serviço', async () => {
    const { service, mock } = prepararInicioAtividade();
    mock('carregarBeneficios', [
      { ...BENEFICIO_BA_2026, id: 'ba', versao: 1, atual: true },
    ]);
    const apuracao = await service['calcular']('cliente', '2026-10');
    expect(apuracao).toMatchObject({
      rbt12: '7647.34',
      fator_r: '0.4400',
      receita_bruta_mes: '8845.56',
      valor_total_das: '526.01',
    });
    expect(apuracao.itens[0]).toMatchObject({
      segregacao: 'ICMS_ISENTO',
      valor_devido: '3.69',
      tributos_partilhados: { icms: '0.00' },
    });
    expect(apuracao.itens[1].valor_devido).toBe('522.32');
    expect(apuracao.memoria_calculo.beneficiosIcms[0]).toMatchObject({
      codigo: BENEFICIO_BA_2026.codigo,
      baseReceita: '7647.34',
      receitaBeneficiada: '140.00',
      valorDispensado: '1.90',
    });
  });

  it('bloqueia o fechamento se o contador alterar as regras depois do rascunho', async () => {
    const row = {
      status: 'RASCUNHO',
      memoriaCalculo: {
        motorVersao: 'simples-nacional@16',
        beneficiosAssinatura: assinaturaBeneficios([]),
      },
    };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => Promise.resolve([row]) }),
          }),
        }),
      }),
    };
    const service = new SimplesNacionalService(
      { db } as never,
      null!,
      null!,
      null!,
    );
    Object.defineProperty(service, 'buscarClienteSimples', {
      value: jest.fn().mockResolvedValue({ uf: 'BA' }),
    });
    Object.defineProperty(service, 'carregarBeneficios', {
      value: jest
        .fn()
        .mockResolvedValue([
          { ...BENEFICIO_BA_2026, id: 'ba', versao: 1, atual: true },
        ]),
    });
    await expect(
      service.fechar({
        clienteId: 'cliente',
        competencia: '2026-10',
        actorUserId: 'contador',
      }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_BENEFICIOS_ALTERADOS' },
    });
  });

  it.each(['0.00', '2500.00'])(
    'sobrescreve a folha automática por valor manual %s, inclusive zero',
    async (valor) => {
      const where = jest.fn().mockResolvedValue([{ mes: '2026-10', valor }]);
      const db = { select: () => ({ from: () => ({ where }) }) };
      const service = new SimplesNacionalService(
        { db } as never,
        null!,
        null!,
        null!,
      );
      Object.defineProperty(service, 'carregarFolhasAutomaticasPeriodo', {
        value: jest
          .fn()
          .mockResolvedValue([{ mes: '2026-10', valor: '1000.00' }]),
      });
      expect(
        await service['carregarFolhaPeriodo'](
          'cliente',
          '2026-10-01',
          '2026-10-01',
        ),
      ).toEqual({
        valor,
        origem: 'HISTORICO_MANUAL_COM_SOBRESCRITA_POR_COMPETENCIA',
      });
    },
  );

  it('limita a folha histórica à abertura, com janela de no máximo 12 meses', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const carregar = jest
      .fn()
      .mockResolvedValue({ valor: '0.00', origem: 'FOLHA' });
    Object.defineProperty(service, 'carregarFolhaPeriodo', { value: carregar });
    await service['carregarFolha12m']('cliente', '2026-10-01', '2026-03-20');
    expect(carregar).toHaveBeenLastCalledWith(
      'cliente',
      '2026-03-01',
      '2026-09-01',
    );
    await service['carregarFolha12m']('cliente', '2027-04-01', '2026-03-20');
    expect(carregar).toHaveBeenLastCalledWith(
      'cliente',
      '2026-04-01',
      '2027-03-01',
    );
  });

  it('impede fechar um rascunho calculado pelo motor anterior', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () =>
                Promise.resolve([
                  {
                    status: 'RASCUNHO',
                    memoriaCalculo: { motorVersao: 'simples-nacional@12' },
                  },
                ]),
            }),
          }),
        }),
      }),
    };
    const service = new SimplesNacionalService(
      { db } as never,
      null!,
      null!,
      null!,
    );
    await expect(
      service.fechar({
        clienteId: 'cliente',
        competencia: '2026-10',
        actorUserId: 'usuario',
      }),
    ).rejects.toMatchObject({
      response: { code: 'APURACAO_SIMPLES_MOTOR_DESATUALIZADO' },
    });
  });

  it('informa o motor vigente também ao carregar rascunho salvo', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    Object.defineProperty(service, 'carregarItens', {
      value: jest.fn().mockResolvedValue([]),
    });
    const resposta = await service['carregarResposta']({
      id: 'apuracao',
      status: 'RASCUNHO',
      rbt12: '573927.24',
      memoriaCalculo: {
        motorVersao: 'simples-nacional@16',
        impedidoIcmsIss: false,
      },
    } as never);
    expect(resposta.motor_versao_atual).toBe(
      resposta.memoria_calculo.motorVersao,
    );
  });

  it('não apura período anterior à abertura do CNPJ', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    Object.defineProperty(service, 'buscarClienteSimples', {
      value: jest.fn().mockResolvedValue({ dataAberturaCnpj: '2026-10-08' }),
    });
    Object.defineProperty(service, 'buscarTabelaVigente', {
      value: jest.fn().mockResolvedValue({ id: 'tabela' }),
    });
    await expect(service['calcular']('cliente', '2026-09')).rejects.toThrow(
      'anterior à abertura do CNPJ',
    );
  });

  it('mantém a receita de competência no RBT12 e usa a emissão como base mensal no caixa', async () => {
    const calcularRbt12 = jest.fn().mockReturnValue({
      rbt12: '100.00',
      proporcional: false,
      origem: 'DOCUMENTOS',
    });
    const service = new SimplesNacionalService(
      null!,
      { calcularRbt12 } as never,
      null!,
      null!,
    );
    const mock = (name: string, value: unknown) =>
      Object.defineProperty(service, name, {
        value: jest.fn().mockResolvedValue(value),
      });
    mock('buscarClienteSimples', { uf: 'SP', regimeCompetencia: false });
    mock('buscarTabelaVigente', { id: 'tabela' });
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [{ mes: '2026-04', receita: '100.00' }],
      origem: 'DOCUMENTOS_FISCAIS',
    });
    mock('carregarDevolucoesAte', {
      porMes: new Map([
        [
          '2026-04',
          { abatimentos: new Map([['ANEXO_I:false:false', 2500n]]), saldo: 0n },
        ],
      ]),
      ocorrencias: new Map([
        ['2026-04', { valor: 2500n, pendencias: new Map() }],
      ]),
    });
    mock('carregarPrimeiraCompetenciaReceita', '2026-04');
    mock('carregarReceitasAtividade', { grupos: [], pendencias: [] });
    mock('carregarReceitasAutomaticasPeriodo', []);
    mock('carregarFolha12m', { valor: '0.00', origem: 'FOLHA' });
    mock('carregarBeneficios', []);
    mock('carregarSublimite', { valor: '3600000.00', origem: 'TABELA' });
    mock('carregarAnexosCalculo', new Map());
    mock('auditarReceitasPeriodo', {
      pendencias: [],
      bonificacoesExcluidas: '0.00',
      operacoesSemReceitaExcluidas: '0.00',
    });
    mock('carregarFolhaPeriodo', { valor: '0.00', origem: 'FOLHA' });

    const apuracao = await service['calcular']('cliente', '2026-04');
    expect(calcularRbt12).toHaveBeenCalledWith(
      expect.objectContaining({ receitaPrimeiroMes: '100.00' }),
    );
    expect(service['carregarReceitasAtividade']).toHaveBeenCalledWith(
      'cliente',
      expect.any(Date),
      expect.any(Date),
      false,
      undefined,
      [],
    );
    expect(service['carregarReceitasAutomaticasPeriodo']).toHaveBeenCalledWith(
      'cliente',
      '2026-04-01',
      '2026-04-01',
      false,
    );
    expect(apuracao.memoria_calculo.receitaMesCompetencia).toBe('100.00');
    expect(apuracao.motor_versao_atual).toBe(
      apuracao.memoria_calculo.motorVersao,
    );
    expect(apuracao.memoria_calculo.receitaMesDocumentos).toBe('0.00');
    expect(apuracao.memoria_calculo.devolucoesAbatidas).toBe('0.00');
    expect(apuracao.memoria_calculo.pendencias).toEqual([
      expect.stringContaining('valor efetivamente restituído'),
    ]);
    expect(apuracao.receita_bruta_mes).toBe('0.00');
  });

  it('seleciona emissão da NFS-e no caixa e competência declarada nos demais casos', () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const dialect = new PgDialect();
    const caixa = dialect.sqlToQuery(
      service['dataReceitaDocumento'](false),
    ).sql;
    const competencia = dialect.sqlToQuery(
      service['dataReceitaDocumento'](true),
    ).sql;
    expect(caixa).toContain('CASE WHEN');
    expect(caixa).toContain('tipo_documento');
    expect(caixa).toContain('data_emissao_fiscal');
    expect(caixa).toContain('competencia_declarada');
    expect(competencia).not.toContain('CASE WHEN');
    expect(competencia).toContain('competencia_declarada');
  });

  it('ignora bonificação em nota mista nos dois caminhos de cálculo', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const base = {
      documentoId: 'nota-1',
      numeroDocumento: '123',
      mes: '2026-04',
      documentoTotal: '1130.00',
      tipoDocumento: 'NFE',
      municipioPrestador: null,
      itemListaServico: null,
      cnae: null,
      issRetido: false,
      municipioIncidencia: null,
      csosn: null,
      cstPis: null,
      cstCofins: null,
      indTotal: '1',
      frete: '0.00',
      seguro: '0.00',
      outras: '0.00',
      desconto: '0.00',
    };
    const rows = [
      { ...base, cfop: '5102', cfopXml: '5102', bruto: '930.00' },
      { ...base, cfop: '5910', cfopXml: '5910', bruto: '200.00' },
    ];
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue(rows),
    });
    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-04-01'),
      new Date('2026-04-30'),
    );
    const mensal = await service['carregarReceitasAutomaticasPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-01',
    );
    expect(atividade.grupos.map((grupo) => grupo.receita)).toEqual([93000n]);
    expect(mensal).toEqual([{ mes: '2026-04', valor: '930.00' }]);
  });

  it('abate a devolução da receita histórica e apenas da segregação de venda correspondente no DAS', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const item = {
      tipoDocumento: 'NFE',
      mes: '2026-10',
      bruto: '902.00',
      indTotal: '1',
      cfop: '5102',
      cfopXml: '5102',
      csosn: '102',
    };
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([
        { ...item, bruto: '23932.00' },
        { ...item, cfop: '5405', cfopXml: '5405', csosn: '500' },
        { ...item, cfop: '5202', cfopXml: '5202' },
        { ...item, cfop: '5910', cfopXml: '5910' },
      ]),
    });
    const abatimentos = new Map([['ANEXO_I:false:false', 90200n]]);

    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-10-01'),
      new Date('2026-10-31'),
      true,
      abatimentos,
    );
    const mensal = await service['carregarReceitasAutomaticasPeriodo'](
      'cliente',
      '2026-10-01',
      '2026-10-01',
      true,
      new Map([['2026-10', { abatimentos }]]),
    );

    expect(atividade.grupos).toEqual([
      expect.objectContaining({
        segregacao: 'TRIBUTACAO_INTEGRAL',
        receita: 2303000n,
      }),
      expect.objectContaining({ segregacao: 'ICMS_ST', receita: 90200n }),
    ]);
    expect(mensal).toEqual([{ mes: '2026-10', valor: '23932.00' }]);
  });

  it('localiza devoluções pelo CFOP escriturado e usa a segregação da venda referenciada', async () => {
    const mercadoria = {
      bruto: '100.00',
      tipoDocumento: 'NFE',
      indTotal: '1',
      csosn: '102',
      cstPis: '49',
      cstCofins: '49',
    };
    const entrada = {
      ...mercadoria,
      mes: '2026-10',
      mesEmissao: '2026-10',
      numero: '1699',
      cfop: '2411',
      emitente: 'comprador',
      cnpjCliente: 'empresa',
      codigoProduto: 'produto-do-comprador',
      escrituracaoStatus: 'ESCRITURADO',
      referencias: [{ tipo: 'NFE', chaveAcesso: 'venda' }],
    };
    const where = jest.fn<unknown, [SQL]>().mockReturnValue({
      orderBy: jest.fn().mockResolvedValue([
        entrada,
        { ...entrada, numero: '1700', referencias: [] },
        {
          ...entrada,
          numero: '8830048',
          cfop: '2202',
          tpNfXml: '0',
          emitente: 'fornecedor',
          destinatario: 'empresa',
          referencias: [{ tipo: 'NFE', chaveAcesso: 'compra' }],
        },
        {
          ...entrada,
          numero: '8830049',
          cfop: '2202',
          tpNfXml: '0',
          emitente: 'outro-fornecedor',
          destinatario: 'empresa',
          referencias: [{ tipo: 'NFE', chaveAcesso: 'compra' }],
        },
      ]),
    });
    const consulta = {
      from: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      where,
    };
    const select = jest
      .fn()
      .mockReturnValueOnce(consulta)
      .mockReturnValueOnce({ from: () => ({ where: () => [] }) });
    const service = new SimplesNacionalService(
      { db: { select } } as never,
      null!,
      null!,
      null!,
    );
    const venda = {
      ...mercadoria,
      chave: 'venda',
      operacao: 'SAIDA',
      situacao: 'AUTORIZADA',
      cfop: '6405',
      csosn: '500',
      codigoProduto: 'produto-da-empresa',
    };
    Object.defineProperty(service, 'carregarNfesReferenciadas', {
      value: jest.fn().mockResolvedValue([
        venda,
        {
          ...venda,
          chave: 'compra',
          operacao: 'ENTRADA',
          tpNfXml: '1',
          emitente: 'fornecedor',
          destinatario: 'empresa',
          cfop: '6102',
        },
      ]),
    });
    Object.defineProperty(service, 'carregarItensReceitaPeriodo', {
      value: jest
        .fn()
        .mockResolvedValue([{ ...venda, mes: '2026-10', bruto: '300.00' }]),
    });

    const ajustes = await service['carregarDevolucoesAte'](
      'empresa',
      '2026-10-31',
    );

    expect(ajustes.porMes.get('2026-10')?.abatimentos).toEqual(
      new Map([['ANEXO_I:true:false', 10000n]]),
    );
    const ocorrencia = ajustes.ocorrencias.get('2026-10')!;
    expect(ocorrencia.valor).toBe(30000n);
    expect([...ocorrencia.pendencias.keys()]).toEqual([
      expect.stringContaining('O XML não informa a NF-e original'),
      expect.stringContaining('NF-e 8830049'),
    ]);
    expect([...ocorrencia.pendencias.values()]).toEqual([
      { numero: '1700', competencia: '2026-10' },
      { numero: '8830049', competencia: '2026-10' },
    ]);
    const filtro = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(filtro.sql).toContain('"documentos_fiscais_itens"."cfop" in');
    expect(filtro.sql).toContain(
      '"documentos_fiscais"."data_entrada_saida_fiscal"',
    );
    expect(filtro.params).toEqual(
      expect.arrayContaining(['AUTORIZADA', 'ENTRADA', '1202', '2411']),
    );
    expect(filtro.params).not.toContain('5202');
  });

  function prepararDevolucoesIndustria(options?: {
    ambiguo?: boolean;
    terceiros?: boolean;
    mesVenda?: string;
  }) {
    const empresa = '12345678000195';
    const comum = {
      mes: '2026-10',
      tipoDocumento: 'NFE',
      indTotal: '1',
      csosn: '101',
      cstPis: '07',
      cstCofins: '07',
      frete: null,
      seguro: null,
      desconto: null,
      outras: null,
    };
    const entrada = {
      ...comum,
      mesEmissao: '2026-10',
      cfop: '1202',
      emitente: options?.terceiros ? 'comprador' : empresa,
      cnpjCliente: empresa,
      tpNfXml: options?.terceiros ? '1' : '0',
      escrituracaoStatus: 'ESCRITURADO',
    };
    const entradas = [
      {
        ...entrada,
        numero: '2543',
        codigoProduto: '4',
        bruto: '2000.00',
        referencias: [{ tipo: 'NFE', chaveAcesso: 'venda-referenciada' }],
      },
      {
        ...entrada,
        numero: '2543',
        codigoProduto: '2',
        bruto: '1760.00',
        referencias: [{ tipo: 'NFE', chaveAcesso: 'venda-referenciada' }],
      },
      {
        ...entrada,
        numero: '2557',
        codigoProduto: '14',
        bruto: '225.00',
        referencias: null,
      },
      {
        ...entrada,
        numero: '2557',
        codigoProduto: '10',
        bruto: '150.00',
        referencias: null,
      },
    ];
    const venda = {
      ...comum,
      emitente: empresa,
      cfop: '5101',
      cfopXml: '5101',
      situacao: 'AUTORIZADA',
      operacao: 'SAIDA',
      chave: 'venda-referenciada',
    };
    const vendas = [
      { ...venda, codigoProduto: '4', bruto: '2000.00' },
      { ...venda, codigoProduto: '2', bruto: '51754.00' },
      {
        ...venda,
        mes: options?.mesVenda ?? comum.mes,
        codigoProduto: '14',
        bruto: '225.00',
      },
      {
        ...venda,
        mes: options?.mesVenda ?? comum.mes,
        codigoProduto: '10',
        bruto: '150.00',
      },
      ...(options?.ambiguo
        ? [
            {
              ...venda,
              codigoProduto: '14',
              bruto: '1.00',
              cfop: '5102',
              cfopXml: '5102',
            },
          ]
        : []),
    ];
    const consulta = {
      from: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      where: () => ({ orderBy: () => Promise.resolve(entradas) }),
    };
    const select = jest
      .fn()
      .mockReturnValueOnce(consulta)
      .mockReturnValueOnce({
        from: () => ({ where: () => Promise.resolve([]) }),
      });
    const calculador = new SimplesCalculadorService();
    const service = new SimplesNacionalService(
      { db: { select } } as never,
      calculador,
      null!,
      null!,
    );
    Object.defineProperty(service, 'carregarNfesReferenciadas', {
      value: jest.fn().mockResolvedValue(vendas.slice(0, 2)),
    });
    Object.defineProperty(service, 'carregarItensReceitaPeriodo', {
      value: jest.fn().mockResolvedValue(vendas),
    });
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue(vendas),
    });
    return { service, calculador };
  }

  it('abate as duas notas 1202 de 4.135,00 da indústria e mantém base mensal e DAS consistentes', async () => {
    const { service, calculador } = prepararDevolucoesIndustria();
    const ajustes = await service['carregarDevolucoesAte'](
      'empresa',
      '2026-10-31',
    );
    const ajuste = ajustes.porMes.get('2026-10')!;
    expect(ajuste.abatimentos).toEqual(
      new Map([['ANEXO_II:false:false', 413500n]]),
    );
    expect(ajuste.saldo).toBe(0n);
    const ocorrencia = ajustes.ocorrencias.get('2026-10')!;
    expect(ocorrencia.valor).toBe(413500n);
    expect(ocorrencia.pendencias.size).toBe(0);
    expect(
      ocorrencia.classificacoes.filter((item) => item.numero === '2557'),
    ).toEqual([
      {
        numero: '2557',
        codigoProduto: '14',
        valor: '225.00',
        grupo: 'ANEXO_II:false:false',
        origem: 'PRODUTO_PROPRIO_MES',
      },
      {
        numero: '2557',
        codigoProduto: '10',
        valor: '150.00',
        grupo: 'ANEXO_II:false:false',
        origem: 'PRODUTO_PROPRIO_MES',
      },
    ]);
    const atividade = await service['carregarReceitasAtividade'](
      'empresa',
      new Date('2026-10-01'),
      new Date('2026-10-31'),
      true,
      ajuste.abatimentos,
    );
    expect(atividade.grupos).toEqual([
      expect.objectContaining({ anexo: 'ANEXO_II', receita: 4999400n }),
    ]);
    expect(
      await service['carregarReceitasAutomaticasPeriodo'](
        'empresa',
        '2026-10-01',
        '2026-10-01',
        true,
        ajustes.porMes,
      ),
    ).toEqual([{ mes: '2026-10', valor: '49994.00' }]);
    const faixa = SIMPLES_ANEXOS_SEED.find((item) => item.anexo === 'ANEXO_II')!
      .faixas[3];
    const resultado = calculador.calcularItem({
      anexo: 'ANEXO_II',
      receita: '49994.00',
      rbt12: '726665.09',
      segregacao: 'TRIBUTACAO_INTEGRAL',
      excedeuSublimite: false,
      faixa: {
        faixa: 4,
        rbt12De: '720000.01',
        rbt12Ate: '1800000.00',
        aliquotaNominal: faixa.aliquota,
        parcelaDeduzir: faixa.deducao,
        partilha: faixa.partilha,
      },
    });
    expect(resultado.tributosPartilhados).toEqual({
      irpj: '222.82',
      csll: '141.80',
      cofins: '466.31',
      pis: '100.88',
      cpp: '1519.25',
      ipi: '303.85',
      icms: '1296.43',
      iss: '0.00',
    });
    expect(resultado.valorDevido).toBe('4051.34');
  });

  it('não infere por produto quando há vendas na indústria e no comércio para o mesmo código', async () => {
    const { service } = prepararDevolucoesIndustria({ ambiguo: true });
    const ajustes = await service['carregarDevolucoesAte'](
      'empresa',
      '2026-10-31',
    );
    expect(ajustes.porMes.get('2026-10')!.abatimentos).toEqual(
      new Map([['ANEXO_II:false:false', 391000n]]),
    );
    expect([...ajustes.ocorrencias.get('2026-10')!.pendencias.keys()]).toEqual([
      expect.stringContaining('mais de uma segregação'),
    ]);
  });

  it('não compara códigos de produto de devoluções emitidas por terceiros com o catálogo da empresa', async () => {
    const { service } = prepararDevolucoesIndustria({ terceiros: true });
    const ajustes = await service['carregarDevolucoesAte'](
      'empresa',
      '2026-10-31',
    );
    expect(ajustes.porMes.get('2026-10')!.abatimentos).toEqual(
      new Map([['ANEXO_II:false:false', 376000n]]),
    );
    expect([...ajustes.ocorrencias.get('2026-10')!.pendencias.keys()]).toEqual([
      expect.stringContaining('NF-e 2557'),
    ]);
  });

  it('não usa vendas futuras para alterar a classificação da devolução de um mês anterior', async () => {
    const { service } = prepararDevolucoesIndustria({ mesVenda: '2026-11' });
    const ajustes = await service['carregarDevolucoesAte'](
      'empresa',
      '2026-11-30',
    );
    expect(ajustes.porMes.get('2026-10')!.abatimentos).toEqual(
      new Map([['ANEXO_II:false:false', 376000n]]),
    );
    expect(ajustes.porMes.get('2026-10')!.saldo).toBe(37500n);
  });

  it('inclui o CT-e emitido na receita mensal e no Anexo III de transporte', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const cte = {
      documentoId: 'cte-1',
      numeroDocumento: '321',
      mes: '2026-04',
      documentoTotal: '1500.00',
      tipoDocumento: 'CTE',
      cfop: '5353',
      cfopXml: '5353',
      codigoMunicipioOrigem: '3106200',
      revisaoNecessaria: false,
      tpCte: '0',
      bruto: '1500.00',
      frete: null,
      seguro: null,
      outras: null,
      desconto: null,
      indTotal: '1',
      itemListaServico: null,
      cnae: null,
      issRetido: false,
      municipioIncidencia: null,
      municipioPrestador: null,
      csosn: null,
      cstIcms: null,
      cstPis: null,
      cstCofins: null,
    };
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([cte]),
    });

    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-04-01'),
      new Date('2026-04-30'),
    );
    const mensal = await service['carregarReceitasAutomaticasPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-01',
    );

    expect(atividade.pendencias).toEqual([]);
    expect(atividade.receitasTransportePorMunicipio).toEqual([
      {
        codigoMunicipioOrigem: '3106200',
        codigoUfOrigem: '31',
        receita: '1500.00',
      },
    ]);
    expect(atividade.grupos).toEqual([
      expect.objectContaining({
        anexo: 'ANEXO_III',
        transporteCte: true,
        receita: 150000n,
      }),
    ]);
    expect(mensal).toEqual([{ mes: '2026-04', valor: '1500.00' }]);
  });

  it('mantém NFS-e comum e CT-e em grupos distintos do Anexo III', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const base = {
      numeroDocumento: '1',
      indTotal: '1',
      bruto: '1000.00',
      frete: null,
      seguro: null,
      desconto: null,
      outras: null,
      issRetido: false,
      municipioIncidencia: null,
      municipioPrestador: null,
      csosn: null,
      cstIcms: null,
      cstPis: null,
      cstCofins: null,
    };
    Object.defineProperty(service, 'carregarRegrasClassificacao', {
      value: jest
        .fn()
        .mockResolvedValue({ servicos: new Map(), isencoes: new Map() }),
    });
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([
        {
          ...base,
          tipoDocumento: 'NFSE',
          cfop: null,
          cfopXml: null,
          itemListaServico: '1401',
          cnae: '4520001',
        },
        {
          ...base,
          numeroDocumento: '2',
          tipoDocumento: 'CTE',
          cfop: '5353',
          cfopXml: '5353',
          codigoMunicipioOrigem: '3106200',
          revisaoNecessaria: false,
          tpCte: '0',
        },
      ]),
    });
    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-04-01'),
      new Date('2026-04-30'),
    );
    expect(atividade.grupos).toEqual([
      expect.objectContaining({
        anexo: 'ANEXO_III',
        transporteCte: false,
        receita: 100000n,
      }),
      expect.objectContaining({
        anexo: 'ANEXO_III',
        transporteCte: true,
        receita: 100000n,
      }),
    ]);
    expect(atividade.pendencias).toEqual([]);
  });

  it('usa o CFOP ajustado manualmente na base do Simples e nos avisos de fechamento', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const cte = (numero: string, cfopLinha: string, bruto: string) => ({
      documentoId: `cte-${numero}`,
      numeroDocumento: numero,
      mes: '2026-11',
      documentoTotal: bruto,
      tipoDocumento: 'CTE',
      cfop: cfopLinha,
      // A consulta entrega aqui o CFOP efetivo (ajuste manual prevalece).
      cfopXml: cfopLinha,
      codigoMunicipioOrigem: '2919801',
      revisaoNecessaria: false,
      tpCte: '0',
      bruto,
      frete: null,
      seguro: null,
      outras: null,
      desconto: null,
      indTotal: '1',
      itemListaServico: null,
      cnae: null,
      issRetido: false,
      municipioIncidencia: null,
      municipioPrestador: null,
      csosn: null,
      cstIcms: null,
      cstPis: null,
      cstCofins: null,
    });
    const carregar = (linhas: unknown[]) =>
      Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
        value: jest.fn().mockResolvedValue(linhas),
        configurable: true,
      });
    const periodo = [new Date('2026-11-01'), new Date('2026-11-30')] as const;
    carregar([cte('144', '6932', '303.00'), cte('145', '6353', '250.00')]);
    const antes = await service['carregarReceitasAtividade']('c', ...periodo);
    expect(antes.pendencias).toEqual([
      'CFOP 6932 do documento 144 sem classificação segura no Simples. Revise a operação antes de fechar.',
    ]);
    expect(
      consolidarReceitaMensal([
        cte('144', '6932', '303.00'),
        cte('145', '6353', '250.00'),
      ]),
    ).toEqual([expect.objectContaining({ transportes: 25000n })]);
    carregar([cte('144', '6353', '303.00'), cte('145', '6353', '250.00')]);
    const depois = await service['carregarReceitasAtividade']('c', ...periodo);
    expect(depois.pendencias).toEqual([]);
    expect(
      depois.grupos.reduce((total, grupo) => total + grupo.receita, 0n),
    ).toBe(55300n);
    expect(
      consolidarReceitaMensal([
        cte('144', '6353', '303.00'),
        cte('145', '6353', '250.00'),
      ]),
    ).toEqual([expect.objectContaining({ transportes: 55300n })]);
  });
  it('consulta a receita pelo CFOP manual do item e pelo CFOP escriturado do CT-e', async () => {
    const campos: Record<string, unknown>[] = [];
    const cadeia: Record<string, unknown> = {};
    for (const metodo of ['from', 'innerJoin', 'leftJoin', 'where'])
      cadeia[metodo] = jest.fn().mockReturnValue(cadeia);
    cadeia.then = (resolve: (valor: unknown[]) => void) => resolve([]);
    const database = {
      db: {
        select: jest.fn((selecao: Record<string, unknown>) => {
          campos.push(selecao);
          return cadeia;
        }),
      },
    };
    const service = new SimplesNacionalService(
      database as never,
      null!,
      null!,
      null!,
    );
    await service['carregarLinhasReceitaPeriodo'](
      'c',
      '2026-11-01',
      '2026-11-30',
    );
    const dialect = new PgDialect();
    const render = (valor: unknown) => dialect.sqlToQuery(valor as SQL).sql;
    const item = campos.find((selecao) => 'itemListaServico' in selecao)!;
    const cteSelecao = campos.find(
      (selecao) => !('itemListaServico' in selecao),
    )!;
    expect(render(item.cfopXml)).toContain('"cfop_manual"');
    expect(render(item.cfopXml)).toMatch(
      /then "documentos_fiscais_itens"\."cfop"/,
    );
    expect(render(cteSelecao.cfopXml)).toBe(
      '"documentos_fiscais_cte_escrituracao"."cfop"',
    );
  });
  it('compensa anulação na mesma competência e exige revisão de CT-e especial', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const base = {
      documentoId: 'cte-1',
      numeroDocumento: '321',
      mes: '2026-04',
      documentoTotal: '1500.00',
      tipoDocumento: 'CTE',
      cfop: '5353',
      cfopXml: '5353',
      codigoMunicipioOrigem: '3106200',
      revisaoNecessaria: false,
      tpCte: '0',
      bruto: '1500.00',
      frete: null,
      seguro: null,
      outras: null,
      desconto: null,
      indTotal: '1',
      itemListaServico: null,
      cnae: null,
      issRetido: false,
      municipioIncidencia: null,
      municipioPrestador: null,
      csosn: null,
      cstIcms: null,
      cstPis: null,
      cstCofins: null,
    };
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([
        base,
        { ...base, documentoId: 'cte-2', tpCte: '2', bruto: '-500.00' },
        {
          ...base,
          documentoId: 'cte-3',
          revisaoNecessaria: true,
          bruto: '100.00',
        },
      ]),
    });
    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-04-01'),
      new Date('2026-04-30'),
    );
    const mensal = await service['carregarReceitasAutomaticasPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-01',
    );
    expect(atividade.grupos[0].receita).toBe(110000n);
    expect(atividade.receitasTransportePorMunicipio[0].receita).toBe('1100.00');
    expect(atividade.pendencias).toEqual([
      expect.stringContaining('exige revisão'),
    ]);
    expect(mensal).toEqual([{ mes: '2026-04', valor: '1100.00' }]);
  });

  it('pede revisão quando falta o município de início do CT-e', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([
        {
          numeroDocumento: '321',
          tipoDocumento: 'CTE',
          cfop: '5353',
          cfopXml: '5353',
          codigoMunicipioOrigem: null,
          tpCte: '0',
          revisaoNecessaria: false,
          bruto: '100.00',
          indTotal: '1',
        },
      ]),
    });
    const atividade = await service['carregarReceitasAtividade'](
      'cliente',
      new Date('2026-04-01'),
      new Date('2026-04-30'),
    );
    expect(atividade.pendencias).toEqual([
      expect.stringContaining('sem município de início'),
    ]);
  });

  it('consulta apenas CT-e autorizado, escriturável e de saída', async () => {
    let filtro: SQL | undefined;
    const database = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            innerJoin: jest.fn().mockReturnValue({
              where: jest.fn((condition: SQL) => {
                filtro = condition;
                return Promise.resolve([]);
              }),
            }),
          }),
        }),
      },
    };
    const service = new SimplesNacionalService(
      database as never,
      null!,
      null!,
      null!,
    );
    Object.defineProperty(service, 'carregarItensReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([]),
    });
    await service['carregarLinhasReceitaPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-30',
    );
    const query = new PgDialect().sqlToQuery(filtro!);
    expect(query.sql).toContain('escrituravel');
    expect(query.sql).toContain('tipo_operacao_escriturada');
    expect(query.sql).toContain('situacao');
    expect(query.params).toEqual(
      expect.arrayContaining(['cliente', 'CTE', 'AUTORIZADA', true, 'SAIDA']),
    );
  });

  it('apura serviço comum com ISS e transporte com ICMS na mesma competência', async () => {
    const service = new SimplesNacionalService(
      null!,
      new SimplesCalculadorService(),
      null!,
      null!,
    );
    const mock = (name: string, value: unknown) =>
      Object.defineProperty(service, name, {
        value: jest.fn().mockResolvedValue(value),
      });
    mock('buscarClienteSimples', { uf: 'BA', regimeCompetencia: true });
    mock('buscarTabelaVigente', { id: 'tabela' });
    mock('carregarDevolucoesAte', {
      porMes: new Map(),
      ocorrencias: new Map(),
    });
    mock('carregarReceitasMensais', {
      mesesManuais: new Set(),
      rows: [{ mes: '2026-04', receita: '2500.00' }],
      origem: 'DOCUMENTOS_FISCAIS',
    });
    mock('carregarPrimeiraCompetenciaReceita', '2026-04');
    mock('carregarReceitasAtividade', {
      grupos: [
        {
          anexo: 'ANEXO_III',
          segregacao: 'TRIBUTACAO_INTEGRAL',
          deducoes: [],
          receita: 100000n,
          issOutroMunicipio: false,
          transporteCte: false,
        },
        {
          anexo: 'ANEXO_III',
          segregacao: 'TRIBUTACAO_INTEGRAL',
          deducoes: [],
          receita: 150000n,
          issOutroMunicipio: false,
          transporteCte: true,
        },
      ],
      pendencias: [],
    });
    mock('carregarFolha12m', { valor: '0.00', origem: 'FOLHA' });
    mock('carregarBeneficios', []);
    mock('carregarSublimite', { valor: '3600000.00', origem: 'TABELA' });
    mock(
      'carregarAnexosCalculo',
      new Map([
        [
          'ANEXO_III',
          [
            {
              faixa: 1,
              rbt12De: '0.00',
              rbt12Ate: '180000.00',
              aliquotaNominal: '0.0600',
              parcelaDeduzir: '0.00',
              partilha: {
                irpj: '0.0400',
                csll: '0.0350',
                cofins: '0.1282',
                pis: '0.0278',
                cpp: '0.4340',
                ipi: '0.0000',
                icms: '0.0000',
                iss: '0.3350',
              },
            },
          ],
        ],
        [
          'ANEXO_I',
          [
            {
              faixa: 1,
              rbt12De: '0.00',
              rbt12Ate: '180000.00',
              aliquotaNominal: '0.0400',
              parcelaDeduzir: '0.00',
              partilha: {
                irpj: '0.0550',
                csll: '0.0350',
                cofins: '0.1274',
                pis: '0.0276',
                cpp: '0.4150',
                ipi: '0.0000',
                icms: '0.3400',
                iss: '0.0000',
              },
            },
          ],
        ],
      ]),
    );
    mock('auditarReceitasPeriodo', {
      pendencias: [],
      bonificacoesExcluidas: '0.00',
      operacoesSemReceitaExcluidas: '0.00',
    });
    mock('carregarFolhaPeriodo', { valor: '0.00', origem: 'FOLHA' });

    const apuracao = await service['calcular']('cliente', '2026-04');
    expect(apuracao.receita_bruta_mes).toBe('2500.00');
    expect(apuracao.rbt12).toBe('30000.00');
    expect(apuracao.valor_total_das).toBe('140.25');
    expect(apuracao.itens[0].tributos_partilhados).toMatchObject({
      icms: '0.00',
      iss: '20.10',
    });
    expect(apuracao.itens[1].tributos_partilhados).toMatchObject({
      icms: '20.40',
      iss: '0.00',
    });
    expect(apuracao.memoria_calculo.pendencias).toEqual([]);
  });

  it('não reduz receita de NFS-e quando anulações de CT-e excedem os fretes do mês', async () => {
    const service = new SimplesNacionalService(null!, null!, null!, null!);
    const base = {
      documentoId: 'doc',
      numeroDocumento: '1',
      mes: '2026-04',
      documentoTotal: '1000.00',
      cfop: '5353',
      cfopXml: '5353',
      bruto: '1000.00',
      frete: null,
      seguro: null,
      outras: null,
      desconto: null,
      indTotal: '1',
    };
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([
        { ...base, tipoDocumento: 'NFSE', cfop: null, cfopXml: null },
        { ...base, tipoDocumento: 'CTE', tpCte: '2', bruto: '-1500.00' },
      ]),
    });
    const mensal = await service['carregarReceitasAutomaticasPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-01',
    );
    expect(mensal).toEqual([{ mes: '2026-04', valor: '1000.00' }]);
  });

  it('sinaliza CT-e de saída antigo sem linha de escrituração para reprocessamento', async () => {
    const database = {
      db: {
        select: jest.fn((selection: Record<string, unknown>) => {
          const rows =
            'id' in selection
              ? [
                  {
                    id: 'cte-antigo',
                    numero: '77',
                    tipoDocumento: 'CTE',
                    chaveAcesso: 'A'.repeat(44),
                    cteEscrituracaoId: null,
                    cteEscrituravel: null,
                    mes: '2026-04',
                    total: '900.00',
                  },
                ]
              : [];
          const chain = {
            where: jest.fn().mockResolvedValue(rows),
            leftJoin: jest.fn(),
            innerJoin: jest.fn(),
          };
          chain.innerJoin.mockReturnValue(chain);
          chain.leftJoin.mockReturnValue(chain);
          return { from: jest.fn().mockReturnValue(chain) };
        }),
      },
    };
    const service = new SimplesNacionalService(
      database as never,
      null!,
      null!,
      null!,
    );
    Object.defineProperty(service, 'carregarLinhasReceitaPeriodo', {
      value: jest.fn().mockResolvedValue([]),
    });
    const auditoria = await service['auditarReceitasPeriodo'](
      'cliente',
      '2026-04-01',
      '2026-04-30',
      '2026-04',
    );
    expect(auditoria.pendencias).toEqual([
      expect.stringContaining('Reprocesse o XML'),
    ]);
  });
});
