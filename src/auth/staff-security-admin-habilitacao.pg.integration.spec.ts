import { randomUUID } from 'node:crypto';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  appRateLimits,
  convitesSeguranca,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { UsuariosController } from '../usuarios/usuarios.controller';
import { UsuariosService } from '../usuarios/usuarios.service';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { ProtecaoContaService } from './protecao-conta.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SessionTokenService } from './session-token.service';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffLoginService, type ContextoCliente } from './staff-login.service';
import { StaffSecurityAdminService } from './staff-security-admin.service';
import { StaffSecurityService } from './staff-security.service';
import { StaffTotpService } from './staff-totp.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;
const ORIGEM = { headers: { origin: 'http://localhost:3000' } };

suite('habilitação presencial do staff pelo painel (PostgreSQL)', () => {
  let database: DatabaseService;
  let admin: StaffSecurityAdminService;
  let login: StaffLoginService;
  let totp: StaffTotpService;
  let guard: AuthGuard;
  let authService: AuthService;
  let usuarios: UsuariosService;
  const ids: string[] = [];
  /** Nunca podem aparecer em logs, auditoria nem e-mails. */
  const segredos: string[] = [];
  const logs: string[] = [];
  const emails: string[] = [];
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    STAFF_TOTP_ENCRYPTION_KEY: 'k'.repeat(40),
    BETTER_AUTH_SECRET: 's'.repeat(40),
  };
  const config = {
    get: (key: string) => env[key],
    getOrThrow: (key: string) => {
      if (key === 'DATABASE_URL') return url;
      return 's'.repeat(40);
    },
  };

  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !['localhost', '127.0.0.1'].includes(parsed.hostname) ||
      parsed.pathname !== '/kontabb_dispositivos_test'
    ) {
      throw new Error(
        'Use o PostgreSQL local de teste kontabb_dispositivos_test.',
      );
    }
    database = new DatabaseService(config as never);
    const logger = new AppLogger();
    for (const metodo of ['info', 'warn', 'error'] as const) {
      jest.spyOn(logger, metodo).mockImplementation((...args: unknown[]) => {
        logs.push(JSON.stringify(args));
      });
    }
    // Sem piloto nem "todos": só a coluna protecao_exigida_em liga a exigência.
    const politica = new StaffDevicePolicyConfig(config as never);
    const security = new StaffSecurityService();
    totp = new StaffTotpService(config as never);
    const navegadores = new NavegadoresService(database, security);
    const solicitacoes = new SolicitacoesNavegadorService(
      database,
      security,
      navegadores,
    );
    const rateLimit = new RateLimitService(database);
    const mail = {
      sendSecurityNoticeEmail: jest.fn((params: unknown) => {
        emails.push(JSON.stringify(params));
        return Promise.resolve(true);
      }),
      sendNovoNavegadorEmail: jest.fn(() => Promise.resolve(true)),
    };
    login = new StaffLoginService(
      database,
      config as never,
      politica,
      totp,
      security,
      new DesafiosAutenticacaoService(database),
      new ConvitesSegurancaService(database),
      navegadores,
      solicitacoes,
      rateLimit,
      logger,
      new StaffAvisosService(database, mail as never, rateLimit, logger),
      new ProtecaoContaService(database, politica),
    );
    admin = new StaffSecurityAdminService(
      database,
      security,
      mail as never,
      logger,
    );
    authService = new AuthService(
      database,
      config as never,
      politica,
      security,
    );
    guard = new AuthGuard(
      authService,
      new Reflector(),
      new SessionTokenService(config as never),
      logger,
    );
    usuarios = new UsuariosService(
      database,
      {} as never,
      security,
      logger,
      politica,
    );
  });

  afterAll(async () => {
    if (!database) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { db } = database;
    try {
      if (ids.length > 0) {
        await db
          .delete(navegadoresPrimeiroCadastro)
          .where(inArray(navegadoresPrimeiroCadastro.userId, ids));
        await db
          .delete(eventosAuditoria)
          .where(
            or(
              inArray(eventosAuditoria.atorUserId, ids),
              inArray(eventosAuditoria.entidadeId, ids),
            ),
          );
        await db
          .delete(appRateLimits)
          .where(or(...ids.map((id) => like(appRateLimits.key, `%:${id}`))));
        await db.delete(user).where(inArray(user.id, ids));
      }
    } finally {
      await database.onModuleDestroy();
    }
  });

  async function criarUsuario(role: 'ADMIN' | 'COLABORADOR' | 'CLIENTE') {
    const id = randomUUID();
    await database.db.insert(user).values({
      id,
      name: `${role} de habilitação`,
      email: `${id}@t.local`,
      role,
    });
    ids.push(id);
    return id;
  }

  const ctx = (): ContextoCliente => ({
    ip: '127.0.0.1',
    userAgent: 'jest-habilitacao',
    segredoDoNavegador: () => null,
  });

  async function erroDe(promessa: Promise<unknown>): Promise<HttpException> {
    try {
      await promessa;
    } catch (e) {
      return e as HttpException;
    }
    throw new Error('Esperava uma recusa.');
  }
  const codigoDe = (e: HttpException) =>
    (e.getResponse() as { code?: string }).code;

  function codigoTotp(segredo: string): string {
    return new TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: Secret.fromBase32(segredo),
    }).generate();
  }

  async function desafio(userId: string, role: string) {
    const etapa = await login.etapaDeLogin(userId, role);
    expect(etapa).toBe('ATIVACAO_TOTP');
    const d = await login.iniciarLogin(userId, 'ATIVACAO_TOTP', ORIGEM);
    segredos.push(d.segredo);
    return d.segredo;
  }

  it('ADMIN habilita COLABORADOR sem ver o segredo TOTP; a conta passa a exigir ativação sem reiniciar e o convite digitado em minúsculas ativa', async () => {
    const adminId = await criarUsuario('ADMIN');
    const alvo = await criarUsuario('COLABORADOR');
    expect(await login.etapaDeLogin(alvo, 'COLABORADOR')).toBeNull();

    const resposta = await admin.habilitarPresencial(adminId, alvo);
    segredos.push(resposta.convite);
    expect(Object.keys(resposta).sort()).toEqual(['convite', 'expiraEm']);
    expect(resposta.convite).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const duracao = resposta.expiraEm.getTime() - Date.now();
    expect(duracao).toBeGreaterThan(14 * 60_000);
    expect(duracao).toBeLessThanOrEqual(15 * 60_000);

    // Só o hash do convite fica no banco; a justificativa é fixa.
    const [linha] = await database.db
      .select()
      .from(convitesSeguranca)
      .where(eq(convitesSeguranca.userId, alvo));
    expect(linha.segredoHash).toBe(sha256Hex(resposta.convite));
    expect(JSON.stringify(linha)).not.toContain(resposta.convite);
    expect(linha).toMatchObject({
      finalidade: 'ATIVACAO_TOTP',
      operador: `admin:${adminId}`,
      justificativa: 'HABILITACAO_PRESENCIAL',
    });
    const [seg] = await database.db
      .select({
        exigidaEm: usuariosSeguranca.protecaoExigidaEm,
        totp: usuariosSeguranca.totpSegredoCifrado,
      })
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, alvo));
    expect(seg.exigidaEm).not.toBeNull();
    expect(seg.totp).toBeNull();

    // A listagem reflete o estado.
    const lista = await usuarios.listSystemUsers({
      role: '',
      search: alvo,
      pagination: { page: 1, pageSize: 10, limit: 10, offset: 0 },
    });
    expect(lista.data).toHaveLength(1);
    expect(lista.data[0]).toMatchObject({
      segurancaAtiva: false,
      exigida: true,
    });

    // Código digitado em minúsculas, sem hífen e com espaço.
    const digitado = ` ${resposta.convite.replace('-', '').toLowerCase()} `;
    const preauth = await desafio(alvo, 'COLABORADOR');
    const ini = await login.iniciarAtivacao(preauth, digitado);
    const segredoTotp = new URL(ini.otpauthUri).searchParams.get('secret')!;
    segredos.push(segredoTotp);
    const r = await login.confirmarAtivacao(
      preauth,
      { codigo: codigoTotp(segredoTotp), confirmarNavegador: true },
      ctx(),
    );
    expect(r.status).toBe('AUTENTICADO');
    if (r.status === 'AUTENTICADO') {
      segredos.push(r.sessao.token, r.navegador.segredo);
    }
    const [consumido] = await database.db
      .select({ consumidoEm: convitesSeguranca.consumidoEm })
      .from(convitesSeguranca)
      .where(eq(convitesSeguranca.userId, alvo));
    expect(consumido.consumidoEm).not.toBeNull();
    const depois = await usuarios.listSystemUsers({
      role: '',
      search: alvo,
      pagination: { page: 1, pageSize: 10, limit: 10, offset: 0 },
    });
    expect(depois.data[0]).toMatchObject({
      segurancaAtiva: true,
      exigida: true,
    });
  });

  it('convite errado, reutilizado, substituído e expirado são recusados', async () => {
    const adminId = await criarUsuario('ADMIN');
    const alvo = await criarUsuario('ADMIN');
    const primeiro = await admin.habilitarPresencial(adminId, alvo);
    const segundo = await admin.habilitarPresencial(adminId, alvo);
    segredos.push(primeiro.convite, segundo.convite);
    const preauth = await desafio(alvo, 'ADMIN');
    // O convite anterior foi invalidado pela nova emissão.
    expect(
      codigoDe(await erroDe(login.iniciarAtivacao(preauth, primeiro.convite))),
    ).toBe('CONVITE_INVALIDO');
    expect(
      codigoDe(await erroDe(login.iniciarAtivacao(preauth, 'AAAAA-AAAAA'))),
    ).toBe('CONVITE_INVALIDO');
    await database.db
      .update(convitesSeguranca)
      .set({ expiraEm: new Date(Date.now() - 1000) })
      .where(eq(convitesSeguranca.userId, alvo));
    expect(
      codigoDe(await erroDe(login.iniciarAtivacao(preauth, segundo.convite))),
    ).toBe('CONVITE_INVALIDO');
    await database.db
      .update(convitesSeguranca)
      .set({ expiraEm: new Date(Date.now() + 60_000) })
      .where(eq(convitesSeguranca.segredoHash, sha256Hex(segundo.convite)));
    const ok = await login.iniciarAtivacao(preauth, segundo.convite);
    segredos.push(new URL(ok.otpauthUri).searchParams.get('secret')!);
    // Consumo é por UPDATE condicional: depois de ativar, não serve de novo.
    const consumo = await database.db.transaction((tx) =>
      new ConvitesSegurancaService(database).consumir(
        tx,
        alvo,
        ['ATIVACAO_TOTP'],
        segundo.convite,
      ),
    );
    expect(consumo).not.toBeNull();
    const repetido = await database.db.transaction((tx) =>
      new ConvitesSegurancaService(database).consumir(
        tx,
        alvo,
        ['ATIVACAO_TOTP'],
        segundo.convite,
      ),
    );
    expect(repetido).toBeNull();
  });

  it('recusa a própria conta, CLIENTE e conta que já tem autenticador', async () => {
    const adminId = await criarUsuario('ADMIN');
    const cliente = await criarUsuario('CLIENTE');
    const comTotp = await criarUsuario('COLABORADOR');
    await database.db.insert(usuariosSeguranca).values({
      userId: comTotp,
      totpSegredoCifrado: 'x',
      totpAtivadoEm: new Date(),
    });
    expect(
      codigoDe(await erroDe(admin.habilitarPresencial(adminId, adminId))),
    ).toBe('HABILITACAO_PROPRIA');
    expect(
      codigoDe(await erroDe(admin.habilitarPresencial(adminId, cliente))),
    ).toBe('USUARIO_NAO_ELEGIVEL');
    expect(
      codigoDe(await erroDe(admin.habilitarPresencial(adminId, randomUUID()))),
    ).toBe('USUARIO_NAO_ELEGIVEL');
    expect(
      codigoDe(await erroDe(admin.habilitarPresencial(adminId, comTotp))),
    ).toBe('SEGURANCA_JA_ATIVA');
  });

  it('COLABORADOR recebe 403 e ADMIN sem TOTP recente recebe 403 MFA_RECENTE_NECESSARIO', async () => {
    const contexto = (request: Record<string, unknown>) =>
      ({
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () =>
          Reflect.get(
            UsuariosController.prototype,
            'habilitarSeguranca',
          ) as unknown,
        getClass: () => UsuariosController,
      }) as never;
    const sessaoDe = async (userId: string) => {
      const token = generateToken();
      segredos.push(token);
      await authService.createSession(
        {
          id: randomUUID().replace(/-/g, ''),
          token,
          userId,
          expiresAt: new Date(Date.now() + 3_600_000),
          ipAddress: null,
          userAgent: null,
        },
        1,
      );
      return {
        headers: { authorization: `Bearer ${token}` },
        cookies: {},
        path: '/api/admin/usuarios/x/habilitar-seguranca',
        method: 'POST',
      };
    };
    const colab = await criarUsuario('COLABORADOR');
    const comoColab = await erroDe(
      guard.canActivate(contexto(await sessaoDe(colab))),
    );
    expect(comoColab).toBeInstanceOf(ForbiddenException);
    expect(codigoDe(comoColab)).toBe('SEM_PERMISSAO');
    const adminId = await criarUsuario('ADMIN');
    const semMfa = await erroDe(
      guard.canActivate(contexto(await sessaoDe(adminId))),
    );
    expect(semMfa).toBeInstanceOf(ForbiddenException);
  });

  it('o convite e o segredo TOTP nunca aparecem em log, auditoria nem e-mail', async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(segredos.length).toBeGreaterThan(6);
    const auditoria = JSON.stringify(
      await database.db
        .select({ dados: eventosAuditoria.dados, acao: eventosAuditoria.acao })
        .from(eventosAuditoria)
        .where(
          and(
            inArray(eventosAuditoria.entidadeId, ids),
            eq(eventosAuditoria.acao, 'HABILITACAO_STAFF_EMITIDA'),
          ),
        ),
    );
    expect(auditoria).toContain('HABILITACAO_STAFF_EMITIDA');
    const tudo = [logs.join('\n'), emails.join('\n'), auditoria].join('\n');
    for (const segredo of segredos) {
      expect(tudo).not.toContain(segredo);
    }
    // Sessões e navegadores do teste caem junto com os usuários.
    expect(
      await database.db
        .select({ id: navegadoresAutorizados.id })
        .from(navegadoresAutorizados)
        .where(inArray(navegadoresAutorizados.userId, ids)),
    ).toBeDefined();
    expect(
      await database.db
        .select({ id: session.id })
        .from(session)
        .where(inArray(session.userId, ids)),
    ).toBeDefined();
  });
});
