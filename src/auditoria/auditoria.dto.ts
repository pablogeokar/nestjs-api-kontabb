import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

export class ListarAuditoriaDto {
  @IsOptional()
  @Matches(/^[1-9]\d{0,6}$/)
  page?: string;

  @IsOptional()
  @Matches(/^(?:[1-9]\d?|100)$/)
  pageSize?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(120)
  busca?: string;

  @IsOptional()
  @Matches(/^[A-Z][A-Z_0-9]{0,59}$/)
  entidadeTipo?: string;

  @IsOptional()
  @Matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  inicio?: string;

  @IsOptional()
  @Matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  fim?: string;
}
