// Logging. One line per event on stdout, which systemd's journal timestamps and stores.
//
// Email addresses are never logged.

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

function format(level: string, event: string, fields?: Record<string, unknown>): string {
  let line = `${level} ${event}`;
  for (const [key, value] of Object.entries(fields ?? {})) {
    const text = value instanceof Error ? (value.stack ?? value.message) : String(value);
    line += ` ${key}=${/^[\w.:@/-]*$/.test(text) && text !== "" ? text : JSON.stringify(text)}`;
  }
  return line;
}

export const consoleLogger: Logger = {
  info: (event, fields) => console.log(format("info", event, fields)),
  error: (event, fields) => console.error(format("error", event, fields)),
};

/** Discards everything. For tests. */
export const nullLogger: Logger = { info: () => {}, error: () => {} };
