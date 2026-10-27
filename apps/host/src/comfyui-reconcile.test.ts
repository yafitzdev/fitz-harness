import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "@fitz/storage";
import type { FitzRuntimePaths } from "./runtime-paths.js";
import { createComfyUIPlaybook } from "./comfyui-playbook.js";
import { guestMountPath, localComfyUIPaths, localComfyUIRecipeIds, localH3ReferenceModelInstalled, reconcileLocalComfyUIConfiguration } from "./comfyui-reconcile.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("local ComfyUI reconciliation", () => {
  it("registers the installed engine and enables Ref2VA when its checkpoint is present", () => {
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const local = localComfyUIPaths(paths);
    for (const file of [
      join(local.hostEngineDir, "main.py"), local.hostEnvironmentMarker, local.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_ref2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }
    const store = SqliteStore.memory();
    expect(reconcileLocalComfyUIConfiguration(store, paths)).toBe(true);
    expect(store.getEngine("comfyui")).toMatchObject({ folderName: "ComfyUI", displayName: "comfyui", connectionMode: "managed" });
    expect(store.getEngine("comfyui")?.launchArguments).toContain(local.baseDir);
    expect(localComfyUIRecipeIds(paths)).toEqual(["h3-video"]);
    expect(localH3ReferenceModelInstalled(paths)).toBe(true);
    expect(store.listRecipes().filter((recipe) => recipe.playbookId === "comfyui")).toEqual([
      expect.objectContaining({
        id: "h3-video",
        playbookId: "comfyui",
        capabilities: expect.objectContaining({
          modalities: expect.objectContaining({
            input: ["text", "image", "video", "audio"],
            limits: expect.objectContaining({ maxRefs: 15, maxRefsByModality: { image: 9, video: 3, audio: 3 } }),
          }),
        }),
        configuration: expect.objectContaining({
          comfyuiReferenceWorkflow: expect.any(Object),
          comfyuiReferenceBindings: expect.objectContaining({ targetNodeId: "104" }),
        }),
      }),
    ]);
    store.close();
  });

  it("discovers H3, Music 3, Krea variants, and the unified Qwen generation/edit recipe", () => {
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-all-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const local = localComfyUIPaths(paths);
    for (const file of [
      join(local.hostEngineDir, "main.py"), local.hostEnvironmentMarker, local.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_music3_dit_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "diffusion_models", "krea2_turbo_nvfp4.safetensors"),
      join(paths.modelRoot, "comfyui", "diffusion_models", "qwen_image_2.1_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "loras", "KNP_V2_copy_copy.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "minimax_music3_text_encoder_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_4b_fp8_scaled.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_8b_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_music3_dav.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "qwen_image_vae.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "qwen_image_2.1_vae_bf16.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }

    expect(localComfyUIRecipeIds(paths)).toEqual(["h3-video", "minimax-music3-audio", "krea2-turbo-image", "krea2-nsfw-image", "qwen-image"]);
    const store = SqliteStore.memory();
    expect(reconcileLocalComfyUIConfiguration(store, paths)).toBe(true);
    expect(store.listRecipes().filter((recipe) => recipe.playbookId === "comfyui").map((recipe) => recipe.id).sort()).toEqual([
      "h3-video",
      "krea2-nsfw-image",
      "krea2-turbo-image",
      "minimax-music3-audio",
      "qwen-image",
    ]);
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video" }));
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "audio", recipeId: "minimax-music3-audio" }));
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "image", recipeId: "qwen-image" }));
    const qwen = store.listRecipes().find((recipe) => recipe.id === "qwen-image")!;
    expect(qwen).toMatchObject({ displayName: "Qwen Image 2.1", modelId: "qwen-image-2.1-int8" });
    store.upsertRecipe({ ...qwen, displayName: "Qwen Image 2512 + Edit 2511" });
    expect(reconcileLocalComfyUIConfiguration(store, paths)).toBe(true);
    expect(store.listRecipes().find((recipe) => recipe.id === "qwen-image")).toMatchObject({
      displayName: "Qwen Image 2.1",
      modelId: "qwen-image-2.1-int8",
    });
    store.close();
  });

  it("removes the retired PinkCherry recipe and repairs its route", () => {
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-retired-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const local = localComfyUIPaths(paths);
    for (const file of [
      join(local.hostEngineDir, "main.py"), local.hostEnvironmentMarker, local.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }

    const store = SqliteStore.memory();
    const retired = createComfyUIPlaybook({ engineDir: local.engineDir }).recipes[0]!;
    store.upsertRecipe({ ...retired, id: "pinkcherry-h3-video", modelId: "retired-pinkcherry" });
    store.upsertRoute({ id: "video", displayName: "Video generation", recipeId: "pinkcherry-h3-video", kind: "video", enabled: true });

    expect(reconcileLocalComfyUIConfiguration(store, paths)).toBe(true);
    expect(store.listRecipes().some((recipe) => recipe.id === "pinkcherry-h3-video")).toBe(false);
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video" }));
    store.close();
  });

  it("preserves user-edited recipe names when startup discovery refreshes operational configuration", () => {
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-name-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const local = localComfyUIPaths(paths);
    for (const file of [
      join(local.hostEngineDir, "main.py"), local.hostEnvironmentMarker, local.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }

    const store = SqliteStore.memory();
    reconcileLocalComfyUIConfiguration(store, paths);
    const recipe = store.listRecipes().find((candidate) => candidate.id === "h3-video")!;
    store.upsertRecipe({ ...recipe, displayName: "My H3 video model", configuration: { stale: true } });

    reconcileLocalComfyUIConfiguration(store, paths);

    expect(store.listRecipes().find((candidate) => candidate.id === "h3-video")).toMatchObject({
      displayName: "My H3 video model",
      configuration: expect.not.objectContaining({ stale: true }),
    });
    store.close();
  });

  it("moves a legacy H3 audio route to Music 3 when the audio model is installed", () => {
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-h3-audio-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const local = localComfyUIPaths(paths);
    for (const file of [
      join(local.hostEngineDir, "main.py"), local.hostEnvironmentMarker, local.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_music3_dit_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "minimax_music3_text_encoder_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_music3_dav.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }

    const store = SqliteStore.memory();
    const legacyH3 = createComfyUIPlaybook({ engineDir: local.engineDir }).recipes[0]!;
    store.upsertRecipe({ ...legacyH3, capabilities: { ...legacyH3.capabilities, modalities: { ...legacyH3.capabilities.modalities!, output: ["video", "audio"] } } });
    store.upsertRoute({ id: "audio", displayName: "Audio generation", recipeId: "h3-video", kind: "audio", enabled: true });

    reconcileLocalComfyUIConfiguration(store, paths);

    expect(store.listRecipes().find((recipe) => recipe.id === "h3-video")?.capabilities.modalities?.output).toEqual(["video"]);
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "audio", recipeId: "minimax-music3-audio", kind: "audio", enabled: true }));
    expect(store.listRoutes()).toContainEqual(expect.objectContaining({ id: "video", recipeId: "h3-video", kind: "video", enabled: true }));
    store.close();
  });

  it("writes generated media to a Windows output folder and moves an engine registered before", () => {
    expect(guestMountPath("C:\\Users\\yanfi\\Pictures\\ComfyUI")).toBe("/mnt/c/Users/yanfi/Pictures/ComfyUI");
    expect(guestMountPath("D:/media/")).toBe("/mnt/d/media");
    const root = mkdtempSync(join(tmpdir(), "fitz-comfy-reconcile-output-")); roots.push(root);
    const paths: FitzRuntimePaths = {
      dataRoot: join(root, "data"), databasePath: join(root, "data", "fitz.db"), piAgentDir: join(root, "data", "pi"),
      logsDir: join(root, "data", "logs"), cacheDir: join(root, "data", "cache"), llmRoot: join(root, "llm"),
      engineRoot: join(root, "llm", "engines"), modelRoot: join(root, "llm", "models"), ggufModelRoot: join(root, "llm", "models", "gguf"), runtimeRoot: join(root, "data", "runtimes"), snapshotsDir: join(root, "data", "snapshots"), artifactsDir: join(root, "data", "artifacts"), backupsDir: join(root, "data", "backups"),
    };
    const before = localComfyUIPaths(paths);
    for (const file of [
      join(before.hostEngineDir, "main.py"), before.hostEnvironmentMarker, before.hostModelConfigPath,
      join(paths.modelRoot, "comfyui", "diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"),
      join(paths.modelRoot, "comfyui", "text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_video_vae_fp16.safetensors"),
      join(paths.modelRoot, "comfyui", "vae", "minimax_h3_audio_vae_fp32.safetensors"),
    ]) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "fixture"); }
    const store = SqliteStore.memory();
    reconcileLocalComfyUIConfiguration(store, paths);
    expect(store.getEngine("comfyui")?.launchArguments).toContain("/llm/logs/comfyui-output");

    const moved = { ...paths, comfyuiOutputDir: join(root, "Pictures", "ComfyUI") };
    const after = localComfyUIPaths(moved);
    reconcileLocalComfyUIConfiguration(store, moved);
    expect(store.getEngine("comfyui")?.launchArguments).toContain(after.outputDir);
    expect(store.getEngine("comfyui")?.launchArguments).not.toContain("/llm/logs/comfyui-output");
    expect(after.outputDir).toMatch(/^\/mnt\/[a-z]\/.*\/Pictures\/ComfyUI$/);
    store.close();
  });
});
