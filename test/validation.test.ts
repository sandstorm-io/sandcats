import assert from "node:assert/strict";
import { test } from "node:test";

import {
  generateRecoveryToken,
  hasValidHyphens,
  isBlockedHostname,
  RECOVERY_TOKEN_LIFETIME_SECONDS,
  RecoveryRateLimiter,
  recoveryTokenMatches,
  responseFromFormFailure,
  validateAcmeChallenge,
  validateRecover,
  validateRegister,
  validateSendRecoveryToken,
  validateUpdate,
  type Lookups,
  type RawForm,
} from "../src/validation.ts";

const KEY_A = "a".repeat(40);
const KEY_B = "b".repeat(40);
const TOKEN = "abcdefghijabcdefghijabcdefghijabcdefghij";

function form(fields: Record<string, string>, pubkey = KEY_A, ipAddress = "1.2.3.4"): RawForm {
  return { fields: new URLSearchParams(fields), pubkey, ipAddress };
}

function lookups(hostnames: string[] = [], pubkeys: string[] = []): Lookups {
  return {
    hostnameInUse: (h) => hostnames.includes(h),
    pubkeyInUse: (p) => pubkeys.includes(p),
  };
}

const IN_USE_TEXT =
  "This hostname is already in use. Type help if you need to recover access, or pick a new one.";
const NO_CERT_TEXT = "Your client is misconfigured. You need to provide a client certificate.";
const KEY_TAKEN_TEXT =
  "There is already a domain registered with this sandcats key. If you are re-installing, you can skip the Sandcats configuration process.";

test("register: a good request passes, with the hostname lowercased and trimmed", () => {
  const result = validateRegister(
    form({ rawHostname: " Ben-B2 ", email: "benb@benb.org" }),
    lookups(),
  );
  assert.equal(result.errors, null);
  assert.deepEqual(result.values, {
    rawHostname: "ben-b2",
    email: "benb@benb.org",
    pubkey: KEY_A,
    ipAddress: "1.2.3.4",
  });
});

test("register: hostname format and length", () => {
  const check = (rawHostname: string) =>
    validateRegister(form({ rawHostname, email: "a@b.org" }), lookups()).errors?.rawHostname;
  assert.deepEqual(check(""), { required: true });
  assert.deepEqual(check("has.dot"), { "Invalid format": true });
  assert.deepEqual(check("has_underscore"), { "Invalid format": true });
  assert.deepEqual(check("a b"), { "Invalid format": true });
  assert.deepEqual(check("a".repeat(21)), { maxLength: true });
  assert.equal(check("a".repeat(20)), undefined);
  assert.equal(check("x"), undefined);
  assert.equal(check("0123"), undefined);
});

test("register: hostnames in use or on the blocked list, in any case", () => {
  const check = (rawHostname: string) =>
    validateRegister(form({ rawHostname, email: "a@b.org" }), lookups(["benb"])).errors;
  for (const name of ["benb", "BENB", "ftp", "FTP", "www", "ns1", "admin", "sandcats", "kenton", "wpad"]) {
    const errors = check(name);
    assert.deepEqual(errors?.rawHostname, { hostnameUnused: true }, name);
    assert.equal(responseFromFormFailure(errors!).text, IN_USE_TEXT, name);
  }
  assert.equal(check("benb2"), null);
  assert.equal(check("ns"), null);
  assert.equal(check("ftps"), null);
});

test("blocked list matches whole names only", () => {
  assert.ok(isBlockedHostname("mailer-daemon"));
  assert.ok(isBlockedHostname("pop3"));
  assert.ok(isBlockedHostname("localhost"));
  assert.ok(!isBlockedHostname("mymail"));
  assert.ok(!isBlockedHostname("mail2"));
  assert.ok(!isBlockedHostname("ns10"));
});

test("register: hyphen rules", () => {
  assert.ok(hasValidHyphens("ben-b"));
  for (const rawHostname of ["-shouldfail", "shouldfail-", "should--fail", "-"]) {
    const errors = validateRegister(form({ rawHostname, email: "a@b.org" }), lookups()).errors;
    assert.deepEqual(errors?.rawHostname, { extraHyphenRegexes: true }, rawHostname);
    // Legacy has no special text for this; the installer prints the JSON.
    assert.equal(responseFromFormFailure(errors!).text, undefined);
  }
});

test("hyphen rules apply to registration only", () => {
  assert.equal(validateUpdate(form({ rawHostname: "-old-" })).errors, null);
  assert.equal(validateSendRecoveryToken(form({ rawHostname: "a--b" })).errors, null);
});

