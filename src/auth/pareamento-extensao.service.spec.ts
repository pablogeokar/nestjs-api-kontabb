import { PareamentoExtensaoService } from './pareamento-extensao.service';
import { StaffExtensionConfig } from './staff-extension-config';

const PERMITIDA = 'a'.repeat(32);

describe('PareamentoExtensaoService', () => {
  const transaction = jest.fn();
  const consume = jest.fn();
  const service = new PareamentoExtensaoService(
    { db: { transaction } } as never,
    {} as never,
    new StaffExtensionConfig({ get: () => PERMITIDA } as never),
    { consume } as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it('autorizar recusa ID fora da lista antes de limitar ou abrir transação', async () => {
    await expect(
      service.autorizar(
        { userId: 'u', sessionId: 's' },
        'b'.repeat(32),
        'x'.repeat(43),
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'EXTENSAO_NAO_PERMITIDA' },
    });
    expect(consume).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('resgatar recusa Origin fora da lista sem tocar no banco', async () => {
    await expect(
      service.resgatar('b'.repeat(32), 'c', 'v', { ip: null, userAgent: null }),
    ).rejects.toMatchObject({
      status: 401,
      response: { code: 'PAREAMENTO_INVALIDO' },
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('resgatar sem código conhecido responde PAREAMENTO_INVALIDO', async () => {
    transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn({
        select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
      }),
    );
    await expect(
      service.resgatar(PERMITIDA, 'c', 'v', { ip: null, userAgent: null }),
    ).rejects.toMatchObject({
      status: 401,
      response: { code: 'PAREAMENTO_INVALIDO' },
    });
  });
});
