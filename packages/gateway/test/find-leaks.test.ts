import { describe, expect, it } from "vitest";
import { findLeaks } from "./helpers/find-leaks";

const SECRET = "zqmarkerphrase7x4k";

describe("findLeaks", () => {
  it.each([
    ["as it is", (v: string) => v],
    ["in capitals", (v: string) => v.toUpperCase()],
    ["in base64", (v: string) => Buffer.from(v).toString("base64")],
    ["in base64url", (v: string) => Buffer.from(v).toString("base64url")],
    ["in hex", (v: string) => Buffer.from(v).toString("hex")],
  ])("finds a secret %s, whatever surrounds it", (_name, encode) => {
    for (const before of ["", "a", "ab", "abc", "ünï"]) {
      for (const after of ["", "x", "xy", "xyz"]) {
        const text = `{"v":"${encode(`${before}${SECRET}${after}`)}"}`;
        expect(findLeaks(text, SECRET), text).not.toEqual([]);
      }
    }
  });

  it("finds a key", () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => 255 - i * 7);
    for (const offset of [0, 1, 2, 3]) {
      const value = Buffer.concat([Buffer.alloc(offset, 9), key]);
      expect(findLeaks(value.toString("base64"), key)).not.toEqual([]);
      expect(findLeaks(value.toString("base64url"), key)).not.toEqual([]);
      expect(findLeaks(value.toString("hex"), key)).not.toEqual([]);
    }
  });

  it("finds nothing in unrelated text", () => {
    const text = Buffer.from("something else entirely").toString("base64");
    expect(findLeaks(`${text} zqmarkerphrase`, SECRET)).toEqual([]);
  });
});
