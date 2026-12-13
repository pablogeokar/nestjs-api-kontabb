import { StaffSecurityAdminService } from './staff-security-admin.service';

describe('StaffSecurityAdminService (validação sem banco)', () => {
  const database = {
    db: {
      transaction: jest.fn(() => Promise.reject(new Error('não deve gravar'))),
    },
  };
  const service = new StaffSecurityAdminService(
    database as never,
    {} as never,
    {} as never,
    { info: jest.fn(), warn: jest.fn() } as never,
  );
  const base = {
    email: 'a@b.c',
    operador: 'op',
    justificativa: 'motivo',
    simular: false,
    finalidade: 'ATIVACAO_TOTP' as const,
  };

  it.each([0, 1441, 1.5, Number.NaN])(
    'recusa validade %p antes de tocar o banco',
    async (validadeMinutos) => {
      await expect(
        service.emitirConvite({ ...base, validadeMinutos }),
      ).rejects.toMatchObject({ code: 'VALIDADE_INVALIDA' });
      expect(database.db.transaction).not.toHaveBeenCalled();
    },
  );

  it('exige executor e justificativa', async () => {
    await expect(
      service.emitirConvite({ ...base, operador: ' ' }),
    ).rejects.toMatchObject({ code: 'OPERADOR_OBRIGATORIO' });
    await expect(
      service.recuperarAutenticador({ ...base, justificativa: '' }),
    ).rejects.toMatchObject({ code: 'JUSTIFICATIVA_OBRIGATORIA' });
    expect(database.db.transaction).not.toHaveBeenCalled();
  });
});
