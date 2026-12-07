import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
  NFSE_PERFIS_FISCAIS,
  NFSE_RETENCOES_ISS,
  type NfseAmbiente,
  type NfsePerfilFiscal,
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

  @ApiProperty({ enum: NFSE_PERFIS_FISCAIS })
  @IsIn(NFSE_PERFIS_FISCAIS)
  perfil_fiscal!: NfsePerfilFiscal;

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

  @ApiProperty({ description: 'Município emissor (IBGE, 7 dígitos)' })
  @Matches(/^\d{7}$/)
  municipio_emissao_ibge!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9A-Za-z./-]{2,20}$/)
  inscricao_municipal?: string | null;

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

  @ApiProperty({ description: 'Fonte/base legal e responsável pela revisão' })
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  fonte!: string;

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

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  fonte!: string;
}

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
