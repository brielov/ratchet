export class RatchetError extends Error {
  override name = "RatchetError";
}

/**
 * Thrown when a migration file fails to execute. That file's transaction was
 * rolled back; the files listed in `applied` were committed before it. The
 * original database error is available as `cause`.
 */
export class MigrationError extends RatchetError {
  override name = "MigrationError";
  readonly migration: string;
  readonly applied: string[];

  constructor(migration: string, applied: string[], message: string, cause: unknown) {
    super(message, { cause });
    this.migration = migration;
    this.applied = applied;
  }
}
