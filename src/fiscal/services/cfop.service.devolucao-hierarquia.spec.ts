import { CfopService } from './cfop.service';

/**
 * Posição da compra referenciada nas devoluções (decisão de 05/12/2026):
 * logo depois da regra da empresa, antes da equivalência da empresa, da regra
 * global e das demais correspondências.
 */
function servico(opcoes: {
  regraDaEmpresa: boolean;
  motor?: Record<string, unknown>;
}) {
  const ruleEngine = {
    regraDaEmpresaDecide: jest.fn().mockResolvedValue(opcoes.regraDaEmpresa),
    evaluateManualCfop: jest.fn((codigo: string) =>
      Promise.resolve({
        cfopEscriturado: codigo,
        apropriaCreditoIcms: false,
        apropriaCreditoIpi: false,
        exigeCiap: false,
        exigeDifalEntrada: false,
      }),
    ),
    evaluate: jest.fn().mockResolvedValue({
      // O que o motor decidiria por regra global ou equivalência.
      cfopEscriturado: '5949',
      apropriaCreditoIcms: false,
      apropriaCreditoIpi: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
      pendenteClassificacao: false,
      origemResolucao: 'REGRA_GLOBAL',
      motivoResolucao: 'Regra global aplicada.',
      ...opcoes.motor,
    }),
  };
  return {
    service: new CfopService({} as never, ruleEngine as never),
    ruleEngine,
  };
}

const devolucao = {
  clienteId: 'c1',
  tipoOperacaoEscriturada: 'SAIDA' as const,
  cfopXml: '1411',
  compraReferenciada: { cfop: '1403', destinacaoSugerida: null },
};

describe('compra referenciada na hierarquia das devoluções', () => {
  it('compra confirmada vence a regra global e a equivalência: o motor nem é consultado', async () => {
    const { service, ruleEngine } = servico({ regraDaEmpresa: false });
    const r = await service.resolverCfopEquivalenteDetalhado(devolucao);
    expect(r).toMatchObject({
      cfop: '5411',
      revisaoNecessaria: false,
      origemResolucao: 'EQUIVALENCIA',
    });
    expect(r.motivoResolucao).toContain('compra referenciada (1403)');
    expect(ruleEngine.evaluate).not.toHaveBeenCalled();
  });

  it('regra da empresa continua acima da compra referenciada', async () => {
    const { service, ruleEngine } = servico({
      regraDaEmpresa: true,
      motor: { cfopEscriturado: '5413', origemResolucao: 'REGRA_CLIENTE' },
    });
    const r = await service.resolverCfopEquivalenteDetalhado(devolucao);
    expect(r).toMatchObject({ cfop: '5413', origemResolucao: 'REGRA_CLIENTE' });
    expect(ruleEngine.evaluate).toHaveBeenCalled();
    // As duas consultas compartilham o cache: as regras são lidas uma vez.
    const [[decide]] = ruleEngine.regraDaEmpresaDecide.mock.calls as Array<
      [{ regrasCache?: unknown }]
    >;
    const [[avaliacao]] = ruleEngine.evaluate.mock.calls as Array<
      [{ regrasCache?: unknown }]
    >;
    expect(decide.regrasCache).toBeInstanceOf(Map);
    expect(avaliacao.regrasCache).toBe(decide.regrasCache);
  });

  it('interestadual: compra 2403 confirma 6411', async () => {
    const { service } = servico({ regraDaEmpresa: false });
    await expect(
      service.resolverCfopEquivalenteDetalhado({
        ...devolucao,
        cfopXml: '2410',
        compraReferenciada: { cfop: '2403', destinacaoSugerida: null },
      }),
    ).resolves.toMatchObject({ cfop: '6411' });
  });

  it.each([
    ['sem compra localizada', null],
    [
      'compra pendente (provisório 1949)',
      { cfop: '1949', destinacaoSugerida: null },
    ],
    ['compra de outra abrangência', { cfop: '2403', destinacaoSugerida: null }],
  ])('%s: segue a hierarquia normal pelo motor', async (_nome, compra) => {
    const { service, ruleEngine } = servico({ regraDaEmpresa: false });
    const r = await service.resolverCfopEquivalenteDetalhado({
      ...devolucao,
      compraReferenciada: compra,
    });
    expect(ruleEngine.evaluate).toHaveBeenCalled();
    expect(r.origemResolucao).toBe('REGRA_GLOBAL');
  });

  it('entrada não usa a compra referenciada', async () => {
    const { service, ruleEngine } = servico({
      regraDaEmpresa: false,
      motor: { cfopEscriturado: '1102', origemResolucao: 'EQUIVALENCIA' },
    });
    await service.resolverCfopEquivalenteDetalhado({
      ...devolucao,
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
    });
    expect(ruleEngine.regraDaEmpresaDecide).not.toHaveBeenCalled();
    expect(ruleEngine.evaluate).toHaveBeenCalled();
  });
});
