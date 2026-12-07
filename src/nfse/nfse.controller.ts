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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { CurrentUser as CurrentUserType } from '../common/types';
import { NfseAcessoService } from './nfse-acesso.service';
import { NfseContextoService } from './nfse-contexto.service';
import { NfseRascunhoService } from './nfse-rascunho.service';
import { AtualizarRascunhoDto, SalvarRascunhoDto } from './nfse-rascunho.dto';
import { parsePaginationParams } from '../common/pagination';

@ApiTags('Cliente NFS-e')
@ApiBearerAuth('session-token')
@Controller('cliente/nfse')
@UseGuards(AuthGuard)
export class NfseController {
  constructor(
    private readonly acesso: NfseAcessoService,
    private readonly contexto: NfseContextoService,
    private readonly rascunhos: NfseRascunhoService,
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

  @Get()
  @ApiOperation({ summary: 'Lista paginada de NFS-e da empresa' })
  async listar(
    @CurrentUser() user: CurrentUserType,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('estado') estado?: string,
    @Query('competencia') competencia?: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.listar(
      clienteId,
      parsePaginationParams({ page, pageSize }),
      {
        estado: estado || undefined,
        competencia: /^\d{4}-\d{2}-\d{2}$/.test(competencia ?? '')
          ? competencia
          : undefined,
      },
    );
  }

  @Post('rascunhos')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Criar rascunho de NFS-e' })
  async criar(
    @CurrentUser() user: CurrentUserType,
    @Body() dto: SalvarRascunhoDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.criar(clienteId, dto, user.id);
  }

  @Patch('rascunhos/:id')
  @ApiOperation({ summary: 'Editar rascunho (controle de revisão)' })
  async atualizar(
    @CurrentUser() user: CurrentUserType,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: AtualizarRascunhoDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.atualizar(clienteId, id, dto);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Detalhe de uma NFS-e da empresa' })
  async obter(
    @CurrentUser() user: CurrentUserType,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.obter(clienteId, id);
  }
}
