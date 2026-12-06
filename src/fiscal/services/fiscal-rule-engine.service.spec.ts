import {
  especificidadeDaRegra,
  FiscalRuleEngineService,
} from './fiscal-rule-engine.service';
import type { DestinacaoInferida } from './classificacao-destinacao.service';
import {
  CFOP_FINAIS_VEDA_CREDITO,
  cfopVedaCreditoIcms,
} from './decisao-credito';

// Monta um DatabaseService falso cujo select() responde em fila.
// Ordem esperada das consultas no evaluate():
//   1) findMatchingRule  -> lista de regras (order by prioridade)
//   2..n) isCfopAtivo / getCfop -> conforme o caminho tomado
function createEngine(queue: unknown[][], classificacao?: DestinacaoInferida) {
  const q = [...queue];
  const select = jest.fn().mockImplementation(() => {
    const result = q.shift() ?? [];
    // Suporta tanto .where().orderBy() (regras) quanto .where().limit() (cfop).
    const chain = {
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          orderBy: jest.fn().mockResolvedValue(result),
          limit: jest.fn().mockResolvedValue(result),
        }),
      }),
    };
    return chain;
  });
  return new FiscalRuleEngineService(
    { db: { select } } as never,
    classificacao &&
      ({ classificar: jest.fn().mockResolvedValue(classificacao) } as never),
  );
}

describe('FiscalRuleEngineService', () => {
  it('não aplica crédito de ICMS em compra de uso/consumo por destinação', async () => {
    const engine = createEngine([
      [{ codigo: '1556' }], // isCfopAtivo(1556) -> ativo
      [
        {
          codigo: '1556',
          ativo: true,
          categoriaFiscal: 'USO_CONSUMO',
          geraCreditoIcmsPadrao: false,
        },
      ], // getCfop(1556)
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
      destinacaoMercadoria: 'USO_CONSUMO',
    });

    expect(result.cfopEscriturado).toBe('1556');
    expect(result.apropriaCreditoIcms).toBe(false);
    expect(result.origemResolucao).toBe('DESTINACAO_NCM');
  });

  it('marca CIAP e DIFAL em compra interestadual de ativo imobilizado', async () => {
    const engine = createEngine([
      [{ codigo: '2551' }],
      [
        {
          codigo: '2551',
          categoriaFiscal: 'ATIVO_IMOBILIZADO',
          geraCreditoIcmsPadrao: false,
        },
      ],
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '6551',
      destinacaoMercadoria: 'ATIVO_IMOBILIZADO',
    });

    expect(result.cfopEscriturado).toBe('2551');
    expect(result.apropriaCreditoIcms).toBe(false);
    expect(result.exigeCiap).toBe(true);
    expect(result.exigeDifalEntrada).toBe(true);
  });

  it('credita ICMS em compra para revenda por destinação', async () => {
    const engine = createEngine([
      [{ codigo: '1102' }],
      [
        {
          codigo: '1102',
          categoriaFiscal: 'COMPRA_REVENDA',
          geraCreditoIcmsPadrao: true,
        },
      ],
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
      destinacaoMercadoria: 'REVENDA',
    });

    expect(result.cfopEscriturado).toBe('1102');
    expect(result.apropriaCreditoIcms).toBe(true);
  });

  it('aplica regra do cliente com prioridade sobre a global', async () => {
    const engine = createEngine([
      [
        {
          id: 'g1',
          clienteId: null,
          prioridade: 10,
          nomeRegra: 'Global',
          cfopOrigem: '5102',
          cfopDestino: '1102',
          apropriaCreditoIcms: true,
          apropriaCreditoIpi: false,
          exigeCiap: false,
          exigeDifalEntrada: false,
        },
        {
          id: 'c1r',
          clienteId: 'c1',
          prioridade: 50,
          nomeRegra: 'Cliente X - tudo uso/consumo',
          cfopOrigem: '5102',
          cfopDestino: '1556',
          apropriaCreditoIcms: false,
          apropriaCreditoIpi: false,
          exigeCiap: false,
          exigeDifalEntrada: false,
        },
      ],
      // getCfop(1556) do buildFromRule
      [
        {
          codigo: '1556',
          ativo: true,
          categoriaFiscal: 'USO_CONSUMO',
          geraCreditoIcmsPadrao: false,
        },
      ],
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
    });

    expect(result.regraAplicadaId).toBe('c1r');
    expect(result.cfopEscriturado).toBe('1556');
    expect(result.apropriaCreditoIcms).toBe(false);
    expect(result.origemResolucao).toBe('REGRA_CLIENTE');
  });

  it('sinaliza PENDENTE_CLASSIFICACAO quando não há correspondência segura', async () => {
    const engine = createEngine([
      [], // sem regras
      [], // isCfopAtivo(cfopXml) -> inativo/inexistente
      [], // isCfopAtivo(convertido) -> inexistente
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5999',
    });

    expect(result.pendenteClassificacao).toBe(true);
    expect(result.origemResolucao).toBe('PENDENTE_CLASSIFICACAO');
    expect(result.cfopEscriturado).toBe('1949');
    expect(result.cfopSugerido).toBe('1999');
  });
});

