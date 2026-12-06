import { NotFoundException } from '@nestjs/common';
import { RegrasFiscaisService } from './regras-fiscais.service';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
// A reavaliação lê e grava o documento no banco; é coberta pelos testes com
// PostgreSQL. Aqui basta saber que a edição a chama depois de gravar o item.
jest.mock('./fiscal-aptidao-pos-reconciliacao', () => ({
  reavaliarDocumentoPosReconciliacao: jest.fn().mockResolvedValue({
    aptidao: {
      escriturado: true,
      escrituracaoStatus: 'ESCRITURADO',
      motivos: [],
    },
  }),
}));

// Double do FiscalClosingService (tarefas 3.4/3.5) para os caminhos de edição
// de regra/CFOP que participam do fechamento. `withEscopoLock` apenas executa a
// mutação dentro da transação (o advisory lock por escopo é testado no serviço
// de fechamento) e `sinalizarRevisaoPosFechamento` é um no-op aqui: estes
// testes cobrem a PARTICIPAÇÃO no lock (R1.6) e a sinalização de revisão, não a
// abertura concreta da versão de revisão (coberta no fiscal-closing.service).
function createClosingMock() {
  return {
    withEscopoLock: jest.fn(
      (_tx: unknown, _escopo: unknown, fn: () => Promise<unknown>) => fn(),
    ),
    sinalizarRevisaoPosFechamento: jest.fn().mockResolvedValue({
      fechado: false,
      fechamentoCorrenteId: null,
      revisaoNecessaria: false,
      revisaoId: null,
      revisaoVersao: null,
      revisaoAberta: false,
    }),
  };
}

