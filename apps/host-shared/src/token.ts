import { verify, type KeyObject } from "node:crypto";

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

const DispatchClaims = Schema.Struct({
  v: Schema.Literal(1),
  tenant: Schema.String,
  subject: Schema.String,
  epoch: Schema.Number,
  exp: Schema.Number,
});
export type DispatchClaims = typeof DispatchClaims.Type;

const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(DispatchClaims));

export const verifyDispatchToken = (
  token: string,
  publicKey: KeyObject,
  now: number = Date.now(),
): DispatchClaims | null => {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return null;
  const valid = verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64url"));
  if (!valid) return null;
  const claims = Option.getOrNull(decodeClaims(Buffer.from(payload, "base64url").toString("utf8")));
  if (!claims || !claims.tenant) return null;
  if (!Number.isInteger(claims.epoch) || claims.epoch < 0) return null;
  if (claims.exp <= now || claims.exp - now > MAX_TOKEN_LIFETIME_MS) return null;
  return claims;
};

export const bearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
};
