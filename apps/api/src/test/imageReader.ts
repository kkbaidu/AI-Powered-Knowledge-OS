import type { ImageReader, ImageReading } from "../ai/geminiImages.js";

// Stands in for the model that reads images. `calls` holds the type of each image it was sent.
export function createFakeImageReader(
  reading: ImageReading = { kind: "whiteboard", text: "Launch on 3 March\n\nOwner: Ama", description: "A whiteboard with a launch plan." },
) {
  const calls: string[] = [];
  const reader: ImageReader & { calls: string[] } = {
    model: "fake",
    calls,
    async read(_image, mimeType) {
      calls.push(mimeType);
      return reading;
    },
  };
  return reader;
}
