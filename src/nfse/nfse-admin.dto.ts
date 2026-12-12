import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  NFSE_AMBIENTES,
  NFSE_RETENCOES_ISS,
  type NfseAmbiente,
  type NfseRetencaoIss,
} from './nfse.constants';
import { VERSOES_SERIALIZAVEIS } from './dps/nfse-artefatos';

const DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;

export class UpsertNfseConfiguracaoDto {
  @ApiProperty({ enum: NFSE_AMBIENTES })
  @IsIn(NFSE_AMBIENTES)
  ambiente!: NfseAmbiente;

  @ApiProperty({ enum: VERSOES_SERIALIZAVEIS, example: '1.02' })
  @IsIn(VERSOES_SERIALIZAVEIS)
  versao_leiaute!: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'Empresa é MEI. O cadastro registra só SIMPLES_NACIONAL; o perfil fiscal é derivado do regime do cadastro.',
  })
  @IsOptional()
  @IsBoolean()
  optante_mei?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'regApTribSN: 1 = SN; 2 = federais SN e ISSQN fora; 3 = ambos fora. Obrigatório para ME/EPP.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3)
  regime_apuracao_sn?: number | null;

  @ApiPropertyOptional({
    default: false,
    description:
      'Cancelamento direto pela API permitido pela regra municipal aprovada.',
  })
  @IsOptional()
  @IsBoolean()
  cancelamento_direto?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'Orientação exibida quando o cancelamento direto não está disponível.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  orientacao_cancelamento?: string | null;

  @ApiProperty({ description: 'Série aprovada (1 a 5 dígitos)' })
  @Matches(/^\d{1,5}$/)
  serie!: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999999999999999)
  numero_inicial?: number;

  @ApiProperty({ example: '2026-12-07' })
  @Matches(DATA_ISO)
  vigencia_inicio!: string;

  /** Opcional: sem valor, a API registra o administrador que salvou. */
  @ApiPropertyOptional({ description: 'Observação de origem (opcional)' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  fonte?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  evidencia_homologacao?: string | null;
}

export class CreateNfseServicoDto {
  @ApiProperty({ enum: NFSE_AMBIENTES })
  @IsIn(NFSE_AMBIENTES)
  ambiente!: NfseAmbiente;

  @ApiProperty({ example: '010101', description: 'cTribNac, 6 dígitos' })
  @Matches(/^\d{6}$/)
  codigo_tributacao_nacional!: string;

  @ApiPropertyOptional({ nullable: true, description: 'cTribMun, 3 dígitos' })
  @IsOptional()
  @Matches(/^\d{3}$/)
  codigo_tributacao_municipal?: string | null;

  @ApiPropertyOptional({ nullable: true, description: 'NBS, 9 dígitos' })
  @IsOptional()
  @Matches(/^\d{9}$/)
  codigo_nbs?: string | null;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  descricao!: string;

  @ApiPropertyOptional({ nullable: true, example: '2.00' })
  @IsOptional()
  @Matches(/^(100(\.00?)?|\d{1,2}(\.\d{1,2})?)$/)
  aliquota_iss?: string | null;

  @ApiPropertyOptional({ enum: NFSE_RETENCOES_ISS })
  @IsOptional()
  @IsIn(NFSE_RETENCOES_ISS)
  retencao_iss?: NfseRetencaoIss;

  @ApiPropertyOptional({ nullable: true, description: 'CST do IBS/CBS' })
  @IsOptional()
  @Matches(/^\d{3}$/)
  ibscbs_cst?: string | null;

  @ApiPropertyOptional({ nullable: true, description: 'cClassTrib do IBS/CBS' })
  @IsOptional()
  @Matches(/^\d{6}$/)
  ibscbs_class_trib?: string | null;

  @ApiPropertyOptional({ nullable: true, description: 'cIndOp (Anexo VII)' })
  @IsOptional()
  @Matches(/^\d{6}$/)
  ibscbs_ind_op?: string | null;

  @ApiProperty({ example: '2026-12-07' })
  @Matches(DATA_ISO)
  vigencia_inicio!: string;

  /** Opcional: sem valor, a API registra o administrador que cadastrou. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  fonte?: string;
}

/**
 * Edição dos dados do serviço (substituição completa). O ambiente não muda:
 * para outro ambiente, cadastre um serviço novo.
 */
export class EditarNfseServicoDto extends OmitType(CreateNfseServicoDto, [
  'ambiente',
] as const) {}
export class UpdateNfseServicoDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  homologado?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  ativo?: boolean;
}
