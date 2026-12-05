// No test here talks to SendGrid: the HTTP client is always a fake.

import assert from "node:assert/strict";
import { test } from "node:test";

import { makeConfig, type Config } from "../src/config.ts";
import { AUTOMATED_EMAIL_HEADERS, makeMailer, renderTemplate } from "../src/email.ts";
import type { Logger } from "../src/log.ts";

function config(overrides: Partial<Config> = {}): Config {
  return makeConfig({
    baseDomain: "sandcats.io",
    nameservers: ["ns1.example"],
    soaMailbox: "hostmaster.sandcats.io",
    apexIp: "127.0.0.1",
    dbPath: ":memory:",
    tlsCertPath: "unused",
    tlsKeyPath: "unused",
    emailFrom: "support@sandstorm.io",
    ...overrides,
  });
}

function recordingLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const record = (level: string) => (event: string, fields?: Record<string, unknown>) =>
    lines.push(`${level} ${event} ${JSON.stringify(fields ?? {})}`);
  return { log: { info: record("info"), error: record("error") }, lines };
}

const MAIL = {
  to: "owner@example.com",
  subject: "Recovering your domain name",
  text: "token: SECRETSECRET",
  headers: { ...AUTOMATED_EMAIL_HEADERS },
};

test("without an API key, mail is suppressed and logged without address or body", async () => {
  const { log, lines } = recordingLogger();
  let fetched = false;
  const mailer = makeMailer(config(), log, (async () => {
    fetched = true;
    return new Response();
  }) as typeof fetch);
  await mailer.send(MAIL);
  assert.equal(fetched, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /email\.suppressed/);
  assert.doesNotMatch(lines[0]!, /owner@example\.com|SECRETSECRET/);
});

test("with an API key, mail is posted to SendGrid's v3 API", async () => {
  const { log, lines } = recordingLogger();
  const requests: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;

  await makeMailer(config({ sendgridApiKey: "SG.test" }), log, fakeFetch).send(MAIL);

  assert.equal(requests.length, 1);
  const { url, init } = requests[0]!;
  assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
  assert.equal(init.method, "POST");
  assert.equal((init.headers as Record<string, string>).Authorization, "Bearer SG.test");
  const body = JSON.parse(init.body as string);
  assert.deepEqual(body.personalizations, [{ to: [{ email: "owner@example.com" }] }]);
  assert.deepEqual(body.from, { email: "support@sandstorm.io" });
  assert.equal(body.subject, "Recovering your domain name");
  assert.deepEqual(body.content, [{ type: "text/plain", value: "token: SECRETSECRET" }]);
  assert.deepEqual(body.headers, {
    Precedence: "bulk",
    "Auto-Submitted": "auto-generated",
    "Auto-Response-Suppress": "OOF",
  });
  assert.ok(lines.every((line) => !/owner@example\.com|SECRETSECRET|SG\.test/.test(line)));
});

test("a SendGrid error rejects, without the address in the message", async () => {
  const { log } = recordingLogger();
  const fakeFetch = (async () =>
    new Response('{"errors":[{"message":"bad owner@example.com"}]}', { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(
    makeMailer(config({ sendgridApiKey: "SG.test" }), log, fakeFetch).send(MAIL),
    (err: Error) => /HTTP 400/.test(err.message) && !err.message.includes("owner@"),
  );
});

test("templates from the static directory are filled in", async () => {
  const text = await renderTemplate(config(), "recoveryTokenEmail.txt", {
    hostname: "benb3",
    recoveryToken: "T".repeat(40),
  });
  assert.match(text, /benb3\.sandcats\.io/);
  assert.match(text, new RegExp(`\\n  ${"T".repeat(40)}\\n`));
  assert.doesNotMatch(text, /\{\{/);

  const success = await renderTemplate(config(), "recoverySuccessfulEmail.txt", { hostname: "benb3" });
  assert.match(success, /benb3\.sandcats\.io\./);

  await assert.rejects(renderTemplate(config(), "recoveryTokenEmail.txt", { hostname: "x" }));
});
