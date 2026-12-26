import { loadEmployeeIdentifierProtection } from './employee-identifier-protection';

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const configuredKeys = {
  EMPLOYEE_IDENTIFIER_MODE: 'encrypt',
  EMPLOYEE_IDENTIFIER_KEYS: JSON.stringify({ active: key(1), earlier: key(2) }),
  EMPLOYEE_IDENTIFIER_ACTIVE_KEY: 'active',
  EMPLOYEE_IDENTIFIER_LOOKUP_KEY: key(3),
};

describe('employee identifier protection', () => {
  it('stores randomized ciphertext and reproduces the existing presentation mask', () => {
    const protection = loadEmployeeIdentifierProtection(configuredKeys);
    const exact = '000-119-33333';
    const saved = protection.storedValue('tin', exact);
    expect(saved).not.toContain(exact);
    expect(saved).not.toBe(protection.storedValue('tin', exact));
    expect(protection.rawValue('tin', saved)).toBe(exact);
    expect(protection.maskedValue('tin', saved)).toBe('•••• 3333');
    expect(protection.maskedValue('tin', null)).toBeNull();
    expect(protection.maskedValue('tin', '0042')).toBe('••••');
  });

  it('encrypts exact legacy formats, including a manually stored empty string', () => {
    const protection = loadEmployeeIdentifierProtection(configuredKeys);
    const exact = 'Réf.-０９ 0007';
    expect(protection.rawValue('bankAccount', protection.storedValue('bankAccount', exact))).toBe(exact);
    const empty = protection.storedValue('tin', '');
    expect(protection.rawValue('tin', empty)).toBe('');
    expect(protection.maskedValue('tin', empty)).toBeNull();
  });

  it('authenticates the field and hides data when the ciphertext is malformed', () => {
    const protection = loadEmployeeIdentifierProtection(configuredKeys);
    const stored = protection.storedValue('tin', '52930087');
    expect(() => protection.rawValue('sssNumber', stored)).toThrow('could not be decrypted');
    expect(protection.maskedValue('tin', stored + ':broken')).toBe('••••');
    expect(loadEmployeeIdentifierProtection({}).maskedValue('tin', stored)).toBe('••••');
  });

  it('keeps lookup equality through phase changes and encryption key rotation', () => {
    const prep = loadEmployeeIdentifierProtection({ ...configuredKeys, EMPLOYEE_IDENTIFIER_MODE: 'prepare' });
    const encrypt = loadEmployeeIdentifierProtection(configuredKeys);
    const rotated = loadEmployeeIdentifierProtection({ ...configuredKeys, EMPLOYEE_IDENTIFIER_ACTIVE_KEY: 'earlier' });
    const value = '0012-0004';
    expect(prep.storedValue('pagIbig', value)).toBe(value);
    expect(prep.lookupValue('pagIbig', value)).toBe(rotated.lookupValue('pagIbig', value));
    expect(rotated.rawValue('pagIbig', encrypt.storedValue('pagIbig', value))).toBe(value);
    expect(prep.rawValue('pagIbig', encrypt.storedValue('pagIbig', value))).toBe(value);
    expect(prep.lookupValue('pagIbig', value)).not.toBe(prep.lookupValue('tin', value));
    expect(prep.lookupValue('pagIbig', value)).not.toBe(prep.lookupValue('pagIbig', '00120004'));
  });

  it('requires independent, correctly sized storage and lookup keys', () => {
    expect(() => loadEmployeeIdentifierProtection({ EMPLOYEE_IDENTIFIER_MODE: 'encrypt' })).toThrow('not configured correctly');
    expect(() => loadEmployeeIdentifierProtection({ ...configuredKeys, EMPLOYEE_IDENTIFIER_LOOKUP_KEY: key(1) })).toThrow('not configured correctly');
  });
});
