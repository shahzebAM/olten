const { Client } = require('pg');
const {
  employeeIdentifierFields,
  employeeIdentifierLookups,
  isEncryptedEmployeeIdentifier,
  loadEmployeeIdentifierProtection,
} = require('../dist/employees/employee-identifier-protection');

const pageSize = 100;
const columns = [...employeeIdentifierFields, ...Object.values(employeeIdentifierLookups)];
const projection = columns.map((column) => `"${column}"`).join(', ');
const assignments = columns.map((column, index) => `"${column}" = $${index + 2}`).join(', ');

async function runPage(client, protection, after, apply) {
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    await client.query('SET LOCAL row_security = off');
    await client.query("SET LOCAL lock_timeout = '3s'");
    const { rows } = await client.query(`
      SELECT id, ${projection}
      FROM public."Employee"
      WHERE id > $1
      ORDER BY id
      LIMIT $2
      ${apply ? 'FOR UPDATE' : ''}
    `, [after, pageSize]);

    const counts = { plaintextValues: 0, unpreparedLookups: 0, updatedRows: 0 };
    for (const row of rows) {
      const proposed = { ...row };
      for (const field of employeeIdentifierFields) {
        const stored = row[field];
        const raw = stored === null ? null : protection.rawValue(field, stored);
        const encrypted = stored !== null && isEncryptedEmployeeIdentifier(stored);
        if (stored !== null && !encrypted) {
          counts.plaintextValues += 1;
          if (apply && protection.mode === 'encrypt') {
            proposed[field] = protection.storedValue(field, raw);
            if (protection.rawValue(field, proposed[field]) !== raw) {
              throw new Error('A ciphertext round trip failed.');
            }
          }
        }

        if (field !== 'bankAccount') {
          const column = employeeIdentifierLookups[field];
          const lookup = raw === null ? null : protection.lookupValue(field, raw);
          if (lookup !== row[column]) {
            counts.unpreparedLookups += 1;
            if (apply && protection.mode === 'encrypt') {
              throw new Error('The lookup preparation must complete before encryption.');
            }
            proposed[column] = lookup;
          }
        }
      }

      if (apply && columns.some((column) => proposed[column] !== row[column])) {
        // A raw update preserves the employee's normal application edit timestamp.
        const result = await client.query(`
          UPDATE public."Employee" SET ${assignments} WHERE id = $1
          RETURNING ${projection}
        `, [row.id, ...columns.map((column) => proposed[column])]);
        if (result.rowCount !== 1 || columns.some((column) => result.rows[0][column] !== proposed[column])) {
          throw new Error('A stored identifier update failed verification.');
        }
        counts.updatedRows += 1;
      }
    }

    await client.query('COMMIT');
    return { after: rows.at(-1)?.id ?? after, rows: rows.length, ...counts };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function inspectOrApply(client, protection, apply) {
  let after = 0;
  const totals = { rows: 0, plaintextValues: 0, unpreparedLookups: 0, updatedRows: 0 };
  for (;;) {
    const page = await runPage(client, protection, after, apply);
    after = page.after;
    for (const key of Object.keys(totals)) totals[key] += page[key];
    if (page.rows < pageSize) return totals;
  }
}

async function main() {
  const [action, expectedDatabase, ...rest] = process.argv.slice(2);
  if (!['--check', '--apply'].includes(action) || !expectedDatabase || rest.length) {
    throw new Error('Expected --check or --apply followed by the exact database name.');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const protection = loadEmployeeIdentifierProtection();
  if (protection.mode === 'off') throw new Error('Select the preparation or encryption phase.');

  const connection = new URL(process.env.DATABASE_URL);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(connection.hostname);
  if (decodeURIComponent(connection.pathname.slice(1)) !== expectedDatabase) {
    throw new Error('The database does not match the requested target.');
  }

  const client = new Client({
    connectionString: connection.toString(),
    connectionTimeoutMillis: 10000,
    statement_timeout: 20000,
    application_name: 'olten_employee_identifier_protection',
  });
  await client.connect();
  try {
    const metadata = await client.query(`
      SELECT current_database() AS name, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()
    `);
    if (metadata.rows[0]?.name !== expectedDatabase || (!loopback && !metadata.rows[0].ssl)) {
      throw new Error('The target database or connection transport could not be verified.');
    }

    const before = await inspectOrApply(client, protection, false);
    const apply = action === '--apply';
    if (apply && protection.mode === 'encrypt' && before.unpreparedLookups) {
      throw new Error('The lookup preparation must complete before encryption.');
    }
    const changed = apply ? await inspectOrApply(client, protection, true) : null;
    const final = apply ? await inspectOrApply(client, protection, false) : before;
    const complete = final.unpreparedLookups === 0 && (protection.mode !== 'encrypt' || final.plaintextValues === 0);
    console.log(JSON.stringify({ phase: protection.mode, ...final, updatedRows: changed?.updatedRows ?? 0, complete }));
    if (!complete) process.exitCode = 2;
  } finally {
    await client.end();
  }
}

main().catch(() => {
  console.error('Employee identifier protection stopped. Check database access, the migration, configured keys and phase. Re-running a completed batch is safe.');
  process.exitCode = 1;
});
