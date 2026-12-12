import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class NfseTomadorDto {
  @ApiPropertyOptional({ enum: ['CPF', 'CNPJ'] })
  @IsIn(['CPF', 'CNPJ'])
  tipo!: 'CPF' | 'CNPJ';

  @ApiPropertyOptional({ description: 'Somente dígitos' })
  @Matches(/^\d{11}$|^\d{14}$/)
  documento!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  nome!: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(80)
  email?: string;
}

/** Campos editáveis do rascunho. Completude é exigida só na confirmação. */
export class SalvarRascunhoDto {
  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  competencia?: string;

  @ApiPropertyOptional({ type: NfseTomadorDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => NfseTomadorDto)
  tomador?: NfseTomadorDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID('4')
  servico_id?: string;

  @ApiPropertyOptional({ description: 'Discriminação do serviço' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  descricao?: string;

  @ApiPropertyOptional({ example: '1500.00' })
  @IsOptional()
  @Matches(/^\d{1,13}(\.\d{1,2})?$/)
  valor_servico?: string;
}

export class AtualizarRascunhoDto extends SalvarRascunhoDto {
  @ApiPropertyOptional({ description: 'Revisão lida pelo cliente' })
  @IsInt()
  @Min(1)
  revisao!: number;
}

export class EmitirNfseDto {
  @ApiPropertyOptional({ description: 'Revisão revisada pelo usuário' })
  @IsInt()
  @Min(1)
  revisao!: number;

  @ApiPropertyOptional({
    description: 'Obrigatório em produção: confirma efeito fiscal real',
  })
  @IsOptional()
  @IsBoolean()
  confirmo_operacao_real?: boolean;
}

export class CancelarNfseDto {
  @ApiPropertyOptional({
    enum: ['1', '2', '9'],
    description: '1 erro na emissão; 2 serviço não prestado; 9 outros',
  })
  @IsIn(['1', '2', '9'])
  motivo_codigo!: '1' | '2' | '9';

  @IsString()
  @MinLength(15)
  @MaxLength(255)
  motivo!: string;

  @IsOptional()
  @IsBoolean()
  confirmo_operacao_real?: boolean;
}
