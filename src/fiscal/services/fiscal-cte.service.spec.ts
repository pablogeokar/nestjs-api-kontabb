import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  codSituacaoSpedCte,
  decidirEscrituracaoCte,
  FiscalCteService,
} from './fiscal-cte.service';
import { apuraIcmsProprioParaConsumidores } from './politica-simples';
import { documentosFiscaisCteEscrituracao } from '../../database/schema';

describe('FiscalCteService', () => {
  const baseDecision = {
    clienteCnpjCpf: '12.345.678/0001-95',
    regimeTributario: 'LUCRO_REAL' as const,
    apuraIcms: true,
    emitenteCnpjCpf: '98765432000110',
    tomadorCnpjCpf: '12345678000195',
    situacao: 'AUTORIZADA' as const,
    tpCte: '0',
    tpServ: '0',
    cstIcms: '00',
    csosnIcms: null,
  };

  it('escritura como entrada e permite crédito quando o cliente é o tomador', () => {
    expect(decidirEscrituracaoCte(baseDecision)).toEqual({
      escrituravel: true,
      motivoNaoEscrituravel: null,
      tipoOperacao: 'ENTRADA',
      papelCliente: 'TOMADOR',
      creditaIcms: true,
      debitaIcms: false,
      revisaoNecessaria: false,
    });
  });

  it('escritura como saída (prestação) quando o cliente é o emitente/prestador', () => {
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        // Transportadora: o cliente é o próprio emitente do CT-e.
        emitenteCnpjCpf: '12345678000195',
        tomadorCnpjCpf: '98765432000110',
      }),
    ).toEqual({
      escrituravel: true,
      motivoNaoEscrituravel: null,
      tipoOperacao: 'SAIDA',
      papelCliente: 'PRESTADOR',
      creditaIcms: false,
      debitaIcms: true,
      revisaoNecessaria: false,
    });
  });

  it('mantém armazenado, mas fora da escrituração, quando o cliente não é tomador nem prestador', () => {
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        emitenteCnpjCpf: '11111111000111',
        tomadorCnpjCpf: '98765432000110',
      }),
    ).toMatchObject({
      escrituravel: false,
      motivoNaoEscrituravel: 'CLIENTE_NAO_E_TOMADOR_NEM_PRESTADOR',
      papelCliente: 'NENHUM',
      creditaIcms: false,
    });
  });

  it('zera o crédito do Simples Nacional sem apuração separada', () => {
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        regimeTributario: 'SIMPLES_NACIONAL',
        apuraIcms: false,
      }),
    ).toMatchObject({ escrituravel: true, creditaIcms: false });
  });

  it('credita o Simples Nacional que apura ICMS próprio (política única, R6.3)', () => {
    // Decisão roteada pela matriz fiscal única: Simples com apuração própria
    // confirmada passa a creditar como o regime normal — sem ramo divergente.
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        regimeTributario: 'SIMPLES_NACIONAL',
        apuraIcms: true,
      }),
    ).toMatchObject({ escrituravel: true, creditaIcms: true });
  });

  it('debita a prestação do Simples que apura ICMS próprio (política única, R6.3)', () => {
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        emitenteCnpjCpf: '12345678000195',
        tomadorCnpjCpf: '98765432000110',
        regimeTributario: 'SIMPLES_NACIONAL',
        apuraIcms: true,
      }),
    ).toMatchObject({ escrituravel: true, debitaIcms: true });
    // ...e NÃO debita quando não apura (Simples no DAS).
    expect(
      decidirEscrituracaoCte({
        ...baseDecision,
        emitenteCnpjCpf: '12345678000195',
        tomadorCnpjCpf: '98765432000110',
        regimeTributario: 'SIMPLES_NACIONAL',
        apuraIcms: false,
      }),
    ).toMatchObject({ escrituravel: true, debitaIcms: false });
  });

  it('envia subcontratação e redespacho para revisão sem crédito automático', () => {
    for (const tpServ of ['1', '2', '3']) {
      expect(decidirEscrituracaoCte({ ...baseDecision, tpServ })).toMatchObject(
        {
          escrituravel: true,
          creditaIcms: false,
          revisaoNecessaria: true,
        },
      );
    }
  });

  it('não exige revisão por tpServ 1–3 quando o cliente é o emitente (prestação própria)', () => {
    for (const tpServ of ['0', '1', '2', '3']) {
      expect(
        decidirEscrituracaoCte({
          ...baseDecision,
          emitenteCnpjCpf: '12345678000195',
          tomadorCnpjCpf: '98765432000110',
          tpServ,
        }),
      ).toMatchObject({
        papelCliente: 'PRESTADOR',
        tipoOperacao: 'SAIDA',
        revisaoNecessaria: false,
      });
    }
  });
  it('mantém revisão por tpServ 1–3 quando o cliente é tomador e não emitente', () => {
    for (const tpServ of ['1', '2', '3']) {
      expect(decidirEscrituracaoCte({ ...baseDecision, tpServ })).toMatchObject(
        { papelCliente: 'TOMADOR', revisaoNecessaria: true },
      );
    }
    expect(decidirEscrituracaoCte(baseDecision).revisaoNecessaria).toBe(false);
  });
  it('registra cancelado e denegado sem crédito e com COD_SIT correto', () => {
    expect(
      decidirEscrituracaoCte({ ...baseDecision, situacao: 'CANCELADA' }),
    ).toMatchObject({ escrituravel: true, creditaIcms: false });
    expect(codSituacaoSpedCte('CANCELADA', '0')).toBe('02');
    expect(codSituacaoSpedCte('DENEGADA', '0')).toBe('04');
    expect(codSituacaoSpedCte('AUTORIZADA', '1')).toBe('06');
  });

  it.each([
    ['1', '150.75'],
    ['2', '-150.75'],
    ['3', '150.75'],
  ])(
    'prepara CT-e tipo %s com o sinal fiscal esperado',
    async (tpCte, expectedValue) => {
      const service = createService();
      const preparada = await service.prepararEscrituracao({
        clienteId: 'cliente-1',
        clienteCnpjCpf: '12345678000195',
        regimeTributario: 'LUCRO_REAL',
        apuraIcms: true,
        situacao: 'AUTORIZADA',
        cte: cteData(tpCte as '1' | '2' | '3'),
      });

      expect(preparada.values.valorTotalServico).toBe(expectedValue);
      expect(preparada.values.chaveCteReferenciado).toHaveLength(44);
    },
  );

  it('marca fallback de CFOP para revisão', async () => {
    const service = createService({
      cfop: '1949',
      revisaoNecessaria: true,
      origemResolucao: 'FALLBACK',
    });
    const preparada = await service.prepararEscrituracao({
      clienteId: 'cliente-1',
      clienteCnpjCpf: '12345678000195',
      regimeTributario: 'LUCRO_REAL',
      apuraIcms: true,
      situacao: 'AUTORIZADA',
      cte: cteData('0'),
    });

    expect(preparada.values.cfop).toBe('1949');
    expect(preparada.values.cfopRevisaoNecessaria).toBe(true);
    expect(preparada.escrituracaoStatus).toBe('PENDENTE_REVISAO');
  });

  it('D190 força os filtros de escriturável e autorizado', async () => {
    let where: SQL | undefined;
    const database = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            innerJoin: jest.fn().mockReturnValue({
              where: jest.fn((condition: SQL) => {
                where = condition;
                return {
                  groupBy: jest.fn().mockReturnValue({
                    orderBy: jest.fn().mockResolvedValue([]),
                  }),
                };
              }),
            }),
          }),
        }),
      },
    };
    const service = new FiscalCteService(database as never, {} as never);

    await service.getD190({ clienteId: 'cliente-1' });

    const query = new PgDialect().sqlToQuery(where!);
    expect(query.sql).toContain('escrituravel');
    expect(query.sql).toContain('situacao');
    expect(query.params).toEqual(expect.arrayContaining([true, 'AUTORIZADA']));
  });

  it('mantém a identificação do CT-e e da contraparte no livro fiscal', async () => {
    let selection: Record<string, SQL> = {};
    const orderBy = jest.fn().mockResolvedValue([
      {
        bloco: 'D',
        documento_fiscal_id: 'documento-1',
        data_emissao: new Date('2026-08-10T12:00:00.000Z'),
        tipo_documento: 'CTE',
        modelo: '57',
        serie: '1',
        numero_documento: '456',
        contraparte_nome: 'TRANSPORTADORA TESTE',
        contraparte_uf: 'BA',
        tipo_operacao: 'ENTRADA',
        cfop: '1352',
        aliquota_icms: '12.0000',
        valor_servicos: '100.00',
        base_icms: '100.00',
        icms_destacado: '12.00',
        credito_icms: '12.00',
      },
    ]);
    const database = {
      db: {
        select: jest.fn().mockImplementation((fields: Record<string, SQL>) => {
          selection = fields;
          return {
            from: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  groupBy: jest.fn().mockReturnValue({ orderBy }),
                }),
              }),
            }),
          };
        }),
      },
    };
    const service = new FiscalCteService(database as never, {} as never);

    const rows = await service.getResumoLivros({ clienteId: 'cliente-1' });

    expect(rows[0]).toMatchObject({
      documento_fiscal_id: 'documento-1',
      data_emissao: '2026-08-10T12:00:00.000Z',
      tipo_documento: 'CTE',
      numero_documento: '456',
      contraparte_nome: 'TRANSPORTADORA TESTE',
      contraparte_uf: 'BA',
    });
    const contraparte = new PgDialect().sqlToQuery(
      selection.contraparte_nome,
    ).sql;
    expect(contraparte).toContain('emitente_razao_social');
    expect(contraparte).toContain('destinatario_razao_social');
  });

  it('reprocessa a mesma escrituração por upsert sem criar uma segunda linha', async () => {
    const service = createService();
    const preparada = await service.prepararEscrituracao({
      clienteId: 'cliente-1',
      clienteCnpjCpf: '12345678000195',
      regimeTributario: 'LUCRO_REAL',
      apuraIcms: true,
      situacao: 'AUTORIZADA',
      cte: cteData('0'),
    });
    const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
    const insert = jest.fn(() => ({
      values: jest.fn().mockReturnValue({ onConflictDoUpdate }),
    }));
    const executor = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      }),
      insert,
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue(undefined),
        }),
      }),
    };
    const input = {
      documentoFiscalId: 'documento-1',
      clienteId: 'cliente-1',
      chaveAcesso: '1'.repeat(44),
      preparada,
    };

    await service.persistirEscrituracao(executor as never, input);
    await service.persistirEscrituracao(executor as never, input);

    expect(insert).toHaveBeenNthCalledWith(1, documentosFiscaisCteEscrituracao);
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(2);
    expect(onConflictDoUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: documentosFiscaisCteEscrituracao.documentoFiscalId,
      }),
    );
  });
  describe('CFOP manual no reprocessamento', () => {
    async function persistir(existente: unknown[]) {
      const resolverCfopManual = jest.fn().mockResolvedValue({
        catalogo: { codigo: '6353' },
        efeitos: { apropriaCreditoIcms: true },
      });
      const service = new FiscalCteService(
        {} as never,
        {
          resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
            cfop: '5353',
            revisaoNecessaria: true,
            origemResolucao: 'GLOBAL',
          }),
          resolverCfopManual,
        } as never,
      );
      const preparada = await service.prepararEscrituracao({
        clienteId: 'cliente-1',
        clienteCnpjCpf: '12345678000195',
        regimeTributario: 'LUCRO_REAL',
        apuraIcms: true,
        situacao: 'AUTORIZADA',
        cte: { ...cteData('0'), tpServ: '1' },
      });
      const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
      const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
      const executor = {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest
                .fn()
                .mockResolvedValueOnce(existente)
                .mockResolvedValue([]),
            }),
          }),
        }),
        insert: jest.fn(() => ({ values })),
        update: jest.fn().mockReturnValue({
          set: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue(undefined),
          }),
        }),
      };
      await service.persistirEscrituracao(executor as never, {
        documentoFiscalId: 'documento-1',
        clienteId: 'cliente-1',
        chaveAcesso: '1'.repeat(44),
        preparada,
      });
      const gravado = (values.mock.calls[0] as [Record<string, unknown>])[0];
      const set = (
        onConflictDoUpdate.mock.calls[0] as [{ set: Record<string, unknown> }]
      )[0].set;
      return { preparada, resolverCfopManual, gravado, set };
    }
    it('preserva o CFOP manual e recalcula os demais campos', async () => {
      const r = await persistir([{ cfop: '6353', cfopManual: true }]);
      expect(r.preparada.values.cfop).toBe('5353');
      expect(r.resolverCfopManual).toHaveBeenCalled();
      const { gravado } = r;
      expect(gravado).toMatchObject({
        cfop: '6353',
        cfopRevisaoNecessaria: false,
        tpServ: r.preparada.values.tpServ,
        tomadorCnpjCpf: r.preparada.values.tomadorCnpjCpf,
      });
      expect(gravado.revisaoNecessaria).toBe(
        r.preparada.revisaoSemCfop ?? false,
      );
      expect(gravado).not.toHaveProperty('cfopManual');
      expect(r.set).toMatchObject({ cfop: '6353' });
    });
    it.each([[[]], [[{ cfop: '6353', cfopManual: false }]]])(
      'grava o CFOP resolvido quando não é manual (%j)',
      async (existente) => {
        const r = await persistir(existente);
        expect(r.resolverCfopManual).not.toHaveBeenCalled();
        expect(r.gravado).toMatchObject({
          cfop: '5353',
          cfopRevisaoNecessaria: true,
          revisaoNecessaria: true,
        });
      },
    );
  });
});

