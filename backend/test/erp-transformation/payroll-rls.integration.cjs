const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const { Client, Pool } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { defer, firstValueFrom } = require('rxjs');
const { payrollCompanyDatabase, PayrollCompanyScopeInterceptor } = require('../../dist/employees/payroll-company-scope');
const { loadEmployeeIdentifierProtection } = require('../../dist/employees/employee-identifier-protection');

const database = 'olten_payroll_rls_fixture';
const owner = 'fixture_owner';
const applicationRole = 'olten_runtime_login';
const prefix = 'olten-payroll-rls-fixture-';
const scriptDirectory = path.resolve(__dirname, '../../scripts');
const apply = path.join(scriptDirectory, 'apply-payroll-company-rls.sql');
const rollback = path.join(scriptDirectory, 'rollback-payroll-company-rls.sql');
const tables = ['Employee', 'Attendance', 'Payroll', 'Settings'];

async function loopbackPort() {
  const listener = net.createServer();
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function queryRows(connection, table) {
  assert(tables.includes(table));
  return (await connection.query(`SELECT * FROM public."${table}" ORDER BY "id"`)).rows;
}

async function queryTables(connection, list = tables) {
  const rows = [];
  for (const table of list) rows.push(await queryRows(connection, table));
  return rows;
}

async function inScope(connection, company, operation) {
  await connection.query('BEGIN');
  try {
    await connection.query("SELECT set_config('olten.company', $1, true)", [company]);
    return await operation(connection);
  } finally {
    await connection.query('ROLLBACK');
  }
}

test('payroll RLS preserves saved rows and enforces company isolation over a reused connection', async (t) => {
  // Deliberately ignore DATABASE_URL and libpq environment overrides. All writes
  // go to a new local cluster containing only the fixtures below.
  const cleanEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)),
  );
  const run = (command, args, stdio = 'pipe') => execFileSync(command, args, {
    env: cleanEnvironment, encoding: 'utf8', timeout: 30_000, stdio,
  });
  const temporaryDirectory = fs.realpathSync(tmpdir());
  const cluster = fs.mkdtempSync(path.join(temporaryDirectory, prefix));
  const port = await loopbackPort();
  const settings = { host: '127.0.0.1', port, connectionTimeoutMillis: 5_000, ssl: false };
  let ownerClient;
  let pool;
  let runtime;
  try {
    run('initdb', ['-D', cluster, '-U', owner, '-A', 'trust', '-E', 'UTF8']);
    run('pg_ctl', ['-D', cluster, '-l', path.join(cluster, 'test-server.log'), '-o',
      `-p ${port} -c listen_addresses=127.0.0.1`, '-w', 'start'], 'ignore');

    ownerClient = new Client({ ...settings, user: owner, database: 'postgres' });
    await ownerClient.connect();
    const { rows: [identity] } = await ownerClient.query(
      "SELECT current_user AS owner, host(inet_server_addr()) AS address, current_setting('data_directory') AS directory",
    );
    assert.equal(identity.owner, owner);
    assert.equal(identity.address, '127.0.0.1');
    assert.equal(fs.realpathSync(identity.directory), fs.realpathSync(cluster));
    await ownerClient.query('CREATE DATABASE olten_payroll_rls_fixture');
    await ownerClient.end();

    ownerClient = new Client({ ...settings, user: owner, database });
    await ownerClient.connect();
    await ownerClient.query(`
      CREATE ROLE olten_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE olten_runtime_login LOGIN INHERIT NOSUPERUSER NOBYPASSRLS;
      GRANT olten_runtime TO olten_runtime_login;
      CREATE TABLE public."Company" ("id" text PRIMARY KEY, "name" text NOT NULL UNIQUE);
      CREATE TABLE public."Employee" (
        "id" integer PRIMARY KEY, "company" text NOT NULL,
        "tin" text UNIQUE, "sssNumber" text UNIQUE, "philhealth" text UNIQUE,
        "pagIbig" text UNIQUE, "bankAccount" text, "updatedAt" timestamp NOT NULL DEFAULT '2026-01-01'
      );
      CREATE TABLE public."Attendance" (
        "id" integer PRIMARY KEY,
        "employeeId" integer NOT NULL REFERENCES public."Employee"("id"),
        "hours" numeric NOT NULL
      );
      CREATE TABLE public."Payroll" (
        "id" integer PRIMARY KEY,
        "employeeId" integer NOT NULL REFERENCES public."Employee"("id"),
        "netPay" numeric NOT NULL
      );
      CREATE TABLE public."Settings" ("id" integer PRIMARY KEY, "company" text NOT NULL);
      GRANT SELECT ON public."Company", public."Settings" TO olten_runtime;
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        public."Employee", public."Attendance", public."Payroll" TO olten_runtime;
      INSERT INTO public."Company" VALUES ('fixture-a', 'Workspace A'), ('fixture-b', 'Workspace B');
      INSERT INTO public."Employee" VALUES (1, 'Workspace A'), (2, 'Workspace B');
      UPDATE public."Employee" SET tin = '000-123-4567', "bankAccount" = '0000001234' WHERE id=1;
      INSERT INTO public."Attendance" VALUES (11, 1, 7.50), (12, 2, 8.00);
      INSERT INTO public."Payroll" VALUES (21, 1, 10500.00), (22, 2, 9000.00);
      INSERT INTO public."Settings" VALUES (31, 'Global'), (32, 'Workspace A');
    `);

    const snapshots = await queryTables(ownerClient);
    const operate = (script, expectedDatabase = database) => run('psql', [
      '-X', '--no-password', '-h', '127.0.0.1', '-p', String(port), '-U', owner,
      '-d', database, '-v', 'ON_ERROR_STOP=1',
      ...(expectedDatabase ? ['-v', `expected_database=${expectedDatabase}`] : []), '-f', script,
    ]);

    await t.test('requires the exact database and applies without changing pre-existing rows', async () => {
      assert.throws(() => operate(apply, null));
      assert.throws(() => operate(apply, 'different_fixture'));
      assert.equal((await ownerClient.query("SELECT relrowsecurity FROM pg_class WHERE oid='public.\"Employee\"'::regclass")).rows[0].relrowsecurity, false);
      operate(apply);
      operate(apply);
      assert.deepEqual(await queryTables(ownerClient), snapshots);
    });

    pool = new Pool({ ...settings, user: applicationRole, database, max: 1 });
    runtime = await pool.connect();
    const pid = runtime.processID;

    await t.test('fails closed without company scope but leaves global shift settings visible', async () => {
      assert.deepEqual(await queryTables(runtime, tables.slice(0, 3)), [[], [], []]);
      await assert.rejects(runtime.query('INSERT INTO public."Payroll" VALUES (23, 1, 10500)'), { code: '42501' });
      const settingsRows = await queryRows(runtime, 'Settings');
      assert(settingsRows.some(({ company }) => company === 'Global'));
    });

    await t.test('observes only each selected company and resets scope at commit and pool reuse', async () => {
      await runtime.query('BEGIN');
      await runtime.query("SELECT set_config('olten.company', 'Workspace A', true)");
      for (const [index, table] of tables.slice(0, 3).entries()) {
        assert.deepEqual(await queryRows(runtime, table), [snapshots[index][0]]);
      }
      await runtime.query('COMMIT');
      runtime.release();
      runtime = undefined;
      runtime = await pool.connect();
      assert.equal(runtime.processID, pid);
      assert.deepEqual(await queryRows(runtime, 'Employee'), []);
      await inScope(runtime, 'Workspace B', async (connection) => {
        for (const [index, table] of tables.slice(0, 3).entries()) {
          assert.deepEqual(await queryRows(connection, table), [snapshots[index][1]]);
        }
      });
      assert.deepEqual(await queryRows(runtime, 'Payroll'), []);
    });

    await t.test('blocks cross-company inserts and ownership changes while allowing scoped writes', async () => {
      for (const sql of [
        `INSERT INTO public."Employee" VALUES (3, 'Workspace B')`,
        'INSERT INTO public."Attendance" VALUES (13, 2, 7)',
        'INSERT INTO public."Payroll" VALUES (23, 2, 1000)',
        `UPDATE public."Employee" SET "company" = 'Workspace B' WHERE "id" = 1`,
        'UPDATE public."Attendance" SET "employeeId" = 2 WHERE "id" = 11',
        'UPDATE public."Payroll" SET "employeeId" = 2 WHERE "id" = 21',
      ]) {
        await assert.rejects(inScope(runtime, 'Workspace A', (connection) => connection.query(sql)), { code: '42501' });
      }
      await inScope(runtime, 'Workspace A', async (connection) => {
        const other = await connection.query('DELETE FROM public."Payroll" WHERE "id" = 22');
        assert.equal(other.rowCount, 0);
        const edited = await connection.query('UPDATE public."Attendance" SET "hours" = 8 WHERE "id" = 11');
        assert.equal(edited.rowCount, 1);
        const created = await connection.query('INSERT INTO public."Payroll" VALUES (23, 1, 10500)');
        assert.equal(created.rowCount, 1);
      });
      assert.deepEqual(await queryTables(ownerClient), snapshots);
    });

    await t.test('binds concurrent application requests and preserves scoped Prisma transactions', async () => {
      const prisma = new PrismaClient({ datasourceUrl: `postgresql://${applicationRole}@127.0.0.1:${port}/${database}?connection_limit=2` });
      const scoped = payrollCompanyDatabase(prisma);
      const interceptor = new PayrollCompanyScopeInterceptor();
      const request = (company, operation) => firstValueFrom(interceptor.intercept({
        switchToHttp: () => ({ getRequest: () => ({ payrollCompany: company }) }),
      }, { handle: () => defer(operation) }));
      try {
        const [first, second] = await Promise.all([
          request('Workspace A', () => scoped.employee.findMany({ select: { id: true } })),
          request('Workspace B', () => scoped.$transaction((tx) =>
            tx.payroll.findMany({ select: { id: true } }), { isolationLevel: 'Serializable' })),
        ]);
        assert.deepEqual(first, [{ id: 1 }]);
        assert.deepEqual(second, [{ id: 22 }]);
        assert.deepEqual(await scoped.employee.findMany({ select: { id: true } }), []);
      } finally {
        await prisma.$disconnect();
      }
    });

    await t.test('restores prior access on rollback without changing rows', async () => {
      operate(rollback);
      operate(rollback);
      assert.deepEqual(await queryTables(runtime), snapshots);
    });

    await t.test('backfills encrypted identifiers without changing stored payroll or employee timestamps', async () => {
      operate(path.resolve(scriptDirectory, '../prisma/migrations/20261226000000_employee_identifier_lookup/migration.sql'));
      const keys = {
        EMPLOYEE_IDENTIFIER_KEYS: JSON.stringify({ fixture: Buffer.alloc(32, 17).toString('base64url') }),
        EMPLOYEE_IDENTIFIER_ACTIVE_KEY: 'fixture',
        EMPLOYEE_IDENTIFIER_LOOKUP_KEY: Buffer.alloc(32, 18).toString('base64url'),
      };
      const protect = (mode, action) => JSON.parse(execFileSync(process.execPath, [
        path.join(scriptDirectory, 'protect-employee-identifiers.cjs'), action, database,
      ], { env: { ...cleanEnvironment, ...keys, EMPLOYEE_IDENTIFIER_MODE: mode,
        DATABASE_URL: `postgresql://${owner}@127.0.0.1:${port}/${database}` }, encoding: 'utf8' }));
      assert.equal(protect('prepare', '--apply').updatedRows, 1);
      assert.equal(protect('encrypt', '--apply').plaintextValues, 0);
      assert.equal(protect('encrypt', '--apply').updatedRows, 0);
      const original = snapshots[0][0];
      const [encrypted] = await queryRows(ownerClient, 'Employee');
      const codec = loadEmployeeIdentifierProtection({ ...keys, EMPLOYEE_IDENTIFIER_MODE: 'encrypt' });
      assert.notEqual(encrypted.tin, original.tin);
      assert.equal(codec.rawValue('tin', encrypted.tin), original.tin);
      assert.equal(codec.rawValue('bankAccount', encrypted.bankAccount), original.bankAccount);
      assert.deepEqual(encrypted.updatedAt, original.updatedAt);
      assert.deepEqual(await queryTables(ownerClient, tables.slice(1)), snapshots.slice(1));
      operate(path.join(scriptDirectory, 'enforce-employee-identifier-encryption.sql'));
      await assert.rejects(ownerClient.query('UPDATE public."Employee" SET "bankAccount" = $1 WHERE id=1', ['123456']), { code: '23514' });
    });
  } finally {
    runtime?.release();
    await pool?.end();
    await ownerClient?.end();
    if (fs.existsSync(path.join(cluster, 'postmaster.pid'))) {
      run('pg_ctl', ['-D', cluster, '-m', 'fast', '-w', 'stop']);
    }
    const resolvedCluster = fs.realpathSync(cluster);
    assert.equal(path.dirname(resolvedCluster), temporaryDirectory);
    assert(path.basename(resolvedCluster).startsWith(prefix));
    fs.rmSync(resolvedCluster, { recursive: true, force: true });
  }
});
