import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { CurrentUser as CurrentUserType } from '../common/types';
import { NfseAcessoService } from './nfse-acesso.service';
import { NfseContextoService } from './nfse-contexto.service';

@ApiTags('Cliente NFS-e')
@ApiBearerAuth('session-token')
@Controller('cliente/nfse')
@UseGuards(AuthGuard)
export class NfseController {
  constructor(
    private readonly acesso: NfseAcessoService,
    private readonly contexto: NfseContextoService,
  ) {}

  @Get('contexto')
  @ApiOperation({
    summary: 'Contexto e prontidão do módulo de NFS-e',
    description:
      'Ambiente fiscal, estado de prontidão e pendências. Sem segredos de certificado.',
  })
  async getContexto(@CurrentUser() user: CurrentUserType) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.contexto.obter(clienteId);
  }
}
