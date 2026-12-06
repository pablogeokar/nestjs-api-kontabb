import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  MOTIVOS_ITEM_FISCAL,
  type MotivoItemFiscal,
} from '../services/motivos-item-fiscal';

/** Empresa, competência e intervalo de emissão que definem a fila. */
export class RecorteRevisaoCfopDto {
  @ApiProperty({ description: 'ID da empresa' })
  @IsUUID('4')
  clienteId!: string;

  @ApiProperty({ description: 'Competência (AAAA-MM)', example: '2026-10' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'Competência inválida. Use o formato AAAA-MM.',
  })
  competencia!: string;

  @ApiProperty({
    description:
      'Início do intervalo de emissão, inclusivo (AAAA-MM-DD). Usa a data de emissão fiscal; sem ela, o dia UTC do timestamp de emissão.',
    example: '2026-10-01',
  })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'Data inicial inválida. Use o formato AAAA-MM-DD.',
  })
  dataInicio!: string;

  @ApiProperty({
    description: 'Fim do intervalo de emissão, inclusivo (AAAA-MM-DD).',
    example: '2026-10-31',
  })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'Data final inválida. Use o formato AAAA-MM-DD.',
  })
  dataFim!: string;
}

export class QueryRevisaoCfopDto extends RecorteRevisaoCfopDto {
  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  page?: string;

  @ApiPropertyOptional({ example: '25' })
  @IsOptional()
  @IsString()
  pageSize?: string;

  @ApiPropertyOptional({ description: 'CFOP do XML', example: '5102' })
  @IsOptional()
  @Matches(/^\d{4}$/)
  cfopXml?: string;

  @ApiPropertyOptional({ description: 'CFOP atual gravado', example: '1949' })
  @IsOptional()
  @Matches(/^\d{4}$/)
  cfop?: string;

  @ApiPropertyOptional({ description: 'NCM exato', example: '85044010' })
  @IsOptional()
  @Matches(/^\d{2,8}$/)
  ncm?: string;

  @ApiPropertyOptional({ enum: MOTIVOS_ITEM_FISCAL })
  @IsOptional()
  @IsIn(MOTIVOS_ITEM_FISCAL)
  motivo?: MotivoItemFiscal;

  @ApiPropertyOptional({
    enum: ['ENTRADA', 'SAIDA'],
    description: 'Sentido para o declarante',
  })
  @IsOptional()
  @IsIn(['ENTRADA', 'SAIDA'])
  tipoOperacao?: 'ENTRADA' | 'SAIDA';

  @ApiPropertyOptional({ description: 'Código ou descrição do produto' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  produto?: string;

  @ApiPropertyOptional({ description: 'Número da nota' })
  @IsOptional()
  @Matches(/^\d{1,9}$/)
  numeroDocumento?: string;

  @ApiPropertyOptional({ enum: ['ELEGIVEIS', 'BLOQUEADOS'] })
  @IsOptional()
  @IsIn(['ELEGIVEIS', 'BLOQUEADOS'])
  elegibilidade?: 'ELEGIVEIS' | 'BLOQUEADOS';
}

export class CorrigirCfopRevisaoDto extends RecorteRevisaoCfopDto {
  @ApiProperty({ example: '1102', description: 'CFOP escriturado de destino' })
  @Matches(/^\d{4}$/)
  cfop!: string;

  @ApiProperty({
    description:
      'Versão do item exibida na fila (`versao`). A gravação é recusada se o item mudou.',
  })
  @IsString()
  @MaxLength(64)
  versao!: string;

  @ApiPropertyOptional({ description: 'Justificativa da correção' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  motivo?: string;
}
