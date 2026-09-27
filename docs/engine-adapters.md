# Adapters and the inference registry

Fitz can host different inference engines without giving each engine its own product-level routing policy. Engines provide launch and transport mechanics; the host applies one common local residency contract.

The distinction is deliberate:

- `packages/adapter-*` contains small, Fitz-owned TypeScript integration code and belongs in Git.
- `/llm/engines/*` contains third-party engine checkouts or builds and never belongs in the Fitz repository.
- models, logs, and generated output are runtime state and never belong in either source checkout.

## Canonical inference registry

All Fitz-owned engines, registrations, and model payloads live in the managed `wsl-inference` WSL distribution beneath `/llm`:

```text
/llm/
  engines/         # independent engine repositories or builds
  models/          # small registration JSON plus model payload trees
  config/          # shared engine configuration and extensions
  logs/            # engine logs and generated runtime output
  README.md        # machine-level onboarding and placement rules
```

Windows accesses the same tree at `\\wsl.localhost\wsl-inference\llm`. There is no second Windows model or engine registry.

FreeToken's registration lives under models/freetoken/. On this machine it uses the canonical inference-linux runtime in wsl-inference, with its engine code under /llm/engines/freetoken, Python/CUDA dependencies and CLI under /llm/engines/freetoken/.venv, and model payload under /llm/models/freetoken. Fitz validates those paths, launches FreeToken as root, checks /health and /v1/models, and owns process shutdown. Explicit external WSL registrations remain supported for other installations.

`FITZ_LLM_ROOT` is the only supported registry-location override. Fitz derives `engines/` and `models/` from it as one unit and refuses to start when the registry is inside the Fitz Harness application tree. Engine placement is infrastructure configuration, not a mutable application setting.

Engine repositories under `engines/` are treated as read-only by Fitz. Installation and upstream Git updates remain independent of the app. Engine-specific environments and libraries live under their engine directory. Model payloads, shared configuration, and logs remain outside engine checkouts.

## Engine registration

The Playbooks workspace discovers immediate children beneath `engines/`. Discovery never copies or installs an engine. A generic managed engine registration records its launch command, arguments, working directory, health endpoint, and runtime id in SQLite. Launch arguments can use `{host}`, `{port}`, `{model}`, and `{context}` placeholders.

Onboarding has four explicit phases: provision an engine into the external registry, verify its executable and payloads, register its launch metadata, and reconcile runnable recipes. Specialized provisioners may automate the first phase, but adapters never own engine source or model payloads.

Specialized reconcilers may materialize recipes from registration JSON—for example vLLM registrations under `models/vllm/` and GGUF registrations beneath `models/gguf/`. A registration describes a runnable recipe; it does not assign a route. Missing payloads dematerialize the recipe instead of leaving an unusable route behind.

FreeToken registrations use engine: "freetoken" and format: "ftw-nvfp4". The inference-linux runtime id is accepted only for the canonical wsl-inference root-owned installation beneath /llm. Conflicting declarations for an external runtime are ignored rather than resolved by file ordering.

FreeToken registrations may set recipe.serving.pinBudgetGb to a positive number of GiB. Fitz passes it as FREETOKEN_PIN_BUDGET_GB to the managed WSL process; omission retains FreeToken's default. This is a measured machine setting, not a universal WSL limit. This PC's Qwen3.8 registration uses 64 with moeStrategy: "offload", matching the tested 128K configuration. Fitz invokes the registered ft executable directly, so environment settings in separate shell launchers do not apply.

## Chat-template reasoning controls

Local recipe discovery reads the model's own Jinja chat template and records only exact, centrally registered reasoning conventions. FreeToken and vLLM read `chat_template.jinja` or `tokenizer_config.json`; llama.cpp reads the `tokenizer.chat_template` GGUF metadata value. The protocol registry recognizes effort, thinking-enable, reasoning-preservation, and reasoning-budget field families. It also derives the model's declared effort values, so the product's Light, Normal, and High choices can map to values such as `low`, `medium`, and `xhigh` without a model-name branch.

The detected controls are recipe capabilities. At request time the selected recipe is the single source for the fields sent through `chat_template_kwargs`. If the template cannot be read, contains no recognized fields, or declares an ambiguous effort scale, Fitz does not invent a mapping or send an override; the model template keeps its defaults.

## Common local policy

The host administrator assigns one local text recipe to **Default**. That recipe may use NInfer, llama.cpp, vLLM, or another conforming adapter. Fitz warms it at startup, keeps it resident, and force-stops it when the hosting desktop closes.

Local scheduling is deliberately engine-agnostic:

- one model-bearing local engine active at a time;
- up to three local calls in the host lane, capped further by the active recipe's `maxConcurrentGenerations`;
- no parked secondary engines or configurable preload set;
- local media may temporarily displace Default and must restore it afterward;
- changing the chat choice does not start or test an engine.

Consequently, tool-capable vLLM, llama.cpp, and NInfer recipes launch with three generation slots: one main call and up to two same-model workers. The global policy gives the main agent at most 131,072 tokens and targets 32,768 tokens per worker. Near a capacity boundary, local workers may shrink uniformly to no less than 29,492 tokens so an otherwise viable worker is not lost. Adapters report loaded context capacity through the same contract, regardless of engine implementation.

An agent-capable recipe does not own topology. It describes the model and its launch; the adapter reports the loaded engine's capacity; the global policy derives main and worker allocation. Recipe configuration never stores a main-agent prompt, worker count, worker context, worker roles, or worker instructions. At dispatch time the main agent selects a role identifier; the host resolves it deterministically from the global versioned role registry and snapshots that definition into the child run.

## Cloud connections

OpenAI-compatible connections belong to the authenticated consumer who created them. Their recipes are visible only to that owner and can be assigned to two roles:

- **Smart**: an optional cloud model selected for a main-agent turn and for its single optional concurrent Smart peer.
- **Fast workers**: an optional cloud model selected for a main-agent turn and used by its Fast children.

Smart and Fast execute in the bounded cloud lane and may overlap. Cloud delegation is effort-dependent and separate from output tokens. Light launches no cloud children. At Normal, either route can launch up to three Fast children. At High, either route can launch up to six Fast children; Smart may additionally launch two Smart peers for crucial independent work. Those peers are not overflow capacity for routine Fast work. Cloud main agents use 131,072-token working windows and workers use 32,768-token windows. A local Default turn uses the same-model local policy: no workers at Light, one at Normal, and all capacity-derived workers at High.

Credentials are stored by the desktop using Electron safe storage and are registered on the host under owner-and-connection-scoped environment variable names. One user cannot bind another user's discovered recipe.

## Runtime adapters and test support

- **NInfer**: managed local text engine optimized for its supported model set.
- **llama.cpp**: managed local GGUF text/VLM server.
- **vLLM**: managed local Linux text server materialized from strict registration JSON.
- **FreeToken**: managed OpenAI-compatible FTW/NVFP4 server, including explicit external-WSL registrations for large existing payloads.
- **OpenAI-compatible**: remote text endpoints used for consumer-owned Smart/Fast roles.
- **ComfyUI and media providers**: local or remote media engines using the shared job pipeline.
- **Fake test support**: deterministic in-process text and media doubles used by tests and `dev:fake`; these are not installable engine packages.

The exact residency and displacement algorithm is documented in [model-residency.md](./model-residency.md).
