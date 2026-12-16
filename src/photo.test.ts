import { describe, expect, it } from "vitest";
import { jpeg, png } from "../test/images";
import { imageSize, sizeFromMetadata, sizeFromStrava, sizeMetadata } from "./photo";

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

describe("imageSize", () => {
  it("reads a JPEG's frame header", () => {
    expect(imageSize(jpeg(1200, 800))).toEqual({ width: 1200, height: 800 });
  });

  it("keeps the stored size for an upright EXIF orientation", () => {
    expect(imageSize(jpeg(1200, 800, { orientation: 1 }))).toEqual({ width: 1200, height: 800 });
  });

  it.each([
    ["big-endian", false],
    ["little-endian", true],
  ])("swaps width and height for a quarter-turn orientation in %s EXIF", (_, little) => {
    expect(imageSize(jpeg(4032, 3024, { orientation: 6, little }))).toEqual({
      width: 3024,
      height: 4032,
    });
  });

  it("reads a PNG's header", () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
  });

  it.each([
    ["empty", new Uint8Array()],
    ["a video", new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])],
    ["a JPEG cut off before its frame header", jpeg(1200, 800).slice(0, 30)],
    ["a JPEG with a zero height", jpeg(1200, 0)],
  ])("returns nothing for %s", (_, bytes) => {
    expect(imageSize(bytes)).toBeUndefined();
  });
});
