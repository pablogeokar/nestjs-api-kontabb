import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import QRCode from 'qrcode';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { buildTrustedOrigins } from '../common/trusted-origins';
import { DatabaseService } from '../database/database.service';
import {
  convitesSeguranca,
  session,
  solicitacoesNavegador,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { ConvitesSegurancaService } from './convites-seguranca.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import {
  ProtecaoContaService,
  type EtapaLogin,
} from './protecao-conta.service';
import {
  consumirCodigoRecuperacao,
  normalizarCodigoRecuperacao,
} from './codigos-recuperacao';
import { generateToken, sha256Hex } from './security-tokens';
import { isRequestOriginAllowed, isStaffRole } from './session-policy';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { auditarSeguranca } from './staff-audit';
import {
  StaffAvisosService,
  type TipoAvisoTitular,
} from './staff-avisos.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { erroHttp } from './staff-errors';
import {
  StaffSecurityService,
  type DbTransaction,
} from './staff-security.service';
import {
  indisponivel,
  OPERADOR_INICIAL,
  prepararPrimeiroAdmin,
  primeiroAdminDisponivel,
  vinculoInicial,
} from './primeiro-admin';
import { StaffTotpService } from './staff-totp.service';

export const SESSAO_STAFF_TTL_MS = 8 * 60 * 60 * 1000;
/** Mesma validade da sessão atual do CLIENTE (7 dias). */
export const SESSAO_CLIENTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MFA_LIMITE = 10;
const MFA_JANELA_MS = 15 * 60 * 1000;
const RECUPERACAO_LIMITE = 5;

export interface ContextoCliente {
  ip: string | null;
  userAgent: string | null;
  /** Somente após identificar o titular da sessão ou do desafio. */
  segredoDoNavegador: (userId: string) => string | null;
}

export interface UsuarioStaff {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface ResultadoAutenticado {
  status: 'AUTENTICADO';
  usuario: UsuarioStaff;
  sessao: { token: string; expiraEm: Date };
  navegador: { segredo: string; expiraEm: Date | null };
}

export interface ResultadoSolicitacaoPendente {
  status: 'SOLICITACAO_PENDENTE';
  expiraEm: Date;
  codigoVerificacao: string;
  segredoSolicitacao: string;
}

export type ResultadoLogin =
  ResultadoAutenticado | ResultadoSolicitacaoPendente;

interface NovoNavegadorAviso {
  nomeNavegador: string;
  quando: Date;
  ip: string | null;
  userAgent: string | null;
  token: string;
}
interface Efeitos {
  titular: TipoAvisoTitular[];
  /** Navegadores criados no fluxo: e-mail com o link "não fui eu". */
  navegadores: NovoNavegadorAviso[];
  admins: boolean;
}

export interface OpcoesNavegador {
  nomeNavegador?: string;
  confirmarNavegador?: boolean;
  /** Convite de navegador ainda não consumido (fluxo de verificação). */
  conviteNavegador?: string;
  /** Convite de ativação já consumido neste mesmo passo. */
  conviteAtivacaoConsumido?: boolean;
  /** Código de recuperação do CLIENTE (só em navegador desconhecido). */
  codigoRecuperacao?: string;
}

const DESAFIO_INVALIDO = () =>
  erroHttp(401, 'DESAFIO_INVALIDO', 'Desafio inválido ou expirado.');
const SOLICITACAO_INVALIDA = () =>
  erroHttp(401, 'SOLICITACAO_INVALIDA', 'Solicitação inválida ou expirada.');
const CONVITE_INVALIDO = () =>
  erroHttp(401, 'CONVITE_INVALIDO', 'Convite inválido ou expirado.');
const ETAPA_TOTP_ATIVO = () =>
  erroHttp(409, 'ETAPA_INVALIDA', 'O autenticador já está ativo.');

/**
 * Orquestra as transações do login de staff do piloto. Toda confirmação
 * trava `usuarios_seguranca` primeiro (ordem única de travas), consome
 * desafio, contador TOTP e convite e grava navegador/sessão/auditoria no
 * mesmo commit. Cookies e avisos saem só depois do commit.
 */
@Injectable()
export class StaffLoginService {
  private readonly trustedOrigins: string[];

