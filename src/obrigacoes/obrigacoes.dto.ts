import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { TIPOS_OBRIGACAO } from './obrigacoes-catalogo';
import { COMPETENCIA_ISO } from './obrigacoes-competencia';

export const STATUS_PAINEL = [
  'TODOS',
  'PENDENTES',
  'ATRASADAS',
  'COMPLETOS',
] as const;
export const REGIMES_PAINEL = [
  'SIMPLES_NACIONAL',
  'LUCRO_PRESUMIDO',
  'LUCRO_REAL',
  'PF',
] as const;

export class ObrigacoesCompetenciaDto {
  @IsOptional()
  @Matches(COMPETENCIA_ISO, {
    message: 'Competência deve estar no formato AAAA-MM.',
  })
  competencia?: string;
}

export class ObrigacoesPainelDto extends ObrigacoesCompetenciaDto {
  @IsOptional()
  @IsIn(['6', '12'])
  meses?: '6' | '12';

  @IsOptional()
  @IsIn(STATUS_PAINEL)
  status?: (typeof STATUS_PAINEL)[number];

  @IsOptional()
  @IsIn(TIPOS_OBRIGACAO)
  tipo?: string;

  @IsOptional()
  @IsIn(REGIMES_PAINEL)
  regime?: (typeof REGIMES_PAINEL)[number];

  @IsOptional()
  @IsIn(['PF', 'PJ'])
  tipoPessoa?: 'PF' | 'PJ';

  @IsOptional()
  @IsString()
  @MaxLength(160)
  search?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  page?: number;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize?: number;
}
