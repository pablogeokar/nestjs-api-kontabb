import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ClientesService } from '../clientes/clientes.service';
import {
  AbrirProtecaoClienteDto,
  AprovarSolicitacaoDto,
  CodigoEmailClienteDto,
  ConfirmarProtecaoClienteDto,
} from './auth.dto';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { ClienteProtecaoService } from './cliente-protecao.service';
import { RequireRecentMfa } from './recent-mfa.decorator';
import { Roles } from './roles.decorator';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { StaffCookies } from './staff-cookies';
import { erroHttp } from './staff-errors';
import type { ContextoCliente } from './staff-login.service';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

function semCache(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

/**
 * Proteção de CLIENTE: ativação voluntária ou obrigatória (código de e-mail,
 * autenticador, navegador e códigos de recuperação) e as solicitações de
 * navegador do próprio titular. Respostas sem cache.
 */
@ApiTags('Autenticação')
@Controller('auth/cliente')
@UseGuards(TrustedOriginGuard)
export class AuthClienteProtecaoController {
  constructor(
    private readonly protecao: ClienteProtecaoService,
    private readonly solicitacoes: SolicitacoesNavegadorService,
    private readonly avisos: StaffAvisosService,
    private readonly cookies: StaffCookies,
    private readonly clientesService: ClientesService,
  ) {}

  @Get('protecao')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @ApiOperation({ summary: 'Estado da proteção da conta do cliente' })
  async estado(
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    return this.protecao.estado(req.user!.id);
  }

  @Post('protecao/abrir')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Abrir a ativação voluntária da proteção',
    description:
      'Com a sessão atual e a senha, abre o desafio de ativação (cookie de pré-autenticação).',
  })
  async abrir(
    @Body() body: AbrirProtecaoClienteDto,
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const decision = req.authDecision;
    const tipo = decision?.ok ? decision.session.tipo : '';
    const desafio = await this.protecao.abrir(
      { id: req.user!.id, email: req.user!.email },
      body.senha,
      tipo,
      req,
    );
    this.cookies.definirPreauth(res, desafio.segredo, desafio.expiraEm);
    return {
      status: 'AUTENTICACAO_PENDENTE' as const,
      etapa: 'ATIVACAO_CLIENTE' as const,
      expiraEm: desafio.expiraEm.toISOString(),
    };
  }

  @Post('protecao/codigo')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enviar o código de verificação por e-mail' })
  async codigo(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    semCache(res);
    const r = await this.protecao.enviarCodigo(
      this.cookies.ler(req, this.cookies.nomePreauth),
    );
    return {
      enviado: true,
      reenvioEm: r.reenvioEm.toISOString(),
      expiraEm: r.expiraEm.toISOString(),
    };
  }

  @Post('protecao/iniciar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Validar o código de e-mail e gerar o segredo do autenticador',
  })
  async iniciar(
    @Body() body: CodigoEmailClienteDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const r = await this.protecao.iniciar(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body.codigoEmail,
    );
    return { otpauthUri: r.otpauthUri, qrCode: r.qrCode };
  }

  @Post('protecao/confirmar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirmar a ativação',
    description:
      'Ativa o autenticador, cadastra este navegador e devolve 10 códigos de recuperação (exibidos uma vez).',
  })
  async confirmar(
    @Body() body: ConfirmarProtecaoClienteDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const r = await this.protecao.confirmar(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body,
      this.contexto(req),
    );
    // Cookies só depois do commit (o serviço já terminou a transação).
    this.cookies.limparPreauth(res);
    this.cookies.limparSolicitacao(res);
    this.cookies.definirNavegador(
      res,
      r.navegador.segredo,
      r.navegador.expiraEm,
    );
    this.cookies.definirSessao(res, r.sessao.token, r.sessao.expiraEm);
    const id = r.usuario.id;
    return {
      status: r.status,
      user: {
        id,
        name: r.usuario.name,
        email: r.usuario.email,
        role: r.usuario.role,
        primeiroLogin: await this.clientesService.isFirstLogin(id),
        suspenso: await this.clientesService.isClientSuspended(id),
      },
      session: { expiraEm: r.sessao.expiraEm.toISOString() },
      codigosRecuperacao: r.codigosRecuperacao,
    };
  }

  @Post('protecao/codigos-recuperacao')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Gerar novos códigos de recuperação',
    description:
      'Invalida os anteriores. Exige o código do autenticador recente.',
  })
  async regenerar(
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    this.exigirSessaoCliente(req);
    return {
      codigosRecuperacao: await this.protecao.regenerarCodigos(req.user!.id),
    };
  }

  @Get('solicitacoes-navegador')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @ApiOperation({ summary: 'Solicitações de navegador do próprio cliente' })
  async listarSolicitacoes(
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    this.exigirSessaoCliente(req);
    const itens = await this.solicitacoes.listarDoTitular(req.user!.id);
    return {
      solicitacoes: itens.map((item) => ({
        id: item.id,
        nome: item.nome,
        ip: item.ip,
        userAgent: item.userAgent,
        criadaEm: item.criadaEm.toISOString(),
        expiraEm: item.expiraEm.toISOString(),
      })),
    };
  }

  @Post('solicitacoes-navegador/:id/aprovar')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Aprovar a própria solicitação de navegador' })
  async aprovar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AprovarSolicitacaoDto,
    @Req() req: AuthorizedRequest,
  ) {
    this.exigirSessaoCliente(req);
    const resultado = await this.solicitacoes.aprovar(
      req.user!.id,
      id,
      body.codigoVerificacao,
      { titular: true },
    );
    this.avisos.avisarNavegadorCadastrado({
      userId: resultado.userId,
      ...resultado.aviso,
    });
    return { success: true };
  }

  @Post('solicitacoes-navegador/:id/recusar')
  @UseGuards(AuthGuard)
  @Roles('CLIENTE')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Recusar a própria solicitação de navegador' })
  async recusar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: AuthorizedRequest,
  ) {
    this.exigirSessaoCliente(req);
    await this.solicitacoes.recusar(req.user!.id, id, { titular: true });
    return { success: true };
  }

  /** Só a sessão WEB_CLIENTE (cookie + navegador confiável) administra a proteção. */
  private exigirSessaoCliente(req: AuthorizedRequest): void {
    const decision = req.authDecision;
    if (!(decision?.ok && decision.session.tipo === 'WEB_CLIENTE')) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
  }

  private contexto(req: Request): ContextoCliente {
    const userAgent = req.headers['user-agent'];
    return {
      ip: req.ip ?? req.socket?.remoteAddress ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
      navegadorSecreto: this.cookies.ler(req, this.cookies.nomeNavegador),
    };
  }
}
