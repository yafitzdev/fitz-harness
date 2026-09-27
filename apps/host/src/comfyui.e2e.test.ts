import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FakeEngineAdapter } from "@fitz/inference-core/testing";
import { ComfyUIEngineAdapter, substituteWorkflow } from "@fitz/adapter-comfyui";
import { createHost, type HostRuntime } from "./create-app.js";
import { createComfyUIPlaybook } from "./comfyui-playbook.js";
import { testThermalGuard } from "./test-thermal.js";

const FIXTURE = fileURLToPath(new URL("../../../packages/adapter-comfyui/src/fixtures/comfyui-server.mjs", import.meta.url));
/** Matches the fixture's canonical video output bytes. */
const FIXTURE_VIDEO_BYTES = [0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f, 0x66, 0x69, 0x74, 0x7a];

const children: Array<ChildProcessWithoutNullStreams> = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

describe("MiniMax H3 via ComfyUI (PR 7)", () => {
  it("seeds the official H3 video route without inventing an image recipe", async () => {
    const playbook = createComfyUIPlaybook({ engineDir: "/engines/comfyui", executable: "python", expectedVramMiB: 24_576 });
    const adapter = new ComfyUIEngineAdapter({ validatePaths: false });

    const h3Video = playbook.recipes.find((recipe) => recipe.id === "h3-video");
    expect(h3Video).toMatchObject({
      adapter: "comfyui",
      capabilities: { modalities: { input: ["text", "image"], output: ["video"], limits: { maxDurationSeconds: 6, maxFps: 30, maxResolution: "1344x768", maxRefs: 1 } } },
      configuration: { executable: "python", cwd: "/engines/comfyui", expectedVramMiB: 24_576 },
    });
    expect(playbook.recipes.map((recipe) => recipe.id)).toEqual(["h3-video"]);
    for (const recipe of playbook.recipes) {
      await expect(adapter.validateRecipe(recipe)).resolves.toEqual({ valid: true, issues: [] });
    }
    expect(playbook.routes).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video", kind: "video", enabled: true }));
    expect(playbook.routes).not.toContainEqual(expect.objectContaining({ id: "audio" }));
    // H3 is a video model; no fake text-to-image route is exposed.
    expect(playbook.routes).not.toContainEqual(expect.objectContaining({ id: "image" }));
    const animation = h3Video!.configuration.comfyuiAnimateWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    expect(animation["103"]).toEqual({ class_type: "LoadImage", inputs: { image: "{{ref_0}}" } });
    expect(animation["104"].inputs.first_frame).toEqual(["103", 0]);
    expect(h3Video!.configuration).toMatchObject({ sizeGrid: 32, defaults: { resolution: "1344x768" } });
  });

  it("onboards Krea 2 base and NSFW LoRA as independent image recipes", async () => {
    const playbook = createComfyUIPlaybook({
      engineDir: "/engines/comfyui",
      executable: "python",
      recipeIds: ["h3-video", "krea2-turbo-image", "krea2-nsfw-image"],
    });
    const adapter = new ComfyUIEngineAdapter({ validatePaths: false });

    expect(playbook.recipes.map((recipe) => recipe.id)).toEqual([
      "h3-video",
      "krea2-turbo-image",
      "krea2-nsfw-image",
    ]);
    expect(playbook.recipes.find((recipe) => recipe.id === "krea2-nsfw-image")).toMatchObject({
      modelId: "krea2-turbo-nvfp4-nsfw",
      lifecycle: { evictionPolicy: "immediate", idleTtlSeconds: 0 },
      capabilities: { modalities: { output: ["image"] } },
      configuration: { defaults: { resolution: "1024x1024", sampler: "euler", steps: 8, guidance: 1 } },
    });
    expect(playbook.recipes.find((recipe) => recipe.id === "krea2-turbo-image")).toMatchObject({
      modelId: "krea2-turbo-nvfp4",
      lifecycle: { evictionPolicy: "immediate", idleTtlSeconds: 0 },
      capabilities: { modalities: { output: ["image"] } },
      configuration: { defaults: { resolution: "1024x1024", sampler: "euler", steps: 8, guidance: 1 } },
    });
    for (const recipe of playbook.recipes) {
      await expect(adapter.validateRecipe(recipe)).resolves.toEqual({ valid: true, issues: [] });
    }
    expect(playbook.routes).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video" }));
    expect(playbook.routes).toContainEqual(expect.objectContaining({ id: "image", recipeId: "krea2-turbo-image" }));

    const nsfw = playbook.recipes.find((recipe) => recipe.id === "krea2-nsfw-image")!;
    const workflow = nsfw.configuration.comfyuiWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    expect(workflow["10"]).toEqual({
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["1", 0], lora_name: "KNP_V2_copy_copy.safetensors", strength_model: 1 },
    });
    expect(workflow["7"].inputs.model).toEqual(["10", 0]);
  });

  it("onboards MiniMax Music 3 as the only audio route and compiles caption, lyrics, and duration", async () => {
    const playbook = createComfyUIPlaybook({
      engineDir: "/engines/comfyui",
      executable: "python",
      recipeIds: ["h3-video", "minimax-music3-audio"],
    });
    const adapter = new ComfyUIEngineAdapter({ validatePaths: false });
    const music = playbook.recipes.find((recipe) => recipe.id === "minimax-music3-audio")!;

    expect(music).toMatchObject({
      capabilities: { modalities: { input: ["text"], output: ["audio"], limits: { maxDurationSeconds: 300 } } },
      configuration: {
        expectedVramMiB: 22_528,
        outputFormats: ["mp3"],
        defaults: { durationSeconds: 60, sampler: "euler", steps: 30, guidance: 1.7 },
      },
    });
    await expect(adapter.validateRecipe(music)).resolves.toEqual({ valid: true, issues: [] });
    expect(playbook.routes).toContainEqual(expect.objectContaining({ id: "audio", recipeId: "minimax-music3-audio", kind: "audio", enabled: true }));
    expect(playbook.routes).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video", kind: "video", enabled: true }));

    const workflow = music.configuration.comfyuiWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    const compiled = substituteWorkflow(workflow, {
      prompt: "Dreamy synth-pop, 110 BPM, female vocal",
      lyrics: "[Verse]\nNeon rain\n[Chorus]\nCome alive",
      durationSeconds: 90,
      seed: 42,
      sampler: "euler",
      steps: 30,
      guidance: 1.7,
    });
    expect(compiled["4"].inputs).toMatchObject({
      caption: "Dreamy synth-pop, 110 BPM, female vocal",
      lyrics: "[Verse]\nNeon rain\n[Chorus]\nCome alive",
      max_duration: 90,
      seed: 42,
    });
    expect(compiled["8"]).toMatchObject({ class_type: "VAEDecodeAudioTiled", inputs: { tile_size: 1536, overlap: 64 } });
    expect(compiled["9"].inputs).toMatchObject({ format: "mp3", "format.quality": "V0" });
  });

  it("computes the H3 frame count from the requested fps, not a hardcoded 24", () => {
    const playbook = createComfyUIPlaybook({ engineDir: "/engines/comfyui", executable: "python" });
    const h3Video = playbook.recipes.find((recipe) => recipe.id === "h3-video")!;
    const workflow = h3Video.configuration.comfyuiWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;

    // H3 `length` is a frame count. At the recipe default (24 fps) the formula
    // matches the old hardcoded expression; at 30 fps the duration→frames
    // conversion must follow the requested fps or playback runs short.
    // (substituteWorkflow receives params after applyGenerationDefaults, so the
    // default fps must be passed explicitly here, as the adapter does.)
    const defaults = substituteWorkflow(workflow, { prompt: "x", fps: 24 });
    const atDefault = (defaults["107"].inputs.expression as string);
    expect(atDefault).toContain("round(a * 24)");

    const at30 = substituteWorkflow(workflow, { prompt: "x", durationSeconds: 10, fps: 30 });
    const expression = at30["107"].inputs.expression as string;
    expect(expression).toBe("max(5, round(a * 30)) + (5 - (max(5, round(a * 30)) % 17)) % 17");
    // 10 s at 30 fps → ~300 frames, which is what feeds MiniMaxH3ImageToVideo.length.
    expect(at30["104"].inputs.length).toEqual(["107", 1]);
    // CreateVideo carries the requested container fps.
    expect(at30["91"].inputs.fps).toBe(30);
  });

  it("routes the NSFW LoRA when it is the only installed image recipe", () => {
    const playbook = createComfyUIPlaybook({
      engineDir: "/engines/comfyui",
      executable: "python",
      recipeIds: ["krea2-nsfw-image"],
    });
    expect(playbook.recipes.map((recipe) => recipe.id)).toEqual(["krea2-nsfw-image"]);
    expect(playbook.routes).toEqual([expect.objectContaining({ id: "image", recipeId: "krea2-nsfw-image" })]);
  });

  it("uses the unified Qwen Image 2.1 graph for generation and editing", async () => {
    const playbook = createComfyUIPlaybook({
      engineDir: "/engines/comfyui",
      executable: "python",
      recipeIds: ["qwen-image"],
    });
    const adapter = new ComfyUIEngineAdapter({ validatePaths: false });

    expect(playbook.recipes).toEqual([
      expect.objectContaining({
        id: "qwen-image",
        displayName: "Qwen Image 2.1",
        modelId: "qwen-image-2.1-int8",
        capabilities: expect.objectContaining({
          modalities: expect.objectContaining({
            operations: ["generate", "edit"],
            limits: expect.objectContaining({ maxRefs: 10, maxRefsByModality: { image: 10 } }),
          }),
        }),
        configuration: expect.objectContaining({
          expectedVramMiB: 24_576,
          sizeGrid: 32,
          defaults: { resolution: "1024x1024", sampler: "euler", steps: 25, guidance: 1 },
        }),
      }),
    ]);
    const recipe = playbook.recipes[0]!;
    await expect(adapter.validateRecipe(recipe)).resolves.toEqual({ valid: true, issues: [] });

    const generation = recipe.configuration.comfyuiWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    expect(generation["1"].inputs.unet_name).toBe("qwen_image_2.1_int8_convrot.safetensors");
    expect(generation["2"].inputs.clip_name).toBe("qwen3vl_8b_int8_convrot.safetensors");
    expect(generation["3"].inputs.vae_name).toBe("qwen_image_2.1_vae_bf16.safetensors");
    expect(generation["4"]).toMatchObject({ class_type: "TextEncodeQwenImage21" });
    expect(generation["6"].inputs).toMatchObject({ model: ["1", 0], positive: ["4", 0], negative: ["4", 1] });

    const edit = recipe.configuration.comfyuiEditWorkflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    expect(edit["1"].inputs.unet_name).toBe("qwen_image_2.1_int8_convrot.safetensors");
    expect(edit["5"]).toMatchObject({ class_type: "QwenImage21Cache" });
    expect(edit["6"]).toMatchObject({
      class_type: "TextEncodeQwenImage21",
      inputs: { vae: ["3", 0], resolution: 0 },
    });
    expect(recipe.configuration.comfyuiEditReferenceBindings).toEqual({ targetNodeId: "6", imageInputPrefix: "images.image_", indexBase: 1 });
    expect(edit["7"].inputs).toMatchObject({ model: ["5", 0], positive: ["6", 0], negative: ["6", 1], latent_image: ["10", 0] });
    expect(edit["10"]).toMatchObject({ class_type: "EmptyLatentImage", inputs: { width: "{{width}}", height: "{{height}}" } });

    // Width/height are ordered canvas dimensions, not a long/short pair. A
    // portrait request must reach the edit latent in the same orientation.
    const portrait = substituteWorkflow(edit, { prompt: "portrait", size: "1504x2016" });
    expect(portrait["10"]).toMatchObject({ inputs: { width: 1504, height: 2016 } });
  });

  it("runs a video generation end-to-end through the host pipeline", async () => {
    const fixturePort = await unusedPort();
    const child = spawn(process.execPath, [FIXTURE, "--listen", "127.0.0.1", "--port", String(fixturePort), "--progress-per-poll", "0.5"]);
    children.push(child);
    await waitForHttp(fixturePort);

    const comfyui = new ComfyUIEngineAdapter({ validatePaths: false, pollIntervalMs: 10, defaultPollIntervalMs: 1, readinessTimeoutMs: 5_000 });
    const runtime = createHost({
      adapters: [new FakeEngineAdapter(), comfyui],
      // This is a fixture-server integration test, so its result must not
      // depend on how much VRAM an unrelated process is using on the host.
      resourceMonitor: {
        snapshot: async () => ({
          capturedAt: new Date(0).toISOString(),
          totalRamMiB: 64_000,
          freeRamMiB: 48_000,
          totalVramMiB: 32_000,
          usedVramMiB: 0,
          freeVramMiB: 32_000,
          gpuTelemetryAvailable: true,
        }),
      },
      thermalGuard: testThermalGuard(),
    });
    try {
      await registerRecipe(runtime, h3VideoRecipe(`http://127.0.0.1:${fixturePort}`));
      const assigned = await runtime.app.inject({
        method: "PUT",
        url: "/api/v1/management/routes/video",
        payload: { displayName: "Video generation", recipeId: "h3-video", enabled: true },
      });
      expect(assigned.statusCode, assigned.body).toBe(200);

      // Admin diagnostic probe (§5.10) exercises the real adapter: recipe → route
      // → scheduler → lifecycle (start/wait/submit/poll) → artifact.
      const test = await runtime.app.inject({ method: "POST", url: "/api/v1/management/recipes/h3-video/media-test" });
      expect(test.statusCode, test.body).toBe(200);
      expect(test.json().data).toEqual(expect.objectContaining({ recipeId: "h3-video", modality: "video", status: "completed", working: true }));
      const artifactId = test.json().data.artifactId as string;
      expect(artifactId).toEqual(expect.any(String));

      const content = await runtime.app.inject({ method: "GET", url: `/api/v1/artifacts/${artifactId}/content` });
      expect(content.statusCode).toBe(200);
      expect(content.headers["content-type"]).toBe("video/mp4");
      expect([...content.rawPayload]).toEqual(FIXTURE_VIDEO_BYTES);

      const job = runtime.store.getMediaJob(test.json().data.jobId as string);
      expect(job).toMatchObject({ modality: "video", routeId: "video", status: "completed", providerJobId: expect.any(String) });
    } finally {
      await runtime.app.close();
    }
  });
});

function h3VideoRecipe(baseUrl: string) {
  return createComfyUIPlaybook({ engineDir: ".", baseUrl }).recipes[0]!;
}

async function registerRecipe(runtime: HostRuntime, recipe: Recipe): Promise<void> {
  const response = await runtime.app.inject({ method: "PUT", url: `/api/v1/management/recipes/${recipe.id}`, payload: recipe });
  expect(response.statusCode, response.body).toBe(200);
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForHttp(port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/system_stats`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fixture server on port ${port} did not become ready`);
}
