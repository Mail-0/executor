import { describe, expect, it } from "@effect/vitest";
import { generateKeyPairSync } from "node:crypto";

import { makeSigner } from "./test-support";
import { verifyDispatchToken } from "./token";

describe("dispatch tokens", () => {
  const { publicKey, mint } = makeSigner();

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
});
