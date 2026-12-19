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
  clientes,
  codigosRecuperacao,
  desafiosAutenticacao,
  eventosAuditoria,
  navegadoresAutorizados,
  navegadoresPrimeiroCadastro,
  reiniciosSegurancaCliente,
  session,
  solicitacoesNavegador,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { AuthAdminClienteSegurancaController } from './auth-admin-cliente-seguranca.controller';
import { AuthClienteProtecaoController } from './auth-cliente-protecao.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { ClienteProtecaoService } from './cliente-protecao.service';
import {
  consumirCodigoRecuperacao,
  hashCodigoRecuperacao,
} from './codigos-recuperacao';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { ProtecaoContaService } from './protecao-conta.service';
import { generateToken, sha256Hex } from './security-tokens';
import { SessionTokenService } from './session-token.service';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffCookies } from './staff-cookies';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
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
const EMAIL_REAL = 'titular-protecao@exemplo.com.br';
const SENHA = 'senha-de-teste-123';

suite(
  'proteção de CLIENTE (ativação, recuperação, empresa obrigatória)',
  () => {
    let database: DatabaseService;
    let servico: ClienteProtecaoService;
    let servicoDesligado: ClienteProtecaoService;
    let login: StaffLoginService;
    let authService: AuthService;
    let totp: StaffTotpService;
    let guard: AuthGuard;
    let cookies: StaffCookies;
    const ids: string[] = [];
    const clientesIds: string[] = [];
    /** Valores que nunca podem aparecer em logs, auditoria nem e-mails de aviso. */
    const segredos: string[] = [];
    const logs: string[] = [];
    const avisos: string[] = [];
    const codigosEmail: string[] = [];
    const instrucoes: string[] = [];
    const env: Record<string, string> = {
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
      STAFF_TOTP_ENCRYPTION_KEY: 'k'.repeat(40),
      BETTER_AUTH_SECRET: 's'.repeat(40),
      CLIENTE_PROTECAO_HABILITADA: 'true',
    };
    const configDe = (valores: Record<string, string>) => ({
      get: (key: string) => valores[key],
      getOrThrow: (key: string) => {
        if (key === 'DATABASE_URL') return url;
        return 's'.repeat(40);
      },
    });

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
      const config = configDe(env);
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
      const navegadores = new NavegadoresService(database, security);
      const solicitacoes = new SolicitacoesNavegadorService(
        database,
        security,
        navegadores,
      );
      const rateLimit = new RateLimitService(database);
      const mail = {
        sendSecurityNoticeEmail: jest.fn((params: unknown) => {
          avisos.push(JSON.stringify(params));
          return Promise.resolve(true);
        }),
        sendNovoNavegadorEmail: jest.fn(() => Promise.resolve(true)),
        sendCodigoVerificacaoEmail: jest.fn((params: { codigo: string }) => {
          codigosEmail.push(params.codigo);
          segredos.push(params.codigo);
          return Promise.resolve(true);
        }),
        sendInstrucoesProtecaoEmail: jest.fn((params: { to: string }) => {
          instrucoes.push(params.to);
          return Promise.resolve(true);
        }),
      };
      const desafios = new DesafiosAutenticacaoService(database);
      const avisosService = new StaffAvisosService(
        database,
        mail as never,
        rateLimit,
        logger,
      );
      const protecao = new ProtecaoContaService(database, politica);
      login = new StaffLoginService(
        database,
        config as never,
        politica,
        totp,
        security,
        desafios,
        new ConvitesSegurancaService(database),
        navegadores,
        solicitacoes,
        rateLimit,
        logger,
        avisosService,
        protecao,
      );
      authService = new AuthService(
        database,
        config as never,
        politica,
        security,
      );
      const montar = (p: StaffDevicePolicyConfig) =>
        new ClienteProtecaoService(
          database,
          p,
          authService,
          login,
          desafios,
          totp,
          security,
          navegadores,
          avisosService,
          mail as never,
          rateLimit,
          logger,
        );
      servico = montar(politica);
      servicoDesligado = montar(
        new StaffDevicePolicyConfig(
          configDe({ ...env, CLIENTE_PROTECAO_HABILITADA: 'false' }) as never,
        ),
      );
      // O hash de senha usa import dinâmico, indisponível no jest: confere a
      // senha de teste direto contra o usuário.
      jest
        .spyOn(authService, 'authenticateUser')
        .mockImplementation(async (email: string, senha: string) => {
          if (senha !== SENHA) return null;
          const [achado] = await database.db
            .select({
              id: user.id,
              name: user.name,
              email: user.email,
              role: user.role,
            })
            .from(user)
            .where(eq(user.email, email))
            .limit(1);
          return achado
            ? { ...achado, versaoSeguranca: 1, role: achado.role as never }
            : null;
        });
      cookies = new StaffCookies(config as never);
      guard = new AuthGuard(
        authService,
        new Reflector(),
        new SessionTokenService(config as never),
        logger,
      );
    });

    afterAll(async () => {
      if (!database) return;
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
                inArray(eventosAuditoria.entidadeId, clientesIds),
              ),
            );
          await db
            .delete(appRateLimits)
            .where(or(...ids.map((id) => like(appRateLimits.key, `%:${id}`))));
          await db
            .delete(reiniciosSegurancaCliente)
            .where(inArray(reiniciosSegurancaCliente.clienteUserId, ids));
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
      const email =
        role === 'CLIENTE'
          ? `${id.slice(0, 14)}@kontabb.local`
          : `${id}@t.local`;
      await database.db
        .insert(user)
        .values({ id, name: `${role} de teste`, email, role });
      ids.push(id);
      return { id, email };
    }

    /** CLIENTE com empresa (e-mail real) e sessão LEGADA (sem proteção). */
    async function criarClienteLegado(obrigatoria = false) {
      const u = await criarUsuario('CLIENTE');
      const [empresa] = await database.db
        .insert(clientes)
        .values({
          cnpj: String(Math.floor(Math.random() * 1e14)).padStart(14, '0'),
          razaoSocial: 'Empresa de proteção',
          primeiroLogin: false,
          emails: [EMAIL_REAL],
          userId: u.id,
          protecaoObrigatoria: obrigatoria,
        })
        .returning({ id: clientes.id });
      clientesIds.push(empresa.id);
      const token = generateToken();
      segredos.push(token);
      await authService.createSession(
        {
          id: randomUUID().replace(/-/g, ''),
          token,
          userId: u.id,
          expiresAt: new Date(Date.now() + 3_600_000),
          ipAddress: null,
          userAgent: null,
        },
        1,
      );
      return { ...u, empresaId: empresa.id, tokenLegado: token };
    }

    function codigoTotp(segredo: string, deslocamento = 0): string {
      return new TOTP({
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: Secret.fromBase32(segredo),
      }).generate({ timestamp: Date.now() + deslocamento * 30_000 });
    }

    const ctx = (navegadorSecreto: string | null = null): ContextoCliente => ({
      ip: '127.0.0.1',
      userAgent: 'jest-protecao',
      segredoDoNavegador: () => navegadorSecreto,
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

    /** Desafio de ativação aberto pelo login obrigatório. */
    async function abrirDesafio(userId: string): Promise<string> {
      const etapa = await login.etapaDeLogin(userId, 'CLIENTE');
      expect(etapa).toBe('ATIVACAO_CLIENTE');
      const d = await login.iniciarLogin(userId, 'ATIVACAO_CLIENTE', ORIGEM);
      segredos.push(d.segredo);
      return d.segredo;
    }

    /** Código de e-mail, validação e segredo TOTP pendente; devolve o segredo. */
    async function prepararAtivacao(preauth: string): Promise<string> {
      await servico.enviarCodigo(preauth);
      const codigoEmail = codigosEmail[codigosEmail.length - 1];
      const iniciado = await servico.iniciar(preauth, codigoEmail);
      const segredo = new URL(iniciado.otpauthUri).searchParams.get('secret')!;
      segredos.push(segredo);
      return segredo;
    }

    async function ativar(userId: string) {
      const preauth = await abrirDesafio(userId);
      const segredoTotp = await prepararAtivacao(preauth);
      const r = await servico.confirmar(
        preauth,
        {
          codigo: codigoTotp(segredoTotp),
          nomeNavegador: 'Máquina do cliente',
        },
        ctx(),
      );
      segredos.push(
        r.sessao.token,
        r.navegador.segredo,
        ...r.codigosRecuperacao,
      );
      return { r, segredoTotp };
    }

    /** Rota de dados do cliente (só papel CLIENTE, sem MFA recente). */
    function contexto(request: Record<string, unknown>) {
      return {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () =>
          Reflect.get(
            AuthClienteProtecaoController.prototype,
            'estado',
          ) as unknown,
        getClass: () => AuthClienteProtecaoController,
      } as never;
    }
    function contextoRegenerar(request: Record<string, unknown>) {
      return {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () =>
          Reflect.get(
            AuthClienteProtecaoController.prototype,
            'regenerar',
          ) as unknown,
        getClass: () => AuthClienteProtecaoController,
      } as never;
    }
    function contextoAdmin(request: Record<string, unknown>) {
      return {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () =>
          Reflect.get(
            AuthAdminClienteSegurancaController.prototype,
            'definirObrigatoria',
          ) as unknown,
        getClass: () => AuthAdminClienteSegurancaController,
      } as never;
    }
    const bearer = (token: string, path: string) => ({
      headers: { authorization: `Bearer ${token}` },
      cookies: {},
      path,
      method: 'GET',
    });

    // ───────────── ativação ─────────────
    it('ativa com e-mail + TOTP: máquina confiável, 10 códigos só em hash, sem sessão LEGADA e sem marco', async () => {
      const c = await criarClienteLegado();
      // Voluntária: abre com a senha a partir da sessão LEGADA.
      const aberto = await servico.abrir(
        { id: c.id, email: c.email },
        SENHA,
        'LEGADA',
        ORIGEM,
      );
      segredos.push(aberto.segredo);
      const erroSenha = await erroDe(
        servico.abrir({ id: c.id, email: c.email }, 'errada', 'LEGADA', ORIGEM),
      );
      expect(codigoDe(erroSenha)).toBe('SENHA_INVALIDA');
      const segredoTotp = await prepararAtivacao(aberto.segredo);
      // O código só chega ao e-mail real da empresa; o TOTP errado não ativa.
      const erroTotp = await erroDe(
        servico.confirmar(aberto.segredo, { codigo: '000000' }, ctx()),
      );
      expect(codigoDe(erroTotp)).toBe('CODIGO_INVALIDO');
      const r = await servico.confirmar(
        aberto.segredo,
        {
          codigo: codigoTotp(segredoTotp),
          nomeNavegador: 'Notebook do cliente',
        },
        ctx(),
      );
      segredos.push(
        r.sessao.token,
        r.navegador.segredo,
        ...r.codigosRecuperacao,
      );
      expect(r.usuario.role).toBe('CLIENTE');
      expect(r.navegador.expiraEm).toBeNull();
      expect(r.codigosRecuperacao).toHaveLength(10);
      expect(new Set(r.codigosRecuperacao).size).toBe(10);
      for (const codigo of r.codigosRecuperacao) {
        expect(codigo).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      }
      const sessoes = await database.db
        .select({ tipo: session.tipo })
        .from(session)
        .where(eq(session.userId, c.id));
      expect(sessoes).toEqual([{ tipo: 'WEB_CLIENTE' }]);
      const guardados = await database.db
        .select({ hash: codigosRecuperacao.codigoHash })
        .from(codigosRecuperacao)
        .where(eq(codigosRecuperacao.userId, c.id));
      expect(guardados).toHaveLength(10);
      for (const codigo of r.codigosRecuperacao) {
        expect(guardados.map((g) => g.hash)).toContain(
          hashCodigoRecuperacao(c.id, codigo),
        );
        expect(guardados.some((g) => g.hash.includes(codigo))).toBe(false);
      }
      const [nav] = await database.db
        .select({
          criadoVia: navegadoresAutorizados.criadoVia,
          expiraEm: navegadoresAutorizados.expiraEm,
        })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, c.id));
      expect(nav).toEqual({ criadoVia: 'ATIVACAO_CLIENTE', expiraEm: null });
      const marcos = await database.db
        .select({ id: navegadoresPrimeiroCadastro.id })
        .from(navegadoresPrimeiroCadastro)
        .where(eq(navegadoresPrimeiroCadastro.userId, c.id));
      expect(marcos).toHaveLength(0);
      // A sessão LEGADA antiga caiu e o estado reflete a ativação.
      const antiga = await erroDe(
        guard.canActivate(
          contexto(bearer(c.tokenLegado, '/api/cliente/perfil')),
        ),
      );
      expect(antiga.getStatus()).toBe(401);
      expect(await servico.estado(c.id)).toEqual({
        habilitada: true,
        ativa: true,
        obrigatoria: false,
        codigosRestantes: 10,
      });
    });

    it('código de e-mail errado, expirado, reutilizado e reenvio cedo demais são recusados', async () => {
      const c = await criarClienteLegado(true);
      const preauth = await abrirDesafio(c.id);
      await servico.enviarCodigo(preauth);
      const certo = codigosEmail[codigosEmail.length - 1];
      // Reenvio antes de 60 s: 429 e o código anterior continua valendo.
      const cedo = await erroDe(servico.enviarCodigo(preauth));
      expect(cedo.getStatus()).toBe(429);
      for (let i = 0; i < 5; i += 1) {
        const e = await erroDe(servico.iniciar(preauth, 'AAAA-AAAA'));
        expect(codigoDe(e)).toBe('CODIGO_EMAIL_INVALIDO');
      }
      // Esgotadas as 5 tentativas, nem o código certo vale.
      const esgotado = await erroDe(servico.iniciar(preauth, certo));
      expect(codigoDe(esgotado)).toBe('CODIGO_EMAIL_INVALIDO');
      // Outro desafio: código expirado é recusado.
      const outro = await abrirDesafio(c.id);
      await database.db
        .update(desafiosAutenticacao)
        .set({ codigoEmailEnviadoEm: new Date(Date.now() - 120_000) })
        .where(eq(desafiosAutenticacao.segredoHash, sha256Hex(outro)));
      await servico.enviarCodigo(outro);
      const expira = codigosEmail[codigosEmail.length - 1];
      await database.db
        .update(desafiosAutenticacao)
        .set({ codigoEmailExpiraEm: new Date(Date.now() - 1000) })
        .where(eq(desafiosAutenticacao.segredoHash, sha256Hex(outro)));
      const expirado = await erroDe(servico.iniciar(outro, expira));
      expect(codigoDe(expirado)).toBe('CODIGO_EMAIL_INVALIDO');
      // O código de um desafio nunca vale em outro (hash ligado ao desafio).
      const terceiro = await abrirDesafio(c.id);
      const cruzado = await erroDe(servico.iniciar(terceiro, certo));
      expect(codigoDe(cruzado)).toBe('CODIGO_EMAIL_INVALIDO');
    });

    it('duas confirmações paralelas com o mesmo código de e-mail: no máximo uma ativação', async () => {
      const c = await criarClienteLegado(true);
      const preauth = await abrirDesafio(c.id);
      const segredoTotp = await prepararAtivacao(preauth);
      const resultados = await Promise.allSettled([
        servico.confirmar(preauth, { codigo: codigoTotp(segredoTotp) }, ctx()),
        servico.confirmar(
          preauth,
          { codigo: codigoTotp(segredoTotp, -1) },
          ctx(),
        ),
      ]);
      const ok = resultados.filter((r) => r.status === 'fulfilled');
      expect(ok).toHaveLength(1);
      const navegadores = await database.db
        .select({ id: navegadoresAutorizados.id })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, c.id));
      expect(navegadores).toHaveLength(1);
      const lotes = await database.db
        .select({ id: codigosRecuperacao.id })
        .from(codigosRecuperacao)
        .where(eq(codigosRecuperacao.userId, c.id));
      expect(lotes).toHaveLength(10);
      // Desafio consumido: reutilizar o mesmo cookie falha.
      const reuso = await erroDe(
        servico.confirmar(preauth, { codigo: codigoTotp(segredoTotp) }, ctx()),
      );
      expect(codigoDe(reuso)).toBe('DESAFIO_INVALIDO');
    });

    it('o TOTP do intervalo já consumido na ativação não vale de novo no login', async () => {
      const c = await criarClienteLegado(true);
      const { r, segredoTotp } = await ativar(c.id);
      const etapa = await login.etapaDeLogin(c.id, 'CLIENTE');
      expect(etapa).toBe('TOTP');
      const d = await login.iniciarLogin(c.id, etapa!, ORIGEM);
      segredos.push(d.segredo);
      const repetido = await erroDe(
        login.verificar(
          d.segredo,
          { codigo: codigoTotp(segredoTotp) },
          ctx(r.navegador.segredo),
        ),
      );
      expect(codigoDe(repetido)).toBe('CODIGO_INVALIDO');
    });

    // ───────────── recuperação ─────────────
    it('código de recuperação + TOTP em máquina nova cria navegador e sessão; o código não vale duas vezes', async () => {
      const c = await criarClienteLegado(true);
      const { r, segredoTotp } = await ativar(c.id);
      const [codigo1, codigo2] = r.codigosRecuperacao;
      async function entrarComCodigo(codigoRec: string) {
        // Libera o contador para um novo código no mesmo intervalo (teste).
        await database.db
          .update(usuariosSeguranca)
          .set({ totpUltimoContador: null })
          .where(eq(usuariosSeguranca.userId, c.id));
        const d = await login.iniciarLogin(c.id, 'TOTP', ORIGEM);
        segredos.push(d.segredo);
        return login.verificar(
          d.segredo,
          {
            codigo: codigoTotp(segredoTotp),
            codigoRecuperacao: codigoRec,
            confirmarNavegador: true,
            nomeNavegador: 'Máquina recuperada',
          },
          ctx(),
        );
      }
      const entrou = await entrarComCodigo(codigo1);
      if (entrou.status !== 'AUTENTICADO') throw new Error('Esperava entrar.');
      segredos.push(entrou.sessao.token, entrou.navegador.segredo);
      expect(entrou.navegador.expiraEm).toBeNull();
      const vias = await database.db
        .select({ via: navegadoresAutorizados.criadoVia })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, c.id));
      expect(vias.map((v) => v.via).sort()).toEqual([
        'ATIVACAO_CLIENTE',
        'RECUPERACAO',
      ]);
      // Reutilizado: recusado, e nenhum navegador novo nasce.
      const reuso = await erroDe(entrarComCodigo(codigo1));
      expect(codigoDe(reuso)).toBe('CODIGO_RECUPERACAO_INVALIDO');
      expect(
        await database.db
          .select({ id: navegadoresAutorizados.id })
          .from(navegadoresAutorizados)
          .where(eq(navegadoresAutorizados.userId, c.id)),
      ).toHaveLength(2);
      // Outro código do lote segue válido.
      const outro = await entrarComCodigo(codigo2);
      expect(outro.status).toBe('AUTENTICADO');
      if (outro.status === 'AUTENTICADO') {
        segredos.push(outro.sessao.token, outro.navegador.segredo);
      }
    });

    it('o mesmo código de recuperação consumido em paralelo: só uma transação vence', async () => {
      const c = await criarClienteLegado(true);
      const { r } = await ativar(c.id);
      const codigo = r.codigosRecuperacao[3];
      const tentativas = await Promise.allSettled(
        [1, 2, 3].map(() =>
          database.db.transaction((tx) =>
            consumirCodigoRecuperacao(tx, c.id, codigo),
          ),
        ),
      );
      const vencedoras = tentativas.filter(
        (t) => t.status === 'fulfilled' && t.value === true,
      );
      expect(vencedoras).toHaveLength(1);
      const [usado] = await database.db
        .select({ usadoEm: codigosRecuperacao.usadoEm })
        .from(codigosRecuperacao)
        .where(
          and(
            eq(codigosRecuperacao.userId, c.id),
            eq(
              codigosRecuperacao.codigoHash,
              hashCodigoRecuperacao(c.id, codigo),
            ),
          ),
        );
      expect(usado.usadoEm).not.toBeNull();
    });

    it('máquina nova sem aprovação nem código fica sem sessão', async () => {
      const c = await criarClienteLegado(true);
      const { segredoTotp } = await ativar(c.id);
      await database.db
        .update(usuariosSeguranca)
        .set({ totpUltimoContador: null })
        .where(eq(usuariosSeguranca.userId, c.id));
      await database.db.delete(session).where(eq(session.userId, c.id));
      const d = await login.iniciarLogin(c.id, 'TOTP', ORIGEM);
      segredos.push(d.segredo);
      const resultado: ResultadoLogin = await login.verificar(
        d.segredo,
        { codigo: codigoTotp(segredoTotp), confirmarNavegador: true },
        ctx(),
      );
      expect(resultado.status).toBe('SOLICITACAO_PENDENTE');
      if (resultado.status === 'SOLICITACAO_PENDENTE') {
        segredos.push(
          resultado.segredoSolicitacao,
          resultado.codigoVerificacao,
        );
        const erro = await erroDe(
          login.concluirSolicitacao(
            resultado.segredoSolicitacao,
            undefined,
            ctx(),
          ),
        );
        expect(codigoDe(erro)).toBe('SOLICITACAO_PENDENTE');
      }
      expect(
        await database.db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, c.id)),
      ).toHaveLength(0);
      expect(
        await database.db
          .select({ id: solicitacoesNavegador.id })
          .from(solicitacoesNavegador)
          .where(eq(solicitacoesNavegador.userId, c.id)),
      ).toHaveLength(1);
    });

    it('regenerar códigos invalida os antigos e exige TOTP recente', async () => {
      const c = await criarClienteLegado(true);
      const { r } = await ativar(c.id);
      const antigos = r.codigosRecuperacao;
      // Sem TOTP recente a rota responde 403 MFA_RECENTE_NECESSARIO (AuthGuard).
      let valor = '';
      cookies.definirSessao(
        { cookie: (_n: string, v: string) => (valor = v) } as never,
        r.sessao.token,
        r.sessao.expiraEm,
      );
      const requisicao = {
        headers: {},
        cookies: {
          'better-auth.session_token': valor,
          'kontabb-device': r.navegador.segredo,
        },
        path: '/api/auth/cliente/protecao/codigos-recuperacao',
        method: 'GET',
      };
      // Logo após a ativação o TOTP é recente; passados 10 minutos, não mais.
      expect(await guard.canActivate(contextoRegenerar(requisicao))).toBe(true);
      await database.db
        .update(session)
        .set({ mfaConfirmadoEm: new Date(Date.now() - 10 * 60 * 1000) })
        .where(eq(session.userId, c.id));
      // A decisão fica guardada na requisição: usa uma nova.
      const semMfa = await erroDe(
        guard.canActivate(
          contextoRegenerar({ ...requisicao, authDecision: undefined }),
        ),
      );
      expect(semMfa).toBeInstanceOf(ForbiddenException);
      expect((semMfa.getResponse() as { code: string }).code).toBe(
        'MFA_RECENTE_NECESSARIO',
      );
      const novos = await servico.regenerarCodigos(c.id);
      segredos.push(...novos);
      expect(novos).toHaveLength(10);
      expect(novos.some((n) => antigos.includes(n))).toBe(false);
      for (const antigo of antigos) {
        const consumido = await database.db.transaction((tx) =>
          consumirCodigoRecuperacao(tx, c.id, antigo),
        );
        expect(consumido).toBe(false);
      }
      expect((await servico.estado(c.id)).codigosRestantes).toBe(10);
    });

    // ───────────── empresa obrigatória ─────────────
    it('marcar a empresa derruba a sessão LEGADA, leva o login à ativação e nenhuma rota de dados responde', async () => {
      const c = await criarClienteLegado(false);
      const admin = await criarUsuario('ADMIN');
      const rotas = [
        '/api/cliente/perfil',
        '/api/guias',
        '/api/fiscal/nfse',
        '/api/rh/folhas',
      ];
      // Antes: sessão LEGADA de cliente sem proteção segue com 200.
      for (const rota of rotas) {
        expect(
          await guard.canActivate(contexto(bearer(c.tokenLegado, rota))),
        ).toBe(true);
      }
      await servico.definirObrigatoria(admin.id, c.empresaId, true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(instrucoes).toContain(EMAIL_REAL);
      for (const rota of rotas) {
        const erro = await erroDe(
          guard.canActivate(contexto(bearer(c.tokenLegado, rota))),
        );
        expect(erro.getStatus()).toBe(401);
        expect(codigoDe(erro)).toBe('SESSAO_LEGADA_NAO_PERMITIDA');
      }
      // GET /auth/session: sem sessão válida.
      const decisao = await authService.authorizeRequest(
        { token: c.tokenLegado, transport: 'bearer', ambiguous: false },
        { headers: {}, cookies: {} } as never,
      );
      expect(decisao.ok).toBe(false);
      // O login só chega à ativação, e o cookie de pré-autenticação não é sessão.
      const preauth = await abrirDesafio(c.id);
      for (const rota of rotas) {
        const semSessao = await erroDe(
          guard.canActivate(
            contexto({
              headers: {},
              cookies: { 'kontabb-preauth': preauth },
              path: rota,
              method: 'GET',
            }),
          ),
        );
        expect(semSessao.getStatus()).toBe(401);
        const comoToken = await erroDe(
          guard.canActivate(contexto(bearer(preauth, rota))),
        );
        expect(comoToken.getStatus()).toBe(401);
      }
      const verificarLogin = await erroDe(
        login.verificar(preauth, { codigo: '123456' }, ctx()),
      );
      expect(codigoDe(verificarLogin)).toBe('ETAPA_INVALIDA');
      // Ativa e desmarca: a proteção continua.
      const segredoTotp = await prepararAtivacao(preauth);
      const ativado = await servico.confirmar(
        preauth,
        { codigo: codigoTotp(segredoTotp) },
        ctx(),
      );
      segredos.push(ativado.sessao.token, ...ativado.codigosRecuperacao);
      await servico.definirObrigatoria(admin.id, c.empresaId, false);
      expect(await login.etapaDeLogin(c.id, 'CLIENTE')).toBe('TOTP');
      const painel = await servico.estadoDaEmpresa(c.empresaId);
      expect(painel.obrigatoria).toBe(false);
      expect(painel.protecaoAtiva).toBe(true);
      expect(painel.navegadores).toHaveLength(1);
    });

    it('recusa marcar empresa sem e-mail utilizável ou suspensa, sem alterar a marcação', async () => {
      const admin = await criarUsuario('ADMIN');
      const casos = [
        { emails: [] as string[], suspenso: false },
        { emails: ['   '], suspenso: false },
        { emails: [EMAIL_REAL], suspenso: true },
      ];
      for (const caso of casos) {
        const u = await criarUsuario('CLIENTE');
        const [empresa] = await database.db
          .insert(clientes)
          .values({
            cnpj: String(Math.floor(Math.random() * 1e14)).padStart(14, '0'),
            razaoSocial: 'Empresa sem e-mail utilizável',
            emails: caso.emails,
            suspenso: caso.suspenso,
            suspensoEm: caso.suspenso ? new Date() : null,
            userId: u.id,
          })
          .returning({ id: clientes.id });
        clientesIds.push(empresa.id);
        const erro = await erroDe(
          servico.definirObrigatoria(admin.id, empresa.id, true),
        );
        expect(erro.getStatus()).toBe(409);
        expect(codigoDe(erro)).toBe('EMPRESA_SEM_EMAIL_UTILIZAVEL');
        const [depois] = await database.db
          .select({ obrigatoria: clientes.protecaoObrigatoria })
          .from(clientes)
          .where(eq(clientes.id, empresa.id));
        expect(depois.obrigatoria).toBe(false);
        // Desmarcar continua permitido.
        await servico.definirObrigatoria(admin.id, empresa.id, false);
      }
    });
    it('mutação WEB_CLIENTE por cookie recusa Origin não confiável e aceita a confiável', async () => {
      const c = await criarClienteLegado(true);
      const { r } = await ativar(c.id);
      const base = requisicaoWeb(r);
      const mutacao = (origin: string) => ({
        ...base,
        headers: { origin },
        method: 'POST',
        authDecision: undefined,
      });
      const recusada = await erroDe(
        guard.canActivate(contexto(mutacao('https://evil.example'))),
      );
      expect(recusada.getStatus()).toBe(403);
      expect(codigoDe(recusada)).toBe('ORIGEM_NAO_AUTORIZADA');
      expect(
        await guard.canActivate(contexto(mutacao('http://localhost:3000'))),
      ).toBe(true);
    });
    it('mantém a ativação obrigatória e o acesso à proteção com novas adesões desligadas', async () => {
      const c = await criarClienteLegado(true);
      const preauth = await abrirDesafio(c.id);
      await servicoDesligado.enviarCodigo(preauth);
      const inicio = await servicoDesligado.iniciar(
        preauth,
        codigosEmail.at(-1)!,
      );
      const segredo = new URL(inicio.otpauthUri).searchParams.get('secret')!;
      await servicoDesligado.confirmar(
        preauth,
        { codigo: codigoTotp(segredo) },
        ctx(),
      );
      expect(await servicoDesligado.estado(c.id)).toMatchObject({
        habilitada: true,
        ativa: true,
        obrigatoria: true,
      });
    });

    it('com a flag desligada, o boot avisa (sem dados sensíveis) se há conta protegida; ligada, não avisa', async () => {
      const c = await criarClienteLegado(true);
      await ativar(c.id);
      const avisosBoot = () =>
        logs.filter((l) => l.includes('cliente_protecao_desligada'));
      const antes = avisosBoot().length;
      await servico.onApplicationBootstrap();
      expect(avisosBoot()).toHaveLength(antes);
      await expect(
        servicoDesligado.onApplicationBootstrap(),
      ).resolves.toBeUndefined();
      const novos = avisosBoot().slice(antes);
      expect(novos).toHaveLength(1);
      expect(novos[0]).toContain('contasComProtecaoAtiva');
      expect(novos[0]).not.toContain(c.id);
      expect(novos[0]).not.toContain(EMAIL_REAL);
    });
    it('COLABORADOR não administra a empresa; flag desligada responde PROTECAO_CLIENTE_DESABILITADA', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const token = generateToken();
      segredos.push(token);
      await authService.createSession(
        {
          id: randomUUID().replace(/-/g, ''),
          token,
          userId: colab.id,
          expiresAt: new Date(Date.now() + 3_600_000),
          ipAddress: null,
          userAgent: null,
        },
        1,
      );
      const negado = await erroDe(
        guard.canActivate(
          contextoAdmin(
            bearer(token, '/api/admin/clientes/x/protecao-obrigatoria'),
          ),
        ),
      );
      expect(negado).toBeInstanceOf(ForbiddenException);
      const c = await criarClienteLegado(false);
      const desligado = await erroDe(
        servicoDesligado.definirObrigatoria(colab.id, c.empresaId, true),
      );
      expect(codigoDe(desligado)).toBe('PROTECAO_CLIENTE_DESABILITADA');
      const abrirDesligado = await erroDe(
        servicoDesligado.abrir(
          { id: c.id, email: c.email },
          SENHA,
          'LEGADA',
          ORIGEM,
        ),
      );
      expect(codigoDe(abrirDesligado)).toBe('PROTECAO_CLIENTE_DESABILITADA');
      const [empresa] = await database.db
        .select({ obrigatoria: clientes.protecaoObrigatoria })
        .from(clientes)
        .where(eq(clientes.id, c.empresaId));
      expect(empresa.obrigatoria).toBe(false);
    });

    // ───────────── reset por ADMIN ─────────────
    function requisicaoWeb(r: Awaited<ReturnType<typeof ativar>>['r']) {
      let valor = '';
      cookies.definirSessao(
        { cookie: (_n: string, v: string) => (valor = v) } as never,
        r.sessao.token,
        r.sessao.expiraEm,
      );
      return {
        headers: {},
        cookies: {
          'better-auth.session_token': valor,
          'kontabb-device': r.navegador.segredo,
        },
        path: '/api/cliente/perfil',
        method: 'GET',
      };
    }
    it('reset por ADMIN derruba autenticador, navegadores, códigos e sessões; em empresa obrigatória o login volta à ativação', async () => {
      const c = await criarClienteLegado(true);
      const admin = await criarUsuario('ADMIN');
      const { r } = await ativar(c.id);
      const requisicao = requisicaoWeb(r);
      expect(await guard.canActivate(contexto({ ...requisicao }))).toBe(true);
      const justificativa = 'Titular confirmado por telefone em 12/05.';
      await servico.definirObrigatoria(admin.id, c.empresaId, true);
      // Justificativa curta e identidade não confirmada são recusadas.
      const curta = await erroDe(
        servico.resetarSeguranca(admin.id, c.empresaId, {
          justificativa: 'curta',
          confirmoIdentidadePorTelefone: true,
        }),
      );
      expect(codigoDe(curta)).toBe('JUSTIFICATIVA_INVALIDA');
      const semTelefone = await erroDe(
        servico.resetarSeguranca(admin.id, c.empresaId, {
          justificativa,
          confirmoIdentidadePorTelefone: false,
        }),
      );
      expect(codigoDe(semTelefone)).toBe('IDENTIDADE_NAO_CONFIRMADA');
      expect(await guard.canActivate(contexto({ ...requisicao }))).toBe(true);
      const { reinicioId } = await servico.resetarSeguranca(
        admin.id,
        c.empresaId,
        { justificativa, confirmoIdentidadePorTelefone: true },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      // A mesma sessão WEB_CLIENTE recebe 401 na requisição seguinte.
      const derrubada = await erroDe(
        guard.canActivate(contexto({ ...requisicao, authDecision: undefined })),
      );
      expect(derrubada.getStatus()).toBe(401);
      expect(
        await database.db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, c.id)),
      ).toHaveLength(0);
      const [seg] = await database.db
        .select({
          totp: usuariosSeguranca.totpSegredoCifrado,
          ativadoEm: usuariosSeguranca.totpAtivadoEm,
          contador: usuariosSeguranca.totpUltimoContador,
        })
        .from(usuariosSeguranca)
        .where(eq(usuariosSeguranca.userId, c.id));
      expect(seg).toEqual({ totp: null, ativadoEm: null, contador: null });
      const navs = await database.db
        .select({
          revogadoEm: navegadoresAutorizados.revogadoEm,
          motivo: navegadoresAutorizados.motivoRevogacao,
        })
        .from(navegadoresAutorizados)
        .where(eq(navegadoresAutorizados.userId, c.id));
      expect(navs).toHaveLength(1);
      expect(navs[0].revogadoEm).not.toBeNull();
      expect(navs[0].motivo).toBe('RESET_POR_ADMIN');
      expect(
        await database.db
          .select({ id: codigosRecuperacao.id })
          .from(codigosRecuperacao)
          .where(eq(codigosRecuperacao.userId, c.id)),
      ).toHaveLength(0);
      // Registro com a justificativa; a auditoria só referencia o id.
      const [reinicio] = await database.db
        .select()
        .from(reiniciosSegurancaCliente)
        .where(eq(reiniciosSegurancaCliente.id, reinicioId));
      expect(reinicio).toMatchObject({
        clienteUserId: c.id,
        adminUserId: admin.id,
        justificativa,
      });
      const eventos = await database.db
        .select({ dados: eventosAuditoria.dados })
        .from(eventosAuditoria)
        .where(
          and(
            eq(eventosAuditoria.acao, 'SEGURANCA_CLIENTE_REINICIADA'),
            eq(eventosAuditoria.entidadeId, c.empresaId),
          ),
        );
      expect(eventos).toHaveLength(1);
      expect(JSON.stringify(eventos)).not.toContain(justificativa);
      expect(eventos[0].dados).toMatchObject({ reinicioId });
      expect(
        avisos.some((a) => a.includes('Segurança da conta redefinida')),
      ).toBe(true);
      // Empresa obrigatória: o próximo login volta à ativação.
      expect(await login.etapaDeLogin(c.id, 'CLIENTE')).toBe(
        'ATIVACAO_CLIENTE',
      );
    });
    it('reset: COLABORADOR 403, sem TOTP recente 403, empresa inexistente 404 e vale com a flag desligada', async () => {
      const colab = await criarUsuario('COLABORADOR');
      const admin = await criarUsuario('ADMIN');
      const contextoReset = (request: Record<string, unknown>) =>
        ({
          switchToHttp: () => ({ getRequest: () => request }),
          getHandler: () =>
            Reflect.get(
              AuthAdminClienteSegurancaController.prototype,
              'resetar',
            ) as unknown,
          getClass: () => AuthAdminClienteSegurancaController,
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
        return token;
      };
      const rota = '/api/admin/clientes/x/seguranca/resetar';
      const comoColab = await erroDe(
        guard.canActivate(
          contextoReset({
            ...bearer(await sessaoDe(colab.id), rota),
            method: 'POST',
          }),
        ),
      );
      expect(comoColab).toBeInstanceOf(ForbiddenException);
      expect(codigoDe(comoColab)).toBe('SEM_PERMISSAO');
      // ADMIN com sessão legada (sem MFA recente) cai na regra de MFA recente.
      const semMfa = await erroDe(
        guard.canActivate(
          contextoReset({
            ...bearer(await sessaoDe(admin.id), rota),
            method: 'POST',
          }),
        ),
      );
      expect(semMfa.getStatus()).toBe(403);
      const inexistente = await erroDe(
        servico.resetarSeguranca(admin.id, randomUUID(), {
          justificativa: 'Titular confirmado por telefone.',
          confirmoIdentidadePorTelefone: true,
        }),
      );
      expect(codigoDe(inexistente)).toBe('CLIENTE_NAO_ENCONTRADO');
      const c = await criarClienteLegado(false);
      const resultado = await servicoDesligado.resetarSeguranca(
        admin.id,
        c.empresaId,
        {
          justificativa: 'Titular confirmado por telefone.',
          confirmoIdentidadePorTelefone: true,
        },
      );
      expect(resultado.reinicioId).toBeDefined();
      // Sessão LEGADA também cai.
      const legada = await erroDe(
        guard.canActivate(
          contexto(bearer(c.tokenLegado, '/api/cliente/perfil')),
        ),
      );
      expect(legada.getStatus()).toBe(401);
    });
    it('nenhum código, TOTP, token ou código de recuperação aparece em log, auditoria ou e-mail de aviso', async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(segredos.length).toBeGreaterThan(10);
      const auditoria = JSON.stringify(
        await database.db
          .select({
            dados: eventosAuditoria.dados,
            acao: eventosAuditoria.acao,
          })
          .from(eventosAuditoria)
          .where(
            or(
              inArray(eventosAuditoria.atorUserId, ids),
              inArray(eventosAuditoria.entidadeId, ids),
            ),
          ),
      );
      expect(auditoria).toContain('PROTECAO_CLIENTE_ATIVADA');
      expect(auditoria).toContain('CODIGOS_RECUPERACAO_GERADOS');
      expect(auditoria).toContain('CODIGO_RECUPERACAO_USADO');
      const tudo = [logs.join('\n'), avisos.join('\n'), auditoria].join('\n');
      for (const segredo of segredos) {
        expect(tudo).not.toContain(segredo);
      }
    });
  },
);
