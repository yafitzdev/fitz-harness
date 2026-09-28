import { describe, expect, it } from "vitest";
import { NInferEngineAdapter, readNInferConfiguration, validateNInferConfiguration } from "@fitz/adapter-ninfer";
import { createNInferPlaybook, NINFER_PLAYBOOK_ID } from "./ninfer-playbook.js";

describe("production NiNfer playbook", () => {
  const runtime = {
    id: "inference-linux",
    distribution: "Fitz-Inference",
    hostRoot: "C:\\Users\\tester\\.llm\\runtimes\\inference-linux",
    guestRoot: "/opt/fitz/llm",
    engineRoot: "/opt/fitz/llm/engines",
    logRoot: "/opt/fitz/llm/logs",
    modelRoot: "/opt/fitz/llm/models/ninfer",
    executable: "/opt/fitz/llm/engines/ninfer/build/apps/ninfer-serve",
  };

  it("contains the managed model profiles and one host-owned Default route", () => {
    const playbook = createNInferPlaybook(runtime);

    expect(playbook).toMatchObject({ id: "ninfer", displayName: "ninfer" });
    expect(new Set(playbook.recipes.map((recipe) => recipe.playbookId))).toEqual(new Set([NINFER_PLAYBOOK_ID, "ninfer-ext"]));
    expect(playbook.recipes).toHaveLength(4);
    expect(playbook.recipes.every((recipe) => validateNInferConfiguration(recipe).length === 0)).toBe(true);
    expect(playbook.recipes.every((recipe) => recipe.lifecycle.evictionPolicy === "never" && recipe.lifecycle.idleTtlSeconds === 0)).toBe(true);
    expect(playbook.recipes.map((recipe) => recipe.capabilities.maxConcurrentGenerations)).toEqual([1, 3, 3, 1]);
    expect(playbook.recipes.every((recipe) => readNInferConfiguration(recipe).thinking)).toBe(true);
    expect(playbook.recipes.map((recipe) => readNInferConfiguration(recipe).draftTokens)).toEqual([4, 4, 4, 0]);
    expect(playbook.recipes.map((recipe) => readNInferConfiguration(recipe).kvCapacity)).toEqual(["auto", 131_072, "auto", "auto"]);
    expect(playbook.routes).toEqual([expect.objectContaining({ id: "default", recipeId: playbook.recipes[0]!.id, isDefault: true })]);
  });

  it("resolves logical recipes into the managed Linux runtime", () => {
    const playbook = createNInferPlaybook(runtime);
    expect(playbook.recipes.every((recipe) => recipe.configuration.runtimeId === "inference-linux")).toBe(true);
    expect(playbook.recipes.every((recipe) => recipe.configuration.runtimeDistribution === undefined)).toBe(true);
    expect(playbook.recipes[0]).toMatchObject({
      modelId: "qwen3.8-27b",
      contextTokens: 131_072,
      capabilities: {
        maxConcurrentGenerations: 1,
        modalities: { input: ["text", "image"], output: [] },
      },
      configuration: {
        artifact: "/opt/fitz/llm/models/ninfer/qwen3_8_27b.ninfer",
        maxContext: 131_072,
        kvCapacity: "auto",
        maxConcurrency: 1,
        kvDtype: "bf16",
        vision: true,
      },
    });
    expect(playbook.recipes[1]).toMatchObject({
      modelId: "qwen3.8-27b-nvfp4",
      capabilities: { maxConcurrentGenerations: 3 },
      configuration: {
        artifact: "/opt/fitz/llm/models/ninfer/qwen3_8_27b_nvfp4.ninfer",
        maxContext: 131_072,
        kvCapacity: 131_072,
        kvDtype: "int8",
      },
    });
    expect(playbook.recipes[2]!.configuration).toMatchObject({
      executable: runtime.executable,
      artifact: "/opt/fitz/llm/models/ninfer/qwen3_6_35b_a3b.ninfer",
      maxConcurrency: 3,
      kvCapacity: "auto",
      requestLogJsonl: "/opt/fitz/llm/logs/ninfer-requests.jsonl",
      engineRef: "llm://engines/ninfer",
      modelRef: "llm://models/qwen3.6-35b-a3b",
    });
    expect(playbook.recipes[3]).toMatchObject({
      playbookId: "ninfer-ext",
      modelId: "qwen3.8-flash-next",
      contextTokens: 131_072,
      capabilities: { maxConcurrentGenerations: 1 },
      configuration: {
        executable: "/opt/fitz/llm/engines/ninfer-ext/build/apps/ninfer-serve",
        artifact: "/opt/fitz/llm/models/ninfer-ext/qwen3_8_flash_next_nvfp4.ninfer",
        requestLogJsonl: "/opt/fitz/llm/logs/ninfer-ext-requests.jsonl",
        maxContext: 131_072,
        kvCapacity: "auto",
        maxConcurrency: 1,
        kvDtype: "fp8",
        speculativeMode: "none",
        draftTokens: 0,
        extraArgs: ["--ngram-residency", "stream", "--host-cache-mib", "5120", "--expert-cache", "auto"],
        lmHeadDraft: false,
        vision: false,
        readinessTimeoutMs: 900_000,
        engineRef: "llm://engines/ninfer-ext",
        modelRef: "llm://models/qwen3.8-flash-next-nvfp4",
      },
    });
    expect(playbook.recipes.every((recipe) => !("agentTopology" in recipe))).toBe(true);
  });

  it("launches Flash Next with the verified single-lane SSD-streaming profile", async () => {
    const recipe = createNInferPlaybook(runtime).recipes.find((recipe) => recipe.playbookId === "ninfer-ext")!;
    const launch = await new NInferEngineAdapter({ validatePaths: false }).buildLaunchSpec(recipe, { host: "127.0.0.1", port: 19000 });
    expect(launch.args).toEqual(expect.arrayContaining([
      "--max-context", "131072", "--max-concurrency", "1", "--kv-dtype", "fp8",
      "--ngram-residency", "stream", "--host-cache-mib", "5120", "--expert-cache", "auto",
    ]));
    for (const omitted of ["--spec", "--draft-tokens", "--lm-head-draft", "--no-cuda-graph", "--vision"]) {
      expect(launch.args).not.toContain(omitted);
    }
  });

  it("registers Flash Next only for its exact converted artifact", () => {
    const fileName = "qwen3_8_flash_next_nvfp4.ninfer";
    const files = new Set([
      fileName,
      `${fileName}.part-0001`,
      `${fileName}.part-0002`,
      `${fileName}.part-0003`,
    ]);
    const playbook = createNInferPlaybook(runtime, files);

    expect(playbook.recipes).toHaveLength(1);
    expect(playbook.recipes[0]).toMatchObject({
      id: "qwen38-flash-next-nvfp4-mtp7-64k",
      displayName: "Qwen 3.8 Flash Next · Qwen4 · NVFP4 · Best",
      configuration: {
        executable: `${runtime.engineRoot}/ninfer-ext/build/apps/ninfer-serve`,
        artifact: `${runtime.guestRoot}/models/ninfer-ext/${fileName}`,
      },
    });
    expect(createNInferPlaybook(runtime, new Set([fileName])).recipes).toEqual([]);
  });

  it("omits profiles whose model artifact is not installed", () => {
    const playbook = createNInferPlaybook(runtime, new Set(["qwen3_8_27b_nvfp4.ninfer"]));

    expect(playbook.recipes.map((recipe) => recipe.id)).toEqual(["qwen38-27b-nvfp4-q8-agent-pool"]);
    expect(playbook.routes).toEqual([
      expect.objectContaining({ id: "default", recipeId: "qwen38-27b-nvfp4-q8-agent-pool" }),
    ]);
  });

  it("registers the official Qwen 3.6 artifact but not the incompatible NVFP4 export", () => {
    const official = "qwen3_6_35b_a3b.ninfer";
    const unsupported = "Qwen3.6-35B-A3B-NVFP4-ninfer-v3.ninfer";
    const officialOnly = createNInferPlaybook(runtime, new Set([official]));
    const unsupportedOnly = createNInferPlaybook(runtime, new Set([unsupported]));
    const both = createNInferPlaybook(runtime, new Set([official, unsupported]));

    expect(officialOnly.recipes.map((recipe) => recipe.id)).toEqual(["qwen36-35b-a3b-mtp4-100k"]);
    expect(officialOnly.recipes[0]).toMatchObject({
      displayName: "Qwen 3.6 35B A3B · Best",
      configuration: { artifact: `${runtime.modelRoot}/${official}`, modelRef: "llm://models/qwen3.6-35b-a3b" },
    });
    expect(unsupportedOnly.recipes).toEqual([]);
    expect(unsupportedOnly.routes).toEqual([]);
    expect(both.recipes[0]?.configuration.artifact).toBe(`${runtime.modelRoot}/${official}`);
  });
});
