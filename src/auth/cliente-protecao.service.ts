import {
  HttpException,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import QRCode from 'qrcode';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { DatabaseService } from '../database/database.service';
import {
  clientes,
  codigosRecuperacao,
  desafiosAutenticacao,
  navegadoresAutorizados,
  reiniciosSegurancaCliente,
  session,
  solicitacoesNavegador,
  user,
  usuariosSeguranca,
} from '../database/schema';
import { MailService } from '../mail/mail.service';
import { AuthService } from './auth.service';
import {
  contarCodigosRestantes,
  substituirCodigosRecuperacao,
} from './codigos-recuperacao';
import {
  CODIGO_EMAIL_REENVIO_MS,
  CODIGO_EMAIL_TTL_MS,
  DesafiosAutenticacaoService,
} from './desafios-autenticacao.service';
import { NavegadoresService } from './navegadores.service';
import { generateToken, sha256Hex } from './security-tokens';
import { auditarSeguranca } from './staff-audit';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';
import { erroHttp } from './staff-errors';
import {
  StaffLoginService,
  type ContextoCliente,
  type ResultadoAutenticado,
} from './staff-login.service';
import {
  StaffSecurityService,
  type DbTransaction,
} from './staff-security.service';
import { StaffTotpService } from './staff-totp.service';
import type { Request } from 'express';

const LIMITE_ENVIOS = 5;
const JANELA_ENVIOS_MS = 60 * 60 * 1000;
const LIMITE_ETAPAS = 10;
const JANELA_ETAPAS_MS = 15 * 60 * 1000;
const LIMITE_SENHA = 5;

const DESAFIO_INVALIDO = () =>
  erroHttp(401, 'DESAFIO_INVALIDO', 'Desafio inválido ou expirado.');
const DESABILITADA = () =>
  erroHttp(
    403,
    'PROTECAO_CLIENTE_DESABILITADA',
    'A proteção de conta de clientes não está habilitada.',
  );
const ETAPA_INVALIDA = (mensagem: string) =>
  erroHttp(409, 'ETAPA_INVALIDA', mensagem);

export interface ResultadoAtivacaoCliente extends ResultadoAutenticado {
  /** Em claro uma única vez; o banco guarda só o hash. */
  codigosRecuperacao: string[];
}

export interface EstadoProtecaoCliente {
  habilitada: boolean;
  ativa: boolean;
  obrigatoria: boolean;
  codigosRestantes: number;
}

/**
 * Proteção de CLIENTE: ativação (código de e-mail + autenticador + navegador +
 * códigos de recuperação em uma transação), regeneração de códigos e a
 * administração por empresa. Cookies e e-mails saem só depois do commit.
 */
@Injectable()
export class ClienteProtecaoService implements OnApplicationBootstrap {
  constructor(
    private readonly database: DatabaseService,
    private readonly politica: StaffDevicePolicyConfig,
    private readonly authService: AuthService,
    private readonly staffLogin: StaffLoginService,
    private readonly desafios: DesafiosAutenticacaoService,
    private readonly totp: StaffTotpService,
    private readonly security: StaffSecurityService,
    private readonly navegadores: NavegadoresService,
    private readonly avisos: StaffAvisosService,
    private readonly mail: MailService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
  ) {}

  /** A pausa de novas adesões preserva os requisitos já gravados. */
  async onApplicationBootstrap(): Promise<void> {
    if (this.politica.clienteProtecaoHabilitada) return;
    try {
      const [{ contas }] = await this.database.db
        .select({ contas: sql<number>`count(*)::int` })
        .from(usuariosSeguranca)
        .innerJoin(user, eq(user.id, usuariosSeguranca.userId))
        .where(
          and(
            eq(user.role, 'CLIENTE'),
            sql`${usuariosSeguranca.totpAtivadoEm} is not null`,
          ),
        );
      const [{ empresas }] = await this.database.db
        .select({ empresas: sql<number>`count(*)::int` })
        .from(clientes)
        .where(eq(clientes.protecaoObrigatoria, true));
      if (contas > 0 || empresas > 0) {
        this.logger.warn('cliente_protecao_desligada_com_contas_protegidas', {
          contasComProtecaoAtiva: contas,
          empresasObrigatorias: empresas,
          acao: 'Novas adesões pausadas. Mantenha a chave TOTP para as contas protegidas.',
        });
      }
    } catch (error) {
      this.logger.error('cliente_protecao_aviso_boot_falhou', error);
    }
  }

  get habilitada(): boolean {
    return this.politica.clienteProtecaoHabilitada;
  }

  exigirHabilitada(): void {
    if (!this.habilitada) throw DESABILITADA();
  }

  /** Voluntária: confere a senha e abre o desafio de ativação (sessão LEGADA). */
  async abrir(
    ator: { id: string; email: string },
    senha: string,
    tipoSessao: string,
    req: Pick<Request, 'headers'>,
  ): Promise<{ segredo: string; expiraEm: Date }> {
    this.exigirHabilitada();
    if (tipoSessao !== 'LEGADA') {
      throw ETAPA_INVALIDA('A proteção da conta já está ativa.');
    }
    await this.rateLimit.consume({
      key: `cliente-abrir:${ator.id}`,
      limit: LIMITE_SENHA,
      windowMs: JANELA_ETAPAS_MS,
    });
    const valido = await this.authService.authenticateUser(
      ator.email.trim().toLowerCase(),
      senha,
    );
    if (!valido || valido.id !== ator.id || valido.role !== 'CLIENTE') {
      throw erroHttp(400, 'SENHA_INVALIDA', 'Senha incorreta.');
    }
    const dados = await this.carregarConta(this.database.db, ator.id);
    if (dados.totp) {
      throw ETAPA_INVALIDA('A proteção da conta já está ativa.');
    }
    const desafio = await this.staffLogin.iniciarLogin(
      ator.id,
      'ATIVACAO_CLIENTE',
      req,
      valido.versaoSeguranca,
    );
    return { segredo: desafio.segredo, expiraEm: desafio.expiraEm };
  }

  /** Envia o código de verificação para o e-mail real da empresa (D12). */
  async enviarCodigo(
    preauth: string | null,
  ): Promise<{ reenvioEm: Date; expiraEm: Date }> {
    const desafio = await this.carregarDesafio(preauth);
    await this.exigirContaElegivel(desafio);
    await this.rateLimit.consume({
      key: `cliente-ativacao-email:${desafio.userId}`,
      limit: LIMITE_ENVIOS,
      windowMs: JANELA_ENVIOS_MS,
    });
    const email = await this.avisos.emailDoTitular(desafio.userId);
    if (!email) {
      throw erroHttp(
        409,
        'EMAIL_INDISPONIVEL',
        'Não há e-mail disponível para enviar o código.',
      );
    }
    const emitido = await this.desafios.emitirCodigoEmail(desafio.id);
    if (!emitido) {
      throw new HttpException(
        {
          code: 'REENVIO_MUITO_CEDO',
          message: 'Aguarde um minuto para pedir um novo código.',
        },
        429,
      );
    }
    const enviado = await this.mail.sendCodigoVerificacaoEmail({
      to: email,
      codigo: emitido.codigo,
      validadeMinutos: CODIGO_EMAIL_TTL_MS / 60_000,
    });
    if (!enviado) {
      throw erroHttp(
        409,
        'EMAIL_NAO_ENVIADO',
        'Não foi possível enviar o e-mail. Tente novamente em instantes.',
      );
    }
    return {
      reenvioEm: new Date(Date.now() + CODIGO_EMAIL_REENVIO_MS),
      expiraEm: emitido.expiraEm,
    };
  }

  /** Valida o código de e-mail (sem consumir) e devolve o segredo TOTP pendente. */
  async iniciar(
    preauth: string | null,
    codigoEmail: string,
  ): Promise<{ otpauthUri: string; qrCode: string }> {
    const desafio = await this.carregarDesafio(preauth);
    const conta = await this.exigirContaElegivel(desafio);
    await this.limitarEtapas(desafio.userId);
    if (!(await this.desafios.conferirCodigoEmail(desafio.id, codigoEmail))) {
      throw erroHttp(
        401,
        'CODIGO_EMAIL_INVALIDO',
        'Código de verificação inválido ou expirado.',
      );
    }
    const segredo = this.totp.gerarSegredo();
    const vinculado = await this.desafios.definirSegredoPendente(
      desafio.id,
      this.totp.cifrarSegredo(segredo, desafio.userId),
    );
    if (!vinculado) throw DESAFIO_INVALIDO();
    const otpauthUri = this.totp.montarOtpauthUri(segredo, conta.email);
    return { otpauthUri, qrCode: await QRCode.toDataURL(otpauthUri) };
  }

  /**
   * Uma transação: trava, versão do desafio, código de e-mail (UPDATE
   * condicional), desafio, TOTP (contador), autenticador, navegador, códigos de
   * recuperação, fim das outras sessões e a nova sessão WEB_CLIENTE.
   */
  async confirmar(
    preauth: string | null,
    dados: { codigo: string; nomeNavegador?: string },
    ctx: ContextoCliente,
  ): Promise<ResultadoAtivacaoCliente> {
    const desafio = await this.carregarDesafio(preauth);
    await this.limitarEtapas(desafio.userId);
    if (!(await this.desafios.registrarTentativa(desafio.id))) {
      throw DESAFIO_INVALIDO();
    }
    const aviso: {
      nomeNavegador: string;
      token: string;
      quando: Date;
    }[] = [];
    const resultado = await this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, desafio.userId);
      await this.exigirContaElegivel(desafio, tx);
      const usuario = await this.carregarUsuario(tx, desafio.userId);
      if (
        !seg ||
        seg.versaoSeguranca !== desafio.versaoSeguranca ||
        desafio.finalidade !== 'ATIVACAO_CLIENTE' ||
        usuario.role !== 'CLIENTE'
      ) {
        throw DESAFIO_INVALIDO();
      }
      if (seg.totpSegredoCifrado) {
        throw ETAPA_INVALIDA('A proteção da conta já está ativa.');
      }
      if (!desafio.segredoTotpPendenteCifrado) {
        throw ETAPA_INVALIDA('Confirme o código enviado por e-mail primeiro.');
      }
      await this.staffLogin.verificarEConsumirTotp(
        tx,
        usuario.id,
        desafio.segredoTotpPendenteCifrado,
        dados.codigo,
        401,
      );
      if (!(await this.desafios.consumir(tx, desafio.id))) {
        throw DESAFIO_INVALIDO();
      }
      if (!(await this.desafios.consumirCodigoEmail(tx, desafio.id))) {
        throw erroHttp(
          401,
          'CODIGO_EMAIL_INVALIDO',
          'Código de verificação inválido ou expirado.',
        );
      }
      const ativados = await tx
        .update(usuariosSeguranca)
        .set({
          totpSegredoCifrado: desafio.segredoTotpPendenteCifrado,
          totpAtivadoEm: new Date(),
        })
        .where(
          and(
            eq(usuariosSeguranca.userId, usuario.id),
            isNull(usuariosSeguranca.totpSegredoCifrado),
          ),
        )
        .returning({ userId: usuariosSeguranca.userId });
      if (ativados.length === 0) {
        throw ETAPA_INVALIDA('A proteção da conta já está ativa.');
      }
      const codigosRecuperacao = await substituirCodigosRecuperacao(
        tx,
        usuario.id,
      );
      const nome = this.nomeDoNavegador(dados.nomeNavegador);
      const segredoNavegador = generateToken();
      const navegador = await this.navegadores.criar(tx, {
        userId: usuario.id,
        role: usuario.role,
        nome,
        segredoHash: sha256Hex(segredoNavegador),
        criadoVia: 'ATIVACAO_CLIENTE',
        atorUserId: usuario.id,
      });
      aviso.push({
        nomeNavegador: nome,
        token: navegador.naoFuiEuToken,
        quando: new Date(),
      });
      await auditarSeguranca(tx, {
        atorUserId: usuario.id,
        acao: 'PROTECAO_CLIENTE_ATIVADA',
        entidadeTipo: 'usuario',
        entidadeId: usuario.id,
        dados: { navegadorId: navegador.id },
      });
      await auditarSeguranca(tx, {
        atorUserId: usuario.id,
        acao: 'CODIGOS_RECUPERACAO_GERADOS',
        entidadeTipo: 'usuario',
        entidadeId: usuario.id,
        dados: { quantidade: codigosRecuperacao.length },
      });
      // A ativação encerra qualquer outra sessão (inclusive a LEGADA).
      await tx.delete(session).where(eq(session.userId, usuario.id));
      const emitido = await this.staffLogin.emitirSessao(
        tx,
        usuario,
        seg.versaoSeguranca,
        {
          id: navegador.id,
          segredo: segredoNavegador,
          expiraEm: navegador.expiraEm,
        },
        ctx,
        new Date(),
      );
      return { ...emitido, codigosRecuperacao };
    });
    this.logger.info('cliente_protecao_ativada', { userId: desafio.userId });
    this.avisos.avisarTitular(desafio.userId, 'TOTP_ATIVADO');
    for (const item of aviso) {
      this.avisos.avisarNavegadorCadastrado({
        userId: desafio.userId,
        nomeNavegador: item.nomeNavegador,
        quando: item.quando,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        token: item.token,
      });
    }
    return resultado;
  }

  /** Gera 10 novos códigos e invalida os anteriores (exige TOTP recente na rota). */
  async regenerarCodigos(userId: string): Promise<string[]> {
    return this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, userId);
      if (!seg?.totpSegredoCifrado) {
        throw ETAPA_INVALIDA('A proteção da conta não está ativa.');
      }
      const codigos = await substituirCodigosRecuperacao(tx, userId);
      await auditarSeguranca(tx, {
        atorUserId: userId,
        acao: 'CODIGOS_RECUPERACAO_GERADOS',
        entidadeTipo: 'usuario',
        entidadeId: userId,
        dados: { quantidade: codigos.length },
      });
      return codigos;
    });
  }

  async estado(userId: string): Promise<EstadoProtecaoCliente> {
    const conta = await this.carregarConta(this.database.db, userId);
    return {
      habilitada: this.habilitada || !!conta.totp || !!conta.obrigatoria,
      ativa: conta.totp !== null,
      obrigatoria: conta.obrigatoria === true,
      codigosRestantes: conta.totp
        ? await contarCodigosRestantes(this.database.db, userId)
        : 0,
    };
  }

  /**
   * Marca ou desmarca a proteção obrigatória da empresa (só liga o requisito:
   * desmarcar não desativa quem já ativou). O e-mail de instruções sai depois
   * do commit, em melhor esforço.
   */
  async definirObrigatoria(
    adminId: string,
    clienteId: string,
    obrigatoria: boolean,
  ): Promise<{ obrigatoria: boolean }> {
    this.exigirHabilitada();
    const alvo = await this.database.db.transaction(async (tx) => {
      const [empresa] = await tx
        .select({
          id: clientes.id,
          userId: clientes.userId,
          emails: clientes.emails,
          suspenso: clientes.suspenso,
        })
        .from(clientes)
        .where(eq(clientes.id, clienteId))
        .limit(1)
        .for('update');
      if (!empresa) {
        throw erroHttp(
          404,
          'CLIENTE_NAO_ENCONTRADO',
          'Cliente não encontrado.',
        );
      }
      if (obrigatoria && (empresa.suspenso || !empresa.emails[0]?.trim())) {
        throw erroHttp(
          409,
          'EMPRESA_SEM_EMAIL_UTILIZAVEL',
          'A empresa precisa estar ativa e ter um e-mail cadastrado para receber o código de ativação.',
        );
      }
      await tx
        .update(clientes)
        .set({
          protecaoObrigatoria: obrigatoria,
          protecaoObrigatoriaEm: obrigatoria ? new Date() : null,
        })
        .where(eq(clientes.id, clienteId));
      await auditarSeguranca(tx, {
        atorUserId: adminId,
        acao: 'PROTECAO_OBRIGATORIA_ALTERADA',
        entidadeTipo: 'cliente',
        entidadeId: clienteId,
        dados: { obrigatoria },
      });
      return empresa;
    });
    if (obrigatoria && alvo.userId) {
      void this.enviarInstrucoes(alvo.userId);
    }
    return { obrigatoria };
  }

  /**
   * Reset por ADMIN (D14), depois de conferir a identidade por telefone: apaga
   * autenticador, sessões (inclusive LEGADA), navegadores, solicitações,
   * desafios e códigos de recuperação em uma transação. A justificativa fica
   * só em `reinicios_seguranca_cliente`; a auditoria referencia o id. Não
   * depende da flag: serve também para desfazer proteção já ativada.
   */
  async resetarSeguranca(
    adminId: string,
    clienteId: string,
    pedido: { justificativa: string; confirmoIdentidadePorTelefone: boolean },
  ): Promise<{ reinicioId: string }> {
    const justificativa = pedido.justificativa.trim();
    if (justificativa.length < 10 || justificativa.length > 300) {
      throw erroHttp(
        400,
        'JUSTIFICATIVA_INVALIDA',
        'A justificativa deve ter de 10 a 300 caracteres.',
      );
    }
    if (pedido.confirmoIdentidadePorTelefone !== true) {
      throw erroHttp(
        400,
        'IDENTIDADE_NAO_CONFIRMADA',
        'Confirme a identidade do titular por telefone.',
      );
    }
    const resultado = await this.database.db.transaction(async (tx) => {
      const [empresa] = await tx
        .select({ id: clientes.id, userId: clientes.userId })
        .from(clientes)
        .where(eq(clientes.id, clienteId))
        .limit(1);
      if (!empresa) {
        throw erroHttp(
          404,
          'CLIENTE_NAO_ENCONTRADO',
          'Cliente não encontrado.',
        );
      }
      if (!empresa.userId) {
        throw erroHttp(
          409,
          'CLIENTE_SEM_USUARIO',
          'A empresa não tem usuário de acesso.',
        );
      }
      const userId = empresa.userId;
      const [titular] = await tx
        .select({ role: user.role })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);
      if (titular?.role !== 'CLIENTE') {
        throw erroHttp(
          409,
          'CLIENTE_SEM_USUARIO',
          'A empresa não tem usuário de acesso.',
        );
      }
      await this.security.travar(tx, userId);
      const agora = new Date();
      await tx
        .update(usuariosSeguranca)
        .set({
          totpSegredoCifrado: null,
          totpAtivadoEm: null,
          totpUltimoContador: null,
          versaoSeguranca: sql`${usuariosSeguranca.versaoSeguranca} + 1`,
        })
        .where(eq(usuariosSeguranca.userId, userId));
      await tx.delete(session).where(eq(session.userId, userId));
      await tx
        .update(navegadoresAutorizados)
        .set({
          revogadoEm: agora,
          revogadoPor: adminId,
          motivoRevogacao: 'RESET_POR_ADMIN',
        })
        .where(
          and(
            eq(navegadoresAutorizados.userId, userId),
            isNull(navegadoresAutorizados.revogadoEm),
          ),
        );
      await tx
        .update(solicitacoesNavegador)
        .set({ estado: 'CANCELADA', decididaEm: agora })
        .where(
          and(
            eq(solicitacoesNavegador.userId, userId),
            inArray(solicitacoesNavegador.estado, ['PENDENTE', 'APROVADA']),
          ),
        );
      await tx
        .delete(desafiosAutenticacao)
        .where(
          and(
            eq(desafiosAutenticacao.userId, userId),
            isNull(desafiosAutenticacao.consumidoEm),
          ),
        );
      await tx
        .delete(codigosRecuperacao)
        .where(eq(codigosRecuperacao.userId, userId));
      const [reinicio] = await tx
        .insert(reiniciosSegurancaCliente)
        .values({ clienteUserId: userId, adminUserId: adminId, justificativa })
        .returning({ id: reiniciosSegurancaCliente.id });
      await auditarSeguranca(tx, {
        atorUserId: adminId,
        acao: 'SEGURANCA_CLIENTE_REINICIADA',
        entidadeTipo: 'cliente',
        entidadeId: clienteId,
        dados: { reinicioId: reinicio.id, usuarioId: userId },
      });
      return { reinicioId: reinicio.id, userId };
    });
    this.avisos.avisarTitular(resultado.userId, 'SEGURANCA_REINICIADA');
    this.logger.info('cliente_seguranca_reiniciada', {
      userId: resultado.userId,
      reinicioId: resultado.reinicioId,
    });
    return { reinicioId: resultado.reinicioId };
  }

  /** Estado de segurança da empresa para o painel (ADMIN). */
  async estadoDaEmpresa(clienteId: string) {
    const [empresa] = await this.database.db
      .select({
        id: clientes.id,
        userId: clientes.userId,
        obrigatoria: clientes.protecaoObrigatoria,
        obrigatoriaEm: clientes.protecaoObrigatoriaEm,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);
    if (!empresa) {
      throw erroHttp(404, 'CLIENTE_NAO_ENCONTRADO', 'Cliente não encontrado.');
    }
    const conta = empresa.userId
      ? await this.carregarConta(this.database.db, empresa.userId)
      : null;
    return {
      habilitada: this.habilitada,
      obrigatoria: empresa.obrigatoria,
      obrigatoriaEm: empresa.obrigatoriaEm?.toISOString() ?? null,
      usuarioId: empresa.userId,
      protecaoAtiva: conta?.totp != null,
      codigosRestantes:
        empresa.userId && conta?.totp
          ? await contarCodigosRestantes(this.database.db, empresa.userId)
          : 0,
      navegadores: empresa.userId
        ? (await this.navegadores.listarProprios(empresa.userId, null)).map(
            (n) => ({
              ...n,
              criadoEm: n.criadoEm.toISOString(),
              ultimoLoginEm: n.ultimoLoginEm?.toISOString() ?? null,
              expiraEm: n.expiraEm?.toISOString() ?? null,
              revogadoEm: n.revogadoEm?.toISOString() ?? null,
            }),
          )
        : [],
    };
  }

  /** Instruções (texto fixo, sem código) a quem ainda não ativou a proteção. */
  private async enviarInstrucoes(userId: string): Promise<void> {
    try {
      const conta = await this.carregarConta(this.database.db, userId);
      if (conta.totp) return;
      const email = await this.avisos.emailDoTitular(userId);
      if (!email) return;
      await this.mail.sendInstrucoesProtecaoEmail({ to: email });
    } catch (error) {
      this.logger.error('instrucoes_protecao_falhou', error, { userId });
    }
  }

  // ───────────────────────── internos ─────────────────────────

  private async carregarDesafio(preauth: string | null) {
    const desafio = preauth ? await this.desafios.buscar(preauth) : null;
    if (!desafio || desafio.finalidade !== 'ATIVACAO_CLIENTE') {
      throw DESAFIO_INVALIDO();
    }
    return desafio;
  }

  private async limitarEtapas(userId: string): Promise<void> {
    await this.rateLimit.consume({
      key: `cliente-ativacao:${userId}`,
      limit: LIMITE_ETAPAS,
      windowMs: JANELA_ETAPAS_MS,
    });
  }

  private async carregarConta(
    leitor: Pick<DbTransaction, 'select'>,
    userId: string,
  ) {
    const [dados] = await leitor
      .select({
        email: user.email,
        role: user.role,
        totp: usuariosSeguranca.totpSegredoCifrado,
        versao: usuariosSeguranca.versaoSeguranca,
        obrigatoria: clientes.protecaoObrigatoria,
        suspenso: clientes.suspenso,
      })
      .from(user)
      .leftJoin(usuariosSeguranca, eq(usuariosSeguranca.userId, user.id))
      .leftJoin(clientes, eq(clientes.userId, user.id))
      .where(eq(user.id, userId))
      .limit(1);
    if (!dados) throw DESAFIO_INVALIDO();
    return {
      email: dados.email,
      role: dados.role,
      totp: dados.totp ?? null,
      versao: dados.versao ?? 1,
      obrigatoria: dados.obrigatoria,
      suspenso: dados.suspenso,
    };
  }

  /** Desafio vigente, conta CLIENTE na mesma versão e sem autenticador. */
  private async exigirContaElegivel(
    desafio: {
      userId: string;
      versaoSeguranca: number;
    },
    leitor: Pick<DbTransaction, 'select'> = this.database.db,
  ) {
    const conta = await this.carregarConta(leitor, desafio.userId);
    if (conta.suspenso !== false) throw DESAFIO_INVALIDO();
    if (!conta.obrigatoria) this.exigirHabilitada();
    if (conta.role !== 'CLIENTE' || conta.versao !== desafio.versaoSeguranca) {
      throw DESAFIO_INVALIDO();
    }
    if (conta.totp) {
      throw ETAPA_INVALIDA('A proteção da conta já está ativa.');
    }
    return conta;
  }

  private async carregarUsuario(tx: DbTransaction, userId: string) {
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
    if (!usuario) throw DESAFIO_INVALIDO();
    return usuario;
  }

  private nomeDoNavegador(nome: string | undefined): string {
    const limpo = nome?.trim();
    if (limpo) return limpo.slice(0, 80);
    return `Navegador de ${new Date().toISOString().slice(0, 10)}`;
  }
}
