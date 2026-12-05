// Validation of API form data, ported from legacy/sandcats/lib/validation.js.
//
// The legacy server used the Mesosphere form-validation library. This file reproduces the
// parts of its behaviour that clients can observe:
//
// - Each field is optionally transformed (trimmed and lowercased), then checked for presence
//   ("required"), then against a format regex ("Invalid format"), then against a list of rules
//   in order. The first failure for a field is recorded as `errors[field][ruleName] = true`.
// - An optional field that is empty is not checked further.
// - responseFromFormFailure() picks the human-readable `text` from those error keys. The
//   Sandstorm installer prints that text, so the strings are kept verbatim.
//
// The exact shape of Mesosphere's error objects is not reproduced (no client reads them), but
// the per-field keys are, because responseFromFormFailure() depends on them.

import { randomInt, timingSafeEqual } from "node:crypto";

/** `errors[fieldName][ruleName] = true` for the first rule each failing field broke. */
export type FieldErrors = Record<string, Record<string, true>>;

export interface ValidationResult<T> {
  /** The transformed field values. Only meaningful when `errors` is null. */
  values: T;
  errors: FieldErrors | null;
}

/** Database lookups some rules need. */
export interface Lookups {
  hostnameInUse(hostname: string): boolean;
  pubkeyInUse(pubkey: string): boolean;
}

/**
 * The fields of an API request as the legacy validator saw them: the submitted form, plus
 * `pubkey` (client certificate fingerprint, "" if none) and `ipAddress` (TCP peer address),
 * which the server fills in itself and never takes from the form.
 */
export interface RawForm {
  fields: URLSearchParams;
  pubkey: string;
  ipAddress: string;
}

// --- Formats -------------------------------------------------------------------------------

export const HOSTNAME_FORMAT = /^[0-9a-zA-Z-]+$/;
export const HOSTNAME_MAX_LENGTH = 20;
export const PUBKEY_LENGTH = 40;
export const RECOVERY_TOKEN_FORMAT = /^[0-9a-zA-Z-]+$/;
export const RECOVERY_TOKEN_LENGTH = 40;
/** Printable ASCII, as legacy required of the acme-challenge `value`. */
export const ACME_VALUE_FORMAT = /^[ -~]*$/;
export const ACME_VALUE_MAX_LENGTH = 255;

/** Dotted-quad IPv4, each octet 0-255. Only IPv4 is supported. */
const IPV4_FORMAT = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;

/**
 * Email format: the "email" regex from the Mesosphere validation library the legacy server
 * used, copied from the production bundle.
 */
const EMAIL_FORMAT =
  /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;
/** RFC 5321 limit on a forward path. Not in legacy; keeps junk out of the database. */
const EMAIL_MAX_LENGTH = 254;

// --- Blocked hostnames ---------------------------------------------------------------------

// Copied from the legacy hostnameUnused rule; see sandcats issue #43. A blocked name fails
// registration exactly as a name already in use does.
const BLOCKED_HOSTNAMES: RegExp[] = [
  // Well-known hostnames.
  /^(www|mail|email|smtp|mx|ns[0-9]|ftp)$/,
  // Admin-esque usernames.
  /^(root|admin|administrator|owner|sys|system|domainadmin|domainadministrator)$/,
  // RFC 2142 email addresses.
  /^(hostmaster|postmaster|usenet|news|webmaster|www|uucp|ftp|abuse|noc|security|info|marketing|sales|support)$/,
  // Addresses certificate authorities accept as proof of domain ownership.
  /^(ssladmin|ssladministrator|sslwebmaster|sysadmin|is|it|mis)$/,
  // Other common email addresses.
  /^(noreply|no-reply|community|mailerdaemon|mailer-daemon|nobody)$/,
  // Sandstorm-specific.
  /^(sandcat|sandcats|sandstorm|blackrock|capnproto|capnp|garply|asheesh|paulproteus|jade|qiqing|kenton|kentonv|jason|jparyani|david|dwrensha|oasis|example)$/,
  // Names some software trusts for configuration.
  /^(wpad|isatap)$/,
  // Email autoconfiguration.
  /^(autoconfig|imap|pop|pop3)$/,
  // localhost and friends.
  /^(localhost|localdomain|broadcasthost|_tcp|_udp)$/,
];

