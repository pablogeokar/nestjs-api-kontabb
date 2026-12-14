import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AuthController } from './auth.controller';
import type { AuthService } from './auth.service';
import { sha256Hex } from './security-tokens';
import {
  evaluateSession,
  type PolicyInput,
  type SessionRow,
} from './session-policy';
import { ProtecaoContaService } from './protecao-conta.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffLoginService } from './staff-login.service';

const AGORA = new Date('2026-05-01T12:00:00Z');
const FUTURO = new Date('2026-05-02T12:00:00Z');
const SEGREDO = 'segredo-do-navegador';

const politica = (env: Record<string, string | undefined>) =>
  new StaffDevicePolicyConfig({
    get: (key: string) => env[key],
  } as unknown as ConfigService);

function linha(parcial: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: 'sessao-1',
    tipo: 'LEGADA',
    userId: 'user-1',
    userName: 'Conta',
    userEmail: 'conta@kontabb.com.br',
    userRole: 'ADMIN',
    expiresAt: FUTURO,
    navegadorId: null,
    versaoSeguranca: null,
    mfaConfirmadoEm: null,
    sessaoOrigemId: null,
    versaoAtual: null,
    totpAtivadoEm: null,
    exigidaEm: null,
    empresaObrigatoria: null,
    navId: null,
    navUserId: null,
    navSegredoHash: null,
    navExpiraEm: null,
    navRevogadoEm: null,
    origId: null,
    origTipo: null,
    origUserId: null,
    origExpiresAt: null,
    origNavegadorId: null,
    origVersaoSeguranca: null,
    ...parcial,
  };
}

function web(parcial: Partial<SessionRow> = {}): SessionRow {
  return linha({
    tipo: 'WEB_STAFF',
    navegadorId: 'nav-1',
    versaoSeguranca: 3,
    versaoAtual: 3,
    navId: 'nav-1',
    navUserId: 'user-1',
    navSegredoHash: sha256Hex(SEGREDO),
    ...parcial,
  });
}

function entrada(config: StaffDevicePolicyConfig, userId = 'user-1') {
  return {
    now: AGORA,
    transport: 'cookie',
    ambiguous: false,
    deviceSecret: SEGREDO,
    enforced: config.isEnforced(userId),
    clienteProtecaoHabilitada: config.clienteProtecaoHabilitada,
  } satisfies PolicyInput;
}

/** Banco sem nenhuma linha em usuarios_seguranca nem em clientes. */
const bancoSemLinhas = {
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
    }),
  },
} as never;
describe('expansão da exigência (STAFF_DEVICE_ENFORCE_ALL)', () => {
  const desligada = politica({});
  const ligada = politica({ STAFF_DEVICE_ENFORCE_ALL: 'true' });

  describe('etapaDeLogin', () => {
    const servico = (config: StaffDevicePolicyConfig) =>
      new StaffLoginService(
        {} as never,
        { get: () => undefined } as never,
        config,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        new ProtecaoContaService(bancoSemLinhas, config),
      );
    it('flag desligada: staff fora da lista não exige desafio', async () => {
      const s = servico(desligada);
      expect(await s.etapaDeLogin('user-1', 'ADMIN')).toBeNull();
      expect(await s.etapaDeLogin('user-1', 'COLABORADOR')).toBeNull();
    });
    it('flag ligada: ADMIN e COLABORADOR exigem desafio, CLIENTE não', async () => {
      const s = servico(ligada);
      expect(await s.etapaDeLogin('user-1', 'ADMIN')).toBe('ATIVACAO_TOTP');
      expect(await s.etapaDeLogin('user-1', 'COLABORADOR')).toBe(
        'ATIVACAO_TOTP',
      );
      expect(await s.etapaDeLogin('user-1', 'CLIENTE')).toBeNull();
    });
  });

  describe('sessão LEGADA', () => {
    it('flag desligada: aceita LEGADA de staff fora da lista', () => {
      expect(evaluateSession(linha(), entrada(desligada)).ok).toBe(true);
    });

    it.each(['ADMIN', 'COLABORADOR'])(
      'flag ligada: recusa LEGADA de %s',
      (userRole) => {
        const decisao = evaluateSession(linha({ userRole }), entrada(ligada));
        expect(decisao).toMatchObject({
          ok: false,
          status: 401,
          code: 'SESSAO_LEGADA_NAO_PERMITIDA',
        });
      },
    );

    it('flag ligada: aceita LEGADA de CLIENTE', () => {
      expect(
        evaluateSession(linha({ userRole: 'CLIENTE' }), entrada(ligada)).ok,
      ).toBe(true);
    });
  });

  describe('rollback', () => {
    it('WEB_STAFF válida segue válida com a flag ligada e depois desligada', () => {
      expect(evaluateSession(web(), entrada(ligada)).ok).toBe(true);
      expect(evaluateSession(web(), entrada(desligada)).ok).toBe(true);
    });
  });

  describe('POST /auth/extension/login', () => {
    const authenticateUser = jest.fn();
    const createSession = jest.fn<
      Promise<void>,
      [Parameters<AuthService['createSession']>[0]]
    >();
    const request = {
      ip: '127.0.0.1',
      headers: { 'user-agent': 'Kontabb extension' },
    } as never;
    const controlador = (config: StaffDevicePolicyConfig) =>
      new AuthController(
        { authenticateUser, createSession } as never,
        {} as never,
        { getOrThrow: () => 'test-secret', get: () => 'test' } as never,
        { consume: jest.fn().mockResolvedValue(undefined) } as never,
        { info: jest.fn() } as never,
        {} as never,
        {} as never,
        new ProtecaoContaService(bancoSemLinhas, config),
        {} as never,
        {} as never,
      );
    const entrar = (role: string, config: StaffDevicePolicyConfig) => {
      authenticateUser.mockResolvedValue({
        id: 'user-1',
        name: 'Conta',
        email: 'conta@kontabb.com.br',
        role,
      });
      return controlador(config).extensionLogin(
        { email: 'conta@kontabb.com.br', password: 'senha' },
        request,
      );
    };

    beforeEach(() => {
      jest.clearAllMocks();
      createSession.mockResolvedValue(undefined);
    });

    it('flag desligada: emite sessão para staff fora da lista', async () => {
      await entrar('ADMIN', desligada);
      expect(createSession).toHaveBeenCalledTimes(1);
    });

    it.each(['ADMIN', 'COLABORADOR'])(
      'flag ligada: %s recebe 403 LOGIN_EXTENSAO_NAO_PERMITIDO sem sessão',
      async (role) => {
        const erro = await entrar(role, ligada).catch((e: unknown) => e);
        expect(erro).toBeInstanceOf(ForbiddenException);
        expect((erro as ForbiddenException).getResponse()).toMatchObject({
          code: 'LOGIN_EXTENSAO_NAO_PERMITIDO',
        });
        expect(createSession).not.toHaveBeenCalled();
      },
    );

    it('flag ligada: CLIENTE segue com o 403 de perfil', async () => {
      const erro = await entrar('CLIENTE', ligada).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(ForbiddenException);
      expect((erro as ForbiddenException).getResponse()).not.toMatchObject({
        code: 'LOGIN_EXTENSAO_NAO_PERMITIDO',
      });
      expect(createSession).not.toHaveBeenCalled();
    });
  });
});
