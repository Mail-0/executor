import { describe, expect, it } from "@effect/vitest";
import { generateKeyPairSync } from "node:crypto";

import { makeSigner } from "./test-support";
import { DispatchReplayCache, verifyDispatchToken } from "./token";

describe("dispatch tokens", () => {
  const { publicKey, mint, mintScoped } = makeSigner();

  it("accepts a fresh token signed by the platform key", () => {
    const claims = verifyDispatchToken(
      mint({ tenant: "agent-a", subject: "user:1", epoch: 3 }),
      publicKey,
    );
    expect(claims).toMatchObject({ tenant: "agent-a", subject: "user:1", epoch: 3 });
  });

  it("rejects expired, long-lived, tampered and foreign-signed tokens", () => {
    expect(
      verifyDispatchToken(mint({ tenant: "a", subject: "", exp: Date.now() - 1 }), publicKey),
    ).toBeNull();
    expect(
      verifyDispatchToken(
        mint({ tenant: "a", subject: "", exp: Date.now() + 3_600_000 }),
        publicKey,
      ),
    ).toBeNull();

    const [, signature] = mint({ tenant: "a", subject: "user:1" }).split(".");
    const forged = Buffer.from(
      JSON.stringify({ v: 1, tenant: "a", subject: "user:2", epoch: 0, exp: Date.now() + 60_000 }),
    ).toString("base64url");
    expect(verifyDispatchToken(`${forged}.${signature}`, publicKey)).toBeNull();

    const other = generateKeyPairSync("ed25519").privateKey;
    expect(verifyDispatchToken(mint({ tenant: "a", subject: "" }, other), publicKey)).toBeNull();
    expect(verifyDispatchToken("not-a-token", publicKey)).toBeNull();
  });

  it("selects only the signing key named by kid during rotation", () => {
    const previous = makeSigner();
    const keys = new Map([
      ["default", previous.publicKey],
      ["next", publicKey],
    ]);
    expect(verifyDispatchToken(previous.mintScoped(), keys)?.v).toBe(2);
    expect(verifyDispatchToken(mintScoped({ kid: "next" }), keys)?.v).toBe(2);
    expect(verifyDispatchToken(mintScoped({ kid: "unknown" }), keys)).toBeNull();
    expect(verifyDispatchToken(mintScoped({ kid: "default" }), keys)).toBeNull();
    expect(verifyDispatchToken(previous.mint({ tenant: "agent-a", subject: "" }), keys)?.v).toBe(1);
  });

  it.each(["previous", "default"])("accepts legacy tokens across a keyring with %s", (firstId) => {
    const previous = makeSigner();
    const untrusted = makeSigner();
    const keys = new Map([
      [firstId, previous.publicKey],
      ["next", publicKey],
    ]);
    const routing = { tenant: "agent-a", subject: "" };
    const token = mint(routing);
    expect(verifyDispatchToken(previous.mint(routing), keys)?.v).toBe(1);
    expect(verifyDispatchToken(token, keys)?.v).toBe(1);
    expect(verifyDispatchToken(token, keys, { legacyPublicKey: previous.publicKey })?.v).toBe(1);
    expect(verifyDispatchToken(token, keys, { allowLegacy: false })).toBeNull();
    expect(verifyDispatchToken(untrusted.mint(routing), keys)).toBeNull();
    expect(verifyDispatchToken(token, new Map())).toBeNull();
  });

  it("rejects empty scope identifiers", () => {
    for (const claim of ["kid", "worker", "jti", "tenant"] as const) {
      expect(verifyDispatchToken(mintScoped({ [claim]: "" }), publicKey)).toBeNull();
    }
  });

  it("does not forget an unexpired token to make room for a new one", () => {
    const cache = new DispatchReplayCache(1);
    expect(cache.consume("first", 2_000, 1_000)).toBe(true);
    expect(cache.consume("second", 3_000, 1_001)).toBe(false);
    expect(cache.consume("first", 2_000, 1_002)).toBe(false);
    expect(cache.consume("first", 2_000, 2_000)).toBe(false);
    expect(cache.consume("second", 3_000, 2_000)).toBe(true);
  });
});