describe('resolução contextual segura', () => {
  const perfilRevenda: DestinacaoInferida = {
    destinacao: 'REVENDA',
    confianca: 0.65,
    origem: 'NCM_PERFIL',
    justificativa: 'Perfil comercial',
    requerConfirmacao: true,
  };

  it.each([
    ['5405', '60', undefined, '1403'],
    ['6404', undefined, '500', '2403'],
  ])(
    'aplica a equivalência ativa de %s em revenda com retenção anterior',
    async (cfopXml, cstIcmsXml, csosnXml, cfop) => {
      const engine = createEngine(
        [
          [],
          [],
          [{ id: 'global-st' }],
          [
            {
              codigo: cfop,
              ativo: true,
              categoriaFiscal: 'COMPRA_REVENDA',
              geraCreditoIcmsPadrao: true,
            },
          ],
        ],
        perfilRevenda,
      );
      const result = await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'ENTRADA',
        cfopXml,
        cstIcmsXml,
        csosnXml,
      });
      expect(result).toMatchObject({
        cfopEscriturado: cfop,
        origemResolucao: 'EQUIVALENCIA',
        pendenteClassificacao: false,
        apropriaCreditoIcms: false,
      });
    },
  );

  it.each([
    { classificacao: perfilRevenda, cst: '60', equivalencia: [] },
    {
      classificacao: { ...perfilRevenda, confianca: 0.45 },
      cst: '60',
      equivalencia: [{ id: 'global-st' }],
    },
    {
      classificacao: perfilRevenda,
      cst: '00',
      equivalencia: [{ id: 'global-st' }],
    },
    {
      classificacao: { ...perfilRevenda, destinacao: null },
      cst: '60',
      equivalencia: [{ id: 'global-st' }],
    },
  ])(
    'mantém a revisão de 5405 quando faltam evidências concordantes',
    async ({ classificacao, cst, equivalencia }) => {
      const engine = createEngine(
        [[], [], equivalencia, [{ codigo: '1403', ativo: true }]],
        classificacao,
      );
      const result = await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'ENTRADA',
        cfopXml: '5405',
        cstIcmsXml: cst,
      });
      expect(result.pendenteClassificacao).toBe(true);
    },
  );

  it.each([
    ['REVENDA', '5102', '60', '1403'],
    ['INDUSTRIALIZACAO', '6101', '10', '2401'],
    ['USO_CONSUMO', '5102', '30', '1407'],
    ['USO_CONSUMO', '5405', '60', '1407'],
    ['ATIVO_IMOBILIZADO', '6102', '70', '2406'],
    ['REVENDA', '7102', '00', '3102'],
    ['INDUSTRIALIZACAO', '7101', '00', '3101'],
  ])(
    'resolve %s a partir de %s CST %s como %s',
    async (destinacao, cfopXml, cst, esperado) => {
      const engine = createEngine([
        [{ codigo: esperado }],
        [
          {
            codigo: esperado,
            ativo: true,
            categoriaFiscal:
              destinacao === 'ATIVO_IMOBILIZADO'
                ? 'ATIVO_IMOBILIZADO'
                : 'COMPRA_REVENDA',
            geraCreditoIcmsPadrao: true,
          },
        ],
      ]);
      const result = await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'ENTRADA',
        cfopXml,
        cstIcmsXml: cst,
        destinacaoMercadoria: destinacao as 'REVENDA',
      });
      expect(result.cfopEscriturado).toBe(esperado);
      if (cst !== '00') expect(result.apropriaCreditoIcms).toBe(false);
      if (destinacao === 'ATIVO_IMOBILIZADO')
        expect(result.exigeCiap).toBe(true);
      expect(result.classificacao?.origem).toBe('MANUAL');
    },
  );
  it.each(['5910', '5901', '5202', '5152', '5656'])(
    'não transforma operação especial %s em compra',
    async (cfopXml) => {
      const result = await createEngine([]).evaluate({
        clienteId: 'c1',
        cfopXml,
        tipoOperacaoEscriturada: 'ENTRADA',
        destinacaoMercadoria: 'REVENDA',
      });
      expect(result).toMatchObject({
        cfopEscriturado: cfopXml,
        pendenteClassificacao: true,
        bloqueiaFallback: true,
      });
    },
  );
  it('não converte ST em uma importação genérica sem revisão', async () => {
    expect(
      await createEngine([]).evaluate({
        clienteId: 'c1',
        cfopXml: '7102',
        tipoOperacaoEscriturada: 'ENTRADA',
        destinacaoMercadoria: 'REVENDA',
        csosnXml: '500',
      }),
    ).toMatchObject({
      pendenteClassificacao: true,
      apropriaCreditoIcms: false,
    });
  });
  it('impede regra com destino inativo', async () => {
    const engine = createEngine([
      [{ clienteId: 'c1', cfopDestino: '1102', prioridade: 1 }],
      [{ codigo: '1102', ativo: false }],
    ]);
    expect(
      await engine.evaluate({
        clienteId: 'c1',
        cfopXml: '5102',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).toMatchObject({ bloqueiaFallback: true, pendenteClassificacao: true });
  });
  it('mantém baixa confiança pendente apesar da equivalência linear existir', async () => {
    const classify = jest.fn().mockResolvedValue({
      destinacao: 'REVENDA',
      confianca: 0.65,
      origem: 'NCM_PERFIL',
      justificativa: 'Confirmar uso',
      requerConfirmacao: true,
    });
    const db = {
      select: () => ({
        from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }),
      }),
    };
    const engine = new FiscalRuleEngineService(
      { db } as never,
      { classificar: classify } as never,
    );
    expect(
      await engine.evaluate({
        clienteId: 'c1',
        cfopXml: '5102',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).toMatchObject({
      pendenteClassificacao: true,
      classificacao: { confianca: 0.65 },
    });
  });
});

