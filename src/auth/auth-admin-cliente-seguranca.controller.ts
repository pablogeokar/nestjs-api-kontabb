import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  DefinirProtecaoObrigatoriaDto,
  ResetarSegurancaClienteDto,
} from './auth.dto';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { ClienteProtecaoService } from './cliente-protecao.service';
import { RequireRecentMfa } from './recent-mfa.decorator';
import { AdminOnly } from './roles.decorator';
import { erroHttp } from './staff-errors';
import { TrustedOriginGuard, TrustedOriginOnly } from './trusted-origin.guard';

/** Segurança da conta do cliente pelo painel (somente ADMIN com sessão web). */
@ApiTags('Autenticação')
@Controller('admin/clientes')
@UseGuards(TrustedOriginGuard, AuthGuard)
@AdminOnly()
export class AuthAdminClienteSegurancaController {
  constructor(private readonly protecao: ClienteProtecaoService) {}

  @Get(':id/seguranca')
  @ApiOperation({ summary: 'Estado de segurança da empresa e dos navegadores' })
  async estado(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.protecao.estadoDaEmpresa(id);
  }

  @Patch(':id/protecao-obrigatoria')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Marcar ou desmarcar a proteção obrigatória da empresa',
    description:
      'Desmarcar não desativa a proteção de quem já ativou. Exige sessão web de ADMIN e MFA recente.',
  })
  async definirObrigatoria(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: DefinirProtecaoObrigatoriaDto,
    @Req() req: AuthorizedRequest,
  ) {
    const decision = req.authDecision;
    if (!(decision?.ok && decision.session.tipo === 'WEB_STAFF')) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
    return this.protecao.definirObrigatoria(req.user!.id, id, body.obrigatoria);
  }

  @Post(':id/seguranca/resetar')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Redefinir a segurança da conta do cliente',
    description:
      'Remove autenticador, navegadores, códigos de recuperação e sessões. Exige justificativa, confirmação de identidade por telefone, sessão web de ADMIN e MFA recente.',
  })
  async resetar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ResetarSegurancaClienteDto,
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const decision = req.authDecision;
    if (!(decision?.ok && decision.session.tipo === 'WEB_STAFF')) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
    res.setHeader('Cache-Control', 'no-store');
    return this.protecao.resetarSeguranca(req.user!.id, id, body);
  }
}