  constructor(
    private readonly database: DatabaseService,
    config: ConfigService,
    private readonly devicePolicy: StaffDevicePolicyConfig,
    private readonly totp: StaffTotpService,
    private readonly security: StaffSecurityService,
    private readonly desafios: DesafiosAutenticacaoService,
    private readonly convites: ConvitesSegurancaService,
    private readonly navegadores: NavegadoresService,
    private readonly solicitacoes: SolicitacoesNavegadorService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
    private readonly avisos: StaffAvisosService,
    private readonly protecao: ProtecaoContaService,
  ) {
    this.trustedOrigins = buildTrustedOrigins({
      appUrl: config.get<string>('APP_URL') ?? '',
      isProduction: config.get<string>('NODE_ENV') === 'production',
    });
  }

  /** Etapa de login por desafio da conta (`null` = fluxo atual sem desafio). */
  etapaDeLogin(userId: string, role: string): Promise<EtapaLogin | null> {
    return this.protecao.etapaDeLogin(userId, role);
  }

  exigirOrigemConfiavel(request: Pick<Request, 'headers'>): void {
    if (!isRequestOriginAllowed(request, this.trustedOrigins)) {
      throw erroHttp(403, 'ORIGEM_NAO_AUTORIZADA', 'Origem não autorizada.');
    }
  }

