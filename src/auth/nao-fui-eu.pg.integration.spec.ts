import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { eq, inArray, like, or } from 'drizzle-orm';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  appRateLimits,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  solicitacoesNavegador,
  tokensNaoFuiEu,
  user,
} from '../database/schema';
import { AuthNaoFuiEuController } from './auth-nao-fui-eu.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { NaoFuiEuService } from './nao-fui-eu.service';
import { NavegadoresService } from './navegadores.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SessionTokenService } from './session-token.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffCookies } from './staff-cookies';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { StaffSecurityService } from './staff-security.service';
import { TrustedOriginGuard } from './trusted-origin.guard';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

suite('link "não fui eu" (PostgreSQL)', () => {
  let database: DatabaseService;
  let servico: NaoFuiEuService;
  let navegadores: NavegadoresService;
  let guard: AuthGuard;
  let cookies: StaffCookies;
  let origemGuard: TrustedOriginGuard;
  const ids: string[] = [];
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
    const security = new StaffSecurityService();
    navegadores = new NavegadoresService(database, security);
    const rateLimit = new RateLimitService(database);
    const mail = {
      sendSecurityNoticeEmail: jest.fn((params: unknown) => {
        emails.push(JSON.stringify(params));
        return Promise.resolve(true);
      }),
    };
    servico = new NaoFuiEuService(
      database,
      security,
      new StaffAvisosService(database, mail as never, rateLimit, logger),
      rateLimit,
    );
    const politica = new StaffDevicePolicyConfig(config as never);
    cookies = new StaffCookies(config as never);
    guard = new AuthGuard(
      new AuthService(database, config as never, politica, security),
      new Reflector(),
      new SessionTokenService(config as never),
      logger,
    );
    origemGuard = new TrustedOriginGuard(config as never, new Reflector());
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
          .where(like(appRateLimits.key, 'nao-fui-eu:%'));
        await db.delete(user).where(inArray(user.id, ids));
      }
    } finally {
      await database.onModuleDestroy();
    }
  });

  /** Titular com navegador, token do link e sessão WEB vinculada ao navegador. */
  async function cenario(role: 'ADMIN' | 'CLIENTE' = 'ADMIN') {
    const id = randomUUID();
    await database.db.insert(user).values({
      id,
      name: 'Titular',
      email: `${id}@t.local`,
      role,
    });
    ids.push(id);
    const segredoNavegador = generateToken();
    const sessaoToken = generateToken();
    segredos.push(segredoNavegador, sessaoToken);
    const criado = await database.db.transaction((tx) =>
      navegadores.criar(tx, {
        userId: id,
        role,
        nome: 'Navegador contestado',
        segredoHash: sha256Hex(segredoNavegador),
        criadoVia: 'PRIMEIRO',
        atorUserId: id,
      }),
    );
    segredos.push(criado.naoFuiEuToken);
    await database.db.insert(session).values({
      id: randomUUID().replace(/-/g, ''),
      userId: id,
      tipo: role === 'CLIENTE' ? 'WEB_CLIENTE' : 'WEB_STAFF',
      tokenHash: sha256Hex(sessaoToken),
      navegadorId: criado.id,
      versaoSeguranca: 1,
      mfaConfirmadoEm: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return {
      id,
      navegadorId: criado.id,
      token: criado.naoFuiEuToken,
      segredoNavegador,
      sessaoToken,
    };
  }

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

  function requisicaoDaSessao(c: Awaited<ReturnType<typeof cenario>>) {
    let valor = '';
    cookies.definirSessao(
      { cookie: (_n: string, v: string) => (valor = v) } as never,
      c.sessaoToken,
      new Date(Date.now() + 3_600_000),
    );
    return {
      headers: {},
      cookies: {
        'better-auth.session_token': valor,
        'kontabb-device': c.segredoNavegador,
      },
      path: '/api/auth/session',
      method: 'GET',
    };
  }
  const contextoDe = (request: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => () => undefined,
      getClass: () => class {},
    }) as never;

  it('confirmar revoga o navegador, derruba a sessão na requisição seguinte, cancela solicitações e audita', async () => {
    const c = await cenario();
    const requisicao = requisicaoDaSessao(c);
    expect(await guard.canActivate(contextoDe({ ...requisicao }))).toBe(true);
    await database.db.insert(solicitacoesNavegador).values({
      userId: c.id,
      nome: 'Outro navegador',
      segredoHash: sha256Hex(generateToken()),
      codigoHash: sha256Hex(generateToken()),
      expiraEm: new Date(Date.now() + 600_000),
    } as never);
    const r = await servico.confirmar(c.token);
    expect(r).toEqual({ revogado: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const derrubada = await erroDe(
      guard.canActivate(contextoDe({ ...requisicao, authDecision: undefined })),
    );
    expect(derrubada.getStatus()).toBe(401);
    const [nav] = await database.db
      .select({
        revogadoEm: navegadoresAutorizados.revogadoEm,
        motivo: navegadoresAutorizados.motivoRevogacao,
      })
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.id, c.navegadorId));
    expect(nav.revogadoEm).not.toBeNull();
    expect(nav.motivo).toBe('NAO_FUI_EU');
    const pendentes = await database.db
      .select({ estado: solicitacoesNavegador.estado })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.userId, c.id));
    expect(pendentes.every((p) => p.estado === 'CANCELADA')).toBe(true);
    const [token] = await database.db
      .select({ usadoEm: tokensNaoFuiEu.usadoEm })
      .from(tokensNaoFuiEu)
      .where(eq(tokensNaoFuiEu.navegadorId, c.navegadorId));
    expect(token.usadoEm).not.toBeNull();
    const eventos = await database.db
      .select({
        atorUserId: eventosAuditoria.atorUserId,
        dados: eventosAuditoria.dados,
      })
      .from(eventosAuditoria)
      .where(eq(eventosAuditoria.entidadeId, c.navegadorId));
    const confirmado = eventos.filter(
      (e) => (e.dados as { usuarioId?: string }).usuarioId === c.id,
    );
    expect(confirmado).toHaveLength(1);
    expect(confirmado[0].atorUserId).toBeNull();
    // Titular e ADMINs são avisados depois do commit.
    expect(
      emails.some((e) => e.includes('Navegador revogado a seu pedido')),
    ).toBe(true);
    expect(
      emails.some((e) => e.includes('Cadastro de navegador contestado')),
    ).toBe(true);
  });

  it('reutilizado, expirado, inexistente e malformado dão o mesmo 400 LINK_INVALIDO', async () => {
    const c = await cenario('CLIENTE');
    await servico.confirmar(c.token);
    const reutilizado = await erroDe(servico.confirmar(c.token));
    const e = await cenario();
    await database.db
      .update(tokensNaoFuiEu)
      .set({ expiraEm: new Date(Date.now() - 1000) })
      .where(eq(tokensNaoFuiEu.navegadorId, e.navegadorId));
    const expirado = await erroDe(servico.confirmar(e.token));
    const inexistente = await erroDe(servico.confirmar(generateToken()));
    const malformado = await erroDe(servico.confirmar('curto'));
    for (const erro of [reutilizado, expirado, inexistente, malformado]) {
      expect(erro.getStatus()).toBe(400);
      expect(erro.getResponse()).toEqual({
        code: 'LINK_INVALIDO',
        message: 'Link inválido ou expirado.',
      });
    }
    // Token expirado não revogou nada.
    const [nav] = await database.db
      .select({ revogadoEm: navegadoresAutorizados.revogadoEm })
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.id, e.navegadorId));
    expect(nav.revogadoEm).toBeNull();
  });

  it('dois POST paralelos com o mesmo token: um sucesso e um LINK_INVALIDO', async () => {
    const c = await cenario();
    const resultados = await Promise.allSettled([
      servico.confirmar(c.token),
      servico.confirmar(c.token),
    ]);
    expect(resultados.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejeitado = resultados.find((r) => r.status === 'rejected');
    expect(rejeitado).toBeDefined();
    expect(
      codigoDe((rejeitado as PromiseRejectedResult).reason as HttpException),
    ).toBe('LINK_INVALIDO');
  });

  it('a rota é pública, não cria sessão nem cookie e exige origem confiável', async () => {
    const c = await cenario();
    const antes = await database.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, c.id));
    const controller = new AuthNaoFuiEuController(servico);
    const cabecalhos: Record<string, string> = {};
    let cookieDefinido = false;
    const res = {
      setHeader: (k: string, v: string) => (cabecalhos[k] = v),
      cookie: () => (cookieDefinido = true),
    };
    expect(
      await controller.confirmar({ token: c.token }, res as never),
    ).toEqual({ revogado: true });
    expect(cabecalhos['Cache-Control']).toBe('no-store');
    expect(cookieDefinido).toBe(false);
    // A sessão do titular foi apagada, nenhuma foi criada.
    const depois = await database.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, c.id));
    expect(antes).toHaveLength(1);
    expect(depois).toHaveLength(0);
    // Sem Origin confiável, o guarda recusa (a rota é @TrustedOriginOnly).
    const contexto = (origin?: string, site?: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'POST',
            headers: {
              ...(origin ? { origin } : {}),
              ...(site ? { 'sec-fetch-site': site } : {}),
            },
          }),
        }),
        getHandler: () =>
          Reflect.get(AuthNaoFuiEuController.prototype, 'confirmar') as unknown,
        getClass: () => AuthNaoFuiEuController,
      }) as never;
    expect(() =>
      origemGuard.canActivate(contexto(undefined, 'cross-site')),
    ).toThrow();
    expect(() =>
      origemGuard.canActivate(contexto('https://malicioso.example')),
    ).toThrow();
    expect(origemGuard.canActivate(contexto('http://localhost:3000'))).toBe(
      true,
    );
  });

  it('nenhum token, segredo ou sessão aparece em log, auditoria ou e-mail', async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(segredos.length).toBeGreaterThan(8);
    const auditoria = JSON.stringify(
      await database.db
        .select({ dados: eventosAuditoria.dados })
        .from(eventosAuditoria)
        .where(inArray(eventosAuditoria.atorUserId, ids)),
    );
    const auditoria2 = JSON.stringify(
      await database.db
        .select({ dados: eventosAuditoria.dados })
        .from(eventosAuditoria)
        .where(eq(eventosAuditoria.acao, 'NAO_FUI_EU_CONFIRMADO')),
    );
    const tudo = [
      logs.join('\n'),
      emails.join('\n'),
      auditoria,
      auditoria2,
    ].join('\n');
    for (const segredo of segredos) {
      expect(tudo).not.toContain(segredo);
    }
  });
});