describe('RegrasFiscaisService', () => {
  it('simular usa o mesmo resolvedor do pipeline e preserva as chaves do contrato anterior', async () => {
    const resolverCfopEquivalenteDetalhado = jest.fn().mockResolvedValue({
      cfop: '1556',
      revisaoNecessaria: false,
      origemResolucao: 'REGRA_GLOBAL',
      motivoResolucao: 'Regra "x" aplicada.',
      regraAplicadaId: 'regra-1',
      apropriaCreditoIcms: false,
      apropriaCreditoIpi: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
    });
    const evaluate = jest.fn();
    const service = new RegrasFiscaisService(
      {} as never,
      { evaluate } as never,
      { resolverCfopEquivalenteDetalhado } as never,
      createClosingMock() as never,
    );
    const result = await service.simular({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
      destinacaoMercadoria: 'USO_CONSUMO',
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(resolverCfopEquivalenteDetalhado).toHaveBeenCalledWith(
      expect.objectContaining({
        clienteId: 'c1',
        cfopXml: '5102',
        destinacaoMercadoria: 'USO_CONSUMO',
      }),
    );
    expect(result).toMatchObject({
      cfopEscriturado: '1556',
      origemResolucao: 'REGRA_GLOBAL',
      apropriaCreditoIcms: false,
      pendenteClassificacao: false,
      regraAplicadaId: 'regra-1',
    });
    // O que o item receberia ao ser gravado: a regra que veda crédito.
    expect(result.efeitoRegraGravado).toMatchObject({
      regraAplicadaId: 'regra-1',
      regraApropriaCreditoIcms: false,
    });
  });
  it('simular deriva os efeitos do catálogo quando o resolvedor legado não os informa', async () => {
    const service = new RegrasFiscaisService(
      {} as never,
      {
        evaluateManualCfop: jest.fn().mockResolvedValue({
          apropriaCreditoIcms: true,
          apropriaCreditoIpi: false,
          exigeCiap: false,
          exigeDifalEntrada: false,
        }),
      } as never,
      {
        resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
          cfop: '1102',
          revisaoNecessaria: false,
          origemResolucao: 'EQUIVALENCIA',
        }),
      } as never,
      createClosingMock() as never,
    );
    const result = await service.simular({
      clienteId: 'c1',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopXml: '5102',
    });
    expect(result.apropriaCreditoIcms).toBe(true);
    expect(result.efeitoRegraGravado.regraApropriaCreditoIcms).toBeNull();
  });
  it('definirDestinacaoItem re-resolve o CFOP e persiste a destinação', async () => {
    const item = {
      id: 'item-1',
      cfop: '1102',
      cfopXml: '5102',
      tipoOperacaoEscriturada: 'ENTRADA',
      ncm: '12345678',
      cstIcms: '00',
      csosnIcms: null,
    };
    const updatedRow = {
      id: 'item-1',
      cfop: '1556',
      cfopXml: '5102',
      destinacaoMercadoria: 'USO_CONSUMO',
      cfopRevisaoNecessaria: false,
    };
    const returning = jest.fn().mockResolvedValue([updatedRow]);
    const db = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          innerJoin: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([
                {
                  item,
                  chaveAcesso: 'chave-1',
                  emitenteCnpjCpf: '98765432000110',
                  dataEmissaoFiscal: '2026-09-15',
                  dataEmissao: new Date('2026-09-15T12:00:00Z'),
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ returning }),
        }),
      }),
    };
    const resolver = jest.fn().mockResolvedValue({
      cfop: '1556',
      revisaoNecessaria: false,
      origemResolucao: 'DESTINACAO_NCM',
      apropriaCreditoIcms: false,
      exigeCiap: false,
      exigeDifalEntrada: false,
    });
    const closing = createClosingMock();
    const service = new RegrasFiscaisService(
      { db: transactionalMock(db) } as never,
      {} as never,
      { resolverCfopEquivalenteDetalhado: resolver } as never,
      closing as never,
    );

    const result = await service.definirDestinacaoItem({
      clienteId: 'c1',
      itemId: 'item-1',
      destinacao: 'USO_CONSUMO',
    });

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        cfopXml: '5102',
        destinacaoMercadoria: 'USO_CONSUMO',
        tipoOperacaoEscriturada: 'ENTRADA',
      }),
    );
    expect(result.cfop).toBe('1556');
    expect(result.destinacao_mercadoria).toBe('USO_CONSUMO');
    expect(result.apropria_credito_icms).toBe(false);
    // R1.6: a edição participa do lock de escopo e sinaliza revisão, com a
    // competência derivada da data fiscal de emissão do documento.
    const escopoEsperado = {
      clienteId: 'c1',
      obrigacao: 'EFD_ICMS_IPI',
      competencia: '2026-09',
    };
    expect(closing.withEscopoLock).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
      expect.any(Function),
    );
    expect(closing.sinalizarRevisaoPosFechamento).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
    );
  });

  it("destinação 'AUTOMATICA' limpa o override (null) na re-resolução", async () => {
    const item = {
      id: 'item-1',
      cfop: '1556',
      cfopXml: '5102',
      tipoOperacaoEscriturada: 'ENTRADA',
      ncm: null,
      cstIcms: '00',
      csosnIcms: null,
    };
    const returning = jest.fn().mockResolvedValue([
      {
        id: 'item-1',
        cfop: '1102',
        cfopXml: '5102',
        destinacaoMercadoria: null,
        cfopRevisaoNecessaria: false,
      },
    ]);
    const db = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          innerJoin: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([
                {
                  item,
                  emitenteCnpjCpf: 'x',
                  dataEmissaoFiscal: '2026-09-15',
                  dataEmissao: new Date('2026-09-15T12:00:00Z'),
                },
              ]),
            }),
          }),
        }),
      }),
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ returning }),
        }),
      }),
    };
    const resolver = jest.fn().mockResolvedValue({
      cfop: '1102',
      revisaoNecessaria: false,
      origemResolucao: 'ALGORITMO',
    });
    const service = new RegrasFiscaisService(
      { db: transactionalMock(db) } as never,
      {} as never,
      { resolverCfopEquivalenteDetalhado: resolver } as never,
      createClosingMock() as never,
    );

    await service.definirDestinacaoItem({
      clienteId: 'c1',
      itemId: 'item-1',
      destinacao: 'AUTOMATICA',
    });

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({ destinacaoMercadoria: null }),
    );
  });

  it('definirDestinacaoItem lança NotFound para item de outro cliente', async () => {
    const db = {
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          innerJoin: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }),
    };
    const closing = createClosingMock();
    const service = new RegrasFiscaisService(
      { db: transactionalMock(db) } as never,
      {} as never,
      {} as never,
      closing as never,
    );
    await expect(
      service.definirDestinacaoItem({
        clienteId: 'c1',
        itemId: 'item-x',
        destinacao: 'REVENDA',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // Item inexistente: nada a bloquear/sinalizar — o lock nem é adquirido.
    expect(closing.withEscopoLock).not.toHaveBeenCalled();
  });

  it('editarCfopItem participa do lock de escopo e sinaliza revisão (R1.6)', async () => {
    const item = {
      id: 'item-1',
      clienteId: 'c1',
      cfop: '1102',
      cfopXml: '5102',
      documentoFiscalId: 'doc-1',
      tipoOperacaoEscriturada: 'ENTRADA',
    };
    const returning = jest.fn().mockResolvedValue([
      {
        id: 'item-1',
        documentoFiscalId: 'doc-1',
        cfop: '1556',
        cfopXml: '5102',
        cfopRevisaoNecessaria: false,
      },
    ]);
    const resolverCfopManual = jest.fn().mockResolvedValue({
      catalogo: { codigo: '1556' },
      efeitos: {
        apropriaCreditoIcms: true,
        apropriaCreditoIpi: false,
        exigeCiap: false,
        exigeDifalEntrada: false,
      },
    });
    const closing = createClosingMock();
    const db = cfopItemTxMock(item, returning);
    const ordem: string[] = [];
    db.execute.mockImplementation(() => {
      ordem.push('documento');
      return Promise.resolve();
    });
    closing.withEscopoLock.mockImplementation(
      (_tx: unknown, _escopo: unknown, fn: () => Promise<unknown>) => {
        ordem.push('fechamento');
        return fn();
      },
    );
    const service = new RegrasFiscaisService(
      { db } as never,
      {} as never,
      { resolverCfopManual } as never,
      closing as never,
    );

    const result = await service.editarCfopItem({
      itemId: 'item-1',
      cfop: '1556',
      actorUserId: 'user-1',
      motivo: '  Correção fiscal  ',
    });

    expect(db.auditValues).toHaveBeenCalledWith({
      atorUserId: 'user-1',
      acao: 'DOCUMENTO_FISCAL_ITEM_CFOP_EDITADO',
      entidadeTipo: 'DOCUMENTO_FISCAL_ITEM',
      entidadeId: 'item-1',
      dados: {
        clienteId: 'c1',
        documentoId: 'doc-1',
        cfopAnterior: '1102',
        cfopNovo: '1556',
        motivo: 'Correção fiscal',
        origem: 'DETALHE_DOCUMENTO',
      },
    });

    expect(result.cfop).toBe('1556');
    // Protocolo: documento antes do fechamento.
    expect(ordem).toEqual(['documento', 'fechamento']);
    expect(result.cfop_anterior).toBe('1102');
    const escopoEsperado = {
      clienteId: 'c1',
      obrigacao: 'EFD_ICMS_IPI',
      competencia: '2026-09',
    };
    expect(closing.withEscopoLock).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
      expect.any(Function),
    );
    expect(closing.sinalizarRevisaoPosFechamento).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
    );
    // A aptidão do documento sai da reavaliação única, depois de gravar.
    expect(reavaliarDocumentoPosReconciliacao).toHaveBeenCalledWith(
      expect.anything(),
      'doc-1',
    );
    expect(result.escrituracao_status).toBe('ESCRITURADO');
  });

  it('editarCfopCte participa do lock de escopo e sinaliza revisão (R1.6)', async () => {
    const cte = {
      id: 'cte-1',
      cfop: '1352',
      cfopXml: '1352',
      documentoFiscalId: 'doc-1',
      tipoOperacaoEscriturada: 'ENTRADA',
      revisaoNecessaria: false,
      cfopRevisaoNecessaria: true,
      escrituravel: true,
      valorIcmsCreditavel: '10.00',
    };
    const returning = jest.fn().mockResolvedValue([
      {
        id: 'cte-1',
        documentoFiscalId: 'doc-1',
        cfop: '1353',
        cfopXml: '1352',
        cfopManual: true,
        cfopRevisaoNecessaria: false,
        revisaoNecessaria: false,
      },
    ]);
    const resolverCfopManual = jest.fn().mockResolvedValue({
      catalogo: { codigo: '1353' },
      efeitos: {
        apropriaCreditoIcms: true,
        apropriaCreditoIpi: false,
        exigeCiap: false,
        exigeDifalEntrada: false,
      },
    });
    const set = jest.fn();
    const closing = createClosingMock();
    const db = cfopCteTxMock(cte, returning, set);
    const service = new RegrasFiscaisService(
      { db } as never,
      {} as never,
      { resolverCfopManual } as never,
      closing as never,
    );

    const result = await service.editarCfopCte({
      documentoId: 'doc-1',
      cfop: '1353',
      actorUserId: 'user-1',
    });

    expect(db.auditValues).toHaveBeenCalledWith({
      atorUserId: 'user-1',
      acao: 'DOCUMENTO_FISCAL_CTE_CFOP_EDITADO',
      entidadeTipo: 'DOCUMENTO_FISCAL',
      entidadeId: 'doc-1',
      dados: {
        clienteId: 'c1',
        cfopAnterior: '1352',
        cfopNovo: '1353',
        motivo: null,
      },
    });

    expect(result.cfop).toBe('1353');
    expect(result.cfop_manual).toBe(true);
    expect(result.cfop_anterior).toBe('1352');
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ cfop: '1353', cfopManual: true }),
    );
    const escopoEsperado = {
      clienteId: 'c1',
      obrigacao: 'EFD_ICMS_IPI',
      competencia: '2026-09',
    };
    expect(closing.withEscopoLock).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
      expect.any(Function),
    );
    expect(closing.sinalizarRevisaoPosFechamento).toHaveBeenCalledWith(
      expect.anything(),
      escopoEsperado,
    );
  });
});

