// errors.mjs — one error type for every waystone failure. Call sites throw with a string-literal code
// (`fail('claim_lost', ...)`) so the errors table in docs/errors.md can be checked against the source.
export class WaystoneError extends Error {
  constructor(code, message, hint = null, exit = code === 'usage' ? 2 : 1) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exit = exit;
  }
}

export const fail = (code, message, hint = null) => { throw new WaystoneError(code, message, hint); };
export const usage = (message, hint = 'waystone <verb> --help') => { throw new WaystoneError('usage', message, hint); };

// The plain-text and JSON renderings the CLI and the MCP server share.
export const errorText = (e) => `${e.code}: ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}`;
