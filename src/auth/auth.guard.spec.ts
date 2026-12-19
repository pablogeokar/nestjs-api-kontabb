import {
  ForbiddenException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthGuard } from './auth.guard';
import type { AuthService } from './auth.service';
import type { SessionTokenService } from './session-token.service';
import type { AppLogger } from '../common/logger.service';
import type { CurrentUser, UserRole } from '../common/types';

function executionContext(request: Request): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: jest.fn(),
      getNext: jest.fn(),
    }),
    getHandler: jest.fn(),
    getClass: jest.fn(),
  } as unknown as ExecutionContext;
}

function currentUser(role: UserRole): CurrentUser {
  return {
    id: 'user-id',
    name: 'User',
    email: 'user@example.com',
    role,
  };
}

const credential = {
  token: 'raw-token',
  transport: 'cookie',
  ambiguous: false,
};
function allowed(
  role: UserRole,
  session: Partial<{
    tipo: string;
    mfaConfirmadoEm: Date | null;
  }> = {},
) {
  return {
    ok: true,
    user: currentUser(role),
    cliente:
      role === 'CLIENTE' ? { suspenso: false, primeiroLogin: false } : null,
    session: {
      id: 'session-id',
      tipo: 'LEGADA',
      transport: 'cookie',
      navegadorId: null,
      mfaConfirmadoEm: null,
      ...session,
    },
  };
}
function denied(status: 401 | 403, code: string) {
  return { ok: false, status, code, message: 'negado' };
}
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as {
      getStatus: () => number;
      getResponse: () => { code: string };
    };
  }
  throw new Error('esperava falha');
}
describe('AuthGuard', () => {
  let metadata: Record<string, unknown> = {};
  const authorizeRequest = jest.fn();
  const getClientPreviewUser = jest.fn();
  const extractCredential = jest.fn();
  const getAllAndOverride = jest.fn();
  const info = jest.fn();
  const guard = new AuthGuard(
    { authorizeRequest, getClientPreviewUser } as unknown as AuthService,
    { getAllAndOverride } as unknown as Reflector,
    { extractCredential } as unknown as SessionTokenService,
    { info } as unknown as AppLogger,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    metadata = {};
    getAllAndOverride.mockImplementation((key: string) => metadata[key]);
    extractCredential.mockReturnValue(credential);
  });

  it('returns 401 when the request has no valid credential', async () => {
    extractCredential.mockReturnValue(null);
    authorizeRequest.mockResolvedValue(denied(401, 'SESSAO_INVALIDA'));
    await expect(
      guard.canActivate(executionContext({} as Request)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(authorizeRequest).toHaveBeenCalledWith(null, expect.anything());
  });

  it('returns 401 for a missing or expired database session', async () => {
    authorizeRequest.mockResolvedValue(denied(401, 'SESSAO_INVALIDA'));
    const error = await failure(
      guard.canActivate(executionContext({} as Request)),
    );
    expect(error).toBeInstanceOf(UnauthorizedException);
    expect(error.getResponse().code).toBe('SESSAO_INVALIDA');
  });

  it.each<UserRole>(['ADMIN', 'COLABORADOR', 'CLIENTE'])(
    'accepts authenticated role %s when the route has no role restriction',
    async (role) => {
      const request = {} as Request & { user?: CurrentUser };
      authorizeRequest.mockResolvedValue(allowed(role));

      await expect(guard.canActivate(executionContext(request))).resolves.toBe(
        true,
      );
      expect(request.user?.role).toBe(role);
    },
  );

  it('returns 403 when a valid session lacks the required role', async () => {
    authorizeRequest.mockResolvedValue(allowed('CLIENTE'));
    metadata = { roles: ['ADMIN', 'COLABORADOR'] };
    const error = await failure(
      guard.canActivate(executionContext({} as Request)),
    );
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse().code).toBe('SEM_PERMISSAO');
  });

  it.each(['cookie', 'bearer'])(
    'bloqueia conta restrita com %s antes do handler',
    async (transport) => {
      extractCredential.mockReturnValue({ ...credential, transport });
      for (const [cliente, code] of [
        [{ suspenso: true, primeiroLogin: true }, 'CLIENTE_SUSPENSO'],
        [
          { suspenso: false, primeiroLogin: true },
          'PRIMEIRO_ACESSO_OBRIGATORIO',
        ],
        [null, 'CLIENTE_SEM_VINCULO'],
      ] as const) {
        authorizeRequest.mockResolvedValue({ ...allowed('CLIENTE'), cliente });
        for (const path of [
          '/api/guias/1/pagar',
          '/api/fiscal/documentos',
          '/api/cliente/logo',
          '/api/rh/folhas',
          '/api/cliente/first-login',
        ]) {
          const erro = await failure(
            guard.canActivate(executionContext({ path } as Request)),
          );
          expect(erro.getStatus()).toBe(403);
          expect(erro.getResponse().code).toBe(code);
        }
      }
    },
  );

  it('a exceção explícita de primeiro acesso nunca libera suspensão', async () => {
    metadata = { primeiroAcesso: true };
    for (const suspenso of [true, false]) {
      authorizeRequest.mockResolvedValue({
        ...allowed('CLIENTE'),
        cliente: { suspenso, primeiroLogin: true },
      });
      const result = guard.canActivate(executionContext({} as Request));
      if (suspenso)
        await expect(result).rejects.toBeInstanceOf(ForbiddenException);
      else await expect(result).resolves.toBe(true);
    }
  });

  const previewId = 'b79d52a5-cc3f-40bb-aae2-40a266c20967';

  it('uses the selected client identity on a client portal route for staff', async () => {
    const request = {
      headers: { 'x-client-preview-id': previewId },
      path: '/api/fiscal/documentos',
      method: 'GET',
    } as unknown as Request & { user?: CurrentUser };
    authorizeRequest.mockResolvedValue(allowed('ADMIN'));
    getClientPreviewUser.mockResolvedValue({
      ...currentUser('CLIENTE'),
      id: 'client-user-id',
      suspenso: false,
      primeiroLogin: false,
    });

    await expect(guard.canActivate(executionContext(request))).resolves.toBe(
      true,
    );
    expect(getClientPreviewUser).toHaveBeenCalledWith(previewId);
    expect(request.user).toMatchObject({
      id: 'client-user-id',
      role: 'CLIENTE',
      impersonatedBy: 'user-id',
    });
  });

  it('rejects preview headers from clients and on administrative routes', async () => {
    const request = {
      headers: { 'x-client-preview-id': previewId },
      path: '/api/fiscal/documentos',
      method: 'GET',
    } as unknown as Request;
    authorizeRequest.mockResolvedValue(allowed('CLIENTE'));
    await expect(
      guard.canActivate(executionContext(request)),
    ).rejects.toBeInstanceOf(ForbiddenException);

    authorizeRequest.mockResolvedValue(allowed('ADMIN'));
    const adminRequest = {
      ...request,
      path: '/api/admin/clientes',
    } as Request;
    await expect(
      guard.canActivate(executionContext(adminRequest)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(getClientPreviewUser).not.toHaveBeenCalled();
  });

  it.each([
    [true, false, 'GET'],
    [false, true, 'GET'],
    [false, false, 'PATCH'],
  ] as const)(
    'bloqueia prévia restrita ou escrita (%s, %s, %s)',
    async (suspenso, primeiroLogin, method) => {
      const request = {
        headers: { 'x-client-preview-id': previewId },
        path: '/api/guias/123/pagar',
        method,
      } as unknown as Request;
      authorizeRequest.mockResolvedValue(allowed('COLABORADOR'));
      getClientPreviewUser.mockResolvedValue({
        ...currentUser('CLIENTE'),
        suspenso,
        primeiroLogin,
      });
      await expect(
        guard.canActivate(executionContext(request)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  describe('sessão EXTENSAO', () => {
    const extensao = () => allowed('COLABORADOR', { tipo: 'EXTENSAO' });
    it('recusa rota sem @ExtensionAccess() com 403 estável', async () => {
      authorizeRequest.mockResolvedValue(extensao());
      const error = await failure(
        guard.canActivate(executionContext({} as Request)),
      );
      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.getResponse().code).toBe('EXTENSAO_ROTA_NAO_PERMITIDA');
    });
    it('aceita rota marcada com @ExtensionAccess()', async () => {
      authorizeRequest.mockResolvedValue(extensao());
      metadata = { extensionAccess: true };
      await expect(
        guard.canActivate(executionContext({} as Request)),
      ).resolves.toBe(true);
    });
    it('nunca assume prévia de cliente', async () => {
      authorizeRequest.mockResolvedValue(extensao());
      metadata = { extensionAccess: true };
      const request = {
        headers: { 'x-client-preview-id': previewId },
        path: '/api/guias/123/pagar',
        method: 'PATCH',
      } as unknown as Request;
      await expect(
        guard.canActivate(executionContext(request)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(getClientPreviewUser).not.toHaveBeenCalled();
    });
  });
  describe('@RequireRecentMfa()', () => {
    beforeEach(() => {
      metadata = { recentMfa: true };
    });
    it.each([null, new Date(Date.now() - 6 * 60 * 1000)])(
      'responde 403 MFA_RECENTE_NECESSARIO sem MFA recente (%s)',
      async (mfaConfirmadoEm) => {
        authorizeRequest.mockResolvedValue(
          allowed('ADMIN', { tipo: 'WEB_STAFF', mfaConfirmadoEm }),
        );
        const error = await failure(
          guard.canActivate(executionContext({} as Request)),
        );
        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse().code).toBe('MFA_RECENTE_NECESSARIO');
      },
    );
    it('aceita MFA confirmado nos últimos 5 minutos', async () => {
      authorizeRequest.mockResolvedValue(
        allowed('ADMIN', {
          tipo: 'WEB_STAFF',
          mfaConfirmadoEm: new Date(Date.now() - 60 * 1000),
        }),
      );
      await expect(
        guard.canActivate(executionContext({} as Request)),
      ).resolves.toBe(true);
    });
  });
  it('repassa o veredito 403 da política (origem não autorizada)', async () => {
    authorizeRequest.mockResolvedValue(denied(403, 'ORIGEM_NAO_AUTORIZADA'));
    const error = await failure(
      guard.canActivate(executionContext({} as Request)),
    );
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse().code).toBe('ORIGEM_NAO_AUTORIZADA');
  });
});
