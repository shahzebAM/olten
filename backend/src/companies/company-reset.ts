import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { Actor } from '../phase3/phase3.shared';
import {
  COMPANY_RESET_TABLES,
  getCompanyResetCounts,
  resetCompanyData,
} from './company-reset-data';

const RESET_ACTION = 'COMPANY_TRANSACTIONS_CLEARED';
const PREVIEW_LIFETIME_MS = 10 * 60 * 1000;
const PASSWORD_ATTEMPT_LIMIT = 5;
const passwordAttempts = new Map<
  number,
  { count: number; expiresAt: number }
>();
const previewSecret =
  process.env.SESSION_SECRET || process.env.JWT_SECRET || randomBytes(32);

type Company = { id: string; name: string };
type Counts = Awaited<ReturnType<typeof getCompanyResetCounts>>;
type Preview = {
  resetId: string;
  actorId: number;
  company: Company;
  counts: Counts;
  expiresAt: number;
};

function requireSuperAdmin(actor: Actor | undefined): Actor {
  if (!actor)
    throw new UnauthorizedException('A verified session is required.');
  if (actor.role !== 'Super Admin')
    throw new ForbiddenException('Only a Super Admin can clear transactions.');
  return actor;
}

function validateTarget(company: Company | null | undefined, header: unknown) {
  if (!company) throw new NotFoundException('This workspace is unavailable.');
  if (header !== company.name)
    throw new BadRequestException(
      'The selected workspace does not match the request.',
    );
  return company;
}

function signPreview(value: string) {
  return createHmac('sha256', previewSecret)
    .update('olten:company-reset-preview:v1:')
    .update(value)
    .digest();
}

function encodePreview(data: Preview) {
  const value = Buffer.from(JSON.stringify(data)).toString('base64url');
  return value + '.' + signPreview(value).toString('base64url');
}

function requirePreview(token: unknown, companyId: string, actorId: number) {
  const stale = () =>
    new ConflictException(
      'This reset preview expired or changed. Open a new preview.',
    );
  if (typeof token !== 'string' || token.length > 4096) throw stale();
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!match) throw stale();
  const actual = Buffer.from(match[2], 'base64url');
  const expected = signPreview(match[1]);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw stale();
  const preview = JSON.parse(
    Buffer.from(match[1], 'base64url').toString('utf8'),
  ) as Preview;
  if (
    preview.actorId !== actorId ||
    preview.company.id !== companyId ||
    preview.expiresAt <= Date.now()
  )
    throw stale();
  return preview;
}