/** True if `hostname` (already lowercased) may never be registered. */
export function isBlockedHostname(hostname: string): boolean {
  return BLOCKED_HOSTNAMES.some((pattern) => pattern.test(hostname));
}

/** Legacy extraHyphenRegexes rule: no leading or trailing hyphen, no "--". */
export function hasValidHyphens(hostname: string): boolean {
  return !hostname.startsWith("-") && !hostname.endsWith("-") && !hostname.includes("--");
}

// --- Generic field validation --------------------------------------------------------------

type Rule = [name: string, check: (value: string) => boolean];

interface FieldSpec {
  required: boolean;
  /** Legacy "clean" + "toLowerCase" transforms, applied before any check. */
  normalize?: boolean;
  format?: RegExp;
  rules: Rule[];
}

const minLength = (n: number): Rule => ["minLength", (v) => v.length >= n];
const maxLength = (n: number): Rule => ["maxLength", (v) => v.length <= n];

function validateFields(
  specs: Record<string, FieldSpec>,
  input: Record<string, string | null>,
): { values: Record<string, string>; errors: FieldErrors | null } {
  const values: Record<string, string> = {};
  const errors: FieldErrors = {};
  for (const [name, spec] of Object.entries(specs)) {
    let value = input[name] ?? "";
    if (spec.normalize) {
      // Mesosphere's "clean" trims and collapses whitespace; any whitespace left inside then
      // fails the format check, so trimming is all that matters.
      value = value.trim().toLowerCase();
    }
    values[name] = value;

    if (value === "") {
      if (spec.required) errors[name] = { required: true };
      continue;
    }
    if (spec.format && !spec.format.test(value)) {
      errors[name] = { "Invalid format": true };
      continue;
    }
    for (const [ruleName, check] of spec.rules) {
      if (!check(value)) {
        errors[name] = { [ruleName]: true };
        break;
      }
    }
  }
  return { values, errors: Object.keys(errors).length > 0 ? errors : null };
}

function hostnameSpec(extraRules: Rule[] = []): FieldSpec {
  return {
    required: true,
    normalize: true,
    format: HOSTNAME_FORMAT,
    rules: [minLength(1), maxLength(HOSTNAME_MAX_LENGTH), ...extraRules],
  };
}

function pubkeySpec(extraRules: Rule[] = []): FieldSpec {
  return {
    required: true,
    rules: [minLength(PUBKEY_LENGTH), maxLength(PUBKEY_LENGTH), ...extraRules],
  };
}

const IP_ADDRESS_SPEC: FieldSpec = { required: true, format: IPV4_FORMAT, rules: [] };

function keyFingerprintUnique(lookups: Lookups): Rule {
  return ["keyFingerprintUnique", (pubkey) => !lookups.pubkeyInUse(pubkey)];
}

function inputOf(form: RawForm, names: string[]): Record<string, string | null> {
  const input: Record<string, string | null> = {};
  for (const name of names) input[name] = form.fields.get(name);
  // These two always come from the connection, never from the submitted form.
  input.pubkey = form.pubkey;
  input.ipAddress = form.ipAddress;
  return input;
}

// --- Forms ---------------------------------------------------------------------------------

export interface RegisterValues {
  rawHostname: string;
  email: string;
  pubkey: string;
  ipAddress: string;
}

