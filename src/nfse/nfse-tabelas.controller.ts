import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { StaffOnly } from '../auth/roles.decorator';
import { NfseTabelasService } from './nfse-tabelas.service';

/** Consulta às tabelas oficiais da NFS-e (somente leitura, equipe). */
@ApiTags('Clientes NFS-e (Admin)')
@ApiBearerAuth('session-token')
@Controller('admin/nfse/tabelas')
@UseGuards(AuthGuard)
@StaffOnly()
export class NfseTabelasController {
  constructor(private readonly tabelas: NfseTabelasService) {}

  @Get()
  @ApiOperation({ summary: 'Fontes e versões das tabelas oficiais' })
  fontes() {
    return { data: this.tabelas.fontes() };
  }

  @Get('sugestoes/:codigo')
  @ApiOperation({
    summary: 'Sugestões de NBS, cIndOp e cClassTrib para o serviço',
    description:
      'Correlação do Anexo VIII (material oficial em elaboração). A contabilidade confirma cada código.',
  })
  sugestoes(@Param('codigo') codigo: string) {
    return this.tabelas.sugestoes(codigo);
  }

  @Get(':tabela')
  @ApiOperation({ summary: 'Buscar códigos em uma tabela oficial' })
  buscar(
    @Param('tabela') tabela: string,
    @Query('busca') busca?: string,
    @Query('cst') cst?: string,
  ) {
    return this.tabelas.buscar(tabela, busca, {
      cst: /^\d{3}$/.test(cst ?? '') ? cst : undefined,
    });
  }
}