// O simulador (RegrasFiscaisService.simular → FiscalRuleEngineService.evaluate)
// e a apuração/builder DEVEM vedar crédito pelos MESMOS CFOPs (R3.3, R7.1). Esta
// suíte prova que o motor de regras deriva a vedação da fonte única
// `cfopVedaCreditoIcms` (decisao-credito.ts), sem regex privada duplicada.
describe('vedação de crédito por CFOP compartilhada simulador ↔ apuração (R3.3)', () => {
  it.each(CFOP_FINAIS_VEDA_CREDITO.map((final) => `1${final}`))(
    'não credita ICMS via regra quando o CFOP de destino %s veda crédito',
    async (cfopDestino) => {
      // Sanidade: a fonte única realmente veda esse CFOP.
      expect(cfopVedaCreditoIcms(cfopDestino)).toBe(true);

      const engine = createEngine([
        [
          {
            id: 'r1',
            clienteId: 'c1',
            prioridade: 10,
            nomeRegra: 'Regra que aponta CFOP vedado',
            cfopOrigem: '5102',
            cfopDestino,
            // Regra tenta apropriar; a vedação por CFOP tem de prevalecer,
            // exatamente como no builder/apuração.
            apropriaCreditoIcms: true,
            apropriaCreditoIpi: false,
            exigeCiap: false,
            exigeDifalEntrada: false,
          },
        ],
        [
          {
            codigo: cfopDestino,
            ativo: true,
            categoriaFiscal: 'USO_CONSUMO',
            // Mesmo com o catálogo permitindo crédito, o CFOP vedado corta.
            geraCreditoIcmsPadrao: true,
          },
        ],
      ]);

      const result = await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'ENTRADA',
        cfopXml: '5102',
      });

      expect(result.cfopEscriturado).toBe(cfopDestino);
      expect(result.apropriaCreditoIcms).toBe(false);
    },
  );

  it.each(CFOP_FINAIS_VEDA_CREDITO.map((final) => `1${final}`))(
    'não credita ICMS via catálogo (MANTIDO) quando o CFOP %s veda crédito',
    async (cfop) => {
      expect(cfopVedaCreditoIcms(cfop)).toBe(true);

      const engine = createEngine([
        [], // sem regras
        [], // sem equivalência da empresa
        [{ codigo: cfop }], // isCfopAtivo(cfop) -> ativo
        [
          {
            codigo: cfop,
            ativo: true,
            categoriaFiscal: 'USO_CONSUMO',
            geraCreditoIcmsPadrao: true,
          },
        ], // getCfop(cfop)
      ]);

      const result = await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'ENTRADA',
        cfopXml: cfop,
      });

      expect(result.origemResolucao).toBe('MANTIDO');
      expect(result.cfopEscriturado).toBe(cfop);
      expect(result.apropriaCreditoIcms).toBe(false);
    },
  );

  it('credita ICMS quando o CFOP NÃO é vedado pela fonte única (1102)', async () => {
    // Espelha o caso positivo do builder/decisão pura (1102 credita).
    expect(cfopVedaCreditoIcms('1102')).toBe(false);

    const engine = createEngine([
      [], // sem regras
      [{ codigo: '1102' }],
      [
        {
          codigo: '1102',
          ativo: true,
          categoriaFiscal: 'COMPRA_REVENDA',
          geraCreditoIcmsPadrao: true,
        },
      ],
    ]);

    const result = await engine.evaluate({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '1102',
    });

    expect(result.apropriaCreditoIcms).toBe(true);
  });
});