/** Legacy registerForm, minus hostnameNotReserved (reservations no longer exist). */
export function validateRegister(form: RawForm, lookups: Lookups): ValidationResult<RegisterValues> {
  const { values, errors } = validateFields(
    {
      rawHostname: hostnameSpec([
        // Legacy folds the blocked list into the "unused" rule, so a blocked name gets the
        // same "already in use" message as a taken one.
        ["hostnameUnused", (h) => !lookups.hostnameInUse(h) && !isBlockedHostname(h)],
        ["extraHyphenRegexes", hasValidHyphens],
      ]),
      ipAddress: IP_ADDRESS_SPEC,
      email: {
        required: true,
        format: EMAIL_FORMAT,
        // Reported as a format error so the installer shows "Please enter a valid email".
        rules: [["Invalid format", (v) => v.length <= EMAIL_MAX_LENGTH]],
      },
      pubkey: pubkeySpec([keyFingerprintUnique(lookups)]),
    },
    inputOf(form, ["rawHostname", "email"]),
  );
  return {
    values: {
      rawHostname: values.rawHostname ?? "",
      email: values.email ?? "",
      pubkey: values.pubkey ?? "",
      ipAddress: values.ipAddress ?? "",
    },
    errors,
  };
}

export interface UpdateValues {
  rawHostname: string;
  pubkey: string;
  ipAddress: string;
}

/** Legacy updateForm. Authorization (hostname and pubkey match) is checked by the caller. */
export function validateUpdate(form: RawForm): ValidationResult<UpdateValues> {
  const { values, errors } = validateFields(
    { rawHostname: hostnameSpec(), ipAddress: IP_ADDRESS_SPEC, pubkey: pubkeySpec() },
    inputOf(form, ["rawHostname"]),
  );
  return {
    values: {
      rawHostname: values.rawHostname ?? "",
      pubkey: values.pubkey ?? "",
      ipAddress: values.ipAddress ?? "",
    },
    errors,
  };
}

export interface AcmeChallengeValues {
  rawHostname: string;
  /** "" means "delete all TXT records". */
  value: string;
  pubkey: string;
}

/**
 * Legacy acmeChallenge form. Legacy did not check ipAddress here, and neither do we: an ACME
 * challenge from an IPv6 address works.
 */
export function validateAcmeChallenge(form: RawForm): ValidationResult<AcmeChallengeValues> {
  const { values, errors } = validateFields(
    {
      rawHostname: hostnameSpec(),
      value: {
        required: false,
        format: ACME_VALUE_FORMAT,
        rules: [maxLength(ACME_VALUE_MAX_LENGTH)],
      },
      pubkey: pubkeySpec(),
    },
    inputOf(form, ["rawHostname", "value"]),
  );
  return {
    values: {
      rawHostname: values.rawHostname ?? "",
      value: values.value ?? "",
      pubkey: values.pubkey ?? "",
    },
    errors,
  };
}

export interface RecoverValues {
  rawHostname: string;
  recoveryToken: string;
  pubkey: string;
}

/** Legacy recoverDomainForm. Token checking is done by the caller. */
export function validateRecover(form: RawForm, lookups: Lookups): ValidationResult<RecoverValues> {
  const { values, errors } = validateFields(
    {
      recoveryToken: {
        required: true,
        format: RECOVERY_TOKEN_FORMAT,
        rules: [minLength(RECOVERY_TOKEN_LENGTH), maxLength(RECOVERY_TOKEN_LENGTH)],
      },
      rawHostname: hostnameSpec(),
      pubkey: pubkeySpec([keyFingerprintUnique(lookups)]),
    },
    inputOf(form, ["rawHostname", "recoveryToken"]),
  );
  return {
    values: {
      rawHostname: values.rawHostname ?? "",
      recoveryToken: values.recoveryToken ?? "",
      pubkey: values.pubkey ?? "",
    },
    errors,
  };
}

export interface SendRecoveryTokenValues {
  rawHostname: string;
}

/** Legacy recoverytokenForm. Existence and rate limiting are checked by the caller. */
export function validateSendRecoveryToken(form: RawForm): ValidationResult<SendRecoveryTokenValues> {
  const { values, errors } = validateFields(
    { rawHostname: hostnameSpec() },
    inputOf(form, ["rawHostname"]),
  );
  return { values: { rawHostname: values.rawHostname ?? "" }, errors };
}

