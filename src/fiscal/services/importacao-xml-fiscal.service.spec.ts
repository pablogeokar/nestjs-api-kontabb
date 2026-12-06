import {
  ImportacaoXmlFiscalService,
  prepararNfseEscrituracao,
} from './importacao-xml-fiscal.service';
import { documentosFiscais, eventosAuditoria } from '../../database/schema';
import {
  parseManualFiscalXml,
  type ParsedDocumentoFiscal,
} from './dfe-document.parser';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('ImportacaoXmlFiscalService', () => {
  const storage = {
    upload: jest.fn(),
    uploadIfAbsent: jest.fn().mockResolvedValue(true),
    download: jest.fn(),
    delete: jest.fn(),
  };
  const logger = {
    info: jest.fn(),
    error: jest.fn(),
  };
  // Double do FiscalClosingService (tarefas 3.4/3.5): `withEscopoLock` apenas
  // executa a mutação (o lock é testado no serviço de fechamento), e a
  // sinalização de revisão pós-fechamento é um no-op aqui — este spec cobre a
  // persistência do documento, não a abertura de versão de revisão.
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
  let service: ImportacaoXmlFiscalService;

  beforeEach(() => {
    jest.clearAllMocks();
    storage.uploadIfAbsent.mockResolvedValue(true);
    service = new ImportacaoXmlFiscalService(
      {} as never,
      storage as never,
      logger as never,
      createCfopServiceMock() as never,
      {} as never,
      createClosingMock() as never,
    );
  });

  it('associa automaticamente o XML aos clientes participantes cadastrados', async () => {
    jest.spyOn(service as any, 'findClientesForDocument').mockResolvedValue([
      { id: 'cliente-1', cnpj: '12345678000195', razaoSocial: 'Emitente' },
      { id: 'cliente-2', cnpj: '98765432000110', razaoSocial: 'Destinatário' },
    ]);
    jest
      .spyOn(service as any, 'persistirDocumento')
      .mockResolvedValueOnce({ status: 'IMPORTADO', revisoes: [] })
      .mockResolvedValueOnce({ status: 'DUPLICADO', revisoes: [] });

    const result = await service.importar({
      files: [xmlFile(buildNfeProc())],
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result).toMatchObject({
      total_arquivos: 1,
      importados: 1,
      duplicados: 1,
      ignorados: 0,
      erros: 0,
    });
    expect(result.resultados[0]).toMatchObject({
      status: 'IMPORTADO',
      tipo_documento: 'NFE',
      importados: 1,
      duplicados: 1,
    });
  });

  it('expõe a revisão de CFOP sem transformar a importação em falha silenciosa', async () => {
    jest.spyOn(service as any, 'findClientesForDocument').mockResolvedValue([
      {
        id: 'cliente-1',
        cnpj: '98765432000110',
        razaoSocial: 'Destinatário',
      },
    ]);
    jest.spyOn(service as any, 'persistirDocumento').mockResolvedValue({
      status: 'IMPORTADO',
      revisoes: [
        {
          codigo: 'CFOP_DESTINO_NAO_CADASTRADO',
          mensagem: 'A conversão 5910 → 1910 não encontrou um destino ativo.',
          acao_recomendada: 'Cadastre o CFOP 1910 e reprocesse o período.',
          cliente_id: 'cliente-1',
          razao_social: 'Destinatário',
          numero_documento: '123',
          chave_acesso: '1'.repeat(44),
          itens: [
            {
              numero_item: 1,
              descricao: 'Produto',
              cfop_xml: '5910',
              cfop_aplicado: '1949',
              cfop_sugerido: '1910',
            },
          ],
        },
      ],
    });

    const result = await service.importar({
      files: [xmlFile(buildNfeProc())],
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result).toMatchObject({
      importados: 1,
      erros: 0,
      pendentes_revisao: 1,
    });
    expect(result.resultados[0]).toMatchObject({
      status: 'IMPORTADO',
      revisoes: [
        expect.objectContaining({
          codigo: 'CFOP_DESTINO_NAO_CADASTRADO',
          numero_documento: '123',
        }),
      ],
      clientes: [expect.objectContaining({ pendente_revisao: true })],
    });
  });

  it('impede que o cliente importe XML do qual nao participa', async () => {
    jest.spyOn(service as any, 'findClienteById').mockResolvedValue({
      id: 'cliente-3',
      cnpj: '11111111000191',
      razaoSocial: 'Outra empresa',
    });
    const persist = jest.spyOn(service as any, 'persistirDocumento');

    const result = await service.importar({
      files: [xmlFile(buildNfeProc())],
      actorUserId: 'user-1',
      requestId: 'request-1',
      clienteId: 'cliente-3',
    });

    expect(result.erros).toBe(1);
    expect(result.resultados[0].mensagem).toContain('não consta');
    expect(persist).not.toHaveBeenCalled();
  });

  it('descarta evento fiscal sem tentar persistir', async () => {
    const persist = jest.spyOn(service as any, 'persistirDocumento');
    const result = await service.importar({
      files: [
        xmlFile(
          '<procEventoNFe><evento><infEvento><chNFe>1</chNFe></infEvento></evento></procEventoNFe>',
          'evento.xml',
        ),
      ],
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result.ignorados).toBe(1);
    expect(result.resultados[0].status).toBe('IGNORADO');
    expect(persist).not.toHaveBeenCalled();
  });

  it('escritura a NFS-e como saída para o prestador e entrada para o tomador', () => {
    const parsed = parseManualFiscalXml(
      readFileSync(
        resolve(
          __dirname,
          '__fixtures__/webiss/NFSe_2026000000196_2WRT-ZASA.xml',
        ),
        'utf8',
      ),
    );
    if (parsed.status !== 'DOCUMENTO') throw new Error('Fixture inválida');

    const prestador = prepararNfseEscrituracao(
      {
        cnpj: '03155128000112',
      },
      parsed.documento,
    );
    const tomador = prepararNfseEscrituracao(
      {
        cnpj: '88636933587',
      },
      parsed.documento,
    );

    expect(prestador).toMatchObject({
      tipoOperacaoEscriturada: 'SAIDA',
      itens: [{ cfop: '5933', cfopXml: '5933' }],
    });
    expect(tomador).toMatchObject({
      tipoOperacaoEscriturada: 'ENTRADA',
      itens: [{ cfop: '1933', cfopXml: '1933' }],
    });
  });

  it('preserva itens e decisões de documento duplicado sem escrita ou novo upload', async () => {
    // 1ª consulta: cancelamento pendente (nenhum); 2ª: documento existente.
    const existingLimit = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: 'doc-1',
          situacao: 'AUTORIZADA',
          xmlKey: 'documento.xml',
          danfeKey: null,
        },
      ]);
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({ limit: existingLimit }),
      }),
    });
    const itemValues = jest.fn().mockResolvedValue(undefined);
    const tx = {
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue(undefined),
        }),
      }),
      delete: jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue(undefined),
      }),
      insert: jest.fn().mockReturnValue({ values: itemValues }),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const duplicateService = new ImportacaoXmlFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      logger as never,
      createCfopServiceMock() as never,
      {} as never,
      createClosingMock() as never,
    );
    const parsed = parseManualFiscalXml(buildNfeProc());
    if (parsed.status !== 'DOCUMENTO') throw new Error('Fixture inválida');

    const result = await (
      duplicateService as unknown as {
        persistirDocumento(input: {
          target: { id: string; cnpj: string; razaoSocial: string };
          documento: ParsedDocumentoFiscal;
          actorUserId: string;
          requestId: string;
        }): Promise<{
          status: 'IMPORTADO' | 'DUPLICADO';
          revisoes: unknown[];
        }>;
      }
    ).persistirDocumento({
      target: {
        id: 'cliente-1',
        cnpj: '12345678000195',
        razaoSocial: 'Emitente',
      },
      documento: parsed.documento,
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result).toEqual({ status: 'DUPLICADO', revisoes: [] });
    expect(transaction).not.toHaveBeenCalled();
    expect(tx.delete).not.toHaveBeenCalled();
    expect(itemValues).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('atualiza uma NFS-e autorizada quando chega o XML de cancelamento', async () => {
    const existingLimit = jest.fn().mockResolvedValue([
      {
        id: 'doc-nfse-1',
        situacao: 'AUTORIZADA',
        xmlKey: 'nfse-autorizada.xml',
        danfeKey: null,
      },
    ]);
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({ limit: existingLimit }),
      }),
    });
    const returning = jest.fn().mockResolvedValue([{ id: 'doc-nfse-1' }]);
    const updateValues = jest.fn((values: Record<string, unknown>) => {
      void values;
      return {
        where: jest.fn().mockReturnValue({ returning }),
      };
    });
    const auditValues = jest.fn().mockResolvedValue(undefined);
    const tx = {
      execute: jest.fn().mockResolvedValue(undefined),
      select: jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([]),
        }),
      }),
      update: jest.fn().mockReturnValue({ set: updateValues }),
      insert: jest.fn((table) => ({
        values:
          table === eventosAuditoria
            ? auditValues
            : jest.fn().mockResolvedValue(undefined),
      })),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const cancellationService = new ImportacaoXmlFiscalService(
      { db: { select, transaction } } as never,
      storage as never,
      logger as never,
      createCfopServiceMock() as never,
      {} as never,
      createClosingMock() as never,
    );
    const parsed = parseManualFiscalXml(
      readFileSync(
        resolve(
          __dirname,
          '__fixtures__/webiss/NFSe_2026000000196_2WRT-ZASA.xml',
        ),
        'utf8',
      ),
    );
    if (parsed.status !== 'DOCUMENTO' || !parsed.documento.nfseDados) {
      throw new Error('Fixture inválida');
    }
    const documento: ParsedDocumentoFiscal = {
      ...parsed.documento,
      situacao: 'CANCELADA',
      nfseDados: {
        ...parsed.documento.nfseDados,
        cancelada: true,
        substituida: true,
        dataHoraCancelamento: '2026-09-20T10:30:00.000',
        nfseSubstituidora: '2026000000199',
      },
    };

    const result = await (
      cancellationService as unknown as {
        persistirDocumento(input: {
          target: { id: string; cnpj: string; razaoSocial: string };
          documento: ParsedDocumentoFiscal;
          actorUserId: string;
          requestId: string;
        }): Promise<{
          status: 'IMPORTADO' | 'DUPLICADO';
          revisoes: unknown[];
        }>;
      }
    ).persistirDocumento({
      target: {
        id: 'cliente-1',
        cnpj: '03155128000112',
        razaoSocial: 'Prestador',
      },
      documento,
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result.status).toBe('IMPORTADO');
    expect(updateValues).toHaveBeenCalledWith(
      expect.objectContaining({
        situacao: 'CANCELADA',
        escriturado: false,
        escrituracaoStatus: 'NAO_ESCRITURAVEL',
      }),
    );
    const persistedValues = updateValues.mock.calls[0]?.[0];
    expect(persistedValues?.xmlKey).toBe(
      `clientes/03155128000112/fiscais/2026/09/nfse/${documento.chaveAcesso}.xml`,
    );
    const nfseDados = persistedValues?.nfseDados as
      Record<string, unknown> | undefined;
    expect(nfseDados).toMatchObject({
      cancelada: true,
      nfseSubstituidora: '2026000000199',
    });
    expect(storage.uploadIfAbsent).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith('nfse-autorizada.xml');
    expect(tx.insert).toHaveBeenCalledWith(eventosAuditoria);
    expect(auditValues).toHaveBeenCalledTimes(1);
    expect(auditValues).toHaveBeenCalledWith(
      expect.objectContaining({
        acao: 'DOCUMENTO_FISCAL_CANCELADO',
        entidadeId: 'doc-nfse-1',
        atorUserId: 'user-1',
      }),
    );
  });

  it('adquire o advisory lock por cliente + chaveAcesso ao persistir documento novo (R1.6/R1.7)', async () => {
    // Documento inexistente → a transação de persistência/reconciliação roda.
    const existingLimit = jest.fn().mockResolvedValue([]);
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({ limit: existingLimit }),
      }),
    });
    const dbInsert = jest.fn();

    const itemValues = jest.fn().mockResolvedValue(undefined);
    const returning = jest.fn().mockResolvedValue([{ id: 'doc-1' }]);
    // Reconciliação (F01): consulta os itens existentes (nenhum, doc novo).
    const txSelect = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        // Aceita `await where(...)` (reconciliação) e `.limit(1)` (reavaliação).
        where: jest.fn().mockImplementation(() =>
          Object.assign(Promise.resolve([]), {
            limit: () => Promise.resolve([]),
          }),
        ),
      }),
    });
    const txExecute = jest.fn().mockResolvedValue(undefined);
    const tx = {
      execute: txExecute,
      select: txSelect,
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ returning }),
        }),
      }),
      insert: jest.fn((table) =>
        table === documentosFiscais
          ? {
              values: jest.fn().mockReturnValue({
                onConflictDoNothing: jest.fn().mockReturnValue({ returning }),
              }),
            }
          : { values: itemValues },
      ),
    };
    const transaction = jest.fn(
      (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    );
    const newDocService = new ImportacaoXmlFiscalService(
      { db: { select, transaction, insert: dbInsert } } as never,
      storage as never,
      logger as never,
      createCfopServiceMock() as never,
      {} as never,
      createClosingMock() as never,
    );
    const parsed = parseManualFiscalXml(buildNfeProc());
    if (parsed.status !== 'DOCUMENTO') throw new Error('Fixture inválida');

    const result = await (
      newDocService as unknown as {
        persistirDocumento(input: {
          target: { id: string; cnpj: string; razaoSocial: string };
          documento: ParsedDocumentoFiscal;
          actorUserId: string;
          requestId: string;
        }): Promise<{
          status: 'IMPORTADO' | 'DUPLICADO';
          revisoes: unknown[];
        }>;
      }
    ).persistirDocumento({
      target: {
        id: 'cliente-1',
        cnpj: '98765432000110',
        razaoSocial: 'Empresa Destinatária',
      },
      documento: parsed.documento,
      actorUserId: 'user-1',
      requestId: 'request-1',
    });

    expect(result.status).toBe('IMPORTADO');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.insert).not.toHaveBeenCalledWith(eventosAuditoria);
    expect(dbInsert).not.toHaveBeenCalled();
    expect(storage.uploadIfAbsent).toHaveBeenCalledWith(
      `clientes/98765432000110/fiscais/2024/08/nfe/${parsed.documento.chaveAcesso}.xml`,
      expect.any(Buffer),
      'application/xml',
    );
    expect(storage.delete).not.toHaveBeenCalled();
    // R1.6/R1.7: serializa reimportações concorrentes manual × DF-e por
    // cliente + chaveAcesso (NÃO por NSU), usando o mesmo formato de chave do
    // caminho de distribuição para convergir no mesmo documento lógico.
    expectAdvisoryLockAcquired(
      txExecute,
      'cliente-1',
      parsed.documento.chaveAcesso,
    );
  });
});