  /** Só após validar a senha. Reconhecer o navegador não confirma MFA recente. */
  async entrarComNavegador(
    userId: string,
    req: Pick<Request, 'headers'>,
    ctx: ContextoCliente,
    versaoEsperada?: number,
  ): Promise<ResultadoAutenticado | null> {
    const segredo = ctx.segredoDoNavegador(userId);
    if (!segredo) return null;
    this.exigirOrigemConfiavel(req);
    return this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, userId);
      if (
        versaoEsperada !== undefined &&
        seg?.versaoSeguranca !== versaoEsperada
      )
        throw DESAFIO_INVALIDO();
      if (!seg?.totpAtivadoEm || !seg.totpSegredoCifrado) return null;
      const usuario = await this.carregarUsuarioPiloto(tx, userId);
      if (!isStaffRole(usuario.role) && usuario.role !== 'CLIENTE')
        throw DESAFIO_INVALIDO();
      const navegador = await this.navegadores.buscarConhecido(
        tx,
        userId,
        usuario.role,
        segredo,
      );
      if (!navegador) return null;
      return this.emitirSessao(
        tx,
        usuario,
        seg.versaoSeguranca,
        { ...navegador, segredo },
        ctx,
        null,
      );
    });
  }

  /** Pós-senha: cria o desafio de 5 minutos. Sem sessão, sem usuário. */
  async iniciarLogin(
    userId: string,
    etapa: EtapaLogin,
    request: Pick<Request, 'headers'>,
    versaoEsperada?: number,
  ): Promise<{
    etapa: EtapaLogin;
    segredo: string;
    expiraEm: Date;
  }> {
    this.exigirOrigemConfiavel(request);
    const [seg] = await this.database.db
      .select({ versao: usuariosSeguranca.versaoSeguranca })
      .from(usuariosSeguranca)
      .where(eq(usuariosSeguranca.userId, userId))
      .limit(1);
    if (versaoEsperada !== undefined && (seg?.versao ?? 1) !== versaoEsperada)
      throw DESAFIO_INVALIDO();
    const desafio = await this.desafios.criar(
      userId,
      seg?.versao ?? 1,
      etapa === 'ATIVACAO_CLIENTE' ? 'ATIVACAO_CLIENTE' : 'LOGIN_STAFF',
    );
    return {
      etapa,
      segredo: desafio.segredo,
      expiraEm: desafio.expiraEm,
    };
  }

  /** Valida o convite de ativação (sem consumir) e devolve URI e QR do segredo. */
  async iniciarAtivacao(
    preauth: string | null,
    convite: string,
  ): Promise<{ otpauthUri: string; qrCode: string }> {
    const desafio = await this.carregarDesafio(preauth);
    await this.limitar(desafio.userId, 'mfa-ativacao');
    const [dados] = await this.database.db
      .select({
        email: user.email,
        role: user.role,
        totp: usuariosSeguranca.totpSegredoCifrado,
        versao: usuariosSeguranca.versaoSeguranca,
      })
      .from(user)
      .leftJoin(usuariosSeguranca, eq(usuariosSeguranca.userId, user.id))
      .where(eq(user.id, desafio.userId))
      .limit(1);
    if (
      !dados ||
      desafio.finalidade !== 'LOGIN_STAFF' ||
      (dados.versao ?? 1) !== desafio.versaoSeguranca
    ) {
      throw DESAFIO_INVALIDO();
    }
    if (dados.totp) throw ETAPA_TOTP_ATIVO();
    const valido = await this.convites.validar(
      desafio.userId,
      ['ATIVACAO_TOTP'],
      convite,
    );
    if (!valido) throw CONVITE_INVALIDO();
    const [inicial] = await this.database.db
      .select({ vinculo: convitesSeguranca.justificativa })
      .from(convitesSeguranca)
      .where(
        and(
          eq(convitesSeguranca.id, valido.id),
          eq(convitesSeguranca.operador, OPERADOR_INICIAL),
        ),
      );
    if (inicial) {
      if (
        dados.role !== 'ADMIN' ||
        inicial.vinculo !== vinculoInicial(desafio.id, dados.email) ||
        !(await primeiroAdminDisponivel(this.database.db))
      )
        throw DESAFIO_INVALIDO();
    } else if (
      !(await this.protecao.contaStaffExigida(desafio.userId, dados.role))
    )
      throw DESAFIO_INVALIDO();
    const segredo = this.totp.gerarSegredo();
    const vinculado = await this.desafios.definirAtivacao(desafio.id, {
      segredoTotpPendenteCifrado: this.totp.cifrarSegredo(
        segredo,
        desafio.userId,
      ),
      conviteId: valido.id,
    });
    if (!vinculado) throw DESAFIO_INVALIDO();
    const otpauthUri = this.totp.montarOtpauthUri(segredo, dados.email);
    return { otpauthUri, qrCode: await QRCode.toDataURL(otpauthUri) };
  }

  async confirmarAtivacao(
    preauth: string | null,
    dados: { codigo: string } & OpcoesNavegador,
    ctx: ContextoCliente,
  ): Promise<ResultadoLogin> {
    const desafio = await this.carregarDesafio(preauth);
    await this.limitar(desafio.userId, 'mfa-conta');
    await this.contarTentativa(desafio.id);
    const efeitos: Efeitos = { titular: [], navegadores: [], admins: false };
    const resultado = await this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, desafio.userId);
      const inicial = await prepararPrimeiroAdmin(tx, desafio);
      const usuario = await this.carregarUsuarioPiloto(tx, desafio.userId);
      if (!seg || seg.versaoSeguranca !== desafio.versaoSeguranca) {
        throw DESAFIO_INVALIDO();
      }
      if (!isStaffRole(usuario.role)) throw DESAFIO_INVALIDO();
      if (seg.totpSegredoCifrado) throw ETAPA_TOTP_ATIVO();
      if (!desafio.segredoTotpPendenteCifrado || !desafio.conviteId) {
        throw erroHttp(
          409,
          'ETAPA_INVALIDA',
          'Inicie a ativação com o convite.',
        );
      }
      await this.exigirConfirmacaoDeNavegador(tx, usuario, dados, ctx);
      const segredo = this.totp.decifrarSegredo(
        desafio.segredoTotpPendenteCifrado,
        usuario.id,
      );
      const aceito = this.totp.verificarCodigo(segredo, dados.codigo);
      if (!aceito) {
        throw erroHttp(401, 'CODIGO_INVALIDO', 'Código inválido.');
      }
      if (!(await this.desafios.consumir(tx, desafio.id))) {
        throw DESAFIO_INVALIDO();
      }
      const conviteConsumido = await this.convites.consumirPorId(
        tx,
        usuario.id,
        desafio.conviteId,
        'ATIVACAO_TOTP',
      );
      if (!conviteConsumido) throw CONVITE_INVALIDO();
      const ativados = await tx
        .update(usuariosSeguranca)
        .set({
          totpSegredoCifrado: desafio.segredoTotpPendenteCifrado,
          totpAtivadoEm: new Date(),
          totpUltimoContador: aceito.contador,
        })
        .where(
          and(
            eq(usuariosSeguranca.userId, usuario.id),
            isNull(usuariosSeguranca.totpSegredoCifrado),
          ),
        )
        .returning({ userId: usuariosSeguranca.userId });
      if (ativados.length === 0) throw ETAPA_TOTP_ATIVO();
      await auditarSeguranca(tx, {
        atorUserId: usuario.id,
        acao: 'TOTP_ATIVADO',
        entidadeTipo: 'usuario',
        entidadeId: usuario.id,
        dados: { finalidade: 'ATIVACAO_TOTP' },
      });
      efeitos.titular.push('TOTP_ATIVADO');
      const login = await this.concluirAutenticacao(
        tx,
        usuario,
        seg.versaoSeguranca,
        { ...dados, conviteAtivacaoConsumido: true },
        ctx,
        efeitos,
      );
      if (inicial && login.status !== 'AUTENTICADO') throw indisponivel();
      return login;
    });
    this.dispararEfeitos(desafio.userId, efeitos, resultado);
    return resultado;
  }

  /** Após a senha, só cria um pedido. A sessão depende da aprovação do titular. */
  async solicitarNavegadorCliente(
    preauth: string | null,
    nomeNavegador: string | undefined,
    ctx: ContextoCliente,
  ): Promise<ResultadoSolicitacaoPendente> {
    const desafio = await this.carregarDesafio(preauth);
    // LOGIN_STAFF é o desafio pós-senha compartilhado com clientes já protegidos.
    if (desafio.finalidade !== 'LOGIN_STAFF') throw DESAFIO_INVALIDO();
    await this.limitar(desafio.userId, 'cliente-solicitar-navegador');
    await this.contarTentativa(desafio.id);
    return this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, desafio.userId);
      if (
        !seg?.totpAtivadoEm ||
        !seg.totpSegredoCifrado ||
        seg.versaoSeguranca !== desafio.versaoSeguranca
      ) {
        throw DESAFIO_INVALIDO();
      }
      const usuario = await this.carregarUsuarioPiloto(tx, desafio.userId);
      if (
        usuario.role !== 'CLIENTE' ||
        (await this.navegadorConhecido(tx, usuario, ctx)) ||
        !(await this.desafios.consumir(tx, desafio.id))
      ) {
        throw DESAFIO_INVALIDO();
      }
      return this.criarSolicitacao(
        tx,
        usuario.id,
        this.nomeDoNavegador(nomeNavegador),
        ctx,
      );
    });
  }

  async verificar(
    preauth: string | null,
    dados: { codigo: string } & OpcoesNavegador,
    ctx: ContextoCliente,
  ): Promise<ResultadoLogin> {
    const desafio = await this.carregarDesafio(preauth);
    await this.limitar(desafio.userId, 'mfa-conta');
    if (dados.codigoRecuperacao) {
      // Persistente por conta: sobrevive à abertura de novos desafios.
      await this.rateLimit.consume({
        key: `cliente-recuperacao:${desafio.userId}`,
        limit: RECUPERACAO_LIMITE,
        windowMs: MFA_JANELA_MS,
      });
    }
    await this.contarTentativa(desafio.id);
    const efeitos: Efeitos = { titular: [], navegadores: [], admins: false };
    const resultado = await this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, desafio.userId);
      const usuario = await this.carregarUsuarioPiloto(tx, desafio.userId);
      if (!seg || seg.versaoSeguranca !== desafio.versaoSeguranca) {
        throw DESAFIO_INVALIDO();
      }
      if (!seg.totpSegredoCifrado) {
        throw erroHttp(409, 'ETAPA_INVALIDA', 'Ative o autenticador primeiro.');
      }
      await this.exigirConfirmacaoDeNavegador(tx, usuario, dados, ctx);
      await this.verificarEConsumirTotp(
        tx,
        usuario.id,
        seg.totpSegredoCifrado,
        dados.codigo,
        401,
      );
      if (!(await this.desafios.consumir(tx, desafio.id))) {
        throw DESAFIO_INVALIDO();
      }
      if (dados.codigoRecuperacao && usuario.role === 'CLIENTE') {
        const conhecido = await this.navegadorConhecido(tx, usuario, ctx);
        // Navegador já confiável: o código de recuperação não é gasto.
        if (!conhecido) {
          return this.concluirComRecuperacao(
            tx,
            usuario,
            seg.versaoSeguranca,
            dados,
            ctx,
            efeitos,
          );
        }
      }
      return this.concluirAutenticacao(
        tx,
        usuario,
        seg.versaoSeguranca,
        dados,
        ctx,
        efeitos,
      );
    });
    this.dispararEfeitos(desafio.userId, efeitos, resultado);
    return resultado;
  }

  /** Reautenticação de sessão web: mesma proteção anti-reuso do TOTP. */
  async reautenticar(
    ator: { userId: string; sessionId: string },
    codigo: string,
  ): Promise<{ mfaConfirmadoEm: Date }> {
    await this.limitar(ator.userId, 'mfa-conta');
    return this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, ator.userId);
      if (!seg?.totpSegredoCifrado) {
        throw erroHttp(409, 'ETAPA_INVALIDA', 'Autenticador não ativado.');
      }
      const [atual] = await tx
        .select({ id: session.id })
        .from(session)
        .where(
          and(
            eq(session.id, ator.sessionId),
            eq(session.userId, ator.userId),
            inArray(session.tipo, ['WEB_STAFF', 'WEB_CLIENTE']),
            eq(session.versaoSeguranca, seg.versaoSeguranca),
            gt(session.expiresAt, new Date()),
          ),
        )
        .limit(1);
      if (!atual) {
        throw erroHttp(401, 'SESSAO_INVALIDA', 'Sessão inválida ou expirada.');
      }
      await this.verificarEConsumirTotp(
        tx,
        ator.userId,
        seg.totpSegredoCifrado,
        codigo,
        400,
      );
      const agora = new Date();
      await tx
        .update(session)
        .set({ mfaConfirmadoEm: agora })
        .where(eq(session.id, ator.sessionId));
      await auditarSeguranca(tx, {
        atorUserId: ator.userId,
        acao: 'MFA_REAUTENTICADO',
        entidadeTipo: 'sessao',
        entidadeId: ator.sessionId,
        dados: {},
      });
      return { mfaConfirmadoEm: agora };
    });
  }

  /**
   * Conclusão da solicitação pelo cookie dela. APROVADA emite a sessão;
   * PENDENTE de ADMIN com convite de navegador aprova e conclui no mesmo
   * commit; demais estados nunca dão acesso.
   */
  async concluirSolicitacao(
    segredo: string | null,
    conviteVerificacao: string | undefined,
    ctx: ContextoCliente,
  ): Promise<ResultadoAutenticado> {
    if (!segredo) throw SOLICITACAO_INVALIDA();
    const base = await this.solicitacoes.buscarPorSegredo(segredo);
    if (!base) throw SOLICITACAO_INVALIDA();
    const efeitos: Efeitos = { titular: [], navegadores: [], admins: false };
    const resultado = await this.database.db.transaction(async (tx) => {
      // Ordem de travas: linha de segurança do titular, depois a solicitação.
      const seg = await this.security.travar(tx, base.userId);
      const [sol] = await tx
        .select()
        .from(solicitacoesNavegador)
        .where(eq(solicitacoesNavegador.id, base.id))
        .for('update');
      if (!seg || !sol) throw SOLICITACAO_INVALIDA();
      const usuario = await this.carregarUsuarioPiloto(tx, sol.userId);
      const agora = new Date();
      if (sol.expiraEm.getTime() <= agora.getTime()) {
        throw SOLICITACAO_INVALIDA();
      }
      if (sol.estado === 'APROVADA' && sol.navegadorId) {
        const navegador = await this.navegadores.buscarVigente(
          tx,
          usuario.id,
          usuario.role,
          sol.navegadorId,
        );
        if (!navegador) {
          throw erroHttp(
            401,
            'NAVEGADOR_INVALIDO',
            'Navegador não autorizado.',
          );
        }
        const consumidas = await tx
          .update(solicitacoesNavegador)
          .set({ estado: 'CONSUMIDA', consumidaEm: agora })
          .where(
            and(
              eq(solicitacoesNavegador.id, sol.id),
              eq(solicitacoesNavegador.estado, 'APROVADA'),
            ),
          )
          .returning({ id: solicitacoesNavegador.id });
        if (consumidas.length === 0) throw SOLICITACAO_INVALIDA();
        return this.emitirSessao(
          tx,
          usuario,
          seg.versaoSeguranca,
          { id: navegador.id, segredo, expiraEm: navegador.expiraEm },
          ctx,
          null,
        );
      }
      if (sol.estado !== 'PENDENTE') throw SOLICITACAO_INVALIDA();
      if (!conviteVerificacao) {
        throw erroHttp(
          409,
          'SOLICITACAO_PENDENTE',
          'Solicitação aguardando aprovação.',
        );
      }
      // Verificação extra: só ADMIN com autenticador ativo e convite de navegador.
      if (usuario.role !== 'ADMIN' || !seg.totpSegredoCifrado) {
        throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
      }
      const convite = await this.convites.consumir(
        tx,
        usuario.id,
        ['CADASTRO_NAVEGADOR'],
        conviteVerificacao,
      );
      if (!convite) throw CONVITE_INVALIDO();
      const aprovadas = await tx
        .update(solicitacoesNavegador)
        .set({
          estado: 'CONSUMIDA',
          aprovadorId: usuario.id,
          viaAprovacao: 'CONVITE',
          decididaEm: agora,
          consumidaEm: agora,
        })
        .where(
          and(
            eq(solicitacoesNavegador.id, sol.id),
            eq(solicitacoesNavegador.estado, 'PENDENTE'),
          ),
        )
        .returning({ id: solicitacoesNavegador.id });
      if (aprovadas.length === 0) {
        throw erroHttp(
          409,
          'SOLICITACAO_INDISPONIVEL',
          'Solicitação indisponível.',
        );
      }
      const navegador = await this.navegadores.criar(tx, {
        userId: usuario.id,
        role: usuario.role,
        nome: sol.nome,
        segredoHash: sol.segredoHash,
        criadoVia: 'CONVITE',
        atorUserId: usuario.id,
        solicitacaoId: sol.id,
      });
      efeitos.navegadores.push({
        nomeNavegador: sol.nome,
        quando: agora,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        token: navegador.naoFuiEuToken,
      });
      await tx
        .update(solicitacoesNavegador)
        .set({ navegadorId: navegador.id })
        .where(eq(solicitacoesNavegador.id, sol.id));
      await auditarSeguranca(tx, {
        atorUserId: usuario.id,
        acao: 'NAVEGADOR_APROVADO',
        entidadeTipo: 'solicitacao_navegador',
        entidadeId: sol.id,
        dados: {
          solicitacaoId: sol.id,
          navegadorId: navegador.id,
          via: 'CONVITE',
          status: 'APROVADA',
        },
      });
      return this.emitirSessao(
        tx,
        usuario,
        seg.versaoSeguranca,
        { id: navegador.id, segredo, expiraEm: navegador.expiraEm },
        ctx,
        null,
      );
    });
    this.dispararEfeitos(base.userId, efeitos, resultado);
    return resultado;
  }

  // ───────────────────────── internos ─────────────────────────

  private async carregarDesafio(preauth: string | null) {
    const desafio = preauth ? await this.desafios.buscar(preauth) : null;
    if (!desafio) throw DESAFIO_INVALIDO();
    return desafio;
  }

  /** Limite por conta: sobrevive à abertura de novos desafios. */
  private async limitar(userId: string, prefixo: string): Promise<void> {
    await this.rateLimit.consume({
      key: `${prefixo}:${userId}`,
      limit: MFA_LIMITE,
      windowMs: MFA_JANELA_MS,
    });
  }

  private async contarTentativa(desafioId: string): Promise<void> {
    if (!(await this.desafios.registrarTentativa(desafioId))) {
      throw DESAFIO_INVALIDO();
    }
  }

  /** Revalida conta (staff do piloto) dentro da transação. */
  private async carregarUsuarioPiloto(
    tx: DbTransaction,
    userId: string,
  ): Promise<UsuarioStaff> {
    const [usuario] = await tx
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (
      !usuario ||
      !(await this.protecao.etapaDeLogin(usuario.id, usuario.role, tx))
    ) {
      throw DESAFIO_INVALIDO();
    }
    return usuario;
  }

  /**
   * Verifica o código e grava o contador aceito com
   * `UPDATE ... WHERE ultimo IS NULL OR ultimo < contador`: o mesmo intervalo
   * não vale duas vezes, mesmo em confirmações paralelas.
   */
  async verificarEConsumirTotp(
    tx: DbTransaction,
    userId: string,
    segredoCifrado: string,
    codigo: string,
    statusErro: 400 | 401,
  ): Promise<void> {
    const segredo = this.totp.decifrarSegredo(segredoCifrado, userId);
    const aceito = this.totp.verificarCodigo(segredo, codigo);
    if (!aceito) {
      throw erroHttp(statusErro, 'CODIGO_INVALIDO', 'Código inválido.');
    }
    const gravados = await tx
      .update(usuariosSeguranca)
      .set({ totpUltimoContador: aceito.contador })
      .where(
        and(
          eq(usuariosSeguranca.userId, userId),
          or(
            isNull(usuariosSeguranca.totpUltimoContador),
            sql`${usuariosSeguranca.totpUltimoContador} < ${aceito.contador}`,
          ),
        ),
      )
      .returning({ userId: usuariosSeguranca.userId });
    if (gravados.length === 0) {
      throw erroHttp(statusErro, 'CODIGO_INVALIDO', 'Código inválido.');
    }
  }

  private async navegadorConhecido(
    tx: DbTransaction,
    usuario: UsuarioStaff,
    ctx: ContextoCliente,
  ) {
    const segredo = ctx.segredoDoNavegador(usuario.id);
    if (!segredo) return null;
    const navegador = await this.navegadores.buscarConhecido(
      tx,
      usuario.id,
      usuario.role,
      segredo,
    );
    return navegador ? { ...navegador, segredo } : null;
  }

  /** Navegador desconhecido exige confirmação explícita antes de gastar o TOTP. */
  private async exigirConfirmacaoDeNavegador(
    tx: DbTransaction,
    usuario: UsuarioStaff,
    dados: OpcoesNavegador,
    ctx: ContextoCliente,
  ): Promise<void> {
    if (dados.confirmarNavegador === true) return;
    const conhecido = await this.navegadorConhecido(tx, usuario, ctx);
    if (!conhecido) {
      throw erroHttp(
        400,
        'CONFIRMACAO_NAVEGADOR_NECESSARIA',
        'Confirme o cadastro deste navegador.',
      );
    }
  }

  /**
   * Decisão de navegador depois do TOTP: conhecido → sessão; primeiro cadastro
   * (marco singleton + convite) → navegador e sessão; senão → solicitação.
   */
  private async concluirAutenticacao(
    tx: DbTransaction,
    usuario: UsuarioStaff,
    versao: number,
    dados: OpcoesNavegador,
    ctx: ContextoCliente,
    efeitos: Efeitos,
  ): Promise<ResultadoLogin> {
    const conhecido = await this.navegadorConhecido(tx, usuario, ctx);
    if (conhecido) {
      return this.emitirSessao(tx, usuario, versao, conhecido, ctx, new Date());
    }
    const nome = this.nomeDoNavegador(dados.nomeNavegador);
    const temConvite =
      isStaffRole(usuario.role) &&
      (dados.conviteAtivacaoConsumido === true || !!dados.conviteNavegador);
    if (temConvite && dados.confirmarNavegador === true) {
      let conviteId: string | null = null;
      if (!dados.conviteAtivacaoConsumido && dados.conviteNavegador) {
        const valido = await this.convites.validar(
          usuario.id,
          ['CADASTRO_NAVEGADOR'],
          dados.conviteNavegador,
          tx,
        );
        if (!valido) throw CONVITE_INVALIDO();
        conviteId = valido.id;
      }
      const navegadorId = randomUUID();
      if (
        await this.navegadores.reivindicarPrimeiro(tx, navegadorId, usuario.id)
      ) {
        if (conviteId) {
          const consumido = await this.convites.consumirPorId(
            tx,
            usuario.id,
            conviteId,
            'CADASTRO_NAVEGADOR',
          );
          if (!consumido) throw CONVITE_INVALIDO();
        }
        const segredo = generateToken();
        const navegador = await this.navegadores.criar(tx, {
          id: navegadorId,
          userId: usuario.id,
          role: usuario.role,
          nome,
          segredoHash: sha256Hex(segredo),
          criadoVia: 'PRIMEIRO',
          atorUserId: usuario.id,
        });
        efeitos.navegadores.push({
          nomeNavegador: nome,
          quando: new Date(),
          ip: ctx.ip,
          userAgent: ctx.userAgent,
          token: navegador.naoFuiEuToken,
        });
        return this.emitirSessao(
          tx,
          usuario,
          versao,
          { id: navegador.id, segredo, expiraEm: navegador.expiraEm },
          ctx,
          new Date(),
        );
      }
    }
    // CLIENTE aprova o próprio navegador: ADMIN não é avisado.
    efeitos.admins = isStaffRole(usuario.role);
    return this.criarSolicitacao(tx, usuario.id, nome, ctx);
  }

  private async criarSolicitacao(
    tx: DbTransaction,
    userId: string,
    nome: string,
    ctx: ContextoCliente,
  ): Promise<ResultadoSolicitacaoPendente> {
    const solicitacao = await this.solicitacoes.criar(tx, {
      userId,
      nome,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    return {
      status: 'SOLICITACAO_PENDENTE',
      expiraEm: solicitacao.expiraEm,
      codigoVerificacao: solicitacao.codigo,
      segredoSolicitacao: solicitacao.segredo,
    };
  }

  /**
   * Código de recuperação em navegador desconhecido (D5): consome o código por
   * UPDATE condicional (uso único, também em paralelo), cria o navegador
   * `RECUPERACAO` e emite a sessão. O TOTP já foi consumido na mesma transação.
   */
  private async concluirComRecuperacao(
    tx: DbTransaction,
    usuario: UsuarioStaff,
    versao: number,
    dados: OpcoesNavegador,
    ctx: ContextoCliente,
    efeitos: Efeitos,
  ): Promise<ResultadoLogin> {
    if (
      !(await consumirCodigoRecuperacao(
        tx,
        usuario.id,
        normalizarCodigoRecuperacao(dados.codigoRecuperacao ?? ''),
      ))
    ) {
      throw erroHttp(
        401,
        'CODIGO_RECUPERACAO_INVALIDO',
        'Código de recuperação inválido.',
      );
    }
    const nome = this.nomeDoNavegador(dados.nomeNavegador);
    const segredo = generateToken();
    const navegador = await this.navegadores.criar(tx, {
      userId: usuario.id,
      role: usuario.role,
      nome,
      segredoHash: sha256Hex(segredo),
      criadoVia: 'RECUPERACAO',
      atorUserId: usuario.id,
    });
    efeitos.navegadores.push({
      nomeNavegador: nome,
      quando: new Date(),
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      token: navegador.naoFuiEuToken,
    });
    await auditarSeguranca(tx, {
      atorUserId: usuario.id,
      acao: 'CODIGO_RECUPERACAO_USADO',
      entidadeTipo: 'usuario',
      entidadeId: usuario.id,
      dados: { navegadorId: navegador.id },
    });
    return this.emitirSessao(
      tx,
      usuario,
      versao,
      { id: navegador.id, segredo, expiraEm: navegador.expiraEm },
      ctx,
      new Date(),
    );
  }

  /** Emite a sessão web (WEB_STAFF ou WEB_CLIENTE) dentro da transação do fato. */
  async emitirSessao(
    tx: DbTransaction,
    usuario: UsuarioStaff,
    versao: number,
    navegador: { id: string; segredo: string; expiraEm: Date | null },
    ctx: ContextoCliente,
    /** Só há data quando um TOTP foi validado neste mesmo fluxo. */
    mfaConfirmadoEm: Date | null,
  ): Promise<ResultadoAutenticado> {
    const token = generateToken();
    const agora = new Date();
    const cliente = usuario.role === 'CLIENTE';
    const expiraEm = new Date(
      agora.getTime() + (cliente ? SESSAO_CLIENTE_TTL_MS : SESSAO_STAFF_TTL_MS),
    );
    await tx.insert(session).values({
      id: randomBytes(16).toString('hex'),
      tipo: cliente ? 'WEB_CLIENTE' : 'WEB_STAFF',
      tokenHash: sha256Hex(token),
      userId: usuario.id,
      expiresAt: expiraEm,
      ipAddress: ctx.ip,
      userAgent: ctx.userAgent,
      versaoSeguranca: versao,
      mfaConfirmadoEm,
      navegadorId: navegador.id,
    });
    await this.navegadores.registrarLogin(tx, navegador.id);
    return {
      status: 'AUTENTICADO',
      usuario,
      sessao: { token, expiraEm },
      navegador: { segredo: navegador.segredo, expiraEm: navegador.expiraEm },
    };
  }

  private nomeDoNavegador(nome: string | undefined): string {
    const limpo = nome?.trim();
    if (limpo) return limpo.slice(0, 80);
    return `Navegador de ${new Date().toISOString().slice(0, 10)}`;
  }

  /** Depois do commit: log só com ids e avisos em melhor esforço. */
  private dispararEfeitos(
    userId: string,
    efeitos: Efeitos,
    resultado: ResultadoLogin,
  ): void {
    if (resultado.status === 'AUTENTICADO') {
      this.logger.info('staff_login', {
        userId,
        role: resultado.usuario.role,
      });
    }
    for (const tipo of efeitos.titular) this.avisos.avisarTitular(userId, tipo);
    for (const aviso of efeitos.navegadores) {
      this.avisos.avisarNavegadorCadastrado({ userId, ...aviso });
    }
    if (efeitos.admins) this.avisos.avisarAdminsSolicitacao(userId);
  }
}
