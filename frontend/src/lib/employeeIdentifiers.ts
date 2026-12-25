const employeeIdentifierFields = ['bankAccount', 'tin', 'sssNumber', 'philhealth', 'pagIbig'] as const;

type EmployeeIdentifierField = typeof employeeIdentifierFields[number];
type EmployeeIdentifierDraft = Record<EmployeeIdentifierField, string>;
export type SavedEmployeeIdentifiers = Record<EmployeeIdentifierField, string | null>;

export const emptyEmployeeIdentifiers: EmployeeIdentifierDraft = {
  bankAccount: '',
  tin: '',
  sssNumber: '',
  philhealth: '',
  pagIbig: '',
};

const identifierMask = '••••';
const maskedIdentifierPattern = /^••••(?: [0-9]{4})?$/;

export function readMaskedEmployeeIdentifiers(employee: Partial<Record<EmployeeIdentifierField, unknown>>): SavedEmployeeIdentifiers {
  const masked: SavedEmployeeIdentifiers = {
    bankAccount: null,
    tin: null,
    sssNumber: null,
    philhealth: null,
    pagIbig: null,
  };
  for (const field of employeeIdentifierFields) {
    const value = employee[field];
    if (typeof value === 'string' && value.trim()) {
      masked[field] = maskedIdentifierPattern.test(value) ? value : identifierMask;
    }
  }
  return masked;
}

export function getEmployeeIdentifierChanges(draft: EmployeeIdentifierDraft): Partial<EmployeeIdentifierDraft> {
  const changes: Partial<EmployeeIdentifierDraft> = {};
  for (const field of employeeIdentifierFields) {
    const value = draft[field].trim();
    if (value && !maskedIdentifierPattern.test(value)) changes[field] = value;
  }
  return changes;
}