test("register: email format", () => {
  const check = (email: string) =>
    validateRegister(form({ rawHostname: "x", email }), lookups()).errors;
  assert.equal(check("benb@benb.org"), null);
  assert.equal(check("first.last+tag@sub.example.technology"), null);
  for (const email of ["benb@benb", "benb", "@benb.org", "benb@.org", "be nb@benb.org", ""]) {
    const errors = check(email);
    assert.ok(errors?.email, email);
  }
  assert.equal(responseFromFormFailure(check("benb@benb")!).text, "Please enter a valid email address.");
  assert.equal(
    responseFromFormFailure(check(`${"a".repeat(250)}@b.org`)!).text,
    "Please enter a valid email address.",
  );
  assert.deepEqual(check("")?.email, { required: true });
});

test("register: pubkey required, 40 characters, unique", () => {
  const check = (pubkey: string, taken: string[] = []) =>
    validateRegister(form({ rawHostname: "x", email: "a@b.org" }, pubkey), lookups([], taken)).errors;

  const missing = check("");
  assert.deepEqual(missing?.pubkey, { required: true });
  assert.equal(responseFromFormFailure(missing!).text, NO_CERT_TEXT);

  assert.deepEqual(check("a".repeat(39))?.pubkey, { minLength: true });
  assert.deepEqual(check("a".repeat(41))?.pubkey, { maxLength: true });

  const taken = check(KEY_B, [KEY_B]);
  assert.deepEqual(taken?.pubkey, { keyFingerprintUnique: true });
  assert.equal(responseFromFormFailure(taken!).text, KEY_TAKEN_TEXT);
});

test("pubkey and ipAddress cannot be supplied in the form", () => {
  const result = validateRegister(
    { fields: new URLSearchParams({ rawHostname: "x", email: "a@b.org", pubkey: KEY_B, ipAddress: "9.9.9.9" }), pubkey: "", ipAddress: "1.2.3.4" },
    lookups(),
  );
  assert.deepEqual(result.errors, { pubkey: { required: true } });
  assert.equal(result.values.ipAddress, "1.2.3.4");
});

test("ipAddress must be IPv4", () => {
  const check = (ip: string) => validateUpdate(form({ rawHostname: "x" }, KEY_A, ip)).errors;
  assert.equal(check("1.2.3.4"), null);
  assert.equal(check("255.255.255.255"), null);
  assert.deepEqual(check("2001:db8::1")?.ipAddress, { "Invalid format": true });
  assert.deepEqual(check("256.1.1.1")?.ipAddress, { "Invalid format": true });
  assert.deepEqual(check("1.2.3")?.ipAddress, { "Invalid format": true });
  assert.deepEqual(check("")?.ipAddress, { required: true });
  // No text for this; the client gets the JSON.
  assert.equal(responseFromFormFailure(check("::1")!).text, undefined);
});

test("text precedence follows legacy: pubkey beats hostname beats email", () => {
  const errors = validateRegister(
    form({ rawHostname: "ftp", email: "bad" }, ""),
    lookups(),
  ).errors!;
  assert.ok(errors.rawHostname && errors.email && errors.pubkey);
  assert.equal(responseFromFormFailure(errors).text, NO_CERT_TEXT);

  const errors2 = validateRegister(form({ rawHostname: "ftp", email: "bad" }), lookups()).errors!;
  assert.equal(responseFromFormFailure(errors2).text, IN_USE_TEXT);
  assert.deepEqual(responseFromFormFailure(errors2).error, errors2);
});

test("update: no uniqueness checks; capitals accepted", () => {
  const result = validateUpdate(form({ rawHostname: "BEN-B2" }));
  assert.equal(result.errors, null);
  assert.equal(result.values.rawHostname, "ben-b2");
  assert.deepEqual(validateUpdate(form({ rawHostname: "x" }, "")).errors, { pubkey: { required: true } });
});

test("acme-challenge: value optional, printable ASCII, at most 255", () => {
  const check = (fields: Record<string, string>) => validateAcmeChallenge(form(fields));
  assert.equal(check({ rawHostname: "x" }).errors, null);
  assert.equal(check({ rawHostname: "x" }).values.value, "");
  assert.equal(check({ rawHostname: "x", value: "" }).errors, null);
  assert.equal(check({ rawHostname: "x", value: "Ab0-_ ~!" }).values.value, "Ab0-_ ~!");
  assert.equal(check({ rawHostname: "x", value: "v".repeat(255) }).errors, null);
  assert.deepEqual(check({ rawHostname: "x", value: "v".repeat(256) }).errors, { value: { maxLength: true } });
  assert.deepEqual(check({ rawHostname: "x", value: "tab\there" }).errors, { value: { "Invalid format": true } });
  assert.deepEqual(check({ rawHostname: "x", value: "café" }).errors, { value: { "Invalid format": true } });
  // Legacy does not check the IP for acme-challenge.
  assert.equal(validateAcmeChallenge(form({ rawHostname: "x" }, KEY_A, "::1")).errors, null);
});

