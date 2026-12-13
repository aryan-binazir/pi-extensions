# 022: Bounded tool-free side completions

Status: accepted.

## Context

BTW and the subagent tracker independently resolved authentication, applied
endpoint overrides, normalized a tool-free context and consumed provider streams.
Both needed the normalization repair in #59. Their native OpenAI and Codex wire
tests duplicated request serialization checks. BTW also carried the Claude
bridge cache-retention rule from #77 and the captured main-turn prompt rule from
#79.

The module first applied that cache rule to every Claude bridge model, because
its only other caller, the tracker, never selects one. Regen then became a third
caller with its own system prompt and a configurable model. Bridge 0.11.0 fails
a cached request whose system prompt neither matches nor embeds a capture, so Regen on a bridge
model failed with "naming failed (provider)". The cache choice moved to BTW.

## Decision

`extensions/side-completion.ts` exports one async `sideCompletion(request)`
function. The request contains the selected model, a registry for authentication
and provider lookup, system prompt, user messages, character/token limits and an abort
signal. Optional reasoning, cache retention, session ID, start/text callbacks and a
final-versus-delta text choice preserve the callers' request and display policies.
It returns bounded text or a discriminated failure carrying bounded text and,
for thrown errors and aborts, the original error value. Auth failures and
provider error events carry an `Error` built from their message; an unavailable
provider has only its failure kind. Caller wording and error clipping stay
outside the module.

The module resolves auth, applies its `baseUrl`, forwards headers/environment,
normalizes `tools: []` and calls the provider's public simple stream. It forwards
the caller's token budget unchanged. BTW bounds that budget against a usable
model maximum; the tracker retains its fixed 1,024-token request. Cache retention
defaults to `none` for every provider, and the module has no provider-specific
rule. On the Claude bridge, `none` selects the standalone route: tool-free, with
the caller's system prompt forwarded verbatim. That suits a caller with its own
prompt, such as Regen. A caller that sends a prompt the bridge captured asks for
`short`; only BTW does.
Messages accept only `UserMessage[]`, matching the callers' inert snapshot/history
projection. A generic `Message[]` would also admit system tool declarations that
Pi preserves even with `tools: []`. Those are outside this module's interface.

Deltas stop at the character limit, including an exact-limit delta, and abort
the transport. Final text is bounded across text blocks without aborting a
completed transport. Tool-use completions are failures and no tool executes.
Provider errors, unavailable providers, cancellation, empty text and streams
without a completion have distinct failure kinds. Authentication and iteration
race cancellation, including providers that ignore their signal. Iterator cleanup
is requested without waiting for a stuck provider. Successful completion does
not abort the caller's signal.

BTW selects final-message text and receives bounded deltas for live rendering.
It maps cap and tool-use failures to its existing statuses and keeps their text
in followup history. Provider failures retain their draft in the overlay and stay
out of history. BTW's existing incomplete-stream policy also stays: partial text
joins history; no text shows "Provider returned no text" and retains an empty
answer. The module reports the incomplete failure rather than calling it a
successful completion. The tracker selects delta text, accepts a nonempty capped
report and rejects incomplete, empty and tool-use reports. Its fingerprint,
minute cadence, deadline and prompt remain in `tracker.ts`.

BTW owns snapshot projection, retained-tail compaction compatibility, overlay UI
and history. Its projection chooses the last main-agent turn's prompt for the
bridge and preserves that complete prompt for matching the provider's capture.
That choice requires session history, which this module does not receive. BTW
records that prompt when a run ends on any model, since the model can change to
the bridge before the overlay opens, and skips it only while no `claude-bridge`
provider is registered. During a run it reads the live prompt. BTW also chooses cache retention and the session id. The
bridge gets short retention, so the provider projects the captured prompt rather
than forwarding it verbatim, and a new session id for each question.
`openai-codex-responses` models, and `openai-responses` models with no cache-write
price, get short retention and one session id for the overlay, which BTW releases
with `cleanupSessionResources` on close. Every other model gets no retention and
a new session id for each question. The tracker still selects only
`openai-codex/gpt-6-luna`. Regen sends its own naming prompt to its configured
model and keeps the default.

## Relationship to independent extensions

Like the root leaf modules in [ADR 018](018-terminal-text.md), this module has three
production consumers and one small interface. It imports Pi provider types and
normalization, but has no extension registration, lifecycle, events, configuration,
session state or UI. Each extension still owns its Pi adapter. It is a provider
call module, consistent with the independent entrypoints in
[ADR 000](000-package.md) and the no-integration-framework decision in
[ADR 006](006-search-fast-power.md). It is not a manifest entrypoint.

## Verification

`tests/side-completion.test.ts` owns synthetic event tests for bounds, failures,
cancellation, incomplete streams, caller token budgets, endpoint overrides and the
cache-retention default and override. Real OpenAI, Codex and pi-messages serializers use injected fetch
responses and synthetic credentials. Native wire tests and BTW's pi-messages
transport fixture moved out of caller tests. BTW tests retain prompt projection,
its bridge cache choice, final text/history, status and overlay checks; a Regen test
names a session on a simulated bridge model through the module; tracker tests retain exact prompt,
model, observations, reports, cadence and generation checks. No Pi session is
needed for the module, so the real-session harness in ADR 023 is not involved.

Local verification is `npm run check`. A real Pi TUI drive separately checks BTW
answering and close-during-request cancellation. Tracker runtime behavior is
covered by tests only. Fast Mode's existing provider wrapper remains a separate
provider integration and still calls the simple stream directly.
