// What the SDK throws: a code that does not change, a message that says what
// to do about it, and the facts of the case (image, port, path, logs...).

export class JerboaError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause && { cause: details.cause });
    this.name = "JerboaError";
    this.code = code;
    const { cause, ...facts } = details;
    Object.assign(this, facts);
  }
}

const TEXT = ["code", "message", "stack"];

/** An error as what crosses to another thread, and back. */
export function pack(error) {
  if (error instanceof JerboaError) return { ...error, message: error.message };
  return { code: "INTERNAL", message: error?.message ?? String(error), stack: error?.stack };
}
export function unpack(packed) {
  const facts = Object.fromEntries(Object.entries(packed).filter(([k]) => !TEXT.includes(k) && k !== "name"));
  const error = new JerboaError(packed.code, packed.message, facts);
  if (packed.stack) error.stack = packed.stack;
  return error;
}
