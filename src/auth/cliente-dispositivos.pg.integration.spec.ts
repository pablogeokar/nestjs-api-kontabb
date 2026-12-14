import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { eq, inArray, like, or } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  appRateLimits,
  clientes,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  solicitacoesNavegador,
  tokensNaoFuiEu,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { AuthService, type AuthorizedRequest } from './auth.service';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { ProtecaoContaService } from './protecao-conta.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import {
  StaffLoginService,
  type ContextoCliente,
  type ResultadoAutenticado,
  type ResultadoLogin,
} from './staff-login.service';
import { StaffSecurityService } from './staff-security.service';
import { StaffTotpService } from './staff-totp.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;
const ORIGEM = { headers: { origin: 'http://localhost:3000' } };
const EMAIL_REAL = 'titular-real@exemplo.com.br';

suite('dispositivos e sessão de CLIENTE no PostgreSQL', () => {
  let database: DatabaseService;
  let login: StaffLoginService;
  let navegadores: NavegadoresService;
  let solicitacoes: SolicitacoesNavegadorService;
  let authService: AuthService;
  let totp: StaffTotpService;
  const ids: string[] = [];
  const clientesIds: string[] = [];
  /** Valores que nunca podem aparecer em logs nem na auditoria. */
  const segredos: string[] = [];
  const logs: string[] = [];
  const avisosSeguranca: string[] = [];
  const emailsNovoNavegador: Array<{
    to: string;
    token: string;
    nomeNavegador: string;
  }> = [];
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    STAFF_TOTP_ENCRYPTION_KEY: 'k'.repeat(40),
    BETTER_AUTH_SECRET: 's'.repeat(40),
    CLIENTE_PROTECAO_HABILITADA: 'true',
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
    const politica = new StaffDevicePolicyConfig(config as never);
    const security = new StaffSecurityService();
    totp = new StaffTotpService(config as never);
    navegadores = new NavegadoresService(database, security);
    solicitacoes = new SolicitacoesNavegadorService(
      database,
      security,
      navegadores,
    );
    const rateLimit = new RateLimitService(database);
    const mail = {
      sendSecurityNoticeEmail: jest.fn((params: unknown) => {
        avisosSeguranca.push(JSON.stringify(params));
        return Promise.resolve(true);
      }),
      sendNovoNavegadorEmail: jest.fn(
        (params: { to: string; token: string; nomeNavegador: string }) => {
          emailsNovoNavegador.push(params);
          return Promise.resolve(true);
        },
      ),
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
    authService = new AuthService(
      database,
      config as never,
      politica,
      security,
    );
  });

  afterAll(async () => {
    if (!database) return;
    // Deixa terminar os avisos disparados sem espera.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { db } = database;
    try {
      if (clientesIds.length > 0) {
        await db.delete(clientes).where(inArray(clientes.id, clientesIds));
      }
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
  async function criarUsuario(role: 'ADMIN' | 'COLABORADOR' | 'CLIENTE') {
    const id = randomUUID();
    await database.db.insert(user).values({
      id,
      name: `${role} de teste`,
      email:
        role === 'CLIENTE'
          ? `${id.slice(0, 14)}@kontabb.local`
          : `${id}@t.local`,
      role,
    });
    ids.push(id);
    return id;
  }

  /** Cliente com empresa (e-mail real), autenticador ativo e navegador conhecido. */
  async function criarClienteProtegido() {
    const userId = await criarUsuario('CLIENTE');
    const [empresa] = await database.db
      .insert(clientes)
      .values({
        cnpj: String(Math.floor(Math.random() * 1e14)).padStart(14, '0'),
        razaoSocial: 'Empresa de teste',
        emails: [EMAIL_REAL],
        userId,
      })
      .returning({ id: clientes.id });
    clientesIds.push(empresa.id);
    const totpSegredo = await ativarTotp(userId);
    const navegador = await semearNavegador(userId, 'CLIENTE');
    return { userId, totpSegredo, navegador };
  }

  async function ativarTotp(userId: string) {
    const segredo = totp.gerarSegredo();
    segredos.push(segredo);
    await database.db.insert(usuariosSeguranca).values({
      userId,
      totpSegredoCifrado: totp.cifrarSegredo(segredo, userId),
      totpAtivadoEm: new Date(),
    });
    return segredo;
  }

  function codigo(segredo: string, deslocamento = 0): string {
    return new TOTP({
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: Secret.fromBase32(segredo),
    }).generate({ timestamp: Date.now() + deslocamento * 30_000 });
  }

  async function semearNavegador(userId: string, role: string) {
    const segredo = generateToken();
    segredos.push(segredo);
    const [row] = await database.db
      .insert(navegadoresAutorizados)
      .values({
        userId,
        nome: 'Navegador semeado',
        segredoHash: sha256Hex(segredo),
        criadoVia: 'ATIVACAO_CLIENTE',
        expiraEm: NavegadoresService.calcularExpiracao(role),
      })
      .returning({ id: navegadoresAutorizados.id });
    return { id: row.id, segredo };
  }

  const ctx = (navegadorSecreto: string | null = null): ContextoCliente => ({
    ip: '127.0.0.1',
    userAgent: 'jest-cliente',
    segredoDoNavegador: () => navegadorSecreto,
  });

  async function verificarComo(
    userId: string,
    totpSegredo: string,
    navegadorSecreto: string | null,
    extras: { confirmarNavegador?: boolean } = {},
  ): Promise<ResultadoLogin> {
    const etapa = await login.etapaDeLogin(userId, 'CLIENTE');
    expect(etapa).toBe('TOTP');
    const desafio = await login.iniciarLogin(userId, etapa!, ORIGEM);
    segredos.push(desafio.segredo);
    return login.verificar(
      desafio.segredo,
      { codigo: codigo(totpSegredo), ...extras },
      ctx(navegadorSecreto),
    );
  }

  function autenticado(resultado: ResultadoLogin): ResultadoAutenticado {
    if (resultado.status !== 'AUTENTICADO') {
      throw new Error(`Esperava AUTENTICADO, veio ${resultado.status}`);
    }
    segredos.push(resultado.sessao.token, resultado.navegador.segredo);
    return resultado;
  }

  function requisicao(cookieNavegador: string): AuthorizedRequest {
    return {
      headers: {},
      cookies: { 'kontabb-device': cookieNavegador },
      method: 'GET',
    } as unknown as AuthorizedRequest;
  }

  async function erroDe(promessa: Promise<unknown>): Promise<HttpException> {
    try {
      await promessa;
    } catch (e) {
      return e as HttpException;
    }
    throw new Error('Esperava uma recusa.');
  }

  const respostaDe = (e: HttpException) => e.getResponse() as { code?: string };

  // ───────────── casos ─────────────
  it('login por senha só reconhece um cadastro vigente do próprio cliente', async () => {
    const cliente = await criarClienteProtegido();
    const outro = await criarClienteProtegido();
    const entrar = (segredo: string | null) =>
      login.entrarComNavegador(cliente.userId, ORIGEM, ctx(segredo));

    expect(await entrar(null)).toBeNull();
    expect(await entrar(outro.navegador.segredo)).toBeNull();
    const resultado = await entrar(cliente.navegador.segredo);
    expect(resultado?.status).toBe('AUTENTICADO');
    if (resultado) segredos.push(resultado.sessao.token);
    const sessoes = await database.db
      .select({
        tipo: session.tipo,
        mfa: session.mfaConfirmadoEm,
        navegador: session.navegadorId,
      })
      .from(session)
      .where(eq(session.userId, cliente.userId));
    expect(sessoes).toEqual([
      { tipo: 'WEB_CLIENTE', mfa: null, navegador: cliente.navegador.id },
    ]);

    await database.db
      .update(navegadoresAutorizados)
      .set({ expiraEm: new Date(Date.now() - 60_000) })
      .where(eq(navegadoresAutorizados.id, cliente.navegador.id));
    expect(await entrar(cliente.navegador.segredo)).toBeNull();
    await database.db
      .update(navegadoresAutorizados)
      .set({ expiraEm: null, revogadoEm: new Date() })
      .where(eq(navegadoresAutorizados.id, cliente.navegador.id));
    expect(await entrar(cliente.navegador.segredo)).toBeNull();
  });

  it('cliente protegido com navegador conhecido entra com sessão WEB_CLIENTE por cookie', async () => {
    const c = await criarClienteProtegido();
    const r = autenticado(
      await verificarComo(c.userId, c.totpSegredo, c.navegador.segredo),
    );
    expect(r.usuario.role).toBe('CLIENTE');
    expect(r.navegador.expiraEm).toBeNull();
    const [linha] = await database.db
      .select({ tipo: session.tipo, expiresAt: session.expiresAt })
      .from(session)
      .where(eq(session.userId, c.userId));
    expect(linha.tipo).toBe('WEB_CLIENTE');
    const dias = (linha.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(dias).toBeGreaterThan(6.9);
    expect(dias).toBeLessThanOrEqual(7);
    const decisao = await authService.authorizeRequest(
      { token: r.sessao.token, transport: 'cookie', ambiguous: false },
      requisicao(c.navegador.segredo),
    );
    expect(decisao.ok).toBe(true);
    // Bearer e cookie de navegador ausente nunca valem para WEB_CLIENTE.
    const bearer = await authService.authorizeRequest(
      { token: r.sessao.token, transport: 'bearer', ambiguous: false },
      requisicao(c.navegador.segredo),
    );
    expect(bearer.ok).toBe(false);
    const semCookie = await authService.authorizeRequest(
      { token: r.sessao.token, transport: 'cookie', ambiguous: false },
      requisicao('outro-valor'),
    );
    expect(semCookie.ok).toBe(false);
  });

  it('pedido sem aplicativo exige desafio de login válido e navegador desconhecido', async () => {
    const c = await criarClienteProtegido();
    const ativacao = await login.iniciarLogin(
      c.userId,
      'ATIVACAO_CLIENTE',
      ORIGEM,
    );
    const senha = await login.iniciarLogin(c.userId, 'TOTP', ORIGEM);
    for (const tentativa of [
      () => login.solicitarNavegadorCliente(null, undefined, ctx()),
      () => login.solicitarNavegadorCliente(ativacao.segredo, undefined, ctx()),
      () =>
        login.solicitarNavegadorCliente(
          senha.segredo,
          undefined,
          ctx(c.navegador.segredo),
        ),
    ]) {
      expect(respostaDe(await erroDe(tentativa())).code).toBe(
        'DESAFIO_INVALIDO',
      );
    }
    expect(await solicitacoes.listarDoTitular(c.userId)).toHaveLength(0);
  });

  it('navegador novo gera solicitação sem avisar ADMIN e o próprio cliente aprova e conclui', async () => {
    const c = await criarClienteProtegido();
    const admin = await criarUsuario('ADMIN');
    const avisosAntes = avisosSeguranca.length;
    const desafio = await login.iniciarLogin(c.userId, 'TOTP', ORIGEM);
    const solicitar = () =>
      login.solicitarNavegadorCliente(desafio.segredo, 'Novo', ctx());
    const resultado = await solicitar();
    expect(resultado.status).toBe('SOLICITACAO_PENDENTE');
    expect(respostaDe(await erroDe(solicitar())).code).toBe('DESAFIO_INVALIDO');
    const pendente = await erroDe(
      login.concluirSolicitacao(resultado.segredoSolicitacao, undefined, ctx()),
    );
    expect(respostaDe(pendente).code).toBe('SOLICITACAO_PENDENTE');
    segredos.push(resultado.segredoSolicitacao, resultado.codigoVerificacao);
    const [sol] = await database.db
      .select({ id: solicitacoesNavegador.id })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.userId, c.userId));
    // ADMIN não vê nem aprova solicitação de CLIENTE.
    const pendentes = await solicitacoes.listarPendentes();
    expect(pendentes.some((p) => p.userId === c.userId)).toBe(false);
    const erroAdmin = await erroDe(
      solicitacoes.aprovar(admin, sol.id, resultado.codigoVerificacao),
    );
    expect(respostaDe(erroAdmin).code).toBe('SOLICITACAO_INDISPONIVEL');
    // Outro cliente também não aprova a solicitação alheia.
    const outro = await criarClienteProtegido();
    const erroOutro = await erroDe(
      solicitacoes.aprovar(outro.userId, sol.id, resultado.codigoVerificacao, {
        titular: true,
      }),
    );
    expect(respostaDe(erroOutro).code).toBe('SOLICITACAO_INDISPONIVEL');
    const invalido = await erroDe(
      solicitacoes.aprovar(c.userId, sol.id, '0000-0000', { titular: true }),
    );
    expect(respostaDe(invalido).code).toBe('CODIGO_INVALIDO');
    // O titular aprova com o código de verificação e conclui pelo cookie.
    const aprovada = await solicitacoes.aprovar(
      c.userId,
      sol.id,
      resultado.codigoVerificacao,
      { titular: true },
    );
    expect(aprovada.aviso.token.length).toBeGreaterThan(20);
    const concluido = autenticado(
      await login.concluirSolicitacao(
        resultado.segredoSolicitacao,
        undefined,
        ctx(),
      ),
    );
    expect(concluido.usuario.role).toBe('CLIENTE');
    expect(concluido.navegador.expiraEm).toBeNull();
    const [nav] = await database.db
      .select({
        criadoVia: navegadoresAutorizados.criadoVia,
        expiraEm: navegadoresAutorizados.expiraEm,
      })
      .from(navegadoresAutorizados)
      .where(eq(navegadoresAutorizados.id, aprovada.navegadorId));
    expect(nav).toEqual({ criadoVia: 'APROVACAO', expiraEm: null });
    // Nenhum e-mail de "nova solicitação" aos ADMIN.
    await new Promise((r) => setTimeout(r, 50));
    expect(
      avisosSeguranca.slice(avisosAntes).some((a) => a.includes('solicitação')),
    ).toBe(false);
  });

  it('navegador de CLIENTE não grava o marco do primeiro cadastro', async () => {
    const c = await criarClienteProtegido();
    const resultado = await verificarComo(c.userId, c.totpSegredo, null, {
      confirmarNavegador: true,
    });
    if (resultado.status !== 'SOLICITACAO_PENDENTE') {
      throw new Error('Esperava SOLICITACAO_PENDENTE.');
    }
    const [sol] = await database.db
      .select({ id: solicitacoesNavegador.id })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.userId, c.userId));
    await solicitacoes.aprovar(c.userId, sol.id, resultado.codigoVerificacao, {
      titular: true,
    });
    const marcos = await database.db
      .select({ id: navegadoresPrimeiroCadastro.id })
      .from(navegadoresPrimeiroCadastro)
      .where(eq(navegadoresPrimeiroCadastro.userId, c.userId));
    expect(marcos).toHaveLength(0);
  });

  it('a aprovação grava exatamente um token "não fui eu", só com o hash e validade de 7 dias', async () => {
    const c = await criarClienteProtegido();
    const resultado = await verificarComo(c.userId, c.totpSegredo, null, {
      confirmarNavegador: true,
    });
    if (resultado.status !== 'SOLICITACAO_PENDENTE') {
      throw new Error('Esperava SOLICITACAO_PENDENTE.');
    }
    const [sol] = await database.db
      .select({ id: solicitacoesNavegador.id })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.userId, c.userId));
    const aprovada = await solicitacoes.aprovar(
      c.userId,
      sol.id,
      resultado.codigoVerificacao,
      { titular: true },
    );
    const tokens = await database.db
      .select({
        tokenHash: tokensNaoFuiEu.tokenHash,
        expiraEm: tokensNaoFuiEu.expiraEm,
        usadoEm: tokensNaoFuiEu.usadoEm,
      })
      .from(tokensNaoFuiEu)
      .where(eq(tokensNaoFuiEu.navegadorId, aprovada.navegadorId));
    expect(tokens).toHaveLength(1);
    expect(tokens[0].tokenHash).toBe(sha256Hex(aprovada.aviso.token));
    expect(tokens[0].usadoEm).toBeNull();
    const dias = (tokens[0].expiraEm.getTime() - Date.now()) / 86_400_000;
    expect(dias).toBeGreaterThan(6.9);
  });

  it('StaffAvisosService envia ao e-mail real do CLIENTE e nunca ao e-mail sintético', async () => {
    const c = await criarClienteProtegido();
    const resultado = await verificarComo(c.userId, c.totpSegredo, null, {
      confirmarNavegador: true,
    });
    if (resultado.status !== 'SOLICITACAO_PENDENTE') {
      throw new Error('Esperava SOLICITACAO_PENDENTE.');
    }
    const [sol] = await database.db
      .select({ id: solicitacoesNavegador.id })
      .from(solicitacoesNavegador)
      .where(eq(solicitacoesNavegador.userId, c.userId));
    const aprovada = await solicitacoes.aprovar(
      c.userId,
      sol.id,
      resultado.codigoVerificacao,
      { titular: true },
    );
    const avisos = new StaffAvisosService(
      database,
      {
        sendSecurityNoticeEmail: jest.fn(),
        sendNovoNavegadorEmail: (p: {
          to: string;
          token: string;
          nomeNavegador: string;
        }) => {
          emailsNovoNavegador.push(p);
          return Promise.resolve(true);
        },
      } as never,
      new RateLimitService(database),
      new AppLogger(),
    );
    const antes = emailsNovoNavegador.length;
    avisos.avisarNavegadorCadastrado({
      userId: c.userId,
      ...aprovada.aviso,
    });
    await new Promise((r) => setTimeout(r, 150));
    const enviados = emailsNovoNavegador.slice(antes);
    expect(enviados).toHaveLength(1);
    expect(enviados[0].to).toBe(EMAIL_REAL);
    expect(enviados[0].token).toBe(aprovada.aviso.token);
    // Token e segredos nunca aparecem em log nem na auditoria.
    const auditoria = JSON.stringify(
      await database.db
        .select()
        .from(eventosAuditoria)
        .where(inArray(eventosAuditoria.atorUserId, ids)),
    );
    for (const valor of [...segredos, aprovada.aviso.token]) {
      expect(auditoria).not.toContain(valor);
      expect(logs.join('\n')).not.toContain(valor);
    }
  });

  it('ADMIN revoga navegador de CLIENTE com MFA recente e a sessão cai na requisição seguinte', async () => {
    const c = await criarClienteProtegido();
    const r = autenticado(
      await verificarComo(c.userId, c.totpSegredo, c.navegador.segredo),
    );
    const credencial = {
      token: r.sessao.token,
      transport: 'cookie' as const,
      ambiguous: false,
    };
    expect(
      (
        await authService.authorizeRequest(
          credencial,
          requisicao(c.navegador.segredo),
        )
      ).ok,
    ).toBe(true);
    const admin = await criarUsuario('ADMIN');
    const colaborador = await criarUsuario('COLABORADOR');
    const ator = (id: string, role: string, mfa: Date | null) => ({
      id,
      role,
      navegadorId: null,
      mfaConfirmadoEm: mfa,
    });
    const semMfa = await erroDe(
      navegadores.revogar(ator(admin, 'ADMIN', null), c.navegador.id),
    );
    expect(respostaDe(semMfa).code).toBe('MFA_RECENTE_NECESSARIO');
    const colab = await erroDe(
      navegadores.revogar(
        ator(colaborador, 'COLABORADOR', new Date()),
        c.navegador.id,
      ),
    );
    expect(respostaDe(colab).code).toBe('SEM_PERMISSAO');
    const revogado = await navegadores.revogar(
      ator(admin, 'ADMIN', new Date()),
      c.navegador.id,
    );
    expect(revogado.titularId).toBe(c.userId);
    const depois = await authService.authorizeRequest(
      credencial,
      requisicao(c.navegador.segredo),
    );
    expect(depois.ok).toBe(false);
    // A listagem administrativa separa staff de clientes.
    const lista = await navegadores.listar(null, { papel: 'CLIENTE' });
    expect(lista.every((n) => n.usuarioRole === 'CLIENTE')).toBe(true);
    const staff = await navegadores.listar(null, { papel: 'STAFF' });
    expect(staff.every((n) => n.usuarioRole !== 'CLIENTE')).toBe(true);
  });

  it('o titular revoga o próprio navegador sem MFA recente, mas não o de outro cliente', async () => {
    const a = await criarClienteProtegido();
    const b = await criarClienteProtegido();
    const alheio = await erroDe(
      navegadores.revogar(
        {
          id: a.userId,
          role: 'CLIENTE',
          navegadorId: null,
          mfaConfirmadoEm: new Date(),
        },
        b.navegador.id,
      ),
    );
    expect(respostaDe(alheio).code).toBe('SEM_PERMISSAO');
    await expect(
      navegadores.revogar(
        {
          id: a.userId,
          role: 'CLIENTE',
          navegadorId: null,
          mfaConfirmadoEm: null,
        },
        a.navegador.id,
      ),
    ).resolves.toEqual({ titularId: a.userId });
  });
});
