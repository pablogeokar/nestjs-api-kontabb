import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  ConcluirSolicitacaoDto,
  ConfirmarAtivacaoDto,
  IniciarAtivacaoDto,
  ReautenticarDto,
  VerificarMfaDto,
} from './auth.dto';
import { ClientesService } from '../clientes/clientes.service';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { AnyRole } from './roles.decorator';
import { StaffCookies } from './staff-cookies';
import {
  StaffLoginService,
  type ContextoCliente,
  type ResultadoAutenticado,
  type ResultadoLogin,
} from './staff-login.service';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

function semCache(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

@ApiTags('Autenticação')
@Controller('auth')
@UseGuards(TrustedOriginGuard)
export class AuthMfaController {
  constructor(
    private readonly staffLogin: StaffLoginService,
    private readonly cookies: StaffCookies,
    private readonly clientesService: ClientesService,
  ) {}

  @Post('mfa/ativacao/iniciar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Iniciar ativação do autenticador',
    description:
      'Valida o convite operacional e devolve a URI otpauth e o QR code. Resposta sem cache.',
  })
  @ApiResponse({ status: 200, description: 'Segredo gerado.' })
  async iniciarAtivacao(
    @Body() body: IniciarAtivacaoDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const resultado = await this.staffLogin.iniciarAtivacao(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body.convite,
    );
    return { otpauthUri: resultado.otpauthUri, qrCode: resultado.qrCode };
  }

  @Post('mfa/ativacao/confirmar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirmar ativação do autenticador' })
  async confirmarAtivacao(
    @Body() body: ConfirmarAtivacaoDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const resultado = await this.staffLogin.confirmarAtivacao(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body,
      this.contexto(req),
    );
    return this.responder(res, resultado);
  }

  @Post('mfa/verificar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verificar o código do autenticador no login' })
  async verificar(
    @Body() body: VerificarMfaDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const resultado = await this.staffLogin.verificar(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body,
      this.contexto(req),
    );
    return this.responder(res, resultado);
  }

  @Post('solicitacoes-navegador/concluir')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Concluir a solicitação de navegador',
    description:
      'Aprovada: emite a sessão. Pendente de ADMIN com convite de navegador: aprova e conclui.',
  })
  async concluir(
    @Body() body: ConcluirSolicitacaoDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const resultado = await this.staffLogin.concluirSolicitacao(
      this.cookies.ler(req, this.cookies.nomeSolicitacao),
      body.conviteVerificacao,
      this.contexto(req),
    );
    return this.responder(res, resultado);
  }

  @Post('mfa/reautenticar')
  @UseGuards(AuthGuard)
  @AnyRole()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reautenticar a sessão web com o autenticador' })
  async reautenticar(
    @Body() body: ReautenticarDto,
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const decision = req.authDecision;
    if (
      !decision?.ok ||
      (decision.session.tipo !== 'WEB_STAFF' &&
        decision.session.tipo !== 'WEB_CLIENTE') ||
      !req.user
    ) {
      throw new ForbiddenException({
        code: 'SEM_PERMISSAO',
        message: 'Sem permissão.',
      });
    }
    const resultado = await this.staffLogin.reautenticar(
      { userId: req.user.id, sessionId: decision.session.id },
      body.codigo,
    );
    return { mfaConfirmadoEm: resultado.mfaConfirmadoEm.toISOString() };
  }

  private contexto(req: Request): ContextoCliente {
    const userAgent = req.headers['user-agent'];
    return {
      ip: req.ip ?? req.socket?.remoteAddress ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
      navegadorSecreto: this.cookies.ler(req, this.cookies.nomeNavegador),
    };
  }

  /** Cookies só depois do commit (o serviço já terminou a transação). */
  private async responder(res: Response, resultado: ResultadoLogin) {
    this.cookies.limparPreauth(res);
    if (resultado.status === 'SOLICITACAO_PENDENTE') {
      this.cookies.definirSolicitacao(
        res,
        resultado.segredoSolicitacao,
        resultado.expiraEm,
      );
      return {
        status: resultado.status,
        expiraEm: resultado.expiraEm.toISOString(),
        codigoVerificacao: resultado.codigoVerificacao,
      };
    }
    return this.responderAutenticado(res, resultado);
  }

  private async responderAutenticado(
    res: Response,
    resultado: ResultadoAutenticado,
  ) {
    this.cookies.limparSolicitacao(res);
    this.cookies.definirNavegador(
      res,
      resultado.navegador.segredo,
      resultado.navegador.expiraEm,
    );
    this.cookies.definirSessao(
      res,
      resultado.sessao.token,
      resultado.sessao.expiraEm,
    );
    // CLIENTE: o web decide a troca de senha e a suspensão por estas flags.
    const cliente = resultado.usuario.role === 'CLIENTE';
    const primeiroLogin = cliente
      ? await this.clientesService.isFirstLogin(resultado.usuario.id)
      : undefined;
    const suspenso = cliente
      ? await this.clientesService.isClientSuspended(resultado.usuario.id)
      : undefined;
    return {
      status: resultado.status,
      user: {
        id: resultado.usuario.id,
        name: resultado.usuario.name,
        email: resultado.usuario.email,
        role: resultado.usuario.role,
        ...(primeiroLogin !== undefined && { primeiroLogin }),
        ...(suspenso !== undefined && { suspenso }),
      },
      session: { expiraEm: resultado.sessao.expiraEm.toISOString() },
    };
  }
}
