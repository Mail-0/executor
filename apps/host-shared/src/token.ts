import { KeyObject, verify } from "node:crypto";

import { Option, Schema } from "effect";

// ---------------------------------------------------------------------------
// Dispatch tokens. The platform signs one per call with an Ed25519 key the
// worker never holds; the worker only verifies. Wire format:
//
//   base64url(JSON claims) "." base64url(Ed25519 signature over segment 1)
//
// `tenant` selects the cell, `subject` the user inside it ("" = the tenant
// itself), and `epoch` is the routing generation used to fence stale workers.
// ---------------------------------------------------------------------------

export const MAX_TOKEN_LIFETIME_MS = 5 * 60_000;

const DispatchAudience = Schema.Literals([
  "executor-data",
  "executor-credentials",
  "executor-lifecycle",
]);
export type DispatchAudience = typeof DispatchAudience.Type;

const DispatchOperation = Schema.Literals(["data", "credentials", "cell:create", "cell:release"]);
export type DispatchOperation = typeof DispatchOperation.Type;

const routingClaims = {
  tenant: Schema.String,
  subject: Schema.String,
  epoch: Schema.Number,
  exp: Schema.Number,
};

const LegacyDispatchClaims = Schema.Struct({ v: Schema.Literal(1), ...routingClaims });
const ScopedDispatchClaims = Schema.Struct({
  v: Schema.Literal(2),
  kid: Schema.String,
  aud: DispatchAudience,
  worker: Schema.String,
  op: DispatchOperation,
  jti: Schema.String,
  ...routingClaims,
});
const DispatchClaims = Schema.Union([LegacyDispatchClaims, ScopedDispatchClaims]);
export type DispatchClaims = typeof DispatchClaims.Type;
export type DispatchPublicKey = KeyObject | ReadonlyMap<string, KeyObject>;

export class DispatchReplayCache {
  private readonly entries = new Map<string, number>();
  private nextPrune = 0;

  constructor(private readonly maxSize = 100_000) {}

  consume(jti: string, exp: number, now = Date.now()): boolean {
    if (exp <= now || (this.entries.get(jti) ?? 0) > now) return false;
    if (now >= this.nextPrune) {
      for (const [id, expiresAt] of this.entries) {
        if (expiresAt <= now) this.entries.delete(id);
      }
      this.nextPrune = now + 1_000;
    }
    if (!this.entries.has(jti) && this.entries.size >= this.maxSize) return false;
    this.entries.set(jti, exp);
    return true;
  }
}

export interface DispatchVerificationOptions {
  readonly now?: number;
  readonly expectedAudience?: DispatchAudience;
  readonly expectedWorker?: string;
  readonly expectedOp?: DispatchOperation;
  readonly replayCache?: DispatchReplayCache;
  readonly allowLegacy?: boolean;
  readonly legacyPublicKey?: KeyObject;
}

const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(DispatchClaims));

export const verifyDispatchToken = (
  token: string,
  publicKey: DispatchPublicKey | undefined,
  optionsOrNow?: DispatchVerificationOptions | number,
): DispatchClaims | null => {
  const options = typeof optionsOrNow === "number" ? { now: optionsOrNow } : optionsOrNow;
  const now = options?.now ?? Date.now();
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const claims = Option.getOrNull(decodeClaims(Buffer.from(payload, "base64url").toString("utf8")));
  if (!claims || !claims.tenant) return null;
  if (!Number.isInteger(claims.epoch) || claims.epoch < 0) return null;
  if (!(claims.exp > now && claims.exp - now <= MAX_TOKEN_LIFETIME_MS)) return null;
  const signedPayload = Buffer.from(payload);
  const decodedSignature = Buffer.from(signature, "base64url");
  const matches = (key: KeyObject | undefined): boolean =>
    key !== undefined && verify(null, signedPayload, key, decodedSignature);
  if (claims.v === 1) {
    if (options?.allowLegacy === false) return null;
    const legacyKey = options?.legacyPublicKey;
    if (publicKey instanceof KeyObject) return matches(legacyKey ?? publicKey) ? claims : null;
    const defaultKey = publicKey?.get("default");
    if (matches(legacyKey) || (defaultKey !== legacyKey && matches(defaultKey))) return claims;
    if (publicKey) {
      for (const key of publicKey.values()) {
        if (key !== legacyKey && key !== defaultKey && matches(key)) return claims;
      }
    }
    return null;
  }
  if (
    !claims.kid ||
    !claims.worker ||
    !claims.jti ||
    (options?.expectedAudience !== undefined && claims.aud !== options.expectedAudience) ||
    (options?.expectedWorker !== undefined && claims.worker !== options.expectedWorker) ||
    (options?.expectedOp !== undefined && claims.op !== options.expectedOp)
  )
    return null;
  const key = publicKey instanceof KeyObject ? publicKey : publicKey?.get(claims.kid);
  if (!matches(key)) return null;
  if (options?.replayCache?.consume(claims.jti, claims.exp, now) === false) {
    return null;
  }
  return claims;
};

export const bearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
};

export const EXECUTOR_CREDENTIALS_TOKEN_HEADER = "x-executor-credentials-token";

export const credentialsToken = (request: Request): string | null =>
  request.headers.get(EXECUTOR_CREDENTIALS_TOKEN_HEADER)?.trim() || null;