// Forma mínima da cadeia de query do mock, para evitar acessos em `any`.
interface MockQueryChain {
  from: () => {
    innerJoin: () => { where: () => { limit: () => unknown } };
    [key: string]: unknown;
  };
}

function transactionalMock(db: { select: jest.Mock; update?: jest.Mock }) {
  const original = db.select as unknown as () => MockQueryChain;
  const tx = {
    ...db,
    execute: jest.fn().mockResolvedValue(undefined),
    select: jest.fn().mockImplementation(() => {
      const query = original();
      const from = query.from();
      const limit = from.innerJoin().where().limit;
      return {
        from: () => ({
          ...from,
          where: jest.fn().mockResolvedValue([]),
          innerJoin: () => ({
            where: () => ({
              limit: () => comFor(limit() as Promise<unknown[]>),
            }),
          }),
        }),
      };
    }),
    insert: jest.fn().mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoUpdate: jest.fn().mockResolvedValue([]),
      }),
    }),
    delete: jest
      .fn()
      .mockReturnValue({ where: jest.fn().mockResolvedValue([]) }),
  };
  return {
    ...tx,
    transaction: (callback: (value: typeof tx) => unknown) => callback(tx),
  };
}

// Mock de transação para `editarCfopItem`: o primeiro `select` lê o item + a
// data fiscal de emissão (para o escopo do lock), o segundo conta pendências de
// revisão. O `update` encadeia `.returning()` com a linha atualizada.
function cfopItemTxMock(item: Record<string, unknown>, returning: jest.Mock) {
  const auditValues = jest.fn().mockResolvedValue(undefined);
  const tx = {
    insert: jest.fn().mockReturnValue({ values: auditValues }),
    execute: jest.fn().mockResolvedValue(undefined),
    select: jest.fn().mockImplementation(() => ({
      from: () => ({
        // 1ª leitura: item + situação/integridade + data fiscal de emissão.
        innerJoin: () => ({
          where: () => ({
            limit: () =>
              comFor(
                Promise.resolve([
                  {
                    item,
                    chaveAcesso: 'chave-1',
                    situacao: 'AUTORIZADA',
                    integridadeStatus: 'OK',
                    dataEmissaoFiscal: '2026-09-15',
                    dataEmissao: new Date('2026-09-15T12:00:00Z'),
                  },
                ]),
              ),
          }),
        }),
        // 2ª leitura: contagem de pendências de revisão (sem innerJoin).
        where: () => Promise.resolve([{ total: 0 }]),
      }),
    })),
    // Um update grava o item com `.returning()`; o outro grava o documento e é
    // apenas aguardado — o thenable cobre os dois estilos.
    update: jest.fn().mockImplementation(() => ({
      set: () => ({
        where: () => thenableWithReturning(returning),
      }),
    })),
  };
  return {
    ...tx,
    auditValues,
    transaction: (callback: (value: typeof tx) => unknown) => callback(tx),
  };
}

