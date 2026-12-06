import { BadRequestException } from '@nestjs/common';
import {
  documentosFiscais,
  documentosFiscaisItens,
  eventosAuditoria,
} from '../../database/schema';
import {
  comPrazo,
  EscrituracaoFiscalService,
  XML_PARSE_BATCH_SIZE,
} from './escrituracao-fiscal.service';
import { reavaliarDocumentoPosReconciliacao } from './fiscal-aptidao-pos-reconciliacao';
// A aptidão é gravada pela reavaliação única (coberta com PostgreSQL); a
// projeção que a prévia mostra é testada em `reprocessamento-previa.spec.ts`.
jest.mock('./fiscal-aptidao-pos-reconciliacao', () => ({
  reavaliarDocumentoPosReconciliacao: jest.fn().mockResolvedValue(null),
}));

describe('EscrituracaoFiscalService', () => {
  it('reprocessa cabeçalho e itens preservando CFOP XML e gravando o equivalente', async () => {
    const queryResults = [
      [{ id: 'cliente-1', cnpj: '12345678000195' }],
      [
        {
          id: 'doc-1',
          emitenteCnpjCpf: '98765432000110',
          modelo: '55',
          situacao: 'AUTORIZADA',
          tpNfXml: '1',
          xmlKey: 'documento.xml',
        },
      ],
      [
        {
          id: 'item-1',
          documentoFiscalId: 'doc-1',
          numeroItem: 1,
          cfop: '5102',
          cfopXml: '5102',
        },
      ],
    ];
    let queryIndex = 0;
    const select = jest.fn().mockImplementation(() => ({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockImplementation(() => {
          const result = queryResults[queryIndex++] ?? [];
          return queryIndex === 1
            ? { limit: jest.fn().mockResolvedValue(result) }
            : Promise.resolve(result);
        }),
      }),
    }));
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> =
      [];
    const auditValues = jest
      .fn<Promise<void>, [unknown]>()
      .mockResolvedValue(undefined);
    const tx = {
      insert: jest.fn().mockReturnValue({ values: auditValues }),
      execute: jest.fn().mockResolvedValue(undefined),
      // Releitura de revisões sob lock: nenhum documento mudou desde o plano.
      select: jest.fn(() => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      })),
      update: jest.fn((table: unknown) => ({
        set: jest.fn((values: Record<string, unknown>) => ({
          where: jest.fn().mockImplementation(() => {
            updates.push({ table, values });
            return {
              returning: jest.fn().mockResolvedValue([{ id: 'item-1' }]),
            };
          }),
        })),
      })),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const cfopService = {
      determinarTipoOperacaoEscriturada: jest.fn().mockReturnValue('ENTRADA'),
      analisarSentidoOperacao: jest
        .fn()
        .mockReturnValue({ tipo: 'ENTRADA', indeterminado: false }),
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
        cfop: '1102',
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      }),
    };
    const storage = { download: jest.fn() };
    const service = new EscrituracaoFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      cfopService as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.reprocessar({ clienteId: 'cliente-1', actorUserId: 'usuario-1' }),
    ).resolves.toEqual({
      documentosProcessados: 1,
      itensAtualizados: 1,
      itensParaRevisao: 0,
      documentosComTpNfInferido: 0,
      documentosComFalhaIntegridade: 1,
      documentosComXmlIndisponivel: 1,
      documentosComXmlMalformado: 0,
      documentosComIdentidadeDivergente: 0,
      documentosComIntegridadeDivergente: 0,
      ctesAtualizados: 0,
      ctesComFalha: 0,
      sucesso: true,
    });
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledWith(eventosAuditoria);
    const auditoria = auditValues.mock.calls[0]?.[0];
    expect(auditoria).toMatchObject({
      atorUserId: 'usuario-1',
      acao: 'ESCRITURACAO_FISCAL_REPROCESSADA',
      entidadeId: 'cliente-1',
      dados: { documentosProcessados: 1, itensAtualizados: 1 },
    });
    expect(updates).toHaveLength(2);
    expect(updates[1].table).toBe(documentosFiscais);
    // O cabeçalho não decide a aptidão; a reavaliação única decide depois.
    expect(updates[1].values).not.toHaveProperty('escrituracaoStatus');
    expect(reavaliarDocumentoPosReconciliacao).toHaveBeenLastCalledWith(
      expect.anything(),
      'doc-1',
    );
    expect(updates[1].values).toMatchObject({
      tpNfXml: '1',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    // Falha de leitura não grava integridade: não há conferência a regredir.
    expect(updates[1].values).not.toHaveProperty('integridadeStatus');
    // A tentativa de leitura fica registrada, separada da integridade.
    expect(updates[1].values).toMatchObject({
      xmlLeituraStatus: 'XML_INDISPONIVEL',
    });
    expect(updates[1].values.xmlLeituraEm).toBeInstanceOf(Date);
    expect(updates[0].table).toBe(documentosFiscaisItens);
    expect(updates[0].values).toMatchObject({
      cfopXml: '5102',
      cfop: '1102',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopRevisaoNecessaria: false,
    });
    expect(storage.download).toHaveBeenCalledWith('documento.xml');
  });

  it('falha temporária de XML não grava integridade nem decide a aptidão no cabeçalho', async () => {
    const queryResults = [
      [{ id: 'cliente-1', cnpj: '12345678000195' }],
      [
        {
          id: 'doc-1',
          emitenteCnpjCpf: '98765432000110',
          modelo: '55',
          situacao: 'AUTORIZADA',
          tpNfXml: '1',
          xmlKey: 'documento.xml',
          integridadeStatus: 'OK',
          manifestacaoStatus: 'SEM_MANIFESTACAO',
        },
      ],
      [
        {
          id: 'item-1',
          documentoFiscalId: 'doc-1',
          numeroItem: 1,
          cfop: '5102',
          cfopXml: '5102',
        },
      ],
    ];
    let queryIndex = 0;
    const select = jest.fn().mockImplementation(() => ({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockImplementation(() => {
          const result = queryResults[queryIndex++] ?? [];
          return queryIndex === 1
            ? { limit: jest.fn().mockResolvedValue(result) }
            : Promise.resolve(result);
        }),
      }),
    }));
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> =
      [];
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      // Releitura de revisões sob lock: nenhum documento mudou desde o plano.
      select: jest.fn(() => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      })),
      update: jest.fn((table: unknown) => ({
        set: jest.fn((values: Record<string, unknown>) => ({
          where: jest.fn().mockImplementation(() => {
            updates.push({ table, values });
            return {
              returning: jest.fn().mockResolvedValue([{ id: 'item-1' }]),
            };
          }),
        })),
      })),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const cfopService = {
      determinarTipoOperacaoEscriturada: jest.fn().mockReturnValue('ENTRADA'),
      analisarSentidoOperacao: jest
        .fn()
        .mockReturnValue({ tipo: 'ENTRADA', indeterminado: false }),
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
        cfop: '1102',
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      }),
    };
    const storage = { download: jest.fn() };
    const service = new EscrituracaoFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      cfopService as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.reprocessar({ clienteId: 'cliente-1' }),
    ).resolves.toEqual({
      documentosProcessados: 1,
      itensAtualizados: 1,
      itensParaRevisao: 0,
      documentosComTpNfInferido: 0,
      documentosComFalhaIntegridade: 1,
      documentosComXmlIndisponivel: 1,
      documentosComXmlMalformado: 0,
      documentosComIdentidadeDivergente: 0,
      documentosComIntegridadeDivergente: 0,
      ctesAtualizados: 0,
      ctesComFalha: 0,
      sucesso: true,
    });
    expect(updates).toHaveLength(2);
    expect(updates[1].table).toBe(documentosFiscais);
    // O cabeçalho não decide a aptidão; a reavaliação única decide depois.
    expect(updates[1].values).not.toHaveProperty('escrituracaoStatus');
    expect(reavaliarDocumentoPosReconciliacao).toHaveBeenLastCalledWith(
      expect.anything(),
      'doc-1',
    );
    expect(updates[1].values).toMatchObject({
      tpNfXml: '1',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    // Falha de leitura não grava integridade: não há conferência a regredir.
    expect(updates[1].values).not.toHaveProperty('integridadeStatus');
    expect(updates[0].table).toBe(documentosFiscaisItens);
    expect(updates[0].values).toMatchObject({
      cfopXml: '5102',
      cfop: '1102',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopRevisaoNecessaria: false,
    });
    expect(storage.download).toHaveBeenCalledWith('documento.xml');
  });

  it('tpNF presumido sem XML deixa o sentido indeterminado e os itens em revisão', async () => {
    const queryResults = [
      [{ id: 'cliente-1', cnpj: '12345678000195' }],
      [
        {
          id: 'doc-1',
          emitenteCnpjCpf: '98765432000110',
          modelo: '55',
          situacao: 'AUTORIZADA',
          xmlKey: 'documento.xml',
          integridadeStatus: 'OK',
          manifestacaoStatus: 'SEM_MANIFESTACAO',
        },
      ],
      [
        {
          id: 'item-1',
          documentoFiscalId: 'doc-1',
          numeroItem: 1,
          cfop: '5102',
          cfopXml: '5102',
        },
      ],
    ];
    let queryIndex = 0;
    const select = jest.fn().mockImplementation(() => ({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockImplementation(() => {
          const result = queryResults[queryIndex++] ?? [];
          return queryIndex === 1
            ? { limit: jest.fn().mockResolvedValue(result) }
            : Promise.resolve(result);
        }),
      }),
    }));
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> =
      [];
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      // Releitura de revisões sob lock: nenhum documento mudou desde o plano.
      select: jest.fn(() => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      })),
      update: jest.fn((table: unknown) => ({
        set: jest.fn((values: Record<string, unknown>) => ({
          where: jest.fn().mockImplementation(() => {
            updates.push({ table, values });
            return {
              returning: jest.fn().mockResolvedValue([{ id: 'item-1' }]),
            };
          }),
        })),
      })),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const analisarSentidoOperacao = jest.fn().mockReturnValue({
      tipo: 'ENTRADA',
      indeterminado: true,
      motivo: 'TPNF_INVALIDO',
    });
    const cfopService = {
      determinarTipoOperacaoEscriturada: jest.fn().mockReturnValue('ENTRADA'),
      analisarSentidoOperacao: analisarSentidoOperacao,
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
        cfop: '1102',
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      }),
    };
    const storage = { download: jest.fn() };
    const service = new EscrituracaoFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      cfopService as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.reprocessar({ clienteId: 'cliente-1' }),
    ).resolves.toEqual({
      documentosProcessados: 1,
      itensAtualizados: 1,
      itensParaRevisao: 1,
      documentosComTpNfInferido: 1,
      documentosComFalhaIntegridade: 1,
      documentosComXmlIndisponivel: 1,
      documentosComXmlMalformado: 0,
      documentosComIdentidadeDivergente: 0,
      documentosComIntegridadeDivergente: 0,
      ctesAtualizados: 0,
      ctesComFalha: 0,
      sucesso: true,
    });
    expect(updates).toHaveLength(2);
    expect(updates[1].table).toBe(documentosFiscais);
    // O cabeçalho não decide a aptidão; a reavaliação única decide depois.
    expect(updates[1].values).not.toHaveProperty('escrituracaoStatus');
    expect(reavaliarDocumentoPosReconciliacao).toHaveBeenLastCalledWith(
      expect.anything(),
      'doc-1',
    );
    expect(analisarSentidoOperacao).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      null,
      undefined,
    );
    expect(updates[0].values).toMatchObject({
      cfopRevisaoNecessaria: true,
      cfopMotivoResolucao: expect.stringContaining('TPNF_INVALIDO'),
    });
    expect(updates[1].values).toMatchObject({
      tpNfXml: '1',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    // Falha de leitura não grava integridade: não há conferência a regredir.
    expect(updates[1].values).not.toHaveProperty('integridadeStatus');
    expect(updates[0].table).toBe(documentosFiscaisItens);
    expect(updates[0].values).toMatchObject({
      cfopXml: '5102',
      cfop: '1102',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopRevisaoNecessaria: true,
    });
    expect(storage.download).toHaveBeenCalledWith('documento.xml');
  });

  it('reprocessar nota com operação não realizada deixa o bloqueio para a reavaliação', async () => {
    const queryResults = [
      [{ id: 'cliente-1', cnpj: '12345678000195' }],
      [
        {
          id: 'doc-1',
          emitenteCnpjCpf: '98765432000110',
          modelo: '55',
          situacao: 'AUTORIZADA',
          tpNfXml: '1',
          xmlKey: 'documento.xml',
          integridadeStatus: 'OK',
          manifestacaoStatus: 'NAO_REALIZADA',
        },
      ],
      [
        {
          id: 'item-1',
          documentoFiscalId: 'doc-1',
          numeroItem: 1,
          cfop: '5102',
          cfopXml: '5102',
        },
      ],
    ];
    let queryIndex = 0;
    const select = jest.fn().mockImplementation(() => ({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockImplementation(() => {
          const result = queryResults[queryIndex++] ?? [];
          return queryIndex === 1
            ? { limit: jest.fn().mockResolvedValue(result) }
            : Promise.resolve(result);
        }),
      }),
    }));
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> =
      [];
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      // Releitura de revisões sob lock: nenhum documento mudou desde o plano.
      select: jest.fn(() => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      })),
      update: jest.fn((table: unknown) => ({
        set: jest.fn((values: Record<string, unknown>) => ({
          where: jest.fn().mockImplementation(() => {
            updates.push({ table, values });
            return {
              returning: jest.fn().mockResolvedValue([{ id: 'item-1' }]),
            };
          }),
        })),
      })),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const cfopService = {
      determinarTipoOperacaoEscriturada: jest.fn().mockReturnValue('ENTRADA'),
      analisarSentidoOperacao: jest
        .fn()
        .mockReturnValue({ tipo: 'ENTRADA', indeterminado: false }),
      resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
        cfop: '1102',
        revisaoNecessaria: false,
        origemResolucao: 'GLOBAL',
      }),
    };
    const storage = { download: jest.fn() };
    const service = new EscrituracaoFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      cfopService as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.reprocessar({ clienteId: 'cliente-1' }),
    ).resolves.toEqual({
      documentosProcessados: 1,
      itensAtualizados: 1,
      itensParaRevisao: 0,
      documentosComTpNfInferido: 0,
      documentosComFalhaIntegridade: 1,
      documentosComXmlIndisponivel: 1,
      documentosComXmlMalformado: 0,
      documentosComIdentidadeDivergente: 0,
      documentosComIntegridadeDivergente: 0,
      ctesAtualizados: 0,
      ctesComFalha: 0,
      sucesso: true,
    });
    expect(updates).toHaveLength(2);
    expect(updates[1].table).toBe(documentosFiscais);
    // O cabeçalho não decide a aptidão; a reavaliação única decide depois.
    expect(updates[1].values).not.toHaveProperty('escrituracaoStatus');
    expect(reavaliarDocumentoPosReconciliacao).toHaveBeenLastCalledWith(
      expect.anything(),
      'doc-1',
    );
    expect(updates[1].values).toMatchObject({
      tpNfXml: '1',
      tipoOperacaoEscriturada: 'ENTRADA',
    });
    // Falha de leitura não grava integridade: não há conferência a regredir.
    expect(updates[1].values).not.toHaveProperty('integridadeStatus');
    expect(updates[0].table).toBe(documentosFiscaisItens);
    expect(updates[0].values).toMatchObject({
      cfopXml: '5102',
      cfop: '1102',
      tipoOperacaoEscriturada: 'ENTRADA',
      cfopRevisaoNecessaria: false,
    });
    expect(storage.download).toHaveBeenCalledWith('documento.xml');
  });

  it('limita os downloads de XML e preserva a ordem de processamento', async () => {
    const TOTAL = XML_PARSE_BATCH_SIZE + 1;
    const documentos = Array.from({ length: TOTAL }, (_, indice) => ({
      id: `doc-${indice}`,
      emitenteCnpjCpf: `emitente-${indice}`,
      modelo: '55',
      situacao: 'AUTORIZADA',
      tpNfXml: '1',
      xmlKey: `xml-${indice}`,
    }));
    const queryResults = [
      [{ id: 'cliente-1', cnpj: '12345678000195' }],
      documentos,
      [],
    ];
    let queryIndex = 0;
    const select = jest.fn(() => ({
      from: () => ({
        where: () => {
          const result = queryResults[queryIndex++] ?? [];
          return queryIndex === 1
            ? { limit: () => Promise.resolve(result) }
            : Promise.resolve(result);
        },
      }),
    }));
    let liberarPrimeiro!: () => void;
    const primeiroPendente = new Promise<void>((resolve) => {
      liberarPrimeiro = resolve;
    });
    const download = jest.fn(async (key: string) => {
      if (key === 'xml-0') await primeiroPendente;
      return Buffer.from('XML inválido');
    });
    const ordemDeProcessamento: string[] = [];
    const determinarTipoOperacaoEscriturada = jest.fn(
      (_cliente: string, emitente: string) => {
        ordemDeProcessamento.push(emitente);
        return 'ENTRADA';
      },
    );
    const update = jest.fn(() => ({
      set: () => ({ where: () => Promise.resolve([]) }),
    }));
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      // Releitura de revisões sob lock: nenhum documento mudou desde o plano.
      select: jest.fn(() => ({
        from: () => ({ where: () => Promise.resolve([]) }),
      })),
      update,
    };
    const service = new EscrituracaoFiscalService(
      {
        db: {
          select,
          transaction: (
            callback: (transaction: typeof tx) => Promise<unknown>,
          ) => callback(tx),
        },
      } as never,
      { download } as never,
      {
        determinarTipoOperacaoEscriturada,
        analisarSentidoOperacao: jest.fn(
          (cliente: string, emitente: string) => ({
            tipo: determinarTipoOperacaoEscriturada(cliente, emitente),
            indeterminado: false,
          }),
        ),
      } as never,
      {} as never,
      {} as never,
    );

    const processamento = service.reprocessar({ clienteId: 'cliente-1' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const chamadasAntesDaLiberacao = download.mock.calls.map(([key]) => key);
    const updatesAntesDaLiberacao = update.mock.calls.length;
    liberarPrimeiro();
    const resultado = await processamento;

    // Só um lote de downloads começa enquanto o primeiro XML está pendente.
    expect(chamadasAntesDaLiberacao).toEqual(
      Array.from({ length: XML_PARSE_BATCH_SIZE }, (_, i) => `xml-${i}`),
    );
    expect(updatesAntesDaLiberacao).toBe(0);
    expect(download).toHaveBeenCalledTimes(TOTAL);
    expect(ordemDeProcessamento).toEqual(
      documentos.map((documento) => documento.emitenteCnpjCpf),
    );
    expect(update).toHaveBeenCalledTimes(TOTAL);
    expect(resultado).toEqual({
      documentosProcessados: TOTAL,
      itensAtualizados: 0,
      itensParaRevisao: 0,
      documentosComTpNfInferido: 0,
      documentosComFalhaIntegridade: TOTAL,
      documentosComXmlIndisponivel: 0,
      documentosComXmlMalformado: TOTAL,
      documentosComIdentidadeDivergente: 0,
      documentosComIntegridadeDivergente: 0,
      ctesAtualizados: 0,
      ctesComFalha: 0,
      sucesso: true,
    });
  });
});

