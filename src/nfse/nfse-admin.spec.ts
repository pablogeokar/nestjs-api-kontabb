import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ROLES_KEY } from '../auth/roles.decorator';
import {
  CreateNfseServicoDto,
  UpsertNfseConfiguracaoDto,
} from './nfse-admin.dto';
import { NfseAdminController } from './nfse-admin.controller';
import { ambienteDaImplantacao } from './nfse.constants';

const proto = NfseAdminController.prototype;
const roles = (handler: keyof NfseAdminController) =>
  Reflect.getMetadata(ROLES_KEY, proto[handler]) as string[];

describe('NfseAdminController', () => {
  it('restringe escritas a ADMIN e deixa leituras para a equipe', () => {
    for (const h of [
      'salvarConfiguracao',
      'criarServico',
      'atualizarServico',
    ] as const) {
      expect(roles(h)).toEqual(['ADMIN']);
    }
    expect(Reflect.getMetadata(ROLES_KEY, NfseAdminController)).toEqual([
      'ADMIN',
      'COLABORADOR',
    ]);
    expect(roles('listarConfiguracoes')).toBeUndefined();
  });
});

describe('DTOs de NFS-e', () => {
  const config = {
    ambiente: 'SIMULACAO',
    versao_leiaute: '1.01',
    perfil_fiscal: 'SIMPLES_ME_EPP',
    municipio_emissao_ibge: '2927408',
    serie: '1',
    vigencia_inicio: '2026-12-07',
    fonte: 'Contabilidade',
  };
  it('aceita configuração válida e rejeita campos inválidos', async () => {
    expect(
      await validate(plainToInstance(UpsertNfseConfiguracaoDto, config)),
    ).toHaveLength(0);
    for (const ruim of [
      { ambiente: 'TESTE' },
      { serie: '123456' },
      { municipio_emissao_ibge: '123' },
      { perfil_fiscal: 'X' },
    ]) {
      const erros = await validate(
        plainToInstance(UpsertNfseConfiguracaoDto, { ...config, ...ruim }),
      );
      expect(erros.length).toBeGreaterThan(0);
    }
  });
  it('preserva zeros à esquerda e valida o código do serviço', async () => {
    const base = {
      ambiente: 'SIMULACAO',
      codigo_tributacao_nacional: '010101',
      descricao: 'Serviço',
      vigencia_inicio: '2026-12-07',
      fonte: 'Contabilidade',
    };
    expect(
      await validate(plainToInstance(CreateNfseServicoDto, base)),
    ).toHaveLength(0);
    for (const ruim of [
      { codigo_tributacao_nacional: '10101' },
      { aliquota_iss: '101' },
      { codigo_nbs: '12' },
    ]) {
      expect(
        (
          await validate(
            plainToInstance(CreateNfseServicoDto, { ...base, ...ruim }),
          )
        ).length,
      ).toBeGreaterThan(0);
    }
  });
});

describe('ambiente da implantação', () => {
  const original = process.env.NFSE_AMBIENTE;
  afterEach(() => {
    if (original === undefined) delete process.env.NFSE_AMBIENTE;
    else process.env.NFSE_AMBIENTE = original;
  });
  it('cai em SIMULACAO quando ausente ou desconhecido', () => {
    delete process.env.NFSE_AMBIENTE;
    expect(ambienteDaImplantacao()).toBe('SIMULACAO');
    process.env.NFSE_AMBIENTE = 'producao ';
    expect(ambienteDaImplantacao()).toBe('SIMULACAO');
    process.env.NFSE_AMBIENTE = 'PRODUCAO';
    expect(ambienteDaImplantacao()).toBe('PRODUCAO');
  });
});
