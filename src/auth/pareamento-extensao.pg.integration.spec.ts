/* eslint-disable @typescript-eslint/unbound-method -- os handlers só servem de alvo para os metadados do guard */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  appRateLimits,
  eventosAuditoria,
  navegadoresAutorizados,
  pareamentosExtensao,
  session,
  user,
} from '../database/schema';
import { GuiasAdminController } from '../guias/guias-admin.controller';
import { GuiasController } from '../guias/guias.controller';
import { AuthExtensaoController } from './auth-extensao.controller';
import { AuthNavegadoresController } from './auth-navegadores.controller';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { NavegadoresService } from './navegadores.service';
import {
  PareamentoExtensaoService,
  SESSAO_EXTENSAO_TTL_MS,
} from './pareamento-extensao.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SessionTokenService } from './session-token.service';
import { StaffExtensionConfig } from './staff-extension-config';
import { StaffSecurityService } from './staff-security.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

const EXT = 'a'.repeat(32);
const OUTRA_EXT = 'b'.repeat(32);
const NAO_LISTADA = 'c'.repeat(32);

type Handler = (...args: never[]) => unknown;
type Classe = new (...args: never[]) => unknown;

suite('pareamento da extensão no PostgreSQL', () => {
  let database: DatabaseService;
  let security: StaffSecurityService;
  let authService: AuthService;
  let guard: AuthGuard;
  let pareamento: PareamentoExtensaoService;
  let controller: AuthExtensaoController;
  const ids: string[] = [];
  /** Todo valor secreto gerado pelos testes: nunca pode aparecer em logs, auditoria ou erros. */
  const segredos: string[] = [];
  const logs: string[] = [];
  const config = {
    get: (key: string) =>
      ({
        NODE_ENV: 'test',
        APP_URL: 'http://localhost:3000',
        BETTER_AUTH_SECRET: 's'.repeat(40),
        STAFF_EXTENSION_IDS: `${EXT},${OUTRA_EXT}`,
      })[key],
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
    security = new StaffSecurityService();
    authService = new AuthService(
      database,
      config as never,
      { isEnforced: () => true } as never,
      security,
    );
    guard = new AuthGuard(
      authService,
      new Reflector(),
      new SessionTokenService(config as never),
      logger,
    );
    pareamento = new PareamentoExtensaoService(
      database,
      security,
      new StaffExtensionConfig(config as never),
      new RateLimitService(database),
    );
    controller = new AuthExtensaoController(pareamento);
  });

  async function limparLimitesResgate() {
    await database.db
      .delete(appRateLimits)
      .where(
        inArray(appRateLimits.key, [
          `ext-resgate:${EXT}`,
          `ext-resgate:${OUTRA_EXT}`,
          `ext-resgate:${NAO_LISTADA}`,
        ]),
      );
  }
  beforeEach(async () => {
    await limparLimitesResgate();
  });
  afterAll(async () => {
    if (!database) return;
    const { db } = database;
    try {
      await limparLimitesResgate();
      if (ids.length > 0) {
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
        await db.delete(session).where(inArray(session.userId, ids));
        await db.delete(user).where(inArray(user.id, ids));
      }
    } finally {
      await database.onModuleDestroy();
    }
  });

  // ───────────── helpers ─────────────
  async function criarUsuario(role: 'ADMIN' | 'COLABORADOR' = 'ADMIN') {
    const id = randomUUID();
    await database.db.insert(user).values({
      id,
      name: 'Staff de teste',
      email: `${id}@teste.local`,
      role,
    });
    ids.push(id);
    return id;
  }

  async function semearNavegador(userId: string, role = 'ADMIN') {
    const [row] = await database.db
      .insert(navegadoresAutorizados)
      .values({
        userId,
        nome: 'Navegador semeado',
        segredoHash: sha256Hex(generateToken()),
        criadoVia: 'PRIMEIRO',
        expiraEm: NavegadoresService.calcularExpiracao(role),
      })
      .returning({ id: navegadoresAutorizados.id });
    return row.id;
  }

  async function semearWeb(
    userId: string,
    navegadorId: string,
    duracaoMs = 3_600_000,
  ) {
    const id = randomUUID();
    await database.db.insert(session).values({
      id,
      tipo: 'WEB_STAFF',
      tokenHash: sha256Hex(generateToken()),
      userId,
      expiresAt: new Date(Date.now() + duracaoMs),
      versaoSeguranca: 1,
      mfaConfirmadoEm: new Date(),
      navegadorId,
    });
    return id;
  }

  /** Usuário com navegador e sessão web prontos. */
  async function cenario(role: 'ADMIN' | 'COLABORADOR' = 'ADMIN', ms?: number) {
    const userId = await criarUsuario(role);
    const navegadorId = await semearNavegador(userId, role);
    const sessionId = await semearWeb(userId, navegadorId, ms);
    return { userId, navegadorId, sessionId };
  }

  function par() {
    const verificador = randomBytes(32).toString('base64url');
    segredos.push(verificador);
    const desafio = createHash('sha256')
      .update(verificador)
      .digest('base64url');
    return { verificador, desafio };
  }

  async function autorizar(
    c: { userId: string; sessionId: string },
    extensaoId = EXT,
  ) {
    const p = par();
    const r = await pareamento.autorizar(
      { userId: c.userId, sessionId: c.sessionId },
      extensaoId,
      p.desafio,
    );
    segredos.push(r.codigo);
    return { ...p, codigo: r.codigo, expiraEm: r.expiraEm };
  }

  const ctx = { ip: '127.0.0.1', userAgent: 'jest' };

  async function resgatar(
    p: { codigo: string; verificador: string },
    extensaoId = EXT,
  ) {
    const r = await pareamento.resgatar(
      extensaoId,
      p.codigo,
      p.verificador,
      ctx,
    );
    segredos.push(r.sessao.token);
    return r;
  }

  async function erro(promessa: Promise<unknown>): Promise<string> {
    try {
      await promessa;
      return 'OK';
    } catch (e) {
      if (e instanceof HttpException) {
        const corpo = e.getResponse() as { code?: string };
        return corpo.code ?? String(e.getStatus());
      }
      throw e;
    }
  }

  function contexto(
    handler: Handler,
    classe: Classe,
    token: string,
  ): ExecutionContext {
    const request = {
      headers: { authorization: `Bearer ${token}` },
      cookies: {},
      method: 'GET',
      path: '/api/x',
      ip: '127.0.0.1',
    };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => handler,
      getClass: () => classe,
    } as unknown as ExecutionContext;
  }

  async function guardar(
    handler: Handler,
    classe: Classe,
    token: string,
  ): Promise<string> {
    try {
      await guard.canActivate(contexto(handler, classe, token));
      return 'OK';
    } catch (e) {
      if (e instanceof HttpException) {
        return (e.getResponse() as { code?: string }).code ?? 'ERRO';
      }
      throw e;
    }
  }

  const sessaoDaExtensao = (token: string) =>
    guardar(AuthController.prototype.getSession, AuthController, token);

  const permitidas: Array<[string, Handler, Classe]> = [
    ['logout', AuthController.prototype.logout, AuthController],
    ['session', AuthController.prototype.getSession, AuthController],
    ['guias listar', GuiasAdminController.prototype.list, GuiasAdminController],
    ['guias pagar', GuiasController.prototype.confirmPayment, GuiasController],
    [
      'guias comprovante',
      GuiasController.prototype.attachReceiptToPaidGuia,
      GuiasController,
    ],
  ];
  const negadas: Array<[string, Handler, Classe]> = [
    [
      'change-password',
      AuthController.prototype.changePassword,
      AuthController,
    ],
    [
      'excluir guia',
      GuiasAdminController.prototype.delete,
      GuiasAdminController,
    ],
    [
      'solicitações de navegador',
      AuthNavegadoresController.prototype.listarSolicitacoes,
      AuthNavegadoresController,
    ],
    [
      'novo pareamento',
      AuthExtensaoController.prototype.autorizar,
      AuthExtensaoController,
    ],
  ];

  async function sessoesExtensao(sessaoOrigemId: string) {
    return database.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.tipo, 'EXTENSAO'),
          eq(session.sessaoOrigemId, sessaoOrigemId),
        ),
      );
  }

  // ───────────── cenários ─────────────
  it('fluxo completo: sessão EXTENSAO aceita nas 5 rotas e negada nas demais', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    expect(p.expiraEm.getTime() - Date.now()).toBeLessThanOrEqual(60_000);
    const r = await resgatar(p);
    expect(r.usuario.id).toBe(c.userId);

    const [linha] = await sessoesExtensao(c.sessionId);
    expect(linha.tipo).toBe('EXTENSAO');
    expect(linha.navegadorId).toBe(c.navegadorId);
    expect(linha.mfaConfirmadoEm).toBeNull();
    expect(linha.tokenHash).toBe(sha256Hex(r.sessao.token));
    expect(linha.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
      SESSAO_EXTENSAO_TTL_MS,
    );

    for (const [, handler, classe] of permitidas) {
      expect(await guardar(handler, classe, r.sessao.token)).toBe('OK');
    }
    for (const [, handler, classe] of negadas) {
      expect(await guardar(handler, classe, r.sessao.token)).toBe(
        'EXTENSAO_ROTA_NAO_PERMITIDA',
      );
    }

    const auditoria = await database.db
      .select()
      .from(eventosAuditoria)
      .where(
        and(
          eq(eventosAuditoria.acao, 'EXTENSAO_PAREADA'),
          eq(eventosAuditoria.entidadeId, linha.id),
        ),
      );
    expect(auditoria).toHaveLength(1);
    expect(auditoria[0].atorUserId).toBe(c.userId);
  });

  it('resgates paralelos do mesmo código geram exatamente uma sessão', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    const resultados = await Promise.all(
      Array.from({ length: 8 }, () => erro(resgatar(p))),
    );
    expect(resultados.filter((r) => r === 'OK')).toHaveLength(1);
    expect(resultados.filter((r) => r === 'PAREAMENTO_INVALIDO')).toHaveLength(
      7,
    );
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(1);
  });

  it('verificador errado queima o código e o verificador certo já não vale', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    const errado = randomBytes(32).toString('base64url');
    expect(
      await erro(resgatar({ codigo: p.codigo, verificador: errado })),
    ).toBe('PAREAMENTO_INVALIDO');
    expect(await erro(resgatar(p))).toBe('PAREAMENTO_INVALIDO');
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(0);
  });

  it('código expirado, inexistente e reutilizado respondem PAREAMENTO_INVALIDO', async () => {
    const c = await cenario();
    const expirado = await autorizar(c);
    await database.db
      .update(pareamentosExtensao)
      .set({ expiraEm: new Date(Date.now() - 1000) })
      .where(eq(pareamentosExtensao.codigoHash, sha256Hex(expirado.codigo)));
    expect(await erro(resgatar(expirado))).toBe('PAREAMENTO_INVALIDO');

    const inexistente = {
      codigo: generateToken(),
      verificador: par().verificador,
    };
    expect(await erro(resgatar(inexistente))).toBe('PAREAMENTO_INVALIDO');

    const uso = await autorizar(c);
    const primeiro = await resgatar(uso);
    expect(await erro(resgatar(uso))).toBe('PAREAMENTO_INVALIDO');
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(1);
    expect(await sessaoDaExtensao(primeiro.sessao.token)).toBe('OK');
  });

  it('um novo autorizar substitui o código pendente da mesma sessão web', async () => {
    const c = await cenario();
    const antigo = await autorizar(c);
    const novo = await autorizar(c);
    expect(await erro(resgatar(antigo))).toBe('PAREAMENTO_INVALIDO');
    expect(await erro(resgatar(novo))).toBe('OK');
  });

  it('logout da sessão web apaga códigos e sessões de extensão (cascade)', async () => {
    const c = await cenario();
    const r = await resgatar(await autorizar(c));
    const pendente = await autorizar(c);
    await database.db.delete(session).where(eq(session.id, c.sessionId));
    expect(await erro(resgatar(pendente))).toBe('PAREAMENTO_INVALIDO');
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(0);
    expect(await sessaoDaExtensao(r.sessao.token)).toBe('SESSAO_INVALIDA');
  });

  it('incremento da versão de segurança invalida código, token e novo autorizar', async () => {
    const c = await cenario();
    const emitido = await resgatar(await autorizar(c));
    const pendente = await autorizar(c);
    await database.db.transaction((tx) => security.bumpVersion(tx, c.userId));
    expect(await erro(resgatar(pendente))).toBe('PAREAMENTO_INVALIDO');
    expect(await sessaoDaExtensao(emitido.sessao.token)).toBe(
      'SESSAO_INVALIDA',
    );
    expect(
      await erro(
        pareamento.autorizar(
          { userId: c.userId, sessionId: c.sessionId },
          EXT,
          par().desafio,
        ),
      ),
    ).toBe('SESSAO_INVALIDA');
  });

  it('revogação do navegador invalida código e token', async () => {
    const c = await cenario();
    const emitido = await resgatar(await autorizar(c));
    const pendente = await autorizar(c);
    await database.db
      .update(navegadoresAutorizados)
      .set({ revogadoEm: new Date(), motivoRevogacao: 'TESTE' })
      .where(eq(navegadoresAutorizados.id, c.navegadorId));
    expect(await erro(resgatar(pendente))).toBe('PAREAMENTO_INVALIDO');
    expect(await sessaoDaExtensao(emitido.sessao.token)).toBe(
      'NAVEGADOR_INVALIDO',
    );
  });

  it('navegador de COLABORADOR expirado não resgata', async () => {
    const c = await cenario('COLABORADOR');
    const p = await autorizar(c);
    await database.db
      .update(navegadoresAutorizados)
      .set({ expiraEm: new Date(Date.now() - 1000) })
      .where(eq(navegadoresAutorizados.id, c.navegadorId));
    expect(await erro(resgatar(p))).toBe('PAREAMENTO_INVALIDO');
  });

  it('a sessão da extensão nunca passa do fim da sessão web', async () => {
    const c = await cenario('ADMIN', 10 * 60_000);
    const r = await resgatar(await autorizar(c));
    const [web] = await database.db
      .select()
      .from(session)
      .where(eq(session.id, c.sessionId));
    expect(r.sessao.expiraEm.getTime()).toBe(web.expiresAt.getTime());
  });

  it('ID de extensão fora da lista não autoriza nem grava código', async () => {
    const c = await cenario();
    expect(
      await erro(
        pareamento.autorizar(
          { userId: c.userId, sessionId: c.sessionId },
          NAO_LISTADA,
          par().desafio,
        ),
      ),
    ).toBe('EXTENSAO_NAO_PERMITIDA');
    const linhas = await database.db
      .select()
      .from(pareamentosExtensao)
      .where(eq(pareamentosExtensao.userId, c.userId));
    expect(linhas).toHaveLength(0);
  });

  it('Origin de outra extensão queima o código; Origin ausente ou estranho é recusado no controller', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    expect(await erro(resgatar(p, OUTRA_EXT))).toBe('PAREAMENTO_INVALIDO');
    expect(await erro(resgatar(p, EXT))).toBe('PAREAMENTO_INVALIDO');

    const resposta = { setHeader: jest.fn() };
    const novo = await autorizar(c);
    for (const origin of [
      undefined,
      'http://localhost:3000',
      `chrome-extension://${NAO_LISTADA}`,
    ]) {
      expect(
        await erro(
          controller.resgatar(
            { codigo: novo.codigo, verificador: novo.verificador },
            { headers: { origin }, ip: '127.0.0.1' } as never,
            resposta as never,
          ),
        ),
      ).toBe('PAREAMENTO_INVALIDO');
    }
    // Recusas por Origin inválido não consumiram o código válido.
    const ok = await controller.resgatar(
      { codigo: novo.codigo, verificador: novo.verificador },
      {
        headers: { origin: `chrome-extension://${EXT}` },
        ip: '127.0.0.1',
      } as never,
      resposta as never,
    );
    segredos.push(ok.token);
    expect(resposta.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
    expect(ok.usuario.id).toBe(c.userId);
  });

  it('sessão que não é WEB_STAFF (conta fora do piloto) não autoriza pareamento', async () => {
    const userId = await criarUsuario();
    const id = randomUUID();
    await database.db.insert(session).values({
      id,
      tipo: 'LEGADA',
      token: generateToken(),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    expect(
      await erro(
        pareamento.autorizar({ userId, sessionId: id }, EXT, par().desafio),
      ),
    ).toBe('SESSAO_INVALIDA');
  });

  it('o 11º autorizar em 15 minutos recebe RATE_LIMITED', async () => {
    const c = await cenario();
    for (let i = 0; i < 10; i += 1) await autorizar(c);
    expect(await erro(autorizar(c))).toBe('RATE_LIMITED');
  });

  it('o 31º resgate em 60 s com o mesmo Origin permitido recebe RATE_LIMITED sem criar sessão', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    const invalido = { codigo: generateToken(), verificador: p.verificador };
    segredos.push(invalido.codigo);
    for (let i = 0; i < 30; i += 1) {
      expect(await erro(resgatar(invalido))).toBe('PAREAMENTO_INVALIDO');
    }
    expect(await erro(resgatar(p))).toBe('RATE_LIMITED');
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(0);
  });
  it('resgate válido dentro do limite funciona e ID não listado não cria linha de limite', async () => {
    const c = await cenario();
    const r = await resgatar(await autorizar(c));
    expect(r.usuario.id).toBe(c.userId);
    expect(await erro(resgatar(await autorizar(c), NAO_LISTADA))).toBe(
      'PAREAMENTO_INVALIDO',
    );
    const linhas = await database.db
      .select()
      .from(appRateLimits)
      .where(eq(appRateLimits.key, `ext-resgate:${NAO_LISTADA}`));
    expect(linhas).toHaveLength(0);
  });
  it('logout da extensão revoga só o próprio token', async () => {
    const c = await cenario();
    const a = await resgatar(await autorizar(c));
    const b = await resgatar(await autorizar(c));
    const [linhaA] = await database.db
      .select()
      .from(session)
      .where(eq(session.tokenHash, sha256Hex(a.sessao.token)));
    await authService.revokeSessionById(linhaA.id);
    expect(await sessaoDaExtensao(a.sessao.token)).toBe('SESSAO_INVALIDA');
    expect(await sessaoDaExtensao(b.sessao.token)).toBe('OK');
    const [web] = await database.db
      .select()
      .from(session)
      .where(eq(session.id, c.sessionId));
    expect(web).toBeDefined();
    expect(await sessoesExtensao(c.sessionId)).toHaveLength(1);
  });

  it('nada sensível em logs, auditoria, linhas do pareamento ou mensagens de erro', async () => {
    const c = await cenario();
    const p = await autorizar(c);
    const mensagens: string[] = [];
    for (const tentativa of [
      { codigo: p.codigo, verificador: randomBytes(32).toString('base64url') },
      p,
      { codigo: generateToken(), verificador: p.verificador },
    ]) {
      try {
        await resgatar(tentativa);
      } catch (e) {
        mensagens.push(JSON.stringify((e as HttpException).getResponse()));
      }
    }
    const ok = await resgatar(await autorizar(c));
    expect(ok.sessao.token.length).toBeGreaterThan(0);
    const auditoria = await database.db
      .select()
      .from(eventosAuditoria)
      .where(eq(eventosAuditoria.atorUserId, c.userId));
    const linhas = await database.db
      .select()
      .from(pareamentosExtensao)
      .where(eq(pareamentosExtensao.userId, c.userId));
    const tudo = [
      logs.join(''),
      JSON.stringify(auditoria),
      JSON.stringify(linhas),
      mensagens.join(''),
    ].join('');
    expect(mensagens).toHaveLength(3);
    for (const segredo of segredos) {
      expect(tudo).not.toContain(segredo);
    }
  });
});
