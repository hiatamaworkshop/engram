// Node's fetch reports every transport failure as "fetch failed" and puts
// the real reason (ECONNRESET, UND_ERR_SOCKET, "other side closed", ...)
// on err.cause. Logging only err.message hides it. See C13 in the ledger.

const MAX_DEPTH = 5;

/** One line: the message followed by each cause's code and message. */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; cur != null && depth < MAX_DEPTH; depth++) {
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      parts.push(code ? `${String(code)}: ${cur.message}` : cur.message);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(" <- ");
}

/** describeError plus the outermost stack, for console.error. */
export function describeErrorWithStack(err: unknown): string {
  const line = describeError(err);
  const stack = err instanceof Error && err.stack ? err.stack.split("\n").slice(1).join("\n") : "";
  return stack ? `${line}\n${stack}` : line;
}
