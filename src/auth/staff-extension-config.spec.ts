import { StaffExtensionConfig } from './staff-extension-config';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);

function criar(valor: string | undefined) {
  return new StaffExtensionConfig({ get: () => valor } as never);
}

describe('StaffExtensionConfig', () => {
  it('lista vazia ou ausente não aceita nenhum ID', () => {
    expect(criar(undefined).isAllowed(A)).toBe(false);
    expect(criar('').isAllowed(A)).toBe(false);
  });

  it('aceita só os IDs listados, ignorando espaços', () => {
    const config = criar(` ${A} , ${B} `);
    expect(config.isAllowed(A)).toBe(true);
    expect(config.isAllowed(B)).toBe(true);
    expect(config.isAllowed('c'.repeat(32))).toBe(false);
  });
});