describe('motivos estruturados do motor de regras', () => {
  const regraBase = {
    clienteId: 'c1',
    ativo: true,
    prioridade: 10,
    tipoOperacaoOrigem: null,
    cfopOrigem: '5102',
    ncm: null,
    cstIcmsOrigem: null,
    csosnOrigem: null,
    fornecedorCnpjCpf: null,
    ufOrigem: null,
    destinacaoMercadoria: null,
    cstIcmsDestino: null,
    csosnDestino: null,
    cstPisDestino: null,
    cstCofinsDestino: null,
    apropriaCreditoIcms: true,
    apropriaCreditoIpi: false,
    exigeCiap: false,
    exigeDifalEntrada: false,
    nomeRegra: 'r',
  };
  const catalogo = (codigo: string) => ({
    codigo,
    ativo: true,
    categoriaFiscal: 'REVENDA',
    geraCreditoIcmsPadrao: true,
  });
  const entrada = {
    clienteId: 'c1',
    tipoOperacaoEscriturada: 'ENTRADA' as const,
    cfopXml: '5102',
  };

  it('regras de mesma prioridade e escopo com resultados diferentes viram REGRA_CONFLITANTE', async () => {
    const engine = createEngine([
      [
        { ...regraBase, id: 'a', cfopDestino: '1102' },
        { ...regraBase, id: 'b', cfopDestino: '1556' },
      ],
      [catalogo('1102')],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r.pendenteClassificacao).toBe(true);
    expect(r.motivosRevisao).toEqual(['REGRA_CONFLITANTE']);
    expect(r.cfopEscriturado).toBe('1102');
  });

  it('prioridades diferentes não são conflito: a de maior prioridade decide', async () => {
    const engine = createEngine([
      [
        { ...regraBase, id: 'a', cfopDestino: '1102' },
        { ...regraBase, id: 'b', cfopDestino: '1556', prioridade: 20 },
      ],
      [catalogo('1102')],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r.pendenteClassificacao).toBe(false);
    expect(r.motivosRevisao).toBeUndefined();
  });

  it('regras idênticas no resultado não conflitam', async () => {
    const engine = createEngine([
      [
        { ...regraBase, id: 'a', cfopDestino: '1102' },
        { ...regraBase, id: 'b', cfopDestino: '1102' },
      ],
      [catalogo('1102')],
    ]);
    expect((await engine.evaluate(entrada)).pendenteClassificacao).toBe(false);
  });

  it('regra que aponta para CFOP inativo vira REGRA_INATIVA', async () => {
    const engine = createEngine([
      [{ ...regraBase, id: 'a', cfopDestino: '1102' }],
      [{ ...catalogo('1102'), ativo: false }],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r.pendenteClassificacao).toBe(true);
    expect(r.motivosRevisao).toEqual(['REGRA_INATIVA']);
  });

  it('sem regra nem equivalência segura vira CLASSIFICACAO_PENDENTE', async () => {
    const engine = createEngine([[], [], [], []]);
    const r = await engine.evaluate({ ...entrada, cfopXml: '5949' });
    expect(r.pendenteClassificacao).toBe(true);
    expect(r.motivosRevisao).toEqual(
      expect.arrayContaining(['CLASSIFICACAO_PENDENTE']),
    );
  });
});

describe('hierarquia de precedência aprovada em 05/12/2026', () => {
  const base = {
    ativo: true,
    prioridade: 10,
    tipoOperacaoOrigem: null,
    cfopOrigem: null,
    ncm: null,
    cstIcmsOrigem: null,
    csosnOrigem: null,
    fornecedorCnpjCpf: null,
    ufOrigem: null,
    destinacaoMercadoria: null,
    cstIcmsDestino: null,
    csosnDestino: null,
    cstPisDestino: null,
    cstCofinsDestino: null,
    apropriaCreditoIcms: true,
    apropriaCreditoIpi: false,
    exigeCiap: false,
    exigeDifalEntrada: false,
    nomeRegra: 'r',
  };
  const empresa = (o: Record<string, unknown>) => ({
    ...base,
    clienteId: 'c1',
    ...o,
  });
  const global = (o: Record<string, unknown>) => ({
    ...base,
    clienteId: null,
    ...o,
  });
  const catalogo = (codigo: string) => ({
    codigo,
    ativo: true,
    categoriaFiscal: 'REVENDA',
    geraCreditoIcmsPadrao: true,
  });
  const entrada = {
    clienteId: 'c1',
    tipoOperacaoEscriturada: 'ENTRADA' as const,
    cfopXml: '5102',
    ncm: '84713012',
    emitenteCnpjCpf: '98765432000110',
    emitenteUf: 'SP',
  };

  it('equivalência da empresa vence a regra global', async () => {
    const engine = createEngine([
      [global({ id: 'g', cfopOrigem: '5102', cfopDestino: '1556' })],
      [{ id: 'e', cfopOrigem: '5102', cfopDestino: '1102', clienteId: 'c1' }],
      [catalogo('1102')],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r).toMatchObject({
      cfopEscriturado: '1102',
      origemResolucao: 'EQUIVALENCIA',
      pendenteClassificacao: false,
    });
    expect(r.motivoResolucao).toContain('antes das regras globais');
  });

  it('regra da empresa vence a equivalência da empresa', async () => {
    const engine = createEngine([
      [empresa({ id: 'r', cfopOrigem: '5102', cfopDestino: '1556' })],
      [{ ...catalogo('1556'), categoriaFiscal: 'USO_CONSUMO' }],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r).toMatchObject({
      cfopEscriturado: '1556',
      origemResolucao: 'REGRA_CLIENTE',
    });
  });

  it('sem regra da empresa nem equivalência, a regra global decide', async () => {
    const engine = createEngine([
      [global({ id: 'g', cfopOrigem: '5102', cfopDestino: '1102' })],
      [],
      [catalogo('1102')],
    ]);
    expect(await engine.evaluate(entrada)).toMatchObject({
      cfopEscriturado: '1102',
      origemResolucao: 'REGRA_GLOBAL',
    });
  });

  it('na saída, a equivalência da empresa também vem antes da regra global', async () => {
    const engine = createEngine([
      [global({ id: 'g', cfopOrigem: '1202', cfopDestino: '5949' })],
      [{ id: 'e', cfopOrigem: '1202', cfopDestino: '5202', clienteId: 'c1' }],
      [catalogo('5202')],
    ]);
    expect(
      await engine.evaluate({
        clienteId: 'c1',
        tipoOperacaoEscriturada: 'SAIDA',
        cfopXml: '1202',
      }),
    ).toMatchObject({
      cfopEscriturado: '5202',
      origemResolucao: 'EQUIVALENCIA',
    });
  });

  it('conflito de mesma prioridade: vence a regra com mais critérios, sem revisão', async () => {
    const engine = createEngine([
      [
        empresa({ id: 'a', cfopOrigem: '5102', cfopDestino: '1556' }),
        empresa({
          id: 'b',
          cfopOrigem: '5102',
          ncm: '84713012',
          fornecedorCnpjCpf: '98765432000110',
          cfopDestino: '1102',
        }),
      ],
      [catalogo('1102')],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r).toMatchObject({
      cfopEscriturado: '1102',
      pendenteClassificacao: false,
    });
    expect(r.motivosRevisao).toBeUndefined();
    expect(r.motivoResolucao).toContain('mais específica');
  });

  it('mesma prioridade e mesma especificidade com resultados diferentes continua REGRA_CONFLITANTE', async () => {
    const engine = createEngine([
      [
        empresa({
          id: 'a',
          cfopOrigem: '5102',
          ncm: '84713012',
          cfopDestino: '1556',
        }),
        empresa({
          id: 'b',
          cfopOrigem: '5102',
          ufOrigem: 'SP',
          cfopDestino: '1102',
        }),
      ],
      [{ ...catalogo('1556'), categoriaFiscal: 'USO_CONSUMO' }],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r.pendenteClassificacao).toBe(true);
    expect(r.motivosRevisao).toEqual(['REGRA_CONFLITANTE']);
  });

  it('prioridade continua mandando: regra mais ampla de prioridade maior vence a mais específica, sem conflito', async () => {
    const engine = createEngine([
      [
        empresa({ id: 'a', prioridade: 1, cfopDestino: '1556' }),
        empresa({
          id: 'b',
          prioridade: 50,
          cfopOrigem: '5102',
          ncm: '84713012',
          cfopDestino: '1102',
        }),
      ],
      [{ ...catalogo('1556'), categoriaFiscal: 'USO_CONSUMO' }],
    ]);
    const r = await engine.evaluate(entrada);
    expect(r).toMatchObject({
      cfopEscriturado: '1556',
      pendenteClassificacao: false,
    });
  });

  it('regraDaEmpresaDecide só reconhece regra da própria empresa que casa com o item', async () => {
    const saida = {
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'SAIDA' as const,
      cfopXml: '1411',
    };
    await expect(
      createEngine([
        [global({ id: 'g', cfopOrigem: '1411', cfopDestino: '5949' })],
      ]).regraDaEmpresaDecide(saida),
    ).resolves.toBe(false);
    await expect(
      createEngine([
        [empresa({ id: 'e', cfopOrigem: '1202', cfopDestino: '5202' })],
      ]).regraDaEmpresaDecide(saida),
    ).resolves.toBe(false);
    await expect(
      createEngine([
        [empresa({ id: 'e', cfopOrigem: '1411', cfopDestino: '5413' })],
      ]).regraDaEmpresaDecide(saida),
    ).resolves.toBe(true);
  });

  it('com regrasCache, as regras da empresa são lidas uma vez na execução', async () => {
    const regras = [
      empresa({ id: 'e', cfopOrigem: '1411', cfopDestino: '5413' }),
    ];
    const engine = createEngine([regras]);
    const select = (
      engine as unknown as { database: { db: { select: jest.Mock } } }
    ).database.db.select;
    const regrasCache = new Map();
    const saida = {
      regrasCache,
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'SAIDA' as const,
      cfopXml: '1411',
    };
    await expect(engine.regraDaEmpresaDecide(saida)).resolves.toBe(true);
    await expect(engine.regraDaEmpresaDecide(saida)).resolves.toBe(true);
    expect(select).toHaveBeenCalledTimes(1);
    expect(regrasCache.has('c1')).toBe(true);
  });
  it('a especificidade conta só CFOP, NCM, fornecedor, UF e destinação', () => {
    expect(
      especificidadeDaRegra({
        cfopOrigem: '5102',
        ncm: '84713012',
        fornecedorCnpjCpf: '98765432000110',
        ufOrigem: 'SP',
        destinacaoMercadoria: 'REVENDA',
      }),
    ).toBe(5);
    expect(
      especificidadeDaRegra({
        cfopOrigem: null,
        ncm: '',
        fornecedorCnpjCpf: null,
        ufOrigem: null,
        destinacaoMercadoria: null,
      }),
    ).toBe(0);
    // CST de origem e tipo de operação filtram a regra, mas não pesam no desempate.
    expect(
      especificidadeDaRegra({
        ...base,
        cstIcmsOrigem: '00',
        tipoOperacaoOrigem: 'ENTRADA',
      } as never),
    ).toBe(0);
  });
});