// R1.6/R1.7: verifica que a transação adquiriu o advisory lock por
// cliente + chaveAcesso. A chave DEVE ser `fiscal-doc:${clienteId}:${chave}`
// (idêntica entre importação manual e distribuição DF-e) para que os dois
// canais serializem no mesmo par cliente+chave e nunca no NSU.
function expectAdvisoryLockAcquired(
  execute: jest.Mock,
  clienteId: string,
  chaveAcesso: string,
): void {
  const dialect = new PgDialect();
  const expectedKey = `fiscal-doc:${clienteId}:${chaveAcesso}`;
  const acquired = execute.mock.calls.some(([arg]) => {
    if (!arg || typeof arg !== 'object') {
      return false;
    }
    let rendered: { sql: string; params: unknown[] };
    try {
      rendered = dialect.sqlToQuery(arg as SQL);
    } catch {
      return false;
    }
    return (
      rendered.sql.includes('pg_advisory_xact_lock') &&
      rendered.params.includes(expectedKey)
    );
  });
  expect(acquired).toBe(true);
}

function xmlFile(xml: string, originalname = 'documento.xml') {
  const buffer = Buffer.from(xml, 'utf8');
  return {
    fieldname: 'files',
    originalname,
    encoding: '7bit',
    mimetype: 'application/xml',
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
}

function buildNfeProc() {
  const chave = buildAccessKey('55');
  return `<?xml version="1.0" encoding="UTF-8"?>
    <nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
      <NFe>
        <infNFe Id="NFe${chave}" versao="4.00">
          <ide><mod>55</mod><serie>1</serie><nNF>123</nNF><dhEmi>2024-08-15T10:45:00-03:00</dhEmi><tpNF>1</tpNF></ide>
          <emit><CNPJ>12345678000195</CNPJ><xNome>Empresa Emitente</xNome></emit>
          <dest><CNPJ>98765432000110</CNPJ><xNome>Empresa Destinatária</xNome></dest>
          <det nItem="1"><prod>
            <cProd>PROD-1</cProd><cEAN>SEM GTIN</cEAN><xProd>Produto</xProd><NCM>84713012</NCM>
            <CFOP>5102</CFOP><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>150.7500000000</vUnCom>
            <vProd>150.75</vProd><cEANTrib>SEM GTIN</cEANTrib><uTrib>UN</uTrib>
            <qTrib>1.0000</qTrib><vUnTrib>150.7500000000</vUnTrib><indTot>1</indTot>
          </prod><imposto /></det>
          <total><ICMSTot><vNF>150.75</vNF></ICMSTot></total>
        </infNFe>
      </NFe>
      <protNFe><infProt><chNFe>${chave}</chNFe><cStat>100</cStat></infProt></protNFe>
    </nfeProc>`;
}

function createCfopServiceMock() {
  return {
    prepararItensEscrituracao: jest.fn(
      (params: {
        itens: Array<{ cfop: string }>;
        emitenteCnpjCpf: string;
        clienteCnpjCpf: string;
      }) => {
        const tipoOperacaoEscriturada =
          params.emitenteCnpjCpf === params.clienteCnpjCpf
            ? 'SAIDA'
            : 'ENTRADA';
        return Promise.resolve({
          tipoOperacaoEscriturada,
          revisoes: [],
          itens: params.itens.map((item) => ({
            ...item,
            cfopXml: item.cfop,
            cfop:
              tipoOperacaoEscriturada === 'ENTRADA' && item.cfop[0] === '5'
                ? `1${item.cfop.slice(1)}`
                : item.cfop,
            tipoOperacaoEscriturada,
            cfopRevisaoNecessaria: false,
          })),
        });
      },
    ),
  };
}

function buildAccessKey(modelo: string): string {
  const base = `29240812345678000195${modelo}001000000123112345678`;
  let weight = 2;
  let sum = 0;
  for (let index = 42; index >= 0; index--) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  const digit = remainder === 0 || remainder === 1 ? 0 : 11 - remainder;
  return `${base}${digit}`;
}
