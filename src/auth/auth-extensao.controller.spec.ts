import { AuthExtensaoController } from './auth-extensao.controller';

const ID = 'a'.repeat(32);
const TOKEN43 = 'x'.repeat(43);

describe('AuthExtensaoController', () => {
  const autorizar = jest.fn();
  const resgatar = jest.fn();
  const controller = new AuthExtensaoController({
    autorizar,
    resgatar,
  } as never);
  const res = () => ({ setHeader: jest.fn() });

  beforeEach(() => jest.clearAllMocks());

  it('resgatar extrai o ID do Origin e responde sem cache', async () => {
    resgatar.mockResolvedValue({
      sessao: { token: 't', expiraEm: new Date('2030-01-01T00:00:00Z') },
      usuario: { id: 'u', name: 'N', email: 'e', role: 'ADMIN' },
    });
    const resposta = res();
    const out = await controller.resgatar(
      { codigo: TOKEN43, verificador: TOKEN43 },
      {
        headers: { origin: `chrome-extension://${ID}`, 'user-agent': 'ua' },
        ip: '127.0.0.1',
      } as never,
      resposta as never,
    );
    expect(resposta.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
    expect(resgatar).toHaveBeenCalledWith(ID, TOKEN43, TOKEN43, {
      ip: '127.0.0.1',
      userAgent: 'ua',
    });
    expect(out.token).toBe('t');
  });

  it.each([
    undefined,
    'http://localhost:3000',
    `chrome-extension://${ID}/`,
    `chrome-extension://${'z'.repeat(32)}`,
    'null',
  ])('resgatar recusa Origin %s sem chamar o serviço', async (origin) => {
    await expect(
      controller.resgatar(
        { codigo: TOKEN43, verificador: TOKEN43 },
        { headers: { origin }, ip: '1' } as never,
        res() as never,
      ),
    ).rejects.toMatchObject({
      response: { code: 'PAREAMENTO_INVALIDO' },
      status: 401,
    });
    expect(resgatar).not.toHaveBeenCalled();
  });

  it('autorizar só aceita sessão WEB_STAFF e responde sem cache', async () => {
    autorizar.mockResolvedValue({
      codigo: 'c',
      expiraEm: new Date('2030-01-01T00:00:00Z'),
    });
    const resposta = res();
    const out = await controller.autorizar(
      { extensaoId: ID, desafio: TOKEN43 },
      {
        user: { id: 'u' },
        authDecision: { ok: true, session: { id: 's', tipo: 'WEB_STAFF' } },
      } as never,
      resposta as never,
    );
    expect(resposta.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
    expect(autorizar).toHaveBeenCalledWith(
      { userId: 'u', sessionId: 's' },
      ID,
      TOKEN43,
    );
    expect(out).toEqual({ codigo: 'c', expiraEm: '2030-01-01T00:00:00.000Z' });

    await expect(
      controller.autorizar(
        { extensaoId: ID, desafio: TOKEN43 },
        {
          user: { id: 'u' },
          authDecision: { ok: true, session: { id: 's', tipo: 'EXTENSAO' } },
        } as never,
        res() as never,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