export async function previewCompanyReset(
  prisma: PrismaClient,
  companyId: string,
  companyHeader: unknown,
  session: Actor | undefined,
) {
  const actor = requireSuperAdmin(session);
  const preview = await prisma.$transaction(
    async (tx): Promise<Preview> => {
      const company = validateTarget(
        await tx.company.findUnique({
          where: { id: companyId },
          select: { id: true, name: true },
        }),
        companyHeader,
      );
      return {
        company,
        actorId: actor.id,
        resetId: randomUUID(),
        counts: await getCompanyResetCounts(tx, company.name),
        expiresAt: Date.now() + PREVIEW_LIFETIME_MS,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    company: preview.company.name,
    counts: preview.counts,
    previewToken: encodePreview(preview),
  };
}

function readResetRequest(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BadRequestException(
      'Both password entries and a reset preview are required.',
    );
  const { password, confirmPassword, previewToken } = body as Record<
    string,
    unknown
  >;
  if (
    typeof password !== 'string' ||
    !password ||
    password.length > 1024 ||
    typeof confirmPassword !== 'string' ||
    !confirmPassword ||
    confirmPassword.length > 1024
  )
    throw new BadRequestException('Enter your current password twice.');
  if (password !== confirmPassword)
    throw new BadRequestException('The two password entries must match.');
  return { password, previewToken };
}

async function confirmPassword(
  prisma: PrismaClient,
  actorId: number,
  password: string,
) {
  const now = Date.now();
  for (const [id, attempt] of passwordAttempts)
    if (attempt.expiresAt <= now) passwordAttempts.delete(id);
  const attempt = passwordAttempts.get(actorId) ?? {
    count: 0,
    expiresAt: now + PREVIEW_LIFETIME_MS,
  };
  if (attempt.count >= PASSWORD_ATTEMPT_LIMIT)
    throw new HttpException(
      'Too many password attempts. Wait ten minutes before trying again.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  attempt.count += 1;
  passwordAttempts.set(actorId, attempt);
  const admin = await prisma.admin.findUnique({
    where: { id: actorId },
    select: { password: true, role: true, status: true },
  });
  if (
    admin?.role !== 'Super Admin' ||
    admin.status !== 'Active' ||
    !(await bcrypt.compare(password, admin.password))
  )
    throw new ForbiddenException(
      'The current Super Admin password could not be verified.',
    );
  passwordAttempts.delete(actorId);
  return admin.password;
}

export async function clearCompanyTransactions(
  prisma: PrismaClient,
  companyId: string,
  companyHeader: unknown,
  session: Actor | undefined,
  body: unknown,
) {
  const actor = requireSuperAdmin(session);
  const { password, previewToken } = readResetRequest(body);
  const preview = requirePreview(previewToken, companyId, actor.id);
  validateTarget(preview.company, companyHeader);
  const verifiedHash = await confirmPassword(prisma, actor.id, password);
  const result = {
    company: preview.company.name,
    resetId: preview.resetId,
    counts: preview.counts,
  };

  try {
    return await prisma.$transaction(
      async (tx) => {
        // Older workflows write to several ERP tables without a shared advisory
        // lock. Take the same write-conflicting locks for every reset, without
        // waiting on ongoing transactions or blocking ordinary reads.
        const resetLocks = Prisma.raw(
          COMPANY_RESET_TABLES.map((table) => `"${table}"`).join(', '),
        );
        await tx.$executeRaw`LOCK TABLE ${resetLocks} IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        const [admin] = await tx.$queryRaw<
          { username: string; password: string; role: string; status: string }[]
        >`SELECT username, password, role, status FROM "Admin" WHERE id = ${actor.id} FOR SHARE NOWAIT`;
        if (
          admin?.role !== 'Super Admin' ||
          admin.status !== 'Active' ||
          admin.password !== verifiedHash
        )
          throw new ForbiddenException(
            'Your Super Admin credentials changed. Sign in again.',
          );
        const [workspace] = await tx.$queryRaw<
          Company[]
        >`SELECT id, name FROM "Company" WHERE id = ${companyId} FOR SHARE NOWAIT`;
        const company = validateTarget(workspace, companyHeader);

        const previous = await tx.erpAuditLog.findUnique({
          where: { id: preview.resetId },
          select: {
            company: true,
            actorId: true,
            action: true,
            entityId: true,
          },
        });
        if (
          previous?.action === RESET_ACTION &&
          previous.company === company.name &&
          previous.entityId === company.id &&
          previous.actorId === actor.id
        )
          return result;
        const currentCounts = await getCompanyResetCounts(tx, company.name);
        const keys = Object.keys(currentCounts) as (keyof Counts)[];
        if (
          previous ||
          keys.some((key) => currentCounts[key] !== preview.counts[key])
        )
          throw new ConflictException(
            'Company records changed after the preview. Open a new preview.',
          );

        const [{ transactionId }] = await tx.$queryRaw<
          { transactionId: string }[]
        >`SELECT pg_current_xact_id()::text AS "transactionId"`;
        await tx.erpAuditLog.create({
          data: {
            id: preview.resetId,
            company: company.name,
            actorId: actor.id,
            actor: admin.username,
            action: RESET_ACTION,
            entityType: 'Company',
            entityId: company.id,
            details: { transactionId, counts: currentCounts },
          },
        });
        await tx.$executeRaw`SELECT set_config('olten.company_reset_audit_id', ${preview.resetId}, true)`;
        await resetCompanyData(tx, company.name, {
          ...actor,
          username: admin.username,
        });
        return result;
      },
      { maxWait: 5000, timeout: 30000 },
    );
  } catch (error) {
    const failure = error as { code?: string; meta?: { code?: string } };
    const sqlState =
      failure?.meta?.code ??
      (error instanceof Prisma.PrismaClientUnknownRequestError
        ? /PostgresError\s*\{\s*code: "([0-9A-Z]{5})"/.exec(error.message)?.[1]
        : undefined);
    if (
      ['P2028', 'P2034', 'P2024'].includes(failure?.code ?? '') ||
      ['55P03', '40001', '40P01'].includes(sqlState ?? '')
    )
      throw new ConflictException(
        'A workspace operation is in progress. Open a new preview and try again.',
      );
    if (
      failure?.code === 'P2003' ||
      ['23001', '23503'].includes(sqlState ?? '')
    )
      throw new ConflictException(
        'Linked records prevented the reset. The company data was preserved.',
      );
    throw error;
  }
}
