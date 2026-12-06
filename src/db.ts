/**
 * The Prisma client, as a process-wide singleton.
 *
 * Two things this file is careful about:
 *
 *   - `tsx watch` re-evaluates modules on every save. Without the globalThis
 *     latch each reload opens a fresh connection pool and Postgres runs out of
 *     connections after a dozen edits.
 *   - The generated client is a build artifact. Nothing here depends on a
 *     generated model delegate, so this module still typechecks before
 *     `prisma generate` has run.
 */

import { PrismaClient } from "@prisma/client";

export type { PrismaClient };

/** Whatever the generated client accepts, without naming its internal types. */
export type PrismaClientOptions = NonNullable<ConstructorParameters<typeof PrismaClient>[0]>;

const GLOBAL_KEY = "__cloudAgentPrisma" as const;

type PrismaGlobal = typeof globalThis & { [GLOBAL_KEY]?: PrismaClient };

const globalRef = globalThis as PrismaGlobal;

export interface PrismaFactoryOptions {
  /** Defaults to query logging off, warnings and errors on. */
  readonly verbose?: boolean;
  readonly options?: PrismaClientOptions;
}

export function createPrismaClient(factoryOptions: PrismaFactoryOptions = {}): PrismaClient {
  const log = factoryOptions.verbose ? ["query", "warn", "error"] : ["warn", "error"];
  return new PrismaClient({ log, ...factoryOptions.options } as PrismaClientOptions);
}

/**
 * The shared client. Created on first call and reused for the life of the
 * process (and across `tsx watch` reloads).
 */
export function getPrisma(factoryOptions: PrismaFactoryOptions = {}): PrismaClient {
  globalRef[GLOBAL_KEY] ??= createPrismaClient(factoryOptions);
  return globalRef[GLOBAL_KEY];
}

/**
 * Open the pool eagerly so a bad DATABASE_URL fails at boot rather than on the
 * first request. Returns the connected client.
 */
export async function connectPrisma(factoryOptions: PrismaFactoryOptions = {}): Promise<PrismaClient> {
  const prisma = getPrisma(factoryOptions);
  await prisma.$connect();
  return prisma;
}

/**
 * Close the pool. Idempotent, and safe to call when no client was ever built,
 * which is what shutdown needs when boot failed half-way.
 */
export async function disconnectPrisma(): Promise<void> {
  const prisma = globalRef[GLOBAL_KEY];
  if (prisma === undefined) return;
  delete globalRef[GLOBAL_KEY];
  await prisma.$disconnect();
}
