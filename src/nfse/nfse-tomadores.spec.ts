import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CnpjLookupFailure } from '../clientes/cnpj-lookup.service';
import { NfseTomadoresService } from './nfse-tomadores.service';

const CLIENTE = '11111111-1111-4111-8111-111111111111';
const CNPJ = '45723174000110';
const CPF = '52998224725';

function montar(opcoes: {
  historico?: Record<string, unknown>[];
  cadastro?: { nome: string }[];
  receita?: () => Promise<unknown>;
}) {
  const execute = jest.fn().mockResolvedValue(opcoes.historico ?? []);
  const limit = jest.fn().mockResolvedValue(opcoes.cadastro ?? []);
  const select = jest.fn(() => ({
    from: () => ({ where: () => ({ limit }) }),
  }));
  const lookup = jest.fn(
    opcoes.receita ??
      (() => Promise.reject(new CnpjLookupFailure('NOT_FOUND'))),
  );
  const consume = jest.fn().mockResolvedValue(undefined);
  const service = new NfseTomadoresService(
    { db: { execute, select } } as never,
    { lookup } as never,
    { consume } as never,
    { warn: jest.fn() } as never,
  );
  return { service, execute, select, lookup, consume };
}

describe('NfseTomadoresService', () => {
  beforeAll(() => {
    process.env.NFSE_AMBIENTE = 'SIMULACAO';
  });

  it('prefere o histórico da empresa e não consulta cadastro nem Receita', async () => {
    const { service, select, lookup } = montar({
      historico: [
        {
          tipo: 'CNPJ',
          documento: CNPJ,
          nome: 'Tomador Antigo',
          email: 'a@b.com',
          notas: 3,
          ultima: '2026-11-01T00:00:00Z',
        },
      ],
    });
    const r = await service.consultarDocumento(CLIENTE, 'u1', CNPJ);
    expect(r).toMatchObject({
      origem: 'HISTORICO',
      nome: 'Tomador Antigo',
      email: 'a@b.com',
      notas: 3,
    });
    expect(select).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('usa só o nome do cadastro Kontabb, sem e-mail', async () => {
    const { service, lookup } = montar({ cadastro: [{ nome: 'Pessoa X' }] });
    const r = await service.consultarDocumento(CLIENTE, 'u1', CPF);
    expect(r).toEqual({
      tipo: 'CPF',
      documento: CPF,
      nome: 'Pessoa X',
      email: null,
      origem: 'CADASTRO',
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('nunca envia CPF para consulta externa', async () => {
    const { service, lookup } = montar({});
    await expect(
      service.consultarDocumento(CLIENTE, 'u1', CPF),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('consulta a Receita para CNPJ desconhecido e trata indisponibilidade', async () => {
    const ok = montar({
      receita: () => Promise.resolve({ company_name: 'Empresa Pública' }),
    });
    await expect(
      ok.service.consultarDocumento(CLIENTE, 'u1', CNPJ),
    ).resolves.toMatchObject({ origem: 'RECEITA', nome: 'Empresa Pública' });
    expect(ok.consume).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'nfse:tomador-cnpj-externo:usuario:u1' }),
    );

    const fora = montar({
      receita: () => Promise.reject(new CnpjLookupFailure('UNAVAILABLE')),
    });
    await expect(
      fora.service.consultarDocumento(CLIENTE, 'u1', CNPJ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('recusa documento inválido antes de qualquer consulta', async () => {
    const { service, execute, consume } = montar({});
    for (const doc of ['123', '11111111111', '45723174000111']) {
      await expect(
        service.consultarDocumento(CLIENTE, 'u1', doc),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(execute).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });
});
