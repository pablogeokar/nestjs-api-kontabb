import { respostaLogin } from './resposta-login';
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
  SolicitarNavegadorClienteDto,
  VerificarMfaDto,
} from './auth.dto';
import { ClientesService } from '../clientes/clientes.service';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { AnyRole } from './roles.decorator';
import { StaffCookies } from './staff-cookies';
import { StaffLoginService, type ResultadoLogin } from './staff-login.service';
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
      this.cookies.contexto(req),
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
      this.cookies.contexto(req),
    );
    return this.responder(res, resultado);
  }

  @Post('cliente/solicitacoes-navegador')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Pedir aprovação em outro navegador do cliente após a senha',
  })
  async solicitarNavegadorCliente(
    @Body() body: SolicitarNavegadorClienteDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const resultado = await this.staffLogin.solicitarNavegadorCliente(
      this.cookies.ler(req, this.cookies.nomePreauth),
      body.nomeNavegador,
      this.cookies.contexto(req),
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
      this.cookies.contexto(req),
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
    this.cookies.definirLogin(res, resultado);
    return respostaLogin(resultado, this.clientesService);
  }
}
