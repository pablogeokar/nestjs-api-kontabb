import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { AdminOnly } from '../auth/roles.decorator';
import { ListarAuditoriaDto } from './auditoria.dto';
import { AuditoriaService } from './auditoria.service';

@ApiTags('Auditoria')
@ApiBearerAuth('session-token')
@Controller('admin/auditoria')
@UseGuards(AuthGuard)
@AdminOnly()
export class AuditoriaController {
  constructor(private readonly auditoria: AuditoriaService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Listar eventos de auditoria' })
  listar(@Query() query: ListarAuditoriaDto) {
    return this.auditoria.listar(query);
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Consultar um evento de auditoria' })
  async obter(@Param('id', new ParseUUIDPipe()) id: string) {
    return { data: await this.auditoria.obter(id) };
  }
}
