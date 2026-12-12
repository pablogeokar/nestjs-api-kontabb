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
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { AdminOnly, StaffOnly } from '../auth/roles.decorator';
import type { CurrentUser as CurrentUserType } from '../common/types';
import {
  CreateNfseServicoDto,
  EditarNfseServicoDto,
  UpdateNfseServicoDto,
  UpsertNfseConfiguracaoDto,
} from './nfse-admin.dto';
import { NfseConfigService } from './nfse-config.service';
import { NfseProntidaoService } from './nfse-prontidao.service';
import { NfseTabelasService } from './nfse-tabelas.service';

const uuid = new ParseUUIDPipe({ version: '4' });

/** Configuração do emissor: leitura para a equipe, escrita só para ADMIN. */
@ApiTags('Clientes NFS-e (Admin)')
@ApiBearerAuth('session-token')
@Controller('admin/clientes/:id/nfse')
@UseGuards(AuthGuard)
@StaffOnly()
export class NfseAdminController {
  constructor(
    private readonly config: NfseConfigService,
    private readonly prontidao: NfseProntidaoService,
    private readonly tabelas: NfseTabelasService,
  ) {}

  @Get('configuracoes')
  @ApiOperation({ summary: 'Configurações fiscais do emissor' })
  listarConfiguracoes(@Param('id', uuid) id: string) {
    return this.config.listarConfiguracoes(id);
  }

  @Put('configuracoes')
  @AdminOnly()
  @ApiOperation({ summary: 'Salvar configuração fiscal do emissor' })
  salvarConfiguracao(
    @Param('id', uuid) id: string,
    @Body() dto: UpsertNfseConfiguracaoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    return this.config.salvarConfiguracao(id, dto, user.id);
  }

  @Get('servicos')
  @ApiOperation({ summary: 'Catálogo de serviços de NFS-e' })
  listarServicos(@Param('id', uuid) id: string) {
    return this.config.listarServicos(id);
  }

  @Post('servicos')
  @AdminOnly()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Cadastrar serviço no catálogo' })
  criarServico(
    @Param('id', uuid) id: string,
    @Body() dto: CreateNfseServicoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    this.tabelas.validarServico(dto);
    return this.config.criarServico(id, dto, user.id);
  }

  @Patch('servicos/:servicoId')
  @AdminOnly()
  @ApiOperation({ summary: 'Homologar ou desativar serviço' })
  atualizarServico(
    @Param('id', uuid) id: string,
    @Param('servicoId', uuid) servicoId: string,
    @Body() dto: UpdateNfseServicoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    return this.config.atualizarServico(id, servicoId, dto, user.id);
  }

  @Put('servicos/:servicoId')
  @AdminOnly()
  @ApiOperation({
    summary: 'Editar dados do serviço',
    description:
      'Substitui os dados do serviço. Notas já confirmadas não mudam. Se o serviço estava homologado e algum dado mudou, a homologação é removida.',
  })
  editarServico(
    @Param('id', uuid) id: string,
    @Param('servicoId', uuid) servicoId: string,
    @Body() dto: EditarNfseServicoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    this.tabelas.validarServico(dto);
    return this.config.editarServico(id, servicoId, dto, user.id);
  }
  @Get('prontidao')
  @ApiOperation({ summary: 'Aptidão fiscal e técnica da empresa' })
  avaliarProntidao(@Param('id', uuid) id: string) {
    return this.prontidao.avaliar(id);
  }
}
