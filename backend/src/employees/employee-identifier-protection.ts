import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';

export const employeeIdentifierFields = [
  'tin',
  'sssNumber',
  'philhealth',
  'pagIbig',
  'bankAccount',
] as const;

export type EmployeeIdentifierField = (typeof employeeIdentifierFields)[number];

export const employeeIdentifierLookups = {
  tin: 'tinLookup',
  sssNumber: 'sssNumberLookup',
  philhealth: 'philhealthLookup',
  pagIbig: 'pagIbigLookup',
} as const;

export type EmployeeIdentifierLookup =
  (typeof employeeIdentifierLookups)[keyof typeof employeeIdentifierLookups];

const ENVELOPE_PREFIX = 'olten:employee:v1:';
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

const invalidConfiguration = () =>
  new Error('Employee identifier protection is not configured correctly.');

const unreadableIdentifier = () =>
  new Error('A stored employee identifier could not be decrypted.');

function decodeBase64Url(value: string): Buffer | undefined {
  const decoded = Buffer.from(value, 'base64url');
  return decoded.toString('base64url') === value ? decoded : undefined;
}

function readKey(value: unknown): Buffer {
  if (typeof value !== 'string') throw invalidConfiguration();
  const key = decodeBase64Url(value);
  if (key?.length !== KEY_BYTES) throw invalidConfiguration();
  return key;
}

export const isEncryptedEmployeeIdentifier = (value: string) =>
  value.startsWith(ENVELOPE_PREFIX);

function identifierContext(field: EmployeeIdentifierField, keyId: string) {
  return Buffer.from(`${ENVELOPE_PREFIX}${keyId}:${field}`, 'utf8');
}

export function loadEmployeeIdentifierProtection(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.EMPLOYEE_IDENTIFIER_MODE ?? 'off';
  if (mode !== 'off' && mode !== 'prepare' && mode !== 'encrypt') {
    throw invalidConfiguration();
  }

  const keyring = new Map<string, Buffer>();
  const activeKeyId = env.EMPLOYEE_IDENTIFIER_ACTIVE_KEY ?? '';
  let lookupKey: Buffer | undefined;
  if (mode !== 'off') {
    let configuredKeys: unknown;
    try {
      configuredKeys = JSON.parse(env.EMPLOYEE_IDENTIFIER_KEYS ?? 'null');
    } catch {
      throw invalidConfiguration();
    }
    if (!configuredKeys || typeof configuredKeys !== 'object' || Array.isArray(configuredKeys)) {
      throw invalidConfiguration();
    }

    for (const [id, value] of Object.entries(configuredKeys)) {
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw invalidConfiguration();
      keyring.set(id, readKey(value));
    }
    const configuredLookupKey = readKey(env.EMPLOYEE_IDENTIFIER_LOOKUP_KEY);
    if (!keyring.has(activeKeyId) || [...keyring.values()].some((key) => key.equals(configuredLookupKey))) {
      throw invalidConfiguration();
    }
    lookupKey = configuredLookupKey;
  }

  function rawValue(field: EmployeeIdentifierField, value: string): string {
    if (!isEncryptedEmployeeIdentifier(value)) return value;

    const [keyId, iv, tag, ciphertext, ...rest] = value.slice(ENVELOPE_PREFIX.length).split(':');
    const key = keyring.get(keyId);
    const nonce = iv && decodeBase64Url(iv);
    const authTag = tag && decodeBase64Url(tag);
    const payload = ciphertext !== undefined && decodeBase64Url(ciphertext);
    if (!key || !nonce || nonce.length !== NONCE_BYTES || !authTag || authTag.length !== TAG_BYTES || !payload || rest.length) {
      throw unreadableIdentifier();
    }

    try {
      const decipher = createDecipheriv(ENCRYPTION_ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(identifierContext(field, keyId));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
    } catch {
      throw unreadableIdentifier();
    }
  }

  function storedValue(field: EmployeeIdentifierField, value: string): string {
    if (mode !== 'encrypt') return value;

    const key = keyring.get(activeKeyId);
    if (!key) throw invalidConfiguration();
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ENCRYPTION_ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(identifierContext(field, activeKeyId));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return ENVELOPE_PREFIX + [activeKeyId, nonce, cipher.getAuthTag(), ciphertext].map(
      (part) => typeof part === 'string' ? part : part.toString('base64url'),
    ).join(':');
  }

  function lookupValue(field: Exclude<EmployeeIdentifierField, 'bankAccount'>, value: string) {
    if (!lookupKey) throw invalidConfiguration();
    return createHmac('sha256', lookupKey)
      .update(`olten:employee-lookup:v1:${field}:`, 'utf8')
      .update(value, 'utf8')
      .digest('base64url');
  }

  function maskedValue(field: EmployeeIdentifierField, stored: string | null): string | null {
    if (!stored?.trim()) return null;
    try {
      const raw = rawValue(field, stored);
      if (!raw.trim()) return null;
      const digits = raw.replace(/\D/g, '');
      return digits.length > 4 ? `•••• ${digits.slice(-4)}` : '••••';
    } catch {
      return '••••';
    }
  }

  return { mode, rawValue, storedValue, lookupValue, maskedValue };
}
