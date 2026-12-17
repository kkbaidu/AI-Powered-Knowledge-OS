import { describe, expect, it } from "vitest";
import { createFakeImageReader } from "../test/imageReader.js";
import { isImage, readImage } from "./readImage.js";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

describe("readImage", () => {
  it("makes what the image shows and the words in it into passages, each under its own heading", async () => {
    const reader = createFakeImageReader();
    expect(await readImage(reader, png, "image/png")).toEqual([
      { text: "Whiteboard. A whiteboard with a launch plan.", section: "What the image shows" },
      { text: "Launch on 3 March", section: "Text in the image" },
      { text: "Owner: Ama", section: "Text in the image" },
    ]);
    expect(reader.calls).toEqual(["image/png"]);
  });

  it("leaves out a part the image doesn't have", async () => {
    const photo = createFakeImageReader({ kind: "other", text: "", description: "A red bicycle against a wall." });
    expect(await readImage(photo, png, "image/jpeg")).toEqual([{ text: "A red bicycle against a wall.", section: "What the image shows" }]);
    const blank = createFakeImageReader({ kind: "other", text: " ", description: "" });
    expect(await readImage(blank, png, "image/png")).toEqual([]);
  });

  it("knows which types are images", () => {
    expect(["image/png", "image/jpeg", "image/webp"].every(isImage)).toBe(true);
    expect(isImage("application/pdf")).toBe(false);
    expect(isImage("image/svg+xml")).toBe(false);
  });
});
