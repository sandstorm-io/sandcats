// Sending email: recovery tokens and recovery confirmations.
//
// Mail goes through SendGrid's v3 HTTP API. Without an API key (development, tests), emails
// are not sent and a line is logged instead. Neither path ever logs the recipient address or
// the body, since the body of a recovery email contains a secret token.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

export interface Mailer {
  /** Resolves when the mail has been accepted for delivery; rejects otherwise. */
  send(mail: Mail): Promise<void>;
}

const SENDGRID_URL = "https://api.sendgrid.com/v3/mail/send";
/** The installer gives up on a request after 20 seconds; leave room for the rest of it. */
const SENDGRID_TIMEOUT_MS = 10_000;

/**
 * Headers added to every automated email so that vacation auto-responders stay quiet. Copied
 * from legacy register.js; see RFC 3834 and Microsoft's Auto-Response-Suppress.
 */
export const AUTOMATED_EMAIL_HEADERS: Readonly<Record<string, string>> = {
  Precedence: "bulk",
  "Auto-Submitted": "auto-generated",
  "Auto-Response-Suppress": "OOF",
};

/**
 * @param fetchImpl Replaceable for tests, which must never reach SendGrid.
 */
export function makeMailer(config: Config, log: Logger, fetchImpl: typeof fetch = fetch): Mailer {
  if (!config.sendgridApiKey) {
    return {
      async send(mail) {
        log.info("email.suppressed", { subject: mail.subject, reason: "no sendgridApiKey" });
      },
    };
  }

  return {
    async send(mail) {
      const response = await fetchImpl(SENDGRID_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.sendgridApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: mail.to }] }],
          from: { email: config.emailFrom },
          subject: mail.subject,
          content: [{ type: "text/plain", value: mail.text }],
          headers: mail.headers ?? {},
          // Plain-text mail with a secret in it: do not let SendGrid rewrite anything.
          tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
        }),
        signal: AbortSignal.timeout(SENDGRID_TIMEOUT_MS),
      });
      // Drain the body so the connection can be reused. It is not logged: SendGrid's error
      // messages can quote the request, which contains the address.
      await response.arrayBuffer().catch(() => {});
      if (!response.ok) {
        throw new Error(`SendGrid responded with HTTP ${response.status}`);
      }
      log.info("email.sent", { subject: mail.subject });
    },
  };
}

/**
 * Read a template from config.staticDir and fill in `{{ name }}` placeholders. The values we
 * substitute (hostnames and tokens) are plain alphanumerics, so no escaping is needed.
 */
export async function renderTemplate(
  config: Config,
  fileName: string,
  values: Record<string, string>,
): Promise<string> {
  const template = await readFile(join(config.staticDir, fileName), "utf8");
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (placeholder, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`template ${fileName}: no value for ${placeholder}`);
    return value;
  });
}