// Mock de transação para `editarCfopCte`: o primeiro `select` lê o CT-e +
// cliente + data fiscal (para o escopo); o `update` do CT-e usa `.returning()`
// e o `update` do documento é aguardado como promise.
function cfopCteTxMock(
  cte: Record<string, unknown>,
  returning: jest.Mock,
  set?: jest.Mock,
) {
  const auditValues = jest.fn().mockResolvedValue(undefined);
  const tx = {
    insert: jest.fn().mockReturnValue({ values: auditValues }),
    execute: jest.fn().mockResolvedValue(undefined),
    select: jest.fn().mockImplementation(() => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: () =>
              comFor(
                Promise.resolve([
                  {
                    cte,
                    chaveAcesso: 'chave-1',
                    situacao: 'AUTORIZADA',
                    integridadeStatus: 'OK',
                    clienteId: 'c1',
                    dataEmissaoFiscal: '2026-09-15',
                    dataEmissao: new Date('2026-09-15T12:00:00Z'),
                  },
                ]),
              ),
          }),
        }),
      }),
    })),
    update: jest.fn().mockImplementation(() => ({
      set: (values: unknown) => {
        set?.(values);
        return {
          where: () => thenableWithReturning(returning),
        };
      },
    })),
  };
  return {
    ...tx,
    auditValues,
    transaction: (callback: (value: typeof tx) => unknown) => callback(tx),
  };
}

// Objeto que é tanto aguardável (`await update(...).set(...).where(...)`) quanto
// encadeável com `.returning()` — cobre os dois estilos de update usados pelos
// serviços de edição de CFOP (um grava o item/CT-e com returning, outro grava o
// documento e é apenas aguardado).
function thenableWithReturning(returning: jest.Mock) {
  const base = Promise.resolve([]) as unknown as Promise<unknown[]> & {
    returning: jest.Mock;
  };
  base.returning = returning;
  return base;
}

// A consulta aceita `await` direto (leitura prévia) ou `.for('update')` (releitura sob lock).
function comFor(rows: Promise<unknown[]>) {
  return Object.assign(rows, { for: () => rows });
}
