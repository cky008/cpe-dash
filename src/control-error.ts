/**
 * A request the daemon refuses before any router session (`400 VALIDATION_ERROR`). Its own module
 * so the input guards in control-input.ts stay free of Node built-ins for the browser demo.
 */
export class CpeControlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CpeControlValidationError";
  }
}

/** A pre-write identity check lacked information. No command was sent.
 * A different, known router is a conflict, not a reason to wait. */
export class RouterIdentityUnavailableError extends CpeControlValidationError {
  constructor() {
    super("Cannot confirm this router's identity. Refresh and try again.");
    this.name = "RouterIdentityUnavailableError";
  }
}

/**
 * A request the server cannot take as it is (`BAD_PAYLOAD` with its status): a body that is no JSON
 * object, too large or of another type, or a query value that is no integer. Here, beside the
 * validation error, so the readers of the operation registry can throw it in the browser demo too.
 */
export class HttpPayloadError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpPayloadError";
    this.statusCode = statusCode;
  }
}

/** A reset cannot complete while a store still needs the old encryption key. */
export class StorageReloadError extends Error {
  constructor() {
    super("Could not save all encrypted data. Check storage and retry the configuration reload before restarting.");
    this.name = "StorageReloadError";
  }
}

/** A later read revealed a different lock after the first command had already
 * gone out. Report the partial operation and leave the new target alone. */
export class PartialRollbackConflict extends Error {
  constructor(message = "The lock changed during rollback. Check the settings on the router.") {
    super(message);
    this.name = "PartialRollbackConflict";
  }
}
