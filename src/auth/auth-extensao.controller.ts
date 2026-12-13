import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AutorizarPareamentoDto, ResgatarPareamentoDto } from './auth.dto';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { PareamentoExtensaoService } from './pareamento-extensao.service';
import { RequireRecentMfa } from './recent-mfa.decorator';
import { StaffOnly } from './roles.decorator';
import { erroHttp } from './staff-errors';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

const ORIGEM_EXTENSAO = /^chrome-extension:\/\/([a-p]{32})$/;

function semCache(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

@ApiTags('Autenticação')
@Controller('auth/extension/pareamento')
export class AuthExtensaoController {
  constructor(private readonly pareamento: PareamentoExtensaoService) {}

  @Post('autorizar')
  @UseGuards(TrustedOriginGuard, AuthGuard)
  @TrustedOriginOnly()
  @StaffOnly()
  @RequireRecentMfa()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Autorizar o pareamento da extensão',
    description:
      'Sessão web com TOTP recente. Devolve um código de uso único de 60 s. Resposta sem cache.',
  })
  async autorizar(
    @Body() body: AutorizarPareamentoDto,
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const decision = req.authDecision;
    if (!decision?.ok || decision.session.tipo !== 'WEB_STAFF' || !req.user) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
    const resultado = await this.pareamento.autorizar(
      { userId: req.user.id, sessionId: decision.session.id },
      body.extensaoId,
      body.desafio,
    );
    return {
      codigo: resultado.codigo,
      expiraEm: resultado.expiraEm.toISOString(),
    };
  }

  @Post('resgatar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Resgatar o código de pareamento da extensão',
    description:
      'Exige Origin chrome-extension://<id>, código de uso único e verificador S256. Sem cookie. Resposta sem cache.',
  })
  async resgatar(
    @Body() body: ResgatarPareamentoDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    semCache(res);
    const origin = req.headers.origin;
    const extensaoId =
      typeof origin === 'string' ? ORIGEM_EXTENSAO.exec(origin)?.[1] : null;
    if (!extensaoId) {
      throw erroHttp(
        401,
        'PAREAMENTO_INVALIDO',
        'Pareamento inválido ou expirado.',
      );
    }
    const resultado = await this.pareamento.resgatar(
      extensaoId,
      body.codigo,
      body.verificador,
      {
        ip: req.ip ?? req.socket?.remoteAddress ?? null,
        userAgent:
          typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : null,
      },
    );
    return {
      token: resultado.sessao.token,
      expiraEm: resultado.sessao.expiraEm.toISOString(),
      usuario: resultado.usuario,
    };
  }
}