// --- Responses -----------------------------------------------------------------------------

export interface ApiResponseBody {
  text?: string;
  error?: unknown;
  success?: boolean;
}

/**
 * Port of legacy responseFromFormFailure(). The `text` is what the Sandstorm installer shows
 * the user, so the strings and their precedence (later checks win) are kept exactly.
 */
export function responseFromFormFailure(errors: FieldErrors): ApiResponseBody {
  const response: ApiResponseBody = { error: errors };

  if (errors.email?.["Invalid format"]) {
    response.text = "Please enter a valid email address.";
  }

  if (errors.rawHostname?.hostnameUnused) {
    response.text =
      "This hostname is already in use. Type help if you need to recover access, or pick a new one.";
  }

  if (errors.pubkey) {
    if (errors.pubkey.required) {
      response.text = "Your client is misconfigured. You need to provide a client certificate.";
    }
    if (errors.pubkey.keyFingerprintUnique) {
      response.text =
        "There is already a domain registered with this sandcats key. If you are re-installing, you can skip the Sandcats configuration process.";
    }
  }
  return response;
}

/** A short description of the failed rules for the log, e.g. "rawHostname.hostnameUnused". */
export function describeErrors(errors: FieldErrors): string {
  return Object.entries(errors)
    .map(([field, rules]) => `${field}.${Object.keys(rules).join("+").replace(/ /g, "_")}`)
    .join(",");
}

// --- Recovery tokens -----------------------------------------------------------------------

/** A recovery token may be used up to this long after it was issued. */
export const RECOVERY_TOKEN_LIFETIME_SECONDS = 15 * 60;

const TOKEN_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 40 characters from [0-9a-zA-Z], from a CSPRNG, without modulo bias. */
export function generateRecoveryToken(): string {
  let token = "";
  for (let i = 0; i < RECOVERY_TOKEN_LENGTH; i++) {
    token += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)];
  }
  return token;
}

/** Constant-time comparison of a submitted token with the stored one. */
export function recoveryTokenMatches(stored: string, submitted: string): boolean {
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(submitted, "utf8");
  // Both are 40 ASCII characters by the time we get here, so the length check reveals nothing.
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Legacy okToSendRecoveryToken: at most MAX_SENDS recovery emails per hostname in any
 * RECOVERY_TOKEN_LIFETIME_SECONDS window. In memory only; a restart forgets it, as in legacy.
 *
 * Unlike legacy, memory is bounded: stale entries are swept when the map gets large, and if it
 * is still full of recent entries (which would take an attack against thousands of real
 * hostnames), further sends are refused until entries age out.
 */
export class RecoveryRateLimiter {
  static readonly MAX_SENDS = 2;
  static readonly MAX_HOSTNAMES = 10_000;

  private readonly sendTimes = new Map<string, number[]>();

  /**
   * Returns true and records the send if `hostname` may be sent another token at `now`
   * (Unix seconds); returns false otherwise.
   */
  tryAcquire(hostname: string, now: number): boolean {
    const isRecent = (time: number): boolean => now - time <= RECOVERY_TOKEN_LIFETIME_SECONDS;
    const recent = (this.sendTimes.get(hostname) ?? []).filter(isRecent);

    if (recent.length >= RecoveryRateLimiter.MAX_SENDS) {
      this.sendTimes.set(hostname, recent);
      return false;
    }

    if (!this.sendTimes.has(hostname) && this.sendTimes.size >= RecoveryRateLimiter.MAX_HOSTNAMES) {
      for (const [name, times] of this.sendTimes) {
        if (!times.some(isRecent)) this.sendTimes.delete(name);
      }
      if (this.sendTimes.size >= RecoveryRateLimiter.MAX_HOSTNAMES) return false;
    }

    recent.push(now);
    this.sendTimes.set(hostname, recent);
    return true;
  }

  /** Number of hostnames tracked. For tests. */
  get size(): number {
    return this.sendTimes.size;
  }
}
