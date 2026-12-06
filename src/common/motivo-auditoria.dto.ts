import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class MotivoAuditoriaDto {
  @ApiPropertyOptional({
    description: 'Justificativa para o registro de auditoria',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  motivo?: string;
}