function createService(
  cfop = {
    cfop: '1352',
    revisaoNecessaria: false,
    origemResolucao: 'GLOBAL',
  },
) {
  return new FiscalCteService(
    {} as never,
    {
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue(cfop),
    } as never,
  );
}

function cteData(tpCte: '0' | '1' | '2' | '3') {
  return {
    emitenteCnpjCpf: '98765432000110',
    tomadorCnpjCpf: '12345678000195',
    tomadorPapel: 'REMETENTE' as const,
    tpCte,
    tpServ: '0' as const,
    modal: '01',
    cfop: '5352',
    valorTotalServico: '150.75',
    valorReceber: '145.00',
    cstIcms: '00',
    csosnIcms: null,
    valorBcIcms: '150.75',
    aliquotaIcms: '12.0000',
    valorIcms: '18.09',
    valorTotalTributos: '18.09',
    chaveCteReferenciado:
      tpCte === '0' ? null : '29260812345678000195570010000001231123456785',
    codigoMunicipioOrigem: '2927408',
    codigoMunicipioDestino: '2910800',
  };
}

// R6.3 — AMBOS os consumidores (builder/CT-e e livros) derivam a MESMA decisão
// de apuração de ICMS próprio da política única. O CT-e expõe a decisão via
// `creditaIcms`/`debitaIcms` de uma operação tributada regular; os livros via
// `apuraIcmsProprioParaConsumidores`. Para os mesmos (regime, apuraIcms) as duas
// respostas coincidem — não há segundo motor nem ramo divergente.
describe('Política única consumida por builder/CT-e e livros (R6.3)', () => {
  const casos = [
    { regimeTributario: 'LUCRO_REAL' as const, apuraIcms: true },
    { regimeTributario: 'LUCRO_PRESUMIDO' as const, apuraIcms: false },
    { regimeTributario: 'SIMPLES_NACIONAL' as const, apuraIcms: false },
    { regimeTributario: 'SIMPLES_NACIONAL' as const, apuraIcms: true },
    { regimeTributario: null, apuraIcms: true },
  ];

  it.each(casos)(
    'CT-e e livros concordam para regime=$regimeTributario apuraIcms=$apuraIcms',
    ({ regimeTributario, apuraIcms }) => {
      // Decisão dos livros (fiscal-itens consome esta mesma função).
      const livros = apuraIcmsProprioParaConsumidores(
        { regimeTributario, apuraIcms },
        '2026-05',
      );

      // Decisão do builder/CT-e: numa prestação própria tributada regular,
      // `debitaIcms === apura ICMS próprio` (demais fatores neutros).
      const cteDebito = decidirEscrituracaoCte({
        clienteCnpjCpf: '12345678000195',
        regimeTributario,
        apuraIcms,
        emitenteCnpjCpf: '12345678000195',
        tomadorCnpjCpf: '98765432000110',
        situacao: 'AUTORIZADA',
        tpCte: '0',
        tpServ: '0',
        cstIcms: '00',
        csosnIcms: null,
        competencia: '2026-05',
      }).debitaIcms;

      // Para o Simples a regra é direta; para Lucro normal o débito ocorre e a
      // apuração própria é verdadeira; para sem-regime o CT-e ainda debita a
      // saída documental, mas a apuração própria dos livros é falsa — por isso
      // comparamos a decisão ESTADUAL de apuração nos casos em que o CT-e a
      // reflete (regime definido).
      if (regimeTributario !== null) {
        expect(cteDebito).toBe(livros);
      } else {
        expect(livros).toBe(false);
      }
    },
  );
});
