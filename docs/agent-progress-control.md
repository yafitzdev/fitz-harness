# Agent progress control

Fitz uses one task-independent policy for every Pi run. It does not classify
requests or assign research budgets by task type. The old production 100-tool
root budget is replaced by model-round progress control. Explicit worker-role
tool limits remain independent dispatch constraints.

## Boundaries and decisions

- A step is an admitted model round, not an individual tool call. Planning-only
  rounds, denied-tool rounds and internal plan continuations all count. Batching
  does not consume extra steps. Counters survive SDK continuations and compaction.
- Before starting another round after 50, 75, 100 or 125 steps, the runtime awaits
  a progress check. A naturally completed answer does not need an extra check.
- After 150 work rounds, no further work round is admitted. One finalization
  round is reserved separately; it cannot start another tool loop.
- The checker is a fresh, non-streaming, tool-free request on the same configured
  route, through the same authenticated gateway. There is no separate local model
  load or fallback route. Output is limited to 512 tokens. Template thinking is
  disabled when the route advertises that control.
- Input includes the current request, user steering, a bounded plan snapshot,
  five detailed steps, a compact action log since the previous checkpoint, and
  the previous verdict. Large fields are explicitly truncated; binary/image
  results are excluded and tool-result secret redaction is reused.
- The judge must distinguish repeated actions/failures and aimless exploration
  from useful work, including tests after edits. Different paths alone do not
  prove progress. A wrap-up decision must cite observed step numbers. This is
  fallible semantic judgment, not a mathematical loop detector.
- Malformed, unsupported, failed or timed-out checks fail open; the 150-step
  ceiling still applies. Checks have a 30-second timeout and no retry loop. User
  cancellation aborts the check; steering received during a check invalidates a
  stale stop verdict.

## Enforced finalization

The gate runs at Pi's awaited context boundary, after the previous tool round
has settled. It is outside extension hooks, whose errors Pi can swallow.

On a stop decision, the runtime closes all tool admission (including plans,
delegation and tool discovery), removes tool schemas, requests `tool_choice=none`,
and allows one summary with at most 2,048 output tokens and a 60-second deadline.
The host cancels outstanding child runs. Automatic summary retries are disabled.
Another attempted model round is rejected before provider dispatch. A missing or
failed summary produces a deterministic fallback, not an endlessly retried run.

The final response may report findings and unfinished work without falsely
completing plan items. A limited run completes with `stopReason=progress_check`
or `step_limit`; its unfinished plan is retained. `run.progress` events record
checkpoint decisions, explanations and evidence IDs. Verdict notices persist in
the conversation work stream and are restored after reopening the app. They are
not ordinary user messages or model reasoning sent back in future context.

## Verification and calibration

`progress-check.test.ts` tests the full default schedule, bounds, malformed
verdicts, timeouts and cancellation. `progress-check.integration.test.ts` drives
the actual Pi SDK against a mock model endpoint, including models that ignore
the no-tools instruction and failed/hung final summaries. Host and desktop tests
cover durable completion reasons, transcript replay and status rendering.

To inspect historical checkpoint inputs without loading a model or changing a
session:

```powershell
pnpm exec tsx scripts/replay-progress-check.ts --session <session-id>
```

For explicit live calibration, add `--judge`. Set `FITZ_AGENT_API_KEY` for an
authenticated gateway; optionally pass `--base-url`, `--model` and the discovered
`--thinking-field`. This makes inference requests and can load the configured
route. Replay itself opens SQLite read-only and does not execute historical
tools, alter the session, or continue the original run. Compare the wandering
session with productive long runs before treating evaluator accuracy as proven.
