import { AuthController } from './auth.controller';

describe('login: desvio do piloto de navegadores confiáveis', () => {
  const authenticateUser = jest.fn();
  const createSession = jest.fn();
  const consume = jest.fn();
  const info = jest.fn();
  const exigeDesafio = jest.fn();
  const iniciarLogin = jest.fn();
  const definirPreauth = jest.fn();
  const isFirstLogin = jest.fn();
  const isClientSuspended = jest.fn();
  const res = { setHeader: jest.fn(), cookie: jest.fn() };
  let controller: AuthController;

  beforeEach(() => {
    jest.clearAllMocks();
    consume.mockResolvedValue(undefined);
    createSession.mockResolvedValue(undefined);
    isFirstLogin.mockResolvedValue(false);
    isClientSuspended.mockResolvedValue(false);
    controller = new AuthController(
      { authenticateUser, createSession } as never,
      {} as never,
      { getOrThrow: () => 'test-secret', get: () => 'test' } as never,
      { consume } as never,
      { info } as never,
      {} as never,
      { isFirstLogin, isClientSuspended } as never,
      { isEnforced: () => false } as never,
      { exigeDesafio, iniciarLogin } as never,
      { definirPreauth } as never,
    );
  });

  const request = {
    ip: '127.0.0.1',
    headers: { 'x-auth-response-token': '1', 'user-agent': 'jest' },
    socket: {},
  } as never;
  const body = { email: 'Staff@Kontabb.com.br', password: 'senha' };

  it('staff do piloto recebe só o desafio: sem usuário, sem sessão e sem token', async () => {
    authenticateUser.mockResolvedValue({
      id: 'u1',
      name: 'Staff',
      email: 'staff@kontabb.com.br',
      role: 'ADMIN',
    });
    exigeDesafio.mockReturnValue(true);
    const expiraEm = new Date('2030-01-01T00:00:00.000Z');
    iniciarLogin.mockResolvedValue({
      etapa: 'ATIVACAO_TOTP',
      segredo: 'segredo-do-desafio',
      expiraEm,
    });
    const result = await controller.login(body, request, res as never);
    expect(result).toEqual({
      status: 'AUTENTICACAO_PENDENTE',
      etapa: 'ATIVACAO_TOTP',
      expiraEm: expiraEm.toISOString(),
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(definirPreauth).toHaveBeenCalledWith(
      res,
      'segredo-do-desafio',
      expiraEm,
    );
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(JSON.stringify(info.mock.calls)).not.toContain('segredo-do-desafio');
  });

  it('conta fora do piloto mantém o login atual, inclusive o token opt-in', async () => {
    authenticateUser.mockResolvedValue({
      id: 'u2',
      name: 'Colaborador',
      email: 'colab@kontabb.com.br',
      role: 'COLABORADOR',
    });
    exigeDesafio.mockReturnValue(false);
    const result = (await controller.login(body, request, res as never)) as {
      user: { id: string };
      session: { token?: string };
    };
    expect(iniciarLogin).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(result.user.id).toBe('u2');
    const [criada] = createSession.mock.calls[0] as [{ token: string }];
    expect(result.session.token).toBe(criada.token);
  });

  it('CLIENTE segue o fluxo atual com primeiroLogin e suspenso', async () => {
    authenticateUser.mockResolvedValue({
      id: 'c1',
      name: 'Cliente',
      email: 'c@kontabb.local',
      role: 'CLIENTE',
    });
    exigeDesafio.mockReturnValue(false);
    const result = (await controller.login(body, request, res as never)) as {
      user: { primeiroLogin?: boolean; suspenso?: boolean };
    };
    expect(result.user.primeiroLogin).toBe(false);
    expect(result.user.suspenso).toBe(false);
    expect(iniciarLogin).not.toHaveBeenCalled();
  });

  it('senha inválida não cria desafio nem sessão', async () => {
    authenticateUser.mockResolvedValue(null);
    await expect(controller.login(body, request, res as never)).rejects.toThrow(
      'Credenciais inválidas.',
    );
    expect(exigeDesafio).not.toHaveBeenCalled();
    expect(iniciarLogin).not.toHaveBeenCalled();
  });
});
