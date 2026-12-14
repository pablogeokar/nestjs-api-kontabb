import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { and, eq, inArray, like, ne, or } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  appRateLimits,
  convitesSeguranca,
  desafiosAutenticacao,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  session,
  solicitacoesNavegador,
  tokensNaoFuiEu,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { ProtecaoContaService } from './protecao-conta.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import {
  StaffLoginService,
  type ContextoCliente,
  type ResultadoLogin,
} from './staff-login.service';
import { StaffSecurityService } from './staff-security.service';
import { StaffTotpService } from './staff-totp.service';

const url = process.env.DISPOSITIVOS_TEST_URL;
const suite = url ? describe : describe.skip;

const ORIGEM = { headers: { origin: 'http://localhost:3000' } };

suite('navegadores confiáveis de staff no PostgreSQL', () => {
  let database: DatabaseService;
  let login: StaffLoginService;
  let navegadores: NavegadoresService;
  let solicitacoes: SolicitacoesNavegadorService;
  let convites: ConvitesSegurancaService;
  let totp: StaffTotpService;
  const ids: string[] = [];
  /** Todo valor secreto gerado pelos testes: nunca pode aparecer em logs, auditoria ou e-mails. */
  const segredos: string[] = [];
  const logs: string[] = [];
  const emails: string[] = [];
  /** Tokens "não fui eu" entregues ao e-mail (só ali o valor cru pode aparecer). */
  const novosNavegadoresEmail: string[] = [];

  const config = {
    get: (key: string) =>
      ({
        NODE_ENV: 'test',
        APP_URL: 'http://localhost:3000',
        STAFF_TOTP_ENCRYPTION_KEY: 'k'.repeat(40),
        BETTER_AUTH_SECRET: 's'.repeat(40),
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
    const security = new StaffSecurityService();
    totp = new StaffTotpService(config as never);
    navegadores = new NavegadoresService(database, security);
    solicitacoes = new SolicitacoesNavegadorService(
      database,
      security,
      navegadores,
    );
    convites = new ConvitesSegurancaService(database);
    const rateLimit = new RateLimitService(database);
    const mail = {
      sendSecurityNoticeEmail: jest.fn((params: unknown) => {
        emails.push(JSON.stringify(params));
        return Promise.resolve(true);
      }),
      sendNovoNavegadorEmail: jest.fn((params: { token: string }) => {
        novosNavegadoresEmail.push(params.token);
        return Promise.resolve(true);
      }),
    };
    login = new StaffLoginService(
      database,
      config as never,
      { isEnforced: () => true } as never,
      totp,
      security,
      new DesafiosAutenticacaoService(database),
      convites,
      navegadores,
      solicitacoes,
      rateLimit,
      logger,
      new StaffAvisosService(database, mail as never, rateLimit, logger),
      new ProtecaoContaService(database, { isEnforced: () => true } as never),
    );
  });

  afterAll(async () => {
    if (!database) return;
    // Deixa terminar os avisos disparados sem espera.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { db } = database;
    try {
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
          .delete(navegadoresPrimeiroCadastro)
          .where(inArray(navegadoresPrimeiroCadastro.userId, ids));
        await db
          .delete(appRateLimits)
          .where(
            or(...ids.flatMap((id) => [like(appRateLimits.key, `%:${id}`)])),
          );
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

  /** Ativa o TOTP direto no banco e devolve o segredo base32. */
  async function ativarTotp(userId: string) {
    const segredo = totp.gerarSegredo();
    segredos.push(segredo);
    await database.db
      .insert(usuariosSeguranca)
      .values({
        userId,
        totpSegredoCifrado: totp.cifrarSegredo(segredo, userId),
        totpAtivadoEm: new Date(),
      })
      .onConflictDoUpdate({
        target: usuariosSeguranca.userId,
        set: {
          totpSegredoCifrado: totp.cifrarSegredo(segredo, userId),
          totpAtivadoEm: new Date(),
        },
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

  function codigoInvalido(segredo: string): string {
    const validos = [-1, 0, 1].map((d) => codigo(segredo, d));
    for (let n = 100000; n < 999999; n += 7919) {
      const candidato = String(n);
      if (!validos.includes(candidato)) return candidato;
    }
    throw new Error('sem código inválido');
  }

  async function criarConvite(
    userId: string,
    finalidade: 'ATIVACAO_TOTP' | 'CADASTRO_NAVEGADOR',
  ) {
    const convite = `kvc_${generateToken()}`;
    segredos.push(convite);
    await database.db.insert(convitesSeguranca).values({
      userId,
      finalidade,
      segredoHash: sha256Hex(convite),
      expiraEm: new Date(Date.now() + 30 * 60_000),
      operador: 'teste',
      justificativa: 'teste automatizado',
    });
    return convite;
  }

  async function semearNavegador(userId: string, role = 'ADMIN') {
    const segredo = generateToken();
    segredos.push(segredo);
    const [row] = await database.db
      .insert(navegadoresAutorizados)
      .values({
        userId,
        nome: 'Navegador semeado',
        segredoHash: sha256Hex(segredo),
        criadoVia: 'PRIMEIRO',
        expiraEm: NavegadoresService.calcularExpiracao(role),
      })
      .returning({ id: navegadoresAutorizados.id });
    return { id: row.id, segredo };
  }

  async function semearSessao(
    userId: string,
    navegadorId: string,
    mfa: Date | null = new Date(),
  ) {
    const id = randomUUID();
    await database.db.insert(session).values({
      id,
      tipo: 'WEB_STAFF',
      tokenHash: sha256Hex(generateToken()),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
      versaoSeguranca: 1,
      mfaConfirmadoEm: mfa,
      navegadorId,
    });
    return id;
  }

  /** Marco do primeiro cadastro já ocupado (por uma linha do próprio teste). */
  async function ocuparMarco() {
    const dono = await criarUsuario();
    await database.db
      .insert(navegadoresPrimeiroCadastro)
      .values({ navegadorId: randomUUID(), userId: dono })
      .onConflictDoNothing();
  }

  async function marcosForaDoTeste() {
    const todos = await database.db
      .select({ userId: navegadoresPrimeiroCadastro.userId })
      .from(navegadoresPrimeiroCadastro);
    return todos.filter((marco) => !ids.includes(marco.userId));
  }

  async function limparMarco() {
    if (ids.length > 0) {
      await database.db
        .delete(navegadoresPrimeiroCadastro)
        .where(inArray(navegadoresPrimeiroCadastro.userId, ids));
    }
    if ((await marcosForaDoTeste()).length > 0) {
      throw new Error('Marco do primeiro cadastro de outra origem no banco.');
    }
  }

  async function desafio(userId: string) {
    const etapa = await login.etapaDeLogin(userId, 'ADMIN');
    if (!etapa) throw new Error('Conta fora da exigência no teste.');
    const r = await login.iniciarLogin(userId, etapa, ORIGEM);
    segredos.push(r.segredo);
    return r;
  }

  const ctx = (navegadorSecreto: string | null = null): ContextoCliente => ({
    ip: '127.0.0.1',
    userAgent: 'jest',
    segredoDoNavegador: () => navegadorSecreto,
  });

  async function erro(p: Promise<unknown>): Promise<string> {
    try {
      await p;
      return 'OK';
    } catch (e) {
      if (e instanceof HttpException) {
        const corpo = e.getResponse() as { code?: string };
        return corpo.code ?? String(e.getStatus());
      }
      throw e;
    }
  }

  function guardar(r: ResultadoLogin) {
    if (r.status === 'SOLICITACAO_PENDENTE') {
      segredos.push(r.codigoVerificacao, r.segredoSolicitacao);
    } else {
      segredos.push(r.sessao.token, r.navegador.segredo);
    }
    return r;
  }

  async function contarNavegadores(userIds: string[]) {
    const rows = await database.db
      .select({ id: navegadoresAutorizados.id })
      .from(navegadoresAutorizados)
      .where(inArray(navegadoresAutorizados.userId, userIds));
    return rows.length;
  }

  async function contarMarcos(userIds: string[]) {
    const rows = await database.db
      .select({ id: navegadoresPrimeiroCadastro.id })
      .from(navegadoresPrimeiroCadastro)
      .where(inArray(navegadoresPrimeiroCadastro.userId, userIds));
    return rows.length;
  }

  async function criarPendente(userId: string, segredoTotp: string) {
    const d = await desafio(userId);
    const r = guardar(
      await login.verificar(
        d.segredo,
        { codigo: codigo(segredoTotp), confirmarNavegador: true },
        ctx(),
      ),
    );
    if (r.status !== 'SOLICITACAO_PENDENTE')
      throw new Error('esperava pendente');
    const [sol] = await database.db
      .select({ id: solicitacoesNavegador.id })
      .from(solicitacoesNavegador)
      .where(
        eq(solicitacoesNavegador.segredoHash, sha256Hex(r.segredoSolicitacao)),
      );
    return { ...r, id: sol.id };
  }

  // ───────────── primeiro navegador ─────────────

  describe('primeiro navegador', () => {
    beforeEach(limparMarco);

    it('dois primeiros navegadores simultâneos de usuários distintos geram no máximo um registro e um marco', async () => {
      const a = await criarUsuario();
      const b = await criarUsuario();
      const [sa, sb] = [await ativarTotp(a), await ativarTotp(b)];
      const [ca, cb] = [
        await criarConvite(a, 'CADASTRO_NAVEGADOR'),
        await criarConvite(b, 'CADASTRO_NAVEGADOR'),
      ];
      const [da, db] = [await desafio(a), await desafio(b)];
      const resultados = await Promise.all([
        login.verificar(
          da.segredo,
          {
            codigo: codigo(sa),
            conviteNavegador: ca,
            confirmarNavegador: true,
          },
          ctx(),
        ),
        login.verificar(
          db.segredo,
          {
            codigo: codigo(sb),
            conviteNavegador: cb,
            confirmarNavegador: true,
          },
          ctx(),
        ),
      ]);
      resultados.forEach(guardar);
      expect(resultados.map((r) => r.status).sort()).toEqual([
        'AUTENTICADO',
        'SOLICITACAO_PENDENTE',
      ]);
      expect(await contarNavegadores([a, b])).toBe(1);
      expect(await contarMarcos([a, b])).toBe(1);
    });

    it('revogar, expirar e excluir o usuário não reabre o auto-cadastro', async () => {
      const primeiro = await criarUsuario();
      const sp = await ativarTotp(primeiro);
      const cp = await criarConvite(primeiro, 'CADASTRO_NAVEGADOR');
      const dp = await desafio(primeiro);
      const r = guardar(
        await login.verificar(
          dp.segredo,
          {
            codigo: codigo(sp),
            conviteNavegador: cp,
            confirmarNavegador: true,
          },
          ctx(),
        ),
      );
      expect(r.status).toBe('AUTENTICADO');
      const [nav] = await database.db
        .select({ id: navegadoresAutorizados.id })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, primeiro));
      await navegadores.revogar(
        {
          id: primeiro,
          role: 'ADMIN',
          navegadorId: null,
          mfaConfirmadoEm: null,
        },
        nav.id,
      );
      await database.db
        .update(navegadoresAutorizados)
        .set({ expiraEm: new Date(Date.now() - 1000) })
        .where(eq(navegadoresAutorizados.id, nav.id));
      // Exclui o usuário do primeiro navegador: o marco continua.
      const marcoAntes = await database.db
        .select({ userId: navegadoresPrimeiroCadastro.userId })
        .from(navegadoresPrimeiroCadastro);
      expect(marcoAntes.map((m) => m.userId)).toContain(primeiro);
      await database.db.delete(session).where(eq(session.userId, primeiro));
      await database.db.delete(user).where(eq(user.id, primeiro));
      expect(await contarMarcos([primeiro])).toBe(1);

      const outro = await criarUsuario();
      const so = await ativarTotp(outro);
      const co = await criarConvite(outro, 'CADASTRO_NAVEGADOR');
      const dout = await desafio(outro);
      const r2 = guardar(
        await login.verificar(
          dout.segredo,
          {
            codigo: codigo(so),
            conviteNavegador: co,
            confirmarNavegador: true,
          },
          ctx(),
        ),
      );
      expect(r2.status).toBe('SOLICITACAO_PENDENTE');
      expect(await contarNavegadores([outro])).toBe(0);
    });

    it('ativação do autenticador com convite cadastra o primeiro navegador, uma única vez e sem reuso do convite', async () => {
      const a = await criarUsuario();
      const convite = await criarConvite(a, 'ATIVACAO_TOTP');
      const d1 = await desafio(a);
      expect(d1.etapa).toBe('ATIVACAO_TOTP');
      const ini = await login.iniciarAtivacao(d1.segredo, convite);
      expect(ini.qrCode.startsWith('data:image/png;base64,')).toBe(true);
      const segredo = new URL(ini.otpauthUri).searchParams.get('secret')!;
      segredos.push(segredo);
      const r = guardar(
        await login.confirmarAtivacao(
          d1.segredo,
          { codigo: codigo(segredo), confirmarNavegador: true },
          ctx(),
        ),
      );
      expect(r.status).toBe('AUTENTICADO');
      expect(await contarNavegadores([a])).toBe(1);
      // Mesmo convite não serve de novo.
      const d2 = await desafio(a);
      expect(d2.etapa).toBe('TOTP');
      expect(await erro(login.iniciarAtivacao(d2.segredo, convite))).toBe(
        'ETAPA_INVALIDA',
      );
    });
  });

  // ───────────── TOTP, convite e desafio ─────────────

  describe('anti-reuso', () => {
    beforeEach(async () => {
      await limparMarco();
      await ocuparMarco();
    });

    it('o mesmo TOTP em confirmações paralelas vale uma só vez', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const desafios = await Promise.all(
        Array.from({ length: 5 }, () => desafio(a)),
      );
      const c = codigo(s);
      const res = await Promise.allSettled(
        desafios.map((d) =>
          login.verificar(d.segredo, { codigo: c }, ctx(nav.segredo)),
        ),
      );
      res.forEach((r) => r.status === 'fulfilled' && guardar(r.value));
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const sessoes = await database.db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, a));
      expect(sessoes).toHaveLength(1);
    });

    it('login e reautenticação com o mesmo intervalo: só um passa', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const sessaoId = await semearSessao(a, nav.id, null);
      const d = await desafio(a);
      const c = codigo(s);
      const [l, r] = await Promise.allSettled([
        login.verificar(d.segredo, { codigo: c }, ctx(nav.segredo)),
        login.reautenticar({ userId: a, sessionId: sessaoId }, c),
      ]);
      if (l.status === 'fulfilled') guardar(l.value);
      expect([l, r].filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    });

    it('reautenticação atualiza mfa_confirmado_em e audita sem segredo', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const sessaoId = await semearSessao(a, nav.id, null);
      const r = await login.reautenticar(
        { userId: a, sessionId: sessaoId },
        codigo(s),
      );
      const [linha] = await database.db
        .select({ mfa: session.mfaConfirmadoEm })
        .from(session)
        .where(eq(session.id, sessaoId));
      expect(linha.mfa?.getTime()).toBe(r.mfaConfirmadoEm.getTime());
      expect(
        await erro(
          login.reautenticar({ userId: a, sessionId: sessaoId }, codigo(s)),
        ),
      ).toBe('CODIGO_INVALIDO');
      const [ev] = await database.db
        .select({ acao: eventosAuditoria.acao })
        .from(eventosAuditoria)
        .where(
          and(
            eq(eventosAuditoria.atorUserId, a),
            eq(eventosAuditoria.acao, 'MFA_REAUTENTICADO'),
          ),
        );
      expect(ev.acao).toBe('MFA_REAUTENTICADO');
    });

    it('o mesmo convite consumido em paralelo vale uma só vez', async () => {
      const a = await criarUsuario();
      const convite = await criarConvite(a, 'CADASTRO_NAVEGADOR');
      const res = await Promise.all(
        Array.from({ length: 6 }, () =>
          database.db.transaction((tx) =>
            convites.consumir(tx, a, ['CADASTRO_NAVEGADOR'], convite),
          ),
        ),
      );
      expect(res.filter((r) => r !== null)).toHaveLength(1);
    });

    it('a mesma ativação em paralelo ativa o autenticador uma só vez', async () => {
      const a = await criarUsuario();
      const convite = await criarConvite(a, 'ATIVACAO_TOTP');
      const d1 = await desafio(a);
      const d2 = await desafio(a);
      const [i1, i2] = [
        await login.iniciarAtivacao(d1.segredo, convite),
        await login.iniciarAtivacao(d2.segredo, convite),
      ];
      const s1 = new URL(i1.otpauthUri).searchParams.get('secret')!;
      const s2 = new URL(i2.otpauthUri).searchParams.get('secret')!;
      segredos.push(s1, s2);
      const res = await Promise.allSettled([
        login.confirmarAtivacao(
          d1.segredo,
          { codigo: codigo(s1), confirmarNavegador: true },
          ctx(),
        ),
        login.confirmarAtivacao(
          d2.segredo,
          { codigo: codigo(s2), confirmarNavegador: true },
          ctx(),
        ),
      ]);
      res.forEach((r) => r.status === 'fulfilled' && guardar(r.value));
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const auditorias = await database.db
        .select({ id: eventosAuditoria.id })
        .from(eventosAuditoria)
        .where(
          and(
            eq(eventosAuditoria.entidadeId, a),
            eq(eventosAuditoria.acao, 'TOTP_ATIVADO'),
          ),
        );
      expect(auditorias).toHaveLength(1);
    });

    it('limite por conta não reinicia com novos desafios', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const ruim = codigoInvalido(s);
      for (let i = 0; i < 10; i += 1) {
        const d = await desafio(a);
        expect(
          await erro(
            login.verificar(d.segredo, { codigo: ruim }, ctx(nav.segredo)),
          ),
        ).toBe('CODIGO_INVALIDO');
      }
      const novo = await desafio(a);
      expect(
        await erro(
          login.verificar(
            novo.segredo,
            { codigo: codigo(s) },
            ctx(nav.segredo),
          ),
        ),
      ).toBe('RATE_LIMITED');
    });

    it('cinco erros esgotam o desafio, mesmo com o código certo depois', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const d = await desafio(a);
      for (let i = 0; i < 5; i += 1) {
        expect(
          await erro(
            login.verificar(
              d.segredo,
              { codigo: codigoInvalido(s) },
              ctx(nav.segredo),
            ),
          ),
        ).toBe('CODIGO_INVALIDO');
      }
      expect(
        await erro(
          login.verificar(d.segredo, { codigo: codigo(s) }, ctx(nav.segredo)),
        ),
      ).toBe('DESAFIO_INVALIDO');
      expect(await contarSessoes(a)).toBe(0);
    });

    it('navegador desconhecido sem confirmação não gasta o TOTP', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const d = await desafio(a);
      expect(
        await erro(login.verificar(d.segredo, { codigo: codigo(s) }, ctx())),
      ).toBe('CONFIRMACAO_NAVEGADOR_NECESSARIA');
      const [seg] = await database.db
        .select({ c: usuariosSeguranca.totpUltimoContador })
        .from(usuariosSeguranca)
        .where(eq(usuariosSeguranca.userId, a));
      expect(seg.c).toBeNull();
    });
  });

  async function contarSessoes(userId: string) {
    const rows = await database.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, userId));
    return rows.length;
  }

  // ───────────── solicitações ─────────────

  describe('solicitações de navegador', () => {
    beforeEach(async () => {
      await limparMarco();
      await ocuparMarco();
    });

    it.each(['ADMIN', 'COLABORADOR'] as const)(
      '%s não pode usar a solicitação de cliente sem aplicativo',
      async (role) => {
        const id = await criarUsuario(role);
        await ativarTotp(id);
        const d = await desafio(id);
        expect(
          await erro(
            login.solicitarNavegadorCliente(d.segredo, undefined, ctx()),
          ),
        ).toBe('DESAFIO_INVALIDO');
        expect(await solicitacoes.listarDoTitular(id)).toHaveLength(0);
        expect(await contarSessoes(id)).toBe(0);
      },
    );

    it('aprovar e recusar a mesma solicitação em paralelo: uma decisão só', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p = await criarPendente(colab, s);
      const res = await Promise.allSettled([
        solicitacoes.aprovar(admin, p.id, p.codigoVerificacao),
        solicitacoes.recusar(admin, p.id),
      ]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const [sol] = await database.db
        .select({ estado: solicitacoesNavegador.estado })
        .from(solicitacoesNavegador)
        .where(eq(solicitacoesNavegador.id, p.id));
      expect(['APROVADA', 'RECUSADA']).toContain(sol.estado);
      expect(await contarNavegadores([colab])).toBe(
        sol.estado === 'APROVADA' ? 1 : 0,
      );
    });

    it('aprovações paralelas geram um só navegador e concluir em paralelo emite uma só sessão', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p = await criarPendente(colab, s);
      const aprovacoes = await Promise.allSettled(
        Array.from({ length: 3 }, () =>
          solicitacoes.aprovar(admin, p.id, p.codigoVerificacao),
        ),
      );
      expect(aprovacoes.filter((r) => r.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect(await contarNavegadores([colab])).toBe(1);
      const conclusoes = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          login.concluirSolicitacao(p.segredoSolicitacao, undefined, ctx()),
        ),
      );
      expect(conclusoes.filter((r) => r.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect(await contarSessoes(colab)).toBe(1);
      // Aprovação não valida TOTP no fluxo de conclusão: sem MFA recente.
      const [sessaoAprovada] = await database.db
        .select({ mfa: session.mfaConfirmadoEm })
        .from(session)
        .where(eq(session.userId, colab));
      expect(sessaoAprovada.mfa).toBeNull();
      // Navegador de não ADMIN expira em 30 dias.
      const [nav] = await database.db
        .select({ expiraEm: navegadoresAutorizados.expiraEm })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, colab));
      expect(nav.expiraEm).not.toBeNull();
      // Solicitação consumida não libera de novo.
      expect(
        await erro(
          login.concluirSolicitacao(p.segredoSolicitacao, undefined, ctx()),
        ),
      ).toBe('SOLICITACAO_INVALIDA');
    });

    it('código de verificação errado não aprova e esgota em cinco tentativas', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p = await criarPendente(colab, s);
      for (let i = 0; i < 5; i += 1) {
        expect(await erro(solicitacoes.aprovar(admin, p.id, 'AAAA-AAAA'))).toBe(
          'CODIGO_INVALIDO',
        );
      }
      expect(
        await erro(solicitacoes.aprovar(admin, p.id, p.codigoVerificacao)),
      ).toBe('SOLICITACAO_INDISPONIVEL');
      expect(await contarNavegadores([colab])).toBe(0);
    });

    it('não ADMIN nunca aprova ou recusa', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const outro = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(outro);
      const p = await criarPendente(outro, s);
      expect(
        await erro(solicitacoes.aprovar(colab, p.id, p.codigoVerificacao)),
      ).toBe('SEM_PERMISSAO');
      expect(await erro(solicitacoes.recusar(colab, p.id))).toBe(
        'SEM_PERMISSAO',
      );
      expect(await contarNavegadores([outro])).toBe(0);
    });

    it('solicitação pendente, expirada, recusada ou cancelada não libera acesso', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p1 = await criarPendente(colab, s);
      expect(
        await erro(
          login.concluirSolicitacao(p1.segredoSolicitacao, undefined, ctx()),
        ),
      ).toBe('SOLICITACAO_PENDENTE');
      // Nova solicitação cancela a anterior.
      const d = await desafio(colab);
      guardar(
        await login.verificar(
          d.segredo,
          { codigo: codigo(s, 1), confirmarNavegador: true },
          ctx(),
        ),
      );
      expect(
        await erro(
          login.concluirSolicitacao(p1.segredoSolicitacao, undefined, ctx()),
        ),
      ).toBe('SOLICITACAO_INVALIDA');
      const [vigente] = await database.db
        .select({ id: solicitacoesNavegador.id })
        .from(solicitacoesNavegador)
        .where(
          and(
            eq(solicitacoesNavegador.userId, colab),
            eq(solicitacoesNavegador.estado, 'PENDENTE'),
          ),
        );
      await solicitacoes.recusar(admin, vigente.id);
      const [recusada] = await database.db
        .select({ segredoHash: solicitacoesNavegador.segredoHash })
        .from(solicitacoesNavegador)
        .where(eq(solicitacoesNavegador.id, vigente.id));
      expect(recusada.segredoHash).toBeTruthy();
      // Expiração: força o prazo no passado.
      const colab2 = await criarUsuario('COLABORADOR');
      const p2 = await criarPendente(colab2, await ativarTotp(colab2));
      await database.db
        .update(solicitacoesNavegador)
        .set({ expiraEm: new Date(Date.now() - 1000) })
        .where(eq(solicitacoesNavegador.id, p2.id));
      expect(
        await erro(
          login.concluirSolicitacao(p2.segredoSolicitacao, undefined, ctx()),
        ),
      ).toBe('SOLICITACAO_INVALIDA');
      expect(await contarSessoes(colab)).toBe(0);
    });

    it('ADMIN sem navegador conclui por verificação extra com convite de navegador', async () => {
      const admin = await criarUsuario();
      const s = await ativarTotp(admin);
      const p = await criarPendente(admin, s);
      expect(
        await erro(
          login.concluirSolicitacao(p.segredoSolicitacao, 'kvc_errado', ctx()),
        ),
      ).toBe('CONVITE_INVALIDO');
      const convite = await criarConvite(admin, 'CADASTRO_NAVEGADOR');
      const r = await login.concluirSolicitacao(
        p.segredoSolicitacao,
        convite,
        ctx(),
      );
      segredos.push(r.sessao.token);
      expect(r.status).toBe('AUTENTICADO');
      const [sessaoConvite] = await database.db
        .select({ mfa: session.mfaConfirmadoEm })
        .from(session)
        .where(eq(session.userId, admin));
      expect(sessaoConvite.mfa).toBeNull();
      const [nav] = await database.db
        .select({
          criadoVia: navegadoresAutorizados.criadoVia,
          expiraEm: navegadoresAutorizados.expiraEm,
        })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, admin));
      expect(nav.criadoVia).toBe('CONVITE');
      expect(nav.expiraEm).toBeNull();
      // Convite não se reutiliza.
      expect(
        await erro(
          login.concluirSolicitacao(p.segredoSolicitacao, convite, ctx()),
        ),
      ).toBe('SOLICITACAO_INVALIDA');
    });

    it('COLABORADOR não usa convite para aprovar o próprio navegador', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p = await criarPendente(colab, s);
      const convite = await criarConvite(colab, 'CADASTRO_NAVEGADOR');
      expect(
        await erro(
          login.concluirSolicitacao(p.segredoSolicitacao, convite, ctx()),
        ),
      ).toBe('SEM_PERMISSAO');
      expect(await contarNavegadores([colab])).toBe(0);
    });
  });

  // ───────────── revogação e integridade ─────────────

  describe('revogação e integridade', () => {
    beforeEach(async () => {
      await limparMarco();
      await ocuparMarco();
    });

    it('revogação concorrente com emissão de sessão não deixa sessão viva', async () => {
      const a = await criarUsuario();
      const s = await ativarTotp(a);
      const nav = await semearNavegador(a);
      const d = await desafio(a);
      const res = await Promise.allSettled([
        login.verificar(d.segredo, { codigo: codigo(s) }, ctx(nav.segredo)),
        navegadores.revogar(
          { id: a, role: 'ADMIN', navegadorId: null, mfaConfirmadoEm: null },
          nav.id,
        ),
      ]);
      res.forEach(
        (r) =>
          r.status === 'fulfilled' && 'sessao' in r.value && guardar(r.value),
      );
      const [linha] = await database.db
        .select({ revogadoEm: navegadoresAutorizados.revogadoEm })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.id, nav.id));
      expect(linha.revogadoEm).not.toBeNull();
      const vivas = await database.db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.navegadorId, nav.id));
      expect(vivas).toHaveLength(0);
    });

    it('ADMIN revoga navegador de staff só com MFA recente; COLABORADOR não revoga o de outro', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const outro = await criarUsuario('COLABORADOR');
      const nav = await semearNavegador(colab, 'COLABORADOR');
      expect(
        await erro(
          navegadores.revogar(
            {
              id: outro,
              role: 'COLABORADOR',
              navegadorId: null,
              mfaConfirmadoEm: new Date(),
            },
            nav.id,
          ),
        ),
      ).toBe('SEM_PERMISSAO');
      expect(
        await erro(
          navegadores.revogar(
            {
              id: admin,
              role: 'ADMIN',
              navegadorId: null,
              mfaConfirmadoEm: new Date(Date.now() - 10 * 60_000),
            },
            nav.id,
          ),
        ),
      ).toBe('MFA_RECENTE_NECESSARIO');
      await navegadores.revogar(
        {
          id: admin,
          role: 'ADMIN',
          navegadorId: null,
          mfaConfirmadoEm: new Date(),
        },
        nav.id,
      );
      expect(
        await erro(
          navegadores.revogar(
            {
              id: admin,
              role: 'ADMIN',
              navegadorId: null,
              mfaConfirmadoEm: new Date(),
            },
            nav.id,
          ),
        ),
      ).toBe('NAVEGADOR_JA_REVOGADO');
    });

    it('FK composta rejeita solicitação com navegador de outro titular e desafio com convite de outro titular', async () => {
      const a = await criarUsuario();
      const b = await criarUsuario();
      const navB = await semearNavegador(b);
      await expect(
        database.db.insert(solicitacoesNavegador).values({
          userId: a,
          segredoHash: sha256Hex(generateToken()),
          codigoHash: 'x',
          nome: 'n',
          expiraEm: new Date(Date.now() + 60_000),
          navegadorId: navB.id,
        }),
      ).rejects.toThrow();
      const conviteB = await criarConvite(b, 'CADASTRO_NAVEGADOR');
      const [convite] = await database.db
        .select({ id: convitesSeguranca.id })
        .from(convitesSeguranca)
        .where(eq(convitesSeguranca.segredoHash, sha256Hex(conviteB)));
      await expect(
        database.db.insert(desafiosAutenticacao).values({
          userId: a,
          segredoHash: sha256Hex(generateToken()),
          versaoSeguranca: 1,
          expiraEm: new Date(Date.now() + 60_000),
          conviteId: convite.id,
        }),
      ).rejects.toThrow();
    });
    it('rebaixamento concorrente do aprovador termina antes da leitura do papel', async () => {
      const admin = await criarUsuario();
      const colab = await criarUsuario('COLABORADOR');
      const s = await ativarTotp(colab);
      const p = await criarPendente(colab, s);
      let liberar!: () => void;
      const segura = new Promise<void>((r) => (liberar = r));
      let travou!: () => void;
      const emCurso = new Promise<void>((r) => (travou = r));
      const rebaixa = database.db.transaction(async (tx) => {
        await tx
          .update(user)
          .set({ role: 'COLABORADOR' })
          .where(eq(user.id, admin));
        travou();
        await segura;
      });
      await emCurso;
      const aprovacao = erro(
        solicitacoes.aprovar(admin, p.id, p.codigoVerificacao),
      );
      await new Promise((r) => setTimeout(r, 300));
      liberar();
      await rebaixa;
      expect(await aprovacao).toBe('SEM_PERMISSAO');
      expect(await contarNavegadores([colab])).toBe(0);
    });
    it('a FK composta rejeita sessão com navegador de outro titular', async () => {
      const a = await criarUsuario();
      const b = await criarUsuario();
      const navB = await semearNavegador(b);
      await expect(semearSessao(a, navB.id)).rejects.toThrow();
    });
  });

  // ───────────── token "não fui eu" em todo caminho de criação ─────────────
  it('todo navegador criado pelos fluxos tem exatamente um token "não fui eu", guardado só como hash', async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const criados = await database.db
      .select({
        id: navegadoresAutorizados.id,
        criadoVia: navegadoresAutorizados.criadoVia,
      })
      .from(navegadoresAutorizados)
      .where(
        and(
          inArray(navegadoresAutorizados.userId, ids),
          ne(navegadoresAutorizados.nome, 'Navegador semeado'),
        ),
      );
    expect(criados.length).toBeGreaterThan(3);
    expect(new Set(criados.map((n) => n.criadoVia))).toEqual(
      new Set(['PRIMEIRO', 'APROVACAO', 'CONVITE']),
    );
    const tokens = await database.db
      .select({
        navegadorId: tokensNaoFuiEu.navegadorId,
        tokenHash: tokensNaoFuiEu.tokenHash,
      })
      .from(tokensNaoFuiEu)
      .where(
        inArray(
          tokensNaoFuiEu.navegadorId,
          criados.map((n) => n.id),
        ),
      );
    for (const navegador of criados) {
      expect(tokens.filter((t) => t.navegadorId === navegador.id)).toHaveLength(
        1,
      );
    }
    // Os fluxos de login disparam o e-mail com o token (a aprovação feita pelo
    // controlador dispara o seu próprio, fora deste suite); o banco só guarda o hash.
    expect(novosNavegadoresEmail.length).toBeGreaterThan(2);
    for (const token of novosNavegadoresEmail) {
      expect(tokens.some((t) => t.tokenHash === token)).toBe(false);
    }
    segredos.push(...novosNavegadoresEmail);
  });
  // ───────────── segredos fora de logs, auditoria e e-mails ─────────────

  it('nenhum segredo, convite, código ou token aparece em logs, auditoria ou e-mails', async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const auditoria = await database.db
      .select({
        dados: eventosAuditoria.dados,
        entidadeId: eventosAuditoria.entidadeId,
      })
      .from(eventosAuditoria)
      .where(
        or(
          inArray(eventosAuditoria.atorUserId, ids),
          inArray(eventosAuditoria.entidadeId, ids),
        ),
      );
    const alvo = [
      JSON.stringify(auditoria),
      logs.join('\n'),
      emails.join('\n'),
    ].join('\n');
    expect(segredos.length).toBeGreaterThan(10);
    for (const segredo of segredos) {
      expect(alvo).not.toContain(segredo);
    }
  });
});
