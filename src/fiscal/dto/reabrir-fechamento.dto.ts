import { ApiProperty } from '@nestjs/swagger';
import { IsUUID, Matches } from 'class-validator';

export class ReabrirFechamentoDto {
  @ApiProperty({ format: 'uuid', description: 'ID do cliente.' })
  @IsUUID('4')
  clienteId: string;

  @ApiProperty({ example: '2026-10', description: 'Competência AAAA-MM.' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'Informe a competência no formato AAAA-MM.',
  })
  competencia: string;
}
