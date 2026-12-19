import { Transform, Type } from 'class-transformer';
import {
  Equals,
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
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class LoginDto {
  @ApiProperty({
    description:
      'E-mail do usuário (ou identificador@kontabb.local para clientes)',
  })
  @IsString()
  email: string;

  @ApiProperty({ description: 'Senha' })
  @IsString()
  password: string;
}

export class ForgotPasswordDto {
  @IsString()
  @MaxLength(254)
  email: string;
}
export class ResetPasswordDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token: string;
  @IsString()
  @MinLength(6)
  @MaxLength(128)
  @Matches(/\p{L}/u)
  newPassword: string;
}

export class ChangePasswordDto {
  @ApiProperty({ description: 'Senha atual' })
  @IsString()
  currentPassword: string;

  @ApiProperty({ description: 'Nova senha (mín 6 caracteres)', minLength: 6 })
  @IsString()
  @MinLength(6)
  @MaxLength(128)
  @Matches(/\p{L}/u)
  newPassword: string;
}
export class IniciarAtivacaoDto {
  @ApiProperty({
    description: 'Convite operacional de ativação do autenticador',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  convite: string;
}
export class ConfirmarAtivacaoDto {
  @ApiProperty({ description: 'Código de 6 dígitos do autenticador' })
  @IsString()
  @Matches(/^\d{6}$/)
  codigo: string;
  @ApiPropertyOptional({ description: 'Nome do navegador (até 80 caracteres)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  nomeNavegador?: string;
  @ApiProperty({ description: 'Confirma o cadastro deste navegador' })
  @IsBoolean()
  confirmarNavegador: boolean;
}
export class SolicitarNavegadorClienteDto {
  @ApiPropertyOptional({ description: 'Nome do navegador (até 80 caracteres)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  nomeNavegador?: string;
}

export class VerificarMfaDto {
  @ApiProperty({ description: 'Código de 6 dígitos do autenticador' })
  @IsString()
  @Matches(/^\d{6}$/)
  codigo: string;
  @ApiPropertyOptional({
    description: 'Convite operacional de cadastro de navegador',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  conviteNavegador?: string;
  @ApiPropertyOptional({ description: 'Nome do navegador (até 80 caracteres)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  nomeNavegador?: string;
  @ApiPropertyOptional({ description: 'Confirma o cadastro deste navegador' })
  @IsOptional()
  @IsBoolean()
  confirmarNavegador?: boolean;
  @ApiPropertyOptional({
    description:
      'Código de recuperação do CLIENTE (XXXX-XXXX-XXXX), só em navegador novo',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{12,20}$/)
  codigoRecuperacao?: string;
}
export class ConcluirSolicitacaoDto {
  @ApiPropertyOptional({
    description: 'Convite de navegador (verificação extra do ADMIN)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  conviteVerificacao?: string;
}
export class ReautenticarDto {
  @ApiProperty({ description: 'Código de 6 dígitos do autenticador' })
  @IsString()
  @Matches(/^\d{6}$/)
  codigo: string;
}
export class AprovarSolicitacaoDto {
  @ApiProperty({ description: 'Código de verificação exibido ao solicitante' })
  @IsString()
  @MaxLength(20)
  codigoVerificacao: string;
}
export class ListarNavegadoresDto {
  @ApiPropertyOptional({ enum: ['STAFF', 'CLIENTE'], default: 'STAFF' })
  @IsOptional()
  @IsIn(['STAFF', 'CLIENTE'])
  papel?: 'STAFF' | 'CLIENTE';

  @ApiPropertyOptional({ description: 'Busca por nome ou e-mail' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  busca?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 500, default: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limite?: number;
}
export class AutorizarPareamentoDto {
  @ApiProperty({ description: 'ID da extensão do Chrome (32 letras a-p)' })
  @IsString()
  @Matches(/^[a-p]{32}$/)
  extensaoId: string;

  @ApiProperty({
    description: 'base64url(sha256(verificador)), 43 caracteres',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  desafio: string;
}

export class ResgatarPareamentoDto {
  @ApiProperty({ description: 'Código de uso único recebido do painel' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  codigo: string;

  @ApiProperty({ description: 'Verificador de 32 bytes em base64url' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  verificador: string;
}

export class AbrirProtecaoClienteDto {
  @ApiProperty({ description: 'Senha atual do cliente' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  senha: string;
}
export class CodigoEmailClienteDto {
  @ApiProperty({ description: 'Código recebido por e-mail (XXXX-XXXX)' })
  @IsString()
  @Matches(/^[A-Za-z0-9\s-]{8,12}$/)
  codigoEmail: string;
}
export class ConfirmarProtecaoClienteDto {
  @ApiProperty({ description: 'Código de 6 dígitos do autenticador' })
  @IsString()
  @Matches(/^\d{6}$/)
  codigo: string;
  @ApiPropertyOptional({ description: 'Nome do navegador (até 80 caracteres)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  nomeNavegador?: string;
}
export class DefinirProtecaoObrigatoriaDto {
  @ApiProperty({ description: 'Proteção obrigatória para a empresa' })
  @IsBoolean()
  obrigatoria: boolean;
}

export class ResetarSegurancaClienteDto {
  @ApiProperty({
    description: 'Justificativa do reset (10 a 300 caracteres)',
    minLength: 10,
    maxLength: 300,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(10)
  @MaxLength(300)
  justificativa: string;

  @ApiProperty({
    description: 'Confirma que a identidade foi conferida por telefone',
  })
  @Equals(true)
  confirmoIdentidadePorTelefone: boolean;
}

export class NaoFuiEuDto {
  @ApiProperty({ description: 'Token do link "não fui eu"' })
  @IsString()
  @MaxLength(200)
  token: string;
}
