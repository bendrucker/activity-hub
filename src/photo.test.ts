import { describe, expect, it } from "vitest";
import { sizeFromMetadata, sizeFromStrava, sizeMetadata } from "./photo";

describe("sizeFromStrava", () => {
  it("reads a [width, height] pair", () => {
    expect(sizeFromStrava([4032, 3024])).toEqual({ width: 4032, height: 3024 });
  });

  it.each([
    ["missing", undefined],
    ["not a pair", [4032]],
    ["zero", [0, 3024]],
    ["fractional", [4032.5, 3024]],
    ["strings", ["4032", "3024"]],
  ])("treats a %s entry as unknown", (_, size) => {
    expect(sizeFromStrava(size)).toBeUndefined();
  });
});

describe("size metadata", () => {
  it("round-trips through R2 custom metadata", () => {
    const size = { width: 3024, height: 4032 };
    expect(sizeFromMetadata(sizeMetadata(size))).toEqual(size);
  });

  it.each([
    ["absent", undefined],
    ["empty", {}],
    ["half present", { width: "4032" }],
    ["not a number", { width: "wide", height: "3024" }],
  ])("is unknown when metadata is %s", (_, metadata) => {
    expect(sizeFromMetadata(metadata)).toBeUndefined();
  });
});
