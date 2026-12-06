import { CfopService } from './cfop.service';

describe('CfopService', () => {
  it.each([
    [
      'terceiro emitindo saída para o cliente',
      '98765432000110',
      '1',
      '12345678000195',
      'ENTRADA',
    ],
    [
      'fornecedor recebendo devolução do cliente',
      '98765432000110',
      '0',
      '12.345.678/0001-95',
      'SAIDA',
    ],
    [
      'terceiro emitindo entrada sem o cliente como contraparte',
      '98765432000110',
      '0',
      '98765432000110',
      'ENTRADA',
    ],
    [
      'documento próprio de entrada',
      '12345678000195',
      '0',
      '98765432000110',
      'ENTRADA',
    ],
    [
      'documento próprio de saída',
      '12345678000195',
      '1',
      '98765432000110',
      'SAIDA',
    ],
  ])(
    'classifica %s corretamente',
    (_scenario, emitente, tpNfXml, destinatario, expected) => {
      const service = new CfopService({} as never, {} as never);

      expect(
        service.determinarTipoOperacaoEscriturada(
          '12.345.678/0001-95',
          emitente,
          tpNfXml,
          destinatario,
        ),
      ).toBe(expected);
    },
  );

  it('devolução sem compra referenciada é REFERENCIA_PENDENTE e com compra sem destinação é DESTINACAO_AMBIGUA', async () => {
    const semCompra = await createServiceWithQueryResults(
      [[], []],
      null,
    ).resolverCfopEquivalenteDetalhado({
      clienteId: 'cliente-1',
      tipoOperacaoEscriturada: 'SAIDA',
      cfopXml: '1202',
    });
    expect(semCompra).toMatchObject({
      revisaoNecessaria: true,
      motivosRevisao: ['REFERENCIA_PENDENTE', 'CFOP_SAIDA_PENDENTE'],
    });
    const comCompra = await createServiceWithQueryResults(
      [[], []],
      null,
    ).resolverCfopEquivalenteDetalhado({
      clienteId: 'cliente-1',
      tipoOperacaoEscriturada: 'SAIDA',
      cfopXml: '1202',
      compraReferenciada: { cfop: '1949', destinacaoSugerida: null },
    });
    expect(comCompra).toMatchObject({
      revisaoNecessaria: true,
      motivosRevisao: ['DESTINACAO_AMBIGUA', 'CFOP_SAIDA_PENDENTE'],
    });
  });
  it.each([
    ['1201', '1102', '5202'],
    ['1202', '1101', '5201'],
    ['1202', '1102', '5202'],
    ['2202', '2102', '6202'],
    ['2410', '2403', '6411'],
    ['1411', '1403', '5411'],
    ['1411', '1407', '5413'],
    ['1202', '1126', '5210'],
    ['2202', '2128', '6210'],
  ])(
    'classifica %s com a compra confirmada %s como %s',
    async (cfopXml, compra, esperado) => {
      const service = createServiceWithQueryResults([[], []], {
        cfopEscriturado: esperado,
      });
      const result = await service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        tipoOperacaoEscriturada: 'SAIDA',
        cfopXml,
        compraReferenciada: { cfop: compra, destinacaoSugerida: null },
      });
      expect(result).toMatchObject({
        cfop: esperado,
        origemResolucao: 'EQUIVALENCIA',
        revisaoNecessaria: false,
      });
    },
  );

  it.each([
    ['5405', true, '1403', false, '1403'],
    ['1403', false, '1407', false, '1407'],
    ['1403', false, '5405', true, null],
  ])(
    'prioriza a classificação da compra recalculada no mesmo lote',
    async (
      cfopAnterior,
      revisaoAnterior,
      cfop,
      revisaoNecessaria,
      esperado,
    ) => {
      const chave = '1'.repeat(44);
      const select = jest.fn().mockReturnValue({
        from: () => ({
          innerJoin: () => ({
            where: () =>
              Promise.resolve([
                {
                  id: 'item-compra',
                  chaveAcesso: chave,
                  codigoProduto: 'PROD-1',
                  cfop: cfopAnterior,
                  revisao: revisaoAnterior,
                  destinacaoInferida: null,
                },
              ]),
          }),
        }),
      });
      const service = new CfopService({ db: { select } } as never, {} as never);
      const compras = await service.carregarCompraReferenciada({
        clienteId: 'cliente-1',
        clienteCnpjCpf: '12345678000195',
        emitenteCnpjCpf: '98765432000110',
        documentosReferenciados: [{ tipo: 'NFE', chaveAcesso: chave }],
        itensRecalculados: new Map([
          [
            'item-compra',
            { cfop, revisaoNecessaria, origemResolucao: 'REGRA_CLIENTE' },
          ],
        ]),
      });
      expect(compras?.get('PROD-1')).toEqual({
        cfop: esperado,
        destinacaoSugerida: null,
      });
    },
  );

  it('mantém 1202 no XML e sinaliza 5202 para revisão quando a revenda ainda é inferida', async () => {
    const service = createServiceWithQueryResults([[], []]);
    jest
      .spyOn(service, 'carregarCompraReferenciada')
      .mockResolvedValue(
        new Map([['PROD-1', { cfop: null, destinacaoSugerida: 'REVENDA' }]]),
      );
    const result = await service.prepararItensEscrituracao({
      clienteId: 'cliente-1',
      clienteCnpjCpf: '12345678000195',
      emitenteCnpjCpf: '98765432000110',
      destinatarioCnpjCpf: '12345678000195',
      tpNfXml: '0',
      itens: [{ numeroItem: 1, codigoProduto: 'PROD-1', cfop: '1202' }],
    });
    expect(result.tipoOperacaoEscriturada).toBe('SAIDA');
    expect(result.itens[0]).toMatchObject({
      cfopXml: '1202',
      cfop: '5949',
      tipoOperacaoEscriturada: 'SAIDA',
      cfopRevisaoNecessaria: true,
    });
    expect(result.revisoes[0]).toMatchObject({
      cfopXml: '1202',
      cfopSugerido: '5202',
      motivo: 'CFOP_SAIDA_PENDENTE',
    });
  });

  it('exige revisão quando não há compra utilizável, mesmo que exista um CFOP de mesmo sufixo', async () => {
    const service = createServiceWithQueryResults([
      [],
      [],
      [{ codigo: '6202' }],
    ]);
    const result = await service.resolverCfopEquivalenteDetalhado({
      clienteId: 'cliente-1',
      tipoOperacaoEscriturada: 'SAIDA',
      cfopXml: '2202',
    });
    expect(result).toMatchObject({
      cfop: '6949',
      revisaoNecessaria: true,
      motivosRevisao: ['REFERENCIA_PENDENTE', 'CFOP_SAIDA_PENDENTE'],
    });
    expect(result.cfopSugerido).toBeUndefined();
  });

  it('prioriza a equivalência customizada do cliente', async () => {
    const service = createServiceWithQueryResults([
      [{ cfopDestino: '1403' }],
      [{ codigo: '1403' }],
    ]);

    await expect(
      service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml: '5405',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).resolves.toEqual({
      cfop: '1403',
      revisaoNecessaria: false,
      origemResolucao: 'CLIENTE',
    });
  });

  it.each([
    ['5405', '1949'],
    ['6404', '2949'],
    ['6405', '2949'],
  ])(
    'não espelha %s para um CFOP de compra na falta de equivalência',
    async (cfopXml, provisorio) => {
      const service = createServiceWithQueryResults([
        [],
        [],
        [{ codigo: '1405' }],
      ]);
      const result = await service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml,
        tipoOperacaoEscriturada: 'ENTRADA',
      });
      expect(result).toMatchObject({
        cfop: provisorio,
        revisaoNecessaria: true,
      });
    },
  );

  it('usa a equivalência global quando não há regra do cliente', async () => {
    const service = createServiceWithQueryResults([
      [],
      [{ cfopDestino: '1102' }],
      [{ codigo: '1102' }],
    ]);

    await expect(
      service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml: '5102',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).resolves.toMatchObject({
      cfop: '1102',
      origemResolucao: 'GLOBAL',
    });
  });

  it.each([
    ['5102', '1102'],
    ['6102', '2102'],
  ])('converte %s para %s pelo algoritmo padrão', async (cfopXml, expected) => {
    const service = createServiceWithQueryResults([
      [],
      [],
      [{ codigo: expected }],
    ]);

    await expect(
      service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml,
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).resolves.toEqual({
      cfop: expected,
      revisaoNecessaria: false,
      origemResolucao: 'ALGORITMO',
    });
  });

  it('usa fallback compatível com a abrangência e sinaliza revisão', async () => {
    const service = createServiceWithQueryResults([[], [], []]);

    await expect(
      service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml: '6999',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).resolves.toEqual({
      cfop: '2949',
      revisaoNecessaria: true,
      origemResolucao: 'FALLBACK',
      motivosRevisao: ['CFOP_DESTINO_NAO_CADASTRADO'],
      cfopSugerido: '2999',
    });
  });

  it('devolve diagnóstico por item quando o CFOP de destino não está cadastrado', async () => {
    const service = createServiceWithQueryResults([[], [], []]);

    const result = await service.prepararItensEscrituracao({
      clienteId: 'cliente-1',
      clienteCnpjCpf: '12345678000195',
      emitenteCnpjCpf: '98765432000110',
      tpNfXml: '1',
      itens: [
        {
          numeroItem: 7,
          descricao: 'Brinde',
          cfop: '5910',
        },
      ],
    });

    expect(result.revisoes).toEqual([
      {
        numeroItem: 7,
        descricao: 'Brinde',
        cfopXml: '5910',
        cfopAplicado: '1949',
        cfopSugerido: '1910',
        motivo: 'CFOP_DESTINO_NAO_CADASTRADO',
      },
    ]);
  });

  it('mantém CFOP ativo que já corresponde ao sentido da escrituração', async () => {
    const service = createServiceWithQueryResults([[{ codigo: '1102' }]]);

    await expect(
      service.resolverCfopEquivalenteDetalhado({
        clienteId: 'cliente-1',
        cfopXml: '1102',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    ).resolves.toEqual({
      cfop: '1102',
      revisaoNecessaria: false,
      origemResolucao: 'MANTIDO',
    });
  });
});

function createServiceWithQueryResults(
  results: unknown[][],
  manualResult: unknown = null,
) {
  const queue = [...results];
  const select = jest.fn().mockImplementation(() => ({
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit: jest
          .fn()
          .mockImplementation(() => Promise.resolve(queue.shift() ?? [])),
      }),
    }),
  }));
  // Motor de regras stub: sempre reporta PENDENTE_CLASSIFICACAO, forçando o
  // fluxo a recorrer à cascata legada (equivalências + algoritmo) que estes
  // testes cobrem. A resolução do motor tem cobertura própria em
  // fiscal-rule-engine.service.spec.ts.
  const ruleEngine = {
    regraDaEmpresaDecide: jest.fn().mockResolvedValue(false),
    evaluateManualCfop: jest.fn().mockResolvedValue(manualResult),
    evaluate: jest.fn().mockResolvedValue({
      cfopEscriturado: '',
      apropriaCreditoIcms: false,
      apropriaCreditoIpi: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
      pendenteClassificacao: true,
      origemResolucao: 'PENDENTE_CLASSIFICACAO',
      motivoResolucao: 'stub',
    }),
  };
  return new CfopService({ db: { select } } as never, ruleEngine as never);
}