describe('preservação de decisões no reprocessamento', () => {
  it('calcula a compra com ST antes da devolução mesmo quando a devolução vem primeiro no lote', async () => {
    const chave = '1'.repeat(44);
    const { service, cfop, updates } = reprocessFixture(
      { cfop: '5949', cfopXml: '1411' },
      true,
      {
        tpNfXml: '0',
        destinatarioCnpjCpf: 'cliente',
        documentosReferenciados: [{ tipo: 'NFE', chaveAcesso: chave }],
      },
      {
        documento: {
          id: 'doc-compra',
          modelo: '55',
          tpNfXml: '1',
          emitenteCnpjCpf: 'fornecedor-a',
          situacao: 'AUTORIZADA',
        },
        item: {
          id: 'item-compra',
          documentoFiscalId: 'doc-compra',
          cfop: '5405',
          cfopXml: '5405',
          codigoProduto: 'A',
          numeroItem: 1,
        },
      },
    );
    cfop.determinarTipoOperacaoEscriturada.mockImplementation(
      (_cliente, _emitente, tpNfXml) => (tpNfXml === '0' ? 'SAIDA' : 'ENTRADA'),
    );
    cfop.resolverCfopEquivalenteDetalhado
      .mockResolvedValueOnce({
        cfop: '1403',
        revisaoNecessaria: false,
        origemResolucao: 'REGRA_CLIENTE',
      })
      .mockResolvedValueOnce({
        cfop: '5411',
        revisaoNecessaria: false,
        origemResolucao: 'EQUIVALENCIA',
      });
    cfop.carregarCompraReferenciada.mockImplementation(
      ({ itensRecalculados }) => {
        const compra = itensRecalculados.get('item-compra');
        expect(compra).toMatchObject({
          cfop: '1403',
          revisaoNecessaria: false,
        });
        return Promise.resolve(
          new Map([['A', { cfop: compra.cfop, destinacaoSugerida: null }]]),
        );
      },
    );

    await expect(
      service.reprocessar({ clienteId: 'c1' }),
    ).resolves.toMatchObject({
      documentosProcessados: 2,
      itensAtualizados: 2,
      itensParaRevisao: 0,
    });
    expect(cfop.resolverCfopEquivalenteDetalhado).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfopXml: '1411',
        tipoOperacaoEscriturada: 'SAIDA',
        compraReferenciada: { cfop: '1403', destinacaoSugerida: null },
      }),
    );
    expect(updates[2]).toMatchObject({
      cfop: '5411',
      cfopXml: '1411',
      cfopRevisaoNecessaria: false,
    });
  });

  it('reclassifica a devolução de compra com os dados persistidos quando o XML está indisponível', async () => {
    const referencias = [{ tipo: 'NFE', chaveAcesso: '1'.repeat(44) }];
    const { service, cfop, updates } = reprocessFixture(
      { cfop: '1202', cfopXml: '1202' },
      true,
      {
        tpNfXml: '0',
        destinatarioCnpjCpf: 'cliente',
        documentosReferenciados: referencias,
      },
    );
    cfop.determinarTipoOperacaoEscriturada.mockReturnValue('SAIDA');
    cfop.carregarCompraReferenciada.mockResolvedValue(
      new Map([['A', { cfop: '1102', destinacaoSugerida: null }]]),
    );
    cfop.resolverCfopEquivalenteDetalhado.mockResolvedValue({
      cfop: '5202',
      revisaoNecessaria: false,
      origemResolucao: 'EQUIVALENCIA',
    });
    await service.reprocessar({ clienteId: 'c1' });
    expect(cfop.determinarTipoOperacaoEscriturada).toHaveBeenCalledWith(
      'cliente',
      'fornecedor-a',
      '0',
      'cliente',
    );
    expect(cfop.carregarCompraReferenciada).toHaveBeenCalledWith(
      expect.objectContaining({ documentosReferenciados: referencias }),
    );
    expect(cfop.resolverCfopEquivalenteDetalhado).toHaveBeenCalledWith(
      expect.objectContaining({
        tipoOperacaoEscriturada: 'SAIDA',
        cfopXml: '1202',
        compraReferenciada: { cfop: '1102', destinacaoSugerida: null },
      }),
    );
    expect(updates[0]).toMatchObject({
      cfop: '5202',
      cfopXml: '1202',
      tipoOperacaoEscriturada: 'SAIDA',
    });
    expect(updates[1]).toMatchObject({
      tipoOperacaoEscriturada: 'SAIDA',
    });
  });

  it('preserva CFOP manual sem chamar a classificação automática', async () => {
    const { service, cfop, updates } = reprocessFixture({
      cfopManual: true,
      cfop: '1556',
    });
    await service.reprocessar({ clienteId: 'c1' });
    expect(cfop.resolverCfopEquivalenteDetalhado).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({
      cfop: '1556',
      cfopOrigemResolucao: 'MANUAL',
    });
    expect(updates[0]).not.toHaveProperty('destinacaoMercadoria');
    expect(updates[0]).not.toHaveProperty('destinacaoInferida');
  });
  it('CFOP manual inativo não derruba o lote: item vai para revisão com REGRA_INATIVA', async () => {
    const { service, cfop, updates } = reprocessFixture({
      cfopManual: true,
      cfop: '1556',
    });
    cfop.resolverCfopManual = jest
      .fn()
      .mockRejectedValue(
        new BadRequestException('O CFOP informado está inativo no catálogo.'),
      );
    await expect(
      service.reprocessar({ clienteId: 'c1' }),
    ).resolves.toMatchObject({ itensParaRevisao: 1 });
    expect(updates[0]).toMatchObject({
      cfop: '1556',
      cfopOrigemResolucao: 'MANUAL',
      cfopRevisaoNecessaria: true,
      cfopMotivosRevisao: ['REGRA_INATIVA'],
      cfopSugerido: null,
    });
  });
  it('CFOP manual de outro sentido vira DECISAO_MANUAL_INCOMPATIVEL e preserva o código', async () => {
    const { service, cfop, updates } = reprocessFixture({
      cfopManual: true,
      cfop: '1556',
    });
    cfop.resolverCfopManual = jest
      .fn()
      .mockRejectedValue(
        new BadRequestException(
          'O CFOP 1556 é de entrada e não corresponde ao sentido escriturado.',
        ),
      );
    await service.reprocessar({ clienteId: 'c1' });
    expect(updates[0]).toMatchObject({
      cfop: '1556',
      cfopMotivosRevisao: ['DECISAO_MANUAL_INCOMPATIVEL'],
    });
  });
  it('regra que decidiu o item e foi inativada marca REGRA_INATIVA e revisão', async () => {
    const { service, updates } = reprocessFixture({
      regraAplicadaId: 'regra-antiga',
    });
    await service.reprocessar({ clienteId: 'c1' });
    expect(updates[0]).toMatchObject({
      cfopRevisaoNecessaria: true,
      cfopMotivosRevisao: ['REGRA_INATIVA'],
    });
  });
  it('grava a sugestão e os motivos estruturados da resolução pendente', async () => {
    const { service, cfop, updates } = reprocessFixture({});
    cfop.resolverCfopEquivalenteDetalhado.mockResolvedValue({
      cfop: '1949',
      revisaoNecessaria: true,
      origemResolucao: 'PENDENTE_CLASSIFICACAO',
      cfopSugerido: '1403',
      motivosRevisao: ['DESTINACAO_AMBIGUA'],
    });
    await service.reprocessar({ clienteId: 'c1' });
    expect(updates[0]).toMatchObject({
      cfopSugerido: '1403',
      cfopMotivosRevisao: ['DESTINACAO_AMBIGUA'],
    });
  });
  it('envia destinação manual e fornecedor à resolução e não sobrescreve o campo manual', async () => {
    const { service, cfop, updates } = reprocessFixture({
      destinacaoMercadoria: 'USO_CONSUMO',
    });
    await service.reprocessar({ clienteId: 'c1' });
    expect(cfop.resolverCfopEquivalenteDetalhado).toHaveBeenCalledWith(
      expect.objectContaining({
        destinacaoMercadoria: 'USO_CONSUMO',
        emitenteCnpjCpf: 'fornecedor-a',
        codigoProduto: 'A',
      }),
    );
    expect(updates[0]).not.toHaveProperty('destinacaoMercadoria');
  });
  it('aborta quando a versão do item mudou enquanto o XML era processado', async () => {
    const { service, updates } = reprocessFixture({}, false);
    await expect(service.reprocessar({ clienteId: 'c1' })).rejects.toThrow(
      'alterado durante o reprocessamento',
    );
    expect(updates).toHaveLength(1);
  });
});
function reprocessFixture(
  override: Record<string, unknown>,
  updateSucceeds = true,
  documentoOverride: Record<string, unknown> = {},
  compraReferenciada?: {
    documento: Record<string, unknown>;
    item: Record<string, unknown>;
  },
) {
  const queue = [
    [{ id: 'c1', cnpj: 'cliente' }],
    [
      {
        id: 'd1',
        emitenteCnpjCpf: 'fornecedor-a',
        modelo: '55',
        situacao: 'AUTORIZADA',
        tpNfXml: '1',
        xmlKey: 'xml',
        ...documentoOverride,
      },
      ...(compraReferenciada ? [compraReferenciada.documento] : []),
    ],
    [
      {
        id: 'i1',
        documentoFiscalId: 'd1',
        numeroItem: 1,
        cfop: '1102',
        cfopXml: '5102',
        codigoProduto: 'A',
        revisao: '2026-09-01 12:00:00.123456',
        ...override,
      },
      ...(compraReferenciada ? [compraReferenciada.item] : []),
    ],
  ];
  // Consulta de regras ativas, feita só quando algum item já foi decidido por regra.
  if (override.regraAplicadaId) queue.push([]);
  let index = 0;
  const select = jest.fn(() => ({
    from: () => ({
      where: () => {
        const result = queue[index++];
        return index === 1
          ? { limit: () => Promise.resolve(result) }
          : Promise.resolve(result);
      },
    }),
  }));
  const updates: Record<string, unknown>[] = [];
  const tx = {
    execute: jest.fn().mockResolvedValue(undefined),
    select: jest.fn(() => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    })),
    update: () => ({
      set: (value: Record<string, unknown>) => {
        updates.push(value);
        return {
          where: () => ({
            returning: () =>
              Promise.resolve(updateSucceeds ? [{ id: 'i1' }] : []),
          }),
        };
      },
    }),
  };
  const cfop = {
    determinarTipoOperacaoEscriturada: jest.fn().mockReturnValue('ENTRADA'),
    // O sentido conclusivo delega ao mock de tipo, como o serviço real faz.
    analisarSentidoOperacao: jest.fn((...args: unknown[]) => ({
      tipo: (cfop.determinarTipoOperacaoEscriturada as jest.Mock)(...args) as
        'ENTRADA' | 'SAIDA',
      indeterminado: false,
    })),
    carregarCompraReferenciada: jest.fn(),
    resolverCfopEquivalenteDetalhado: jest.fn().mockResolvedValue({
      cfop: '1556',
      revisaoNecessaria: false,
      origemResolucao: 'DESTINACAO_NCM',
    }),
    resolverCfopManual: jest
      .fn()
      .mockResolvedValue({ catalogo: { codigo: '1556' } }),
  };
  return {
    service: new EscrituracaoFiscalService(
      {
        db: {
          select,
          transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
        },
      } as never,
      {
        download: jest.fn().mockRejectedValue(new Error('XML indisponível')),
      } as never,
      cfop as never,
      {} as never,
      {} as never,
    ),
    cfop,
    updates,
  };
}

describe('comPrazo (leitura de XML no reprocessamento)', () => {
  afterEach(() => jest.useRealTimers());

  it('leitura que não responde vira erro no prazo, e o lote segue como XML indisponível', async () => {
    jest.useFakeTimers();
    const nunca = new Promise<Buffer>(() => undefined);
    const leitura = comPrazo(nunca, 10_000);
    jest.advanceTimersByTime(10_000);
    await expect(leitura).rejects.toThrow('Prazo de leitura do XML esgotado.');
  });

  it('leitura dentro do prazo devolve o conteúdo', async () => {
    await expect(comPrazo(Promise.resolve('ok'), 10_000)).resolves.toBe('ok');
  });
});
