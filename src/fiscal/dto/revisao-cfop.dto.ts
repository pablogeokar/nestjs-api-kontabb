import {
  ApiProperty,
  ApiPropertyOptional,
  IntersectionType,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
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

/** Filtros da fila, reaproveitados na seleção por filtros do lote. */
export class FiltrosRevisaoCfopDto {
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

  @ApiPropertyOptional({
    description:
      'ID de um item do recorte: traz os itens equivalentes (produto, NCM, CFOP do XML, sentido e contraparte).',
  })
  @IsOptional()
  @IsUUID('4')
  semelhanteA?: string;

  @ApiPropertyOptional({ description: 'Código do produto no emissor (exato)' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  codigoProduto?: string;

  @ApiPropertyOptional({ description: 'CNPJ/CPF da contraparte (exato)' })
  @IsOptional()
  @Matches(/^[0-9A-Z]{11,14}$/)
  contraparte?: string;
}

export class QueryRevisaoCfopDto extends IntersectionType(
  RecorteRevisaoCfopDto,
  FiltrosRevisaoCfopDto,
) {
  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  page?: string;

  @ApiPropertyOptional({ example: '25' })
  @IsOptional()
  @IsString()
  pageSize?: string;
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

  @ApiPropertyOptional({
    description:
      'Grava também regras para notas futuras dos mesmos produtos dos mesmos fornecedores (automáticas quando o contexto permite; substituem a regra ativa diferente).',
  })
  @IsOptional()
  @IsBoolean()
  reaplicarFuturos?: boolean;
}

/** Produto da fila agrupada (fornecedor + código + NCM + CFOP do XML + sentido). */
export class ChaveGrupoRevisaoDto {
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Matches(/^[0-9A-Z]{11,14}$/)
  contraparte!: string | null;

  @ApiProperty() @IsString() @MaxLength(120) codigoProduto!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Matches(/^\d{2,8}$/)
  ncm!: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Matches(/^\d{4}$/)
  cfopXml!: string | null;

  @ApiProperty({ enum: ['ENTRADA', 'SAIDA'] })
  @IsIn(['ENTRADA', 'SAIDA'])
  tipoOperacao!: string;
}

export class PreviaLoteRevisaoCfopDto extends RecorteRevisaoCfopDto {
  @ApiProperty({ example: '1102', description: 'CFOP de destino do lote' })
  @Matches(/^\d{4}$/)
  cfop!: string;

  @ApiPropertyOptional({ description: 'Justificativa única do lote' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  justificativa?: string;

  @ApiPropertyOptional({
    description:
      'Seleção por IDs. Informe `itemIds` ou `filtros`, não os dois.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @IsUUID('4', { each: true })
  itemIds?: string[];

  @ApiPropertyOptional({
    description: 'Seleção por todos os itens dos filtros, menos `excluidos`.',
    type: FiltrosRevisaoCfopDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FiltrosRevisaoCfopDto)
  filtros?: FiltrosRevisaoCfopDto;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @IsUUID('4', { each: true })
  excluidos?: string[];

  @ApiPropertyOptional({
    description:
      'Seleção por produtos da fila agrupada, dentro de `filtros` (opcional).',
    type: [ChaveGrupoRevisaoDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ChaveGrupoRevisaoDto)
  grupos?: ChaveGrupoRevisaoDto[];

  @ApiPropertyOptional({
    description:
      'Com `filtros`: produtos da fila agrupada tirados do conjunto.',
    type: [ChaveGrupoRevisaoDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ChaveGrupoRevisaoDto)
  gruposExcluidos?: ChaveGrupoRevisaoDto[];
}

export class AplicarLoteRevisaoCfopDto {
  @ApiProperty({ description: 'ID da prévia aprovada' })
  @IsUUID('4')
  previaId!: string;

  @ApiProperty({
    description:
      'Chave de idempotência gerada pela tela para esta confirmação. Repetir com a mesma chave devolve o resultado original.',
  })
  @Matches(/^[A-Za-z0-9-]{16,64}$/)
  chaveIdempotencia!: string;

  @ApiPropertyOptional({
    description:
      'Grava também regras para notas futuras dos mesmos produtos dos mesmos fornecedores (automáticas quando o contexto permite; substituem a regra ativa diferente).',
  })
  @IsOptional()
  @IsBoolean()
  reaplicarFuturos?: boolean;
}

export class SimularDecisaoFuturaDto {
  @ApiProperty() @IsUUID('4') clienteId!: string;

  @ApiProperty({ description: 'Item corrigido que serve de referência' })
  @IsUUID('4')
  itemId!: string;

  @ApiPropertyOptional({ description: 'CFOP de destino; padrão: o do item' })
  @IsOptional()
  @Matches(/^\d{4}$/)
  cfop?: string;

  @ApiProperty({ enum: ['SUGERIR', 'AUTOMATICO'] })
  @IsIn(['SUGERIR', 'AUTOMATICO'])
  modo!: 'SUGERIR' | 'AUTOMATICO';

  @ApiProperty({ description: 'Data fiscal de início (AAAA-MM-DD)' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dataInicio!: string;
}

export class CriarDecisaoFuturaDto extends SimularDecisaoFuturaDto {
  @ApiPropertyOptional({ description: 'Observação opcional da ativação' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  justificativa?: string;

  @ApiPropertyOptional({
    description: 'Substitui a versão ativa com os mesmos critérios',
  })
  @IsOptional()
  @IsBoolean()
  substituirAtiva?: boolean;

  @ApiPropertyOptional({ description: 'Lote que originou a decisão' })
  @IsOptional()
  @IsUUID('4')
  loteId?: string;
}

export class PausarDecisaoFuturaDto {
  @ApiProperty() @IsUUID('4') clienteId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  motivo?: string;
}

export class NovaVersaoDecisaoFuturaDto {
  @ApiProperty() @IsUUID('4') clienteId!: string;

  @ApiPropertyOptional() @IsOptional() @Matches(/^\d{4}$/) cfop?: string;

  @ApiProperty({ enum: ['SUGERIR', 'AUTOMATICO'] })
  @IsIn(['SUGERIR', 'AUTOMATICO'])
  modo!: 'SUGERIR' | 'AUTOMATICO';

  @ApiProperty() @Matches(/^\d{4}-\d{2}-\d{2}$/) dataInicio!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  justificativa?: string;
}

export class ListarDecisoesFuturasDto {
  @ApiProperty() @IsUUID('4') clienteId!: string;
}