test("recover: token format and key uniqueness", () => {
  const check = (fields: Record<string, string>, taken: string[] = []) =>
    validateRecover(form(fields), lookups([], taken)).errors;
  assert.equal(check({ rawHostname: "benb3", recoveryToken: TOKEN }), null);
  assert.deepEqual(check({ rawHostname: "benb3" }), { recoveryToken: { required: true } });
  assert.deepEqual(check({ rawHostname: "benb3", recoveryToken: TOKEN.slice(1) }), { recoveryToken: { minLength: true } });
  assert.deepEqual(check({ rawHostname: "benb3", recoveryToken: TOKEN + "a" }), { recoveryToken: { maxLength: true } });
  assert.deepEqual(check({ rawHostname: "benb3", recoveryToken: TOKEN.slice(1) + "_" }), { recoveryToken: { "Invalid format": true } });

  const taken = check({ rawHostname: "benb3", recoveryToken: TOKEN }, [KEY_A])!;
  assert.deepEqual(taken, { pubkey: { keyFingerprintUnique: true } });
  assert.equal(responseFromFormFailure(taken).text, KEY_TAKEN_TEXT);
});

test("sendrecoverytoken: hostname only; no certificate needed", () => {
  assert.equal(validateSendRecoveryToken(form({ rawHostname: "BenB" }, "", "")).errors, null);
  assert.deepEqual(validateSendRecoveryToken(form({})).errors, { rawHostname: { required: true } });
});

test("recovery tokens: 40 characters of [0-9a-zA-Z], all different", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const token = generateRecoveryToken();
    assert.match(token, /^[0-9a-zA-Z]{40}$/);
    seen.add(token);
  }
  assert.equal(seen.size, 200);
});

test("recovery token comparison", () => {
  assert.ok(recoveryTokenMatches(TOKEN, TOKEN));
  assert.ok(!recoveryTokenMatches(TOKEN, TOKEN.toUpperCase()));
  assert.ok(!recoveryTokenMatches(TOKEN, TOKEN.slice(1)));
  assert.ok(!recoveryTokenMatches(TOKEN, ""));
});

test("rate limiter: two sends per hostname per 15 minutes", () => {
  const limiter = new RecoveryRateLimiter();
  const t0 = 1_000_000;
  assert.ok(limiter.tryAcquire("benb", t0));
  assert.ok(limiter.tryAcquire("benb", t0 + 1));
  assert.ok(!limiter.tryAcquire("benb", t0 + 2));
  // Other hostnames are unaffected.
  assert.ok(limiter.tryAcquire("benb3", t0 + 2));
  // Refusals are not counted. A send is "recent" while now - time <= 15 minutes.
  assert.ok(!limiter.tryAcquire("benb", t0 + RECOVERY_TOKEN_LIFETIME_SECONDS));
  assert.ok(limiter.tryAcquire("benb", t0 + RECOVERY_TOKEN_LIFETIME_SECONDS + 1));
  assert.ok(!limiter.tryAcquire("benb", t0 + RECOVERY_TOKEN_LIFETIME_SECONDS + 1));
  assert.ok(limiter.tryAcquire("benb", t0 + RECOVERY_TOKEN_LIFETIME_SECONDS + 2));
});

test("rate limiter: memory is bounded", () => {
  const limiter = new RecoveryRateLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < RecoveryRateLimiter.MAX_HOSTNAMES; i++) {
    assert.ok(limiter.tryAcquire(`host${i}`, t0));
  }
  // Full of recent entries: new hostnames are refused, known ones still counted.
  assert.ok(!limiter.tryAcquire("newcomer", t0 + 1));
  assert.ok(limiter.tryAcquire("host0", t0 + 1));
  assert.equal(limiter.size, RecoveryRateLimiter.MAX_HOSTNAMES);

  // Once the entries are stale they are swept to make room.
  const later = t0 + RECOVERY_TOKEN_LIFETIME_SECONDS + 10;
  assert.ok(limiter.tryAcquire("newcomer", later));
  assert.equal(limiter.size, 1);
});
