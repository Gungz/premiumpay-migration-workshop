export class AppError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(400, 'VALIDATION_ERROR', message);
  }
}

export class NotFoundError extends AppError {
  constructor(what: string, id: string) {
    super(404, 'NOT_FOUND', `${what} ${id} not found`);
  }
}

/** Business-rule conflict (e.g. paying a cancelled policy). Never retried. */
export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT') {
    super(409, code, message);
  }
}

/** Optimistic-concurrency failure (CAS mismatch / version mismatch). Safe to retry the whole operation. */
export class ConcurrencyError extends ConflictError {
  constructor(message: string) {
    super(message, 'CONCURRENT_MODIFICATION');
  }
}

/** Insert of a key that already exists (Couchbase DocumentExists / MongoDB E11000). */
export class DuplicateKeyError extends ConcurrencyError {
  key: string;
  constructor(key: string) {
    super(`document ${key} already exists`);
    this.key = key;
  }
}

export class LockedError extends AppError {
  constructor(what: string, id: string) {
    super(409, 'RESOURCE_LOCKED', `${what} ${id} is locked by another worker`);
  }
}

export class UnprocessableError extends AppError {
  constructor(code: string, message: string) {
    super(422, code, message);
  }
}

/** Retry an optimistic read-modify-write a few times on ConcurrencyError (never on business conflicts). */
export async function withConflictRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ConcurrencyError)) throw e;
      last = e;
      await new Promise((r) => setTimeout(r, 5 * (i + 1) + Math.floor(Math.random() * 10)));
    }
  }
  throw last;
}
