import { describe, expect, it } from "vitest";
import { validateMediaGenerationParams } from "./parameters.js";

describe("validateMediaGenerationParams", () => {
  it("normalizes a valid prompt and preserves provider parameters", () => {
    expect(validateMediaGenerationParams({
      prompt: "  a fox  ", durationSeconds: 4, fps: 24, seed: -1, steps: 20, guidance: 0,
    })).toEqual({ prompt: "a fox", durationSeconds: 4, fps: 24, seed: -1, steps: 20, guidance: 0 });
  });

  it("normalizes optional song lyrics without adding them to non-audio requests", () => {
    expect(validateMediaGenerationParams({ prompt: "music", lyrics: "  [Verse]\nHello  " })).toEqual({
      prompt: "music",
      lyrics: "[Verse]\nHello",
    });
    expect(validateMediaGenerationParams({ prompt: "image" })).not.toHaveProperty("lyrics");
  });

  it("normalizes explicit canvas dimensions without swapping orientation", () => {
    expect(validateMediaGenerationParams({ prompt: "portrait", size: " 1500X2000 " })).toEqual({ prompt: "portrait", size: "1500x2000" });
    expect(() => validateMediaGenerationParams({ prompt: "bad", size: "1500" })).toThrow("size");
  });

  it.each([
    [{ prompt: "x", durationSeconds: 0 }, "durationSeconds"],
    [{ prompt: "x", fps: -1 }, "fps"],
    [{ prompt: "x", steps: 1.5 }, "steps"],
    [{ prompt: "x", guidance: -0.1 }, "guidance"],
    [{ prompt: "x", seed: Number.POSITIVE_INFINITY }, "seed"],
  ] as const)("rejects invalid provider-independent values: %o", (params, field) => {
    expect(() => validateMediaGenerationParams(params)).toThrow(field);
  });

  it("requires a source image for an explicit edit", () => {
    expect(() => validateMediaGenerationParams({ prompt: "make it blue", operation: "edit" })).toThrow("source image reference");
    expect(validateMediaGenerationParams({ prompt: "make it blue", operation: "edit", refs: [{ artifactId: "source" }] })).toEqual({
      prompt: "make it blue", operation: "edit", refs: [{ artifactId: "source", role: "source" }],
    });
  });

  it("requires exactly one source image for animation", () => {
    expect(() => validateMediaGenerationParams({ prompt: "make it move", operation: "animate" })).toThrow("source image reference");
    expect(() => validateMediaGenerationParams({
      prompt: "make it move", operation: "animate", refs: [{ artifactId: "one" }, { artifactId: "two" }],
    })).toThrow("exactly one");
    expect(validateMediaGenerationParams({ prompt: "make it move", operation: "animate", refs: [{ artifactId: "source" }] })).toEqual({
      prompt: "make it move", operation: "animate", refs: [{ artifactId: "source", role: "source" }],
    });
  });

  it("requires at least one reference for multimodal reference generation", () => {
    expect(() => validateMediaGenerationParams({ prompt: "match this voice", operation: "reference" })).toThrow("at least one media reference");
    expect(validateMediaGenerationParams({
      prompt: "match this voice",
      operation: "reference",
      refs: [{ artifactId: "voice", modality: "audio" }],
    })).toEqual({
      prompt: "match this voice",
      operation: "reference",
      refs: [{ artifactId: "voice", modality: "audio", role: "context" }],
    });
  });

  it("requires explicit operation semantics for references", () => {
    expect(() => validateMediaGenerationParams({ prompt: "use this", refs: [{ artifactId: "source" }] })).toThrow("explicit operation");
    expect(() => validateMediaGenerationParams({ prompt: "use this", operation: "generate", refs: [{ artifactId: "source" }] })).toThrow("cannot include");
  });

  it("honors an explicitly marked source even when it is not first in the legacy array", () => {
    expect(validateMediaGenerationParams({
      prompt: "edit this", operation: "edit",
      refs: [{ artifactId: "context", role: "context" }, { artifactId: "source", role: "source" }],
    })).toEqual({
      prompt: "edit this", operation: "edit",
      refs: [{ artifactId: "source", role: "source" }, { artifactId: "context", role: "context" }],
    });
  });
});
