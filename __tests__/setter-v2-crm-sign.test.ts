import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { parseSignatureHeader, signPayload, signatureHeader, verifySignature } from "@/lib/setter/crm/sign";

const SECRET = "whsec_test";
const BODY = '{"hello":"mundo"}';
const TS = 1_800_000_000;

describe("signPayload / verifySignature", () => {
  it("is HMAC-SHA256 hex over `${ts}.${body}`", () => {
    const expected = createHmac("sha256", SECRET).update(`${TS}.${BODY}`).digest("hex");
    expect(signPayload(BODY, SECRET, TS)).toBe(expected);
    expect(signPayload(BODY, SECRET, TS)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verifies a correct signature inside the tolerance", () => {
    const sig = signPayload(BODY, SECRET, TS);
    expect(verifySignature(BODY, SECRET, TS, sig, 300, TS + 10)).toBe(true);
    expect(verifySignature(BODY, SECRET, TS, sig, 300, TS - 299)).toBe(true);
  });

  it("rejects a stale or future timestamp", () => {
    const sig = signPayload(BODY, SECRET, TS);
    expect(verifySignature(BODY, SECRET, TS, sig, 300, TS + 301)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS, sig, 300, TS - 301)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS, sig, 1000, TS + 301)).toBe(true);
  });

  it("rejects tampered body, wrong secret, wrong timestamp and malformed signatures", () => {
    const sig = signPayload(BODY, SECRET, TS);
    expect(verifySignature(BODY + " ", SECRET, TS, sig, 300, TS)).toBe(false);
    expect(verifySignature(BODY, "otro", TS, sig, 300, TS)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS + 1, sig, 300, TS)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS, "abc", 300, TS)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS, "z".repeat(64), 300, TS)).toBe(false);
    expect(verifySignature(BODY, SECRET, TS, "", 300, TS)).toBe(false);
  });

  it("uses a 300 s tolerance by default", () => {
    const now = Math.floor(Date.now() / 1000);
    const sig = signPayload(BODY, SECRET, now - 100);
    expect(verifySignature(BODY, SECRET, now - 100, sig)).toBe(true);
    const old = signPayload(BODY, SECRET, now - 1000);
    expect(verifySignature(BODY, SECRET, now - 1000, old)).toBe(false);
  });
});

describe("signature header", () => {
  it("round-trips t=<ts>,v1=<hex>", () => {
    const header = signatureHeader(BODY, SECRET, TS);
    expect(header).toBe(`t=${TS},v1=${signPayload(BODY, SECRET, TS)}`);
    const parsed = parseSignatureHeader(header);
    expect(parsed).toEqual({ timestamp: TS, signature: signPayload(BODY, SECRET, TS) });
    expect(verifySignature(BODY, SECRET, parsed!.timestamp, parsed!.signature, 300, TS)).toBe(true);
  });
  it("returns null for malformed headers", () => {
    expect(parseSignatureHeader("")).toBeNull();
    expect(parseSignatureHeader("v1=abc")).toBeNull();
    expect(parseSignatureHeader("t=abc,v1=def")).toBeNull();
  });
});
