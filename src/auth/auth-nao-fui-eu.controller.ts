import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { NaoFuiEuDto } from './auth.dto';
import { NaoFuiEuService } from './nao-fui-eu.service';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

/** Público: o token do link é a única credencial e nunca cria sessão. */
@ApiTags('Autenticação')
@Controller('auth/navegadores')
@UseGuards(TrustedOriginGuard)
export class AuthNaoFuiEuController {
  constructor(private readonly naoFuiEu: NaoFuiEuService) {}

  @Post('nao-fui-eu')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Contestar o cadastro de um navegador (link "não fui eu")',
    description:
      'Revoga o navegador e as sessões dele. Não autentica. Token inválido, expirado ou reutilizado responde 400 LINK_INVALIDO.',
  })
  async confirmar(
    @Body() body: NaoFuiEuDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.naoFuiEu.confirmar(body.token);
  }
}
