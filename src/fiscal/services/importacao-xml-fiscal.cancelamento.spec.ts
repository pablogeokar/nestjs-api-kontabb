import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ImportacaoXmlFiscalService } from './importacao-xml-fiscal.service';
import { documentosFiscais } from '../../database/schema';

const CHAVE = '31261169537189000152570010000001431000001432';
const EVENTO_XML = readFileSync(
  resolve(__dirname, '__fixtures__', `${CHAVE}-procEventoCTe.xml`),
  'utf8',
);
const target = {
  id: 'cliente-1',
  cnpj: '98765432000110',
  razaoSocial: 'Tomador',
};

function file(xml: string) {
  const buffer = Buffer.from(xml, 'utf8');
  return {
    originalname: 'evento.xml',
    mimetype: 'application/xml',
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
}

function buildService(db: unknown, storage: unknown = {}) {
  return new ImportacaoXmlFiscalService(
    { db } as never,
    storage as never,
    { error: jest.fn(), info: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

/** db cujo insert do pendente devolve `inserted` e cujo select de documento devolve `existing`. */
function buildDb(inserted: unknown[], existing: unknown[]) {
  const auditValues = jest
    .fn<{ catch: jest.Mock }, [unknown]>()
    .mockReturnValue({ catch: jest.fn() });
  const insert = jest.fn((table: unknown) => ({
    values: (values: unknown) =>
      table === documentosFiscais
        ? values
        : Object.assign(auditValues(values), {
            onConflictDoNothing: () => ({
              returning: () => Promise.resolve(inserted),
            }),
          }),
  }));
  const select = jest.fn().mockReturnValue({
    from: () => ({
      where: () => ({ limit: () => Promise.resolve(existing) }),
    }),
  });
  return { insert, select, auditValues };
}

describe('ImportacaoXmlFiscalService: evento de cancelamento', () => {
  it('sem cliente identificável registra o cancelamento por chave (pendente global)', async () => {
    const db = buildDb([{ id: 'p1' }], []);
    const service = buildService(db);
    jest
      .spyOn(service as never, 'findClientesForCancelamento')
      .mockResolvedValue([] as never);
    const persist = jest.spyOn(service as never, 'persistirDocumento');
    const result = await service.importar({
      files: [file(EVENTO_XML)],
      actorUserId: 'u',
      requestId: 'r',
    });
    expect(result.resultados[0]).toMatchObject({
      status: 'IMPORTADO',
      chave_acesso: CHAVE,
    });
    expect(persist).not.toHaveBeenCalled();
    expect(db.auditValues).toHaveBeenCalledWith(
      expect.objectContaining({
        acao: 'DOCUMENTO_FISCAL_CANCELAMENTO_EVENTO_IMPORTADO',
        entidadeTipo: 'DOCUMENTO_FISCAL',
        entidadeId: CHAVE,
      }),
    );
  });
  it('com cliente fixo grava o pendente, audita e não persiste documento', async () => {
    const db = buildDb([{ id: 'p1' }], []);
    const service = buildService(db);
    jest
      .spyOn(service as never, 'findClienteById')
      .mockResolvedValue(target as never);
    const persist = jest.spyOn(service as never, 'persistirDocumento');
    const result = await service.importar({
      files: [file(EVENTO_XML)],
      actorUserId: 'u',
      requestId: 'r',
      clienteId: target.id,
    });
    expect(result.resultados[0]).toMatchObject({
      status: 'IMPORTADO',
      tipo_documento: 'CTE',
      chave_acesso: CHAVE,
      importados: 1,
    });
    expect(persist).not.toHaveBeenCalled();
    expect(db.auditValues).toHaveBeenCalledWith(
      expect.objectContaining({
        acao: 'DOCUMENTO_FISCAL_CANCELAMENTO_EVENTO_IMPORTADO',
      }),
    );
  });

  it('reimportar o mesmo evento é idempotente', async () => {
    const db = buildDb([], []);
    const service = buildService(db);
    jest
      .spyOn(service as never, 'findClienteById')
      .mockResolvedValue(target as never);
    const result = await service.importar({
      files: [file(EVENTO_XML)],
      actorUserId: 'u',
      requestId: 'r',
      clienteId: target.id,
    });
    expect(result.resultados[0]).toMatchObject({
      status: 'DUPLICADO',
      duplicados: 1,
    });
    const acoes = db.auditValues.mock.calls.map(
      ([valores]) => (valores as { acao?: string }).acao,
    );
    expect(acoes).not.toContain(
      'DOCUMENTO_FISCAL_CANCELAMENTO_EVENTO_IMPORTADO',
    );
  });

  it('cancela o CT-e já existente pelo fluxo de persistência', async () => {
    const cteXml = readFileSync(
      resolve(__dirname, '__fixtures__', `${CHAVE}-cte.xml`),
      'utf8',
    );
    const db = buildDb(
      [{ id: 'p1' }],
      [{ situacao: 'AUTORIZADA', xmlKey: 'k.xml' }],
    );
    const service = buildService(db, {
      download: jest.fn().mockResolvedValue(Buffer.from(cteXml)),
    });
    jest
      .spyOn(service as never, 'findClienteById')
      .mockResolvedValue(target as never);
    const persist = jest
      .spyOn(service as never, 'persistirDocumento')
      .mockResolvedValue({ status: 'IMPORTADO', revisoes: [] } as never);
    const result = await service.importar({
      files: [file(EVENTO_XML)],
      actorUserId: 'u',
      requestId: 'r',
      clienteId: target.id,
    });
    expect(result.resultados[0].status).toBe('IMPORTADO');
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({
        documento: expect.objectContaining({
          chaveAcesso: CHAVE,
          situacao: 'CANCELADA',
        }) as unknown,
      }),
    );
  });
});
