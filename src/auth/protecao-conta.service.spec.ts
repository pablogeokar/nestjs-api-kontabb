import { ProtecaoContaService } from './protecao-conta.service';
import { StaffDevicePolicyConfig } from './staff-device-policy.config';

const politica = (env: Record<string, string>) =>
  new StaffDevicePolicyConfig({
    get: (key: string) => env[key],
  } as never);

/** Cada `select` consome o próximo resultado da fila (segurança, depois empresa). */
function banco(...resultados: unknown[][]) {
  const fila = [...resultados];
  return {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve(fila.shift() ?? []),
          }),
        }),
      }),
    },
  } as never;
}

describe('ProtecaoContaService', () => {
  it('staff fora da config e sem coluna: sem desafio', async () => {
    const s = new ProtecaoContaService(banco([]), politica({}));
    expect(await s.etapaDeLogin('u', 'ADMIN')).toBeNull();
  });

  it('staff com protecao_exigida_em entra no desafio mesmo fora da config', async () => {
    const exigida = [{ totp: null, exigidaEm: new Date() }];
    const s = new ProtecaoContaService(banco(exigida), politica({}));
    expect(await s.etapaDeLogin('u', 'COLABORADOR')).toBe('ATIVACAO_TOTP');
    expect(
      await new ProtecaoContaService(
        banco(exigida),
        politica({}),
      ).contaStaffExigida('u', 'COLABORADOR'),
    ).toBe(true);
  });

  it('staff com autenticador ativo recebe a etapa TOTP', async () => {
    const s = new ProtecaoContaService(
      banco([{ totp: 'cifrado', exigidaEm: new Date() }]),
      politica({}),
    );
    expect(await s.etapaDeLogin('u', 'ADMIN')).toBe('TOTP');
  });

  it('CLIENTE com adesões pausadas continua exigindo o TOTP ativo', async () => {
    const s = new ProtecaoContaService(
      banco([{ totp: 'cifrado', exigidaEm: null }], [{ obrigatoria: true }]),
      politica({}),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBe('TOTP');
  });

  it('preserva a ativação obrigatória mesmo com adesões pausadas', async () => {
    const s = new ProtecaoContaService(
      banco([], [{ obrigatoria: true }]),
      politica({}),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBe('ATIVACAO_CLIENTE');
  });

  it('CLIENTE sem proteção e fora de empresa obrigatória: fluxo atual', async () => {
    const s = new ProtecaoContaService(
      banco([], [{ obrigatoria: false }]),
      politica({ CLIENTE_PROTECAO_HABILITADA: 'true' }),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBeNull();
  });

  it('CLIENTE com autenticador ativo recebe TOTP', async () => {
    const s = new ProtecaoContaService(
      banco([{ totp: 'cifrado', exigidaEm: null }]),
      politica({ CLIENTE_PROTECAO_HABILITADA: 'true' }),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBe('TOTP');
  });

  it('CLIENTE de empresa obrigatória sem autenticador recebe ATIVACAO_CLIENTE', async () => {
    const s = new ProtecaoContaService(
      banco([], [{ obrigatoria: true }]),
      politica({ CLIENTE_PROTECAO_HABILITADA: 'true' }),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBe('ATIVACAO_CLIENTE');
  });

  it('CLIENTE sem linha em clientes não é obrigatório', async () => {
    const s = new ProtecaoContaService(
      banco([], []),
      politica({ CLIENTE_PROTECAO_HABILITADA: 'true' }),
    );
    expect(await s.etapaDeLogin('c', 'CLIENTE')).toBeNull();
  });
});
