# Release History

## [Unreleased]

### Bugs Fixed
- Detect Azure Container Apps resources by default and skip VM metadata detection when an Azure platform is already identified.
- Keep the Azure Monitor SDK-stats compute-metadata lookup out of dependency and exception telemetry without disabling SDK stats.
- Agent365 exporter now refuses live exports to non-HTTPS or malformed endpoints before resolving a bearer token, instead of warning and sending the token over plaintext.
- Update the transitive `protobufjs` dependency to 7.6.6 in the distro and `aks-langchain` sample lockfiles to address CVE-2026-137193 and CVE-2026-137194.
- Pin `@azure/monitor-opentelemetry-exporter` to `1.0.0-beta.47` and keep `@opentelemetry/api` below 1.10. Fresh installs of 1.6.0 resolved exporter `1.0.0-beta.48`, which uses OpenTelemetry SDK 3.x and API 1.10, alongside the distro's OpenTelemetry SDK 2.x packages. That left invalid peer dependencies and stopped incoming request telemetry from exporting. A new fresh-install check (`npm run test:fresh-install`) verifies a clean `npm ls` and end-to-end Azure Monitor telemetry from a lockfile-free install.

### Other Changes
- **Breaking configuration change:** remove `maxPayloadBytes` from Agent365 exporter options and A365 configuration, including resolved options and distro forwarding. Remove this setting from existing configurations; there is no replacement. Raise the span truncation threshold to 1.25 MiB (1,310,720 bytes) and use a fixed internal 2 MiB (2,097,152-byte) estimated batch payload target, not a strict serialized HTTP-body cap. Existing span-count limits and truncation/chunking behavior are unchanged.

## [1.6.0] - 2026-11-05

### Bugs Fixed
- Isolate Agent365 durable delivery backoff by tenant, shared across that tenant's agents and live/replay paths. Continue replay past retryable failures and backed-off tenants without spending the attempt limit on deferred records; bound replay scans and preserve active backoff during registry eviction.
- Skip excluded durable records and backed-off tenants before leasing so blocked prefixes larger than the scan budget cannot starve healthy tenants across replay passes. Quarantine blank-tenant records before replay, retaining post-claim content validation.
- Preserve explicitly empty `extension_data` as nested `metadata: {}` in typed ExecuteTool payloads, including nested models, while continuing to omit absent/null metadata.
- Update OpenAI Agents to 0.15.0, Vitest and its coverage provider to 4.1.12, MSAL Node to 7.1.1, and vulnerable transitive dependencies across the distro and samples. OpenAI Agents 0.15.0 removes the vulnerable MCP/Express dependency chain.
- Require Node.js 22.23.4+, 24.22.1+, or 26.12.1+ on their respective release lines for security fixes.
- **Breaking change on Unix (Linux/macOS):** Agent365 offline buffering/replay now requires an explicitly configured, existing, absolute `durableDelivery.storageDirectory`. No automatic Unix temporary-directory fallback or root creation. Missing/invalid roots are logged and disable only disk buffering/replay; online export continues. Customers provision and maintain ownership, permissions (normally a private service-account-owned `0700` root), ACLs, and path-replacement protection; the SDK does not inspect or repair Unix access controls. Windows behavior, explicit-root cache identities, record compatibility, and retention limits are unchanged. Old temporary backlogs are not automatically migrated; see [storage provisioning and migration](A365_DOCUMENTATION.md#storage-provisioning-and-migration).

### Features Added
- Add explicit skill-loading, skill-resource-reading, and command refinements to `ExecuteToolScope` through typed `refinementDetails`. Emit skill/process attributes and semantic-convention span names, and support recording process exit codes after execution without changing error status. Ordinary tool calls remain unchanged.
- Add optional full tool endpoint URLs (`endpoint.url` -> `url.full`) and typed execute-tool transfer metadata for agent, human, and workflow targets. Export transfer enums and contracts, validate incompatible targets before creating spans, and preserve source agent identity.
- Add privacy-safe Model Observation attributes to `InferenceScope`, including the canonical served response model and cache read/write input-token counts. Attributes can be supplied when the scope starts or recorded after the response is available; inference operations accept enum values or canonical strings and use canonical OpenTelemetry names for both operation attributes and span names. Cache-token semantic-convention constants are exported. [#261](https://github.com/microsoft/opentelemetry-distro-javascript/pull/261)

### Other Changes
- Consolidate Dependabot dependency updates, update `actions/setup-node` to 7.1.0 and `actions/upload-artifact` to 7.0.2, and add a reproducible Fabric sample lockfile. Vite 8.3.5 and the Fabric sample's body-parser security patch remain pending availability through the required Microsoft package proxy; Vite is updated to the available 8.3.4 release.

## [1.5.0] - 2026-10-06

### Bugs Fixed
- Update `@grpc/grpc-js` from 1.14.4 to 1.14.5 in the root and AKS LangChain sample lockfiles to address [CVE-2026-101915](https://github.com/advisories/GHSA-f596-whhp-79r4) and [CVE-2026-101916](https://github.com/advisories/GHSA-m9gg-hp2v-232j). [#250](https://github.com/microsoft/opentelemetry-distro-javascript/pull/250)
- A365: centralize shared request attributes in the base scope, including session and conversation IDs, channel details, and `operationSource` as `service.name`, while retaining last-write-wins `recordAttributes()` behavior. [#243](https://github.com/microsoft/opentelemetry-distro-javascript/pull/243)
- Default `InvokeAgentScope` spans to `SpanKind.INTERNAL` while preserving explicit span-kind overrides. [#241](https://github.com/microsoft/opentelemetry-distro-javascript/pull/241)

### Features Added
- Add a standalone Agent365 service-to-service observability sample with two-stage MSAL authentication, expiry-aware token caching, safe diagnostics, deterministic manual telemetry, and all five manual scope types. [#244](https://github.com/microsoft/opentelemetry-distro-javascript/pull/244)
- Add typed ExecuteTool argument and result schemas with default schema_version: "1.0", collision-safe `extension_data` emitted under `metadata`, and non-throwing validation aligned with the .NET and Python distros. [#240](https://github.com/microsoft/opentelemetry-distro-javascript/pull/240)
- Add manual `sessionId` propagation to `ExecuteToolScope` and `InferenceScope`, plus opt-in custom baggage enrichment for recognized GenAI spans through `BaggageBuilder.customAttribute()` and `customAttributes()`. [#242](https://github.com/microsoft/opentelemetry-distro-javascript/pull/242)
- Add GenAI v1.42 InvokeAgent request, response, cache-token, and provider attribute capture for manual A365 scopes. [#239](https://github.com/microsoft/opentelemetry-distro-javascript/pull/239)

### Other Changes
- Raise the `@azure/monitor-opentelemetry-exporter` floor to `1.0.0-beta.46`, the latest exporter beta.
- Consolidate Dependabot updates for root markdown-it 14.3.2 and Hono 4.13.12, samples brace-expansion 5.0.12 and fast-uri 3.1.8, and root and samples ip-address 10.7.2. [#255](https://github.com/microsoft/opentelemetry-distro-javascript/pull/255)
- Add upstream compatibility contracts for OpenTelemetry resource detectors, service instance identity precedence, telemetry SDK pipelines, and W3C trace propagation. [#249](https://github.com/microsoft/opentelemetry-distro-javascript/pull/249)
- Add offline SDK throughput and signed memory benchmarks with raw artifacts and explicitly configured named OTLP log result export. [#246](https://github.com/microsoft/opentelemetry-distro-javascript/pull/246)
- Consolidate Dependabot updates for Vitest 4.1.11, Hono 4.13.7, qs 6.16.0, fast-uri 3.1.7, actions/deploy-pages 5.0.1, and actions/checkout 7.0.1. [#238](https://github.com/microsoft/opentelemetry-distro-javascript/pull/238)
- Document local npm lockfile regeneration for contributors who cannot access the Microsoft package proxy, while retaining the proxy-generated lockfile. [#245](https://github.com/microsoft/opentelemetry-distro-javascript/pull/245)
- Bump the samples' `ip-address` dependency from `10.4.0` to `10.7.2`. [#248](https://github.com/microsoft/opentelemetry-distro-javascript/pull/248)

## [1.4.0] - 2026-09-08

### Features Added
- Add enabled-by-default A365 durable store-and-forward delivery with explicit disable, network-only fallback when durable storage is unavailable, per-application bounded plaintext storage on protected volumes, replay with fresh tokens/current routing, retryable 401 handling, shared `Retry-After` backoff, token isolation, and bounded shutdown drain. [#226](https://github.com/microsoft/opentelemetry-distro-javascript/pull/226)
- Emit `gen_ai.output.type` and available GenAI request parameters on LangChain chat spans. [#213](https://github.com/microsoft/opentelemetry-distro-javascript/pull/213)
- Add an AKS LangChain auto-instrumentation sample with deployment instructions. [#219](https://github.com/microsoft/opentelemetry-distro-javascript/pull/219)

### Bugs Fixed
- Fix duplicate Bunyan logs, missing HTTP duration metrics, duplicate request filtering, and incorrect performance-counter values. [#212](https://github.com/microsoft/opentelemetry-distro-javascript/pull/212)
- Report the AKS resource detector SDKStats feature only when the current process detects valid AKS cluster metadata, not from customer-provided attributes or inherited feature flags. [#207](https://github.com/microsoft/opentelemetry-distro-javascript/pull/207)

### Other Changes
- Align Azure Monitor dependencies with `@azure/monitor-opentelemetry` `1.20.0`: raise the `@azure/monitor-opentelemetry-exporter` floor to `1.0.0-beta.45` and update `@azure/opentelemetry-instrumentation-azure-sdk` to `^1.1.0-beta.1`.
- Retain the matching OpenTelemetry core/SDK `2.10.0` / `0.221.0`, API `1.9.1`, semantic conventions `1.43.0`, and instrumentation dependency ranges used by the published Azure Monitor packages. The exporter update removes its older nested OpenTelemetry core/resources `2.9.0` and logs `0.220.0` copies.
- Align sample OpenTelemetry dependencies with the current release line. [#227](https://github.com/microsoft/opentelemetry-distro-javascript/pull/227)
- Update transitive dependencies flagged by Component Governance. [#223](https://github.com/microsoft/opentelemetry-distro-javascript/pull/223)
- Add integration and performance test workflows and require changelog entries in PR validation. [#217](https://github.com/microsoft/opentelemetry-distro-javascript/pull/217), [#224](https://github.com/microsoft/opentelemetry-distro-javascript/pull/224)
- Consolidate Dependabot updates, pin GitHub Actions to full-length commit SHAs, and update CI and sample dependencies. [#216](https://github.com/microsoft/opentelemetry-distro-javascript/pull/216), [#218](https://github.com/microsoft/opentelemetry-distro-javascript/pull/218), [#220](https://github.com/microsoft/opentelemetry-distro-javascript/pull/220), [#221](https://github.com/microsoft/opentelemetry-distro-javascript/pull/221), [#222](https://github.com/microsoft/opentelemetry-distro-javascript/pull/222)

## [1.3.0] - 2026-08-03

### Features Added
- Add top-level `enableSensitiveData` option to capture GenAI message content (prompts, completions, tool arguments/results, system instructions) for LangChain; content is hidden by default [#192](https://github.com/microsoft/opentelemetry-distro-javascript/pull/192)
- Emit `gen_ai.response.finish_reasons` on LangChain chat spans, extracted from the LLM run output [#196](https://github.com/microsoft/opentelemetry-distro-javascript/pull/196)
- Add console log collection via `@opentelemetry/instrumentation-console`; opt in with `instrumentationOptions: { console: { enabled: true } }` and filter by severity with `APPLICATIONINSIGHTS_INSTRUMENTATION_LOGGING_LEVEL` [#206](https://github.com/microsoft/opentelemetry-distro-javascript/pull/206)

### Other Changes
- Remove the unused `AZURE_MONITOR_DISTRO_VERSION` env var and its constant; the distro reports its version via `MICROSOFT_OPENTELEMETRY_VERSION` [#188](https://github.com/microsoft/opentelemetry-distro-javascript/pull/188)
- **HTTP spans now use stable HTTP semantic conventions only.** `@opentelemetry/instrumentation-http` `0.221.0` drops support for the old (v1.7.0) HTTP semconv and the `OTEL_SEMCONV_STABILITY_OPT_IN` opt-in. Spans now carry `http.request.method`, `http.response.status_code`, `url.full`, `url.path`, `url.scheme`, `server.address`, and `server.port` instead of `http.method`, `http.status_code`, `http.url`, `http.target`, `http.scheme`, `http.host`, and `net.*`. Azure Monitor request/dependency telemetry and Live Metrics are unaffected — the exporter and the distro read both sets of attributes — but custom span processors, samplers, or filters that read the old attribute names must be updated.
- Bump `@azure/monitor-opentelemetry-exporter` floor to `1.0.0-beta.44`
- Bump `@opentelemetry/*` core/SDK packages to `2.10.0` / `0.221.0` and instrumentation packages to their latest releases
- Bump `@azure/*` core packages and promote `@azure/opentelemetry-instrumentation-azure-sdk` to `^1.0.0`
- Adopt the object-based `BatchLogRecordProcessor` / `SimpleLogRecordProcessor` constructors introduced in `@opentelemetry/sdk-logs` `0.221.0`
- Upgrade the ESLint toolchain to ESLint 10 (with an explicit `@eslint/js` dev dependency) to clear transitive `brace-expansion` advisories
- Numerous Dependabot dependency bumps ([#193](https://github.com/microsoft/opentelemetry-distro-javascript/pull/193), [#194](https://github.com/microsoft/opentelemetry-distro-javascript/pull/194), [#195](https://github.com/microsoft/opentelemetry-distro-javascript/pull/195), [#197](https://github.com/microsoft/opentelemetry-distro-javascript/pull/197), [#198](https://github.com/microsoft/opentelemetry-distro-javascript/pull/198), [#199](https://github.com/microsoft/opentelemetry-distro-javascript/pull/199), [#200](https://github.com/microsoft/opentelemetry-distro-javascript/pull/200), [#201](https://github.com/microsoft/opentelemetry-distro-javascript/pull/201), [#202](https://github.com/microsoft/opentelemetry-distro-javascript/pull/202), [#203](https://github.com/microsoft/opentelemetry-distro-javascript/pull/203), [#204](https://github.com/microsoft/opentelemetry-distro-javascript/pull/204), [#205](https://github.com/microsoft/opentelemetry-distro-javascript/pull/205))

## [1.2.0] - 2026-07-02

### Bugs Fixed
- A365: forward `a365.maxQueueSize`, `a365.scheduledDelayMilliseconds`, `a365.maxExportBatchSize`, and `a365.exporterTimeoutMilliseconds` to the `BatchSpanProcessor` that wraps the `Agent365Exporter`.
- A365: add a configurable timeout to agentic token exchange so an unresponsive STS no longer hangs telemetry exports indefinitely

### Other Changes
- Raise minimum supported Node.js version to 22, aligning with OpenTelemetry and Azure SDK support policies
- Bump `@azure/monitor-opentelemetry-exporter` floor to `1.0.0-beta.43`
- Bump `@opentelemetry/*` core/SDK packages to `2.8.0` / `0.219.0`

## [1.1.0] - 2026-05-29

### Features Added
- Add network SDKStats (request success) for A365 + OTLP exporters [#145](https://github.com/microsoft/opentelemetry-distro-javascript/pull/145)
- Update message format to align with OTel spec [#155](https://github.com/microsoft/opentelemetry-distro-javascript/pull/155)
- Add `ApplyGuardrailScope` for security guardrail tracing [#157](https://github.com/microsoft/opentelemetry-distro-javascript/pull/157)
- Add main agent attribution propagation for GenAI spans [#158](https://github.com/microsoft/opentelemetry-distro-javascript/pull/158)
- Add `ContextualTokenResolver` with agentic user ID support [#159](https://github.com/microsoft/opentelemetry-distro-javascript/pull/159)

### Bugs Fixed
- LangChain: split request/response model and emit `gen_ai.response.id` [#127](https://github.com/microsoft/opentelemetry-distro-javascript/pull/127)
- Add product context fallback for subchannels [#133](https://github.com/microsoft/opentelemetry-distro-javascript/pull/133)
- Revert `getCallerBaggagePairs` userId fallback [#140](https://github.com/microsoft/opentelemetry-distro-javascript/pull/140)
- Scope `A365SpanProcessor.onStart` to GenAI spans only [#146](https://github.com/microsoft/opentelemetry-distro-javascript/pull/146)
- Respect `Retry-After` header on 429/503 responses in `Agent365Exporter` [#147](https://github.com/microsoft/opentelemetry-distro-javascript/pull/147)
- LangChain: populate `gen_ai.response.model` for Responses API (`useResponsesApi`) [#151](https://github.com/microsoft/opentelemetry-distro-javascript/pull/151)

### Other Changes
- Update telemetry SDK name to `microsoft-opentelemetry` [#134](https://github.com/microsoft/opentelemetry-distro-javascript/pull/134)
- Correct repository URLs from Azure to microsoft org and add API docs badge [#136](https://github.com/microsoft/opentelemetry-distro-javascript/pull/136)
- Only redeploy docs when package version changes [#141](https://github.com/microsoft/opentelemetry-distro-javascript/pull/141)
- Rename internal Statsbeat symbols to SdkStats (cleanup) [#152](https://github.com/microsoft/opentelemetry-distro-javascript/pull/152)
- Add `needs-author-feedback` GitHub Actions workflows [#160](https://github.com/microsoft/opentelemetry-distro-javascript/pull/160)
- Bump `@opentelemetry/*` core/SDK packages to 0.218.0 / 2.7.1 and instrumentation packages to latest releases
- Bump `@azure/monitor-opentelemetry-exporter` floor to `1.0.0-beta.42`
- Numerous Dependabot dependency bumps ([#137](https://github.com/microsoft/opentelemetry-distro-javascript/pull/137), [#138](https://github.com/microsoft/opentelemetry-distro-javascript/pull/138), [#139](https://github.com/microsoft/opentelemetry-distro-javascript/pull/139), [#143](https://github.com/microsoft/opentelemetry-distro-javascript/pull/143), [#144](https://github.com/microsoft/opentelemetry-distro-javascript/pull/144), [#148](https://github.com/microsoft/opentelemetry-distro-javascript/pull/148), [#149](https://github.com/microsoft/opentelemetry-distro-javascript/pull/149), [#153](https://github.com/microsoft/opentelemetry-distro-javascript/pull/153))

## [1.0.2] - 2026-05-11

### Bugs Fixed
- Fix `getCallerBaggagePairs` to resolve `userId` across all channels [#116](https://github.com/microsoft/opentelemetry-distro-javascript/pull/116)
- Import OpenAI agent types from `@openai/agents` to avoid version drift [#122](https://github.com/microsoft/opentelemetry-distro-javascript/pull/122)

### Other Changes
- Accept beta versions of azure monitor exporter but not preview versions [#110](https://github.com/microsoft/opentelemetry-distro-javascript/pull/110)
- Add explicit `enableConsoleExporters` to migration guide validation section [#121](https://github.com/microsoft/opentelemetry-distro-javascript/pull/121)
- Promote A365 sub-owners in CODEOWNERS [#123](https://github.com/microsoft/opentelemetry-distro-javascript/pull/123)

## [1.0.1] - 2026-05-01

### Other Changes
- Lazy-load LangChain tracer to avoid eager import of `@langchain/core` before instrumentation hooks register. Removed noise when openai and langchain packages are not installed [#98](https://github.com/microsoft/opentelemetry-distro-javascript/pull/98)
- Add Fabric/ADX getting started guide and sample app [#100](https://github.com/microsoft/opentelemetry-distro-javascript/pull/100)

## [1.0.0] - 2026-04-30

First stable (GA) release. Promotes all functionality from the 0.1.0-beta series.

### Breaking Changes
- A365: `a365.enabled: true` now registers only the `A365SpanProcessor`. Set `a365.enableObservabilityExporter: true` (or `ENABLE_A365_OBSERVABILITY_EXPORTER=true`) to also add the A365 HTTP exporter. ([#93](https://github.com/microsoft/opentelemetry-distro-javascript/pull/93))
- A365: `ENABLE_A365_OBSERVABILITY_EXPORTER` env var now toggles only the HTTP exporter, not the master `a365.enabled` flag. ([#83](https://github.com/microsoft/opentelemetry-distro-javascript/pull/83), [#93](https://github.com/microsoft/opentelemetry-distro-javascript/pull/93))
- Remove `hostDetector` from default resource detectors. Host attributes (`host.name`, `host.id`, etc.) are no longer added by default. Opt back in via `OTEL_NODE_RESOURCE_DETECTORS=env,host,os`. ([#97](https://github.com/microsoft/opentelemetry-distro-javascript/pull/97))

### Features Added
- Add `a365.enableObservabilityExporter`, `a365.observabilityScopeOverride`, and `a365.logLevel` code options as equivalents of `ENABLE_A365_OBSERVABILITY_EXPORTER`, `A365_OBSERVABILITY_SCOPES_OVERRIDE`, and `A365_OBSERVABILITY_LOG_LEVEL`. Programmatic values take precedence over env vars. ([#93](https://github.com/microsoft/opentelemetry-distro-javascript/pull/93))
- Expose all A365 exporter/batching settings (`maxQueueSize`, `scheduledDelayMilliseconds`, `exporterTimeoutMilliseconds`, `httpRequestTimeoutMilliseconds`, `maxExportBatchSize`, `maxPayloadSizeInBytes`, `useS2SEndpoint`) in the main config through `A365Options`. ([#94](https://github.com/microsoft/opentelemetry-distro-javascript/pull/94))
- Make Statsbeat feature/instrumentation tracking universal across Azure Monitor, A365, and OTLP paths. Add a standalone SDKStats pipeline that emits Feature/Instrumentation SDKStats to the Application Insights Statsbeat ingestion endpoint. New distro feature bits: `A365_EXPORT` (512), `OTLP_EXPORT` (1024), `CONSOLE_EXPORT` (2048). ([#85](https://github.com/microsoft/opentelemetry-distro-javascript/pull/85))
- Report `mot` SDK version prefix to Azure Monitor and Quickpulse so `ai.internal.sdkVersion` surfaces the distro version. ([#86](https://github.com/microsoft/opentelemetry-distro-javascript/pull/86))

### Bugs Fixed
- `ENABLE_A365_OBSERVABILITY_EXPORTER` environment variable now correctly acts only as a secondary toggle within an already-configured A365 setup, preventing it from silently disabling HTTP instrumentation or creating a broken exporter. ([#83](https://github.com/microsoft/opentelemetry-distro-javascript/pull/83))
- Enable GenAI instrumentations (OpenAI Agents, LangChain) by default for all users. Previously they were only initialized when `instrumentationOptions` explicitly included them. ([#87](https://github.com/microsoft/opentelemetry-distro-javascript/pull/87))

### Other Changes
- Documentation updates for A365 observability. ([#82](https://github.com/microsoft/opentelemetry-distro-javascript/pull/82))
- Add custom SpanProcessor filtering scenario to A365 migration guide. ([#89](https://github.com/microsoft/opentelemetry-distro-javascript/pull/89))
- Update A365 documentation title, Learn docs links, and expand migration guide with resource config, auto-instrumentation behavior, and troubleshooting guidance. ([#96](https://github.com/microsoft/opentelemetry-distro-javascript/pull/96))
- Add issue templates, auto-label workflow, and code owner notification action. ([#60](https://github.com/microsoft/opentelemetry-distro-javascript/pull/60), [#62](https://github.com/microsoft/opentelemetry-distro-javascript/pull/62))

## [0.1.0-beta.1] - 2026-04-27

First beta release. Promotes all functionality from the 0.1.0-alpha series.

### Breaking Changes
- When A365 is enabled through configured A365 options, non-GenAI instrumentations are now disabled by default unless explicitly enabled in `instrumentationOptions`. `ENABLE_A365_OBSERVABILITY_EXPORTER` no longer activates A365 on its own; it only toggles the exporter within an already-configured A365 setup. ([#79](https://github.com/microsoft/opentelemetry-distro-javascript/pull/79))
- Align GenAI instrumentations with A365 observability schema: use structured message format, update span kinds and attributes (`gen_ai.agent.name`, `gen_ai.conversation.id`, `error.type`), and remove `isContentRecordingEnabled` option (content is now always recorded). ([#75](https://github.com/microsoft/opentelemetry-distro-javascript/pull/75))

### Features Added
- Add ESM loader entrypoint (`@microsoft/opentelemetry/loader`) and document ESM support. ([#74](https://github.com/microsoft/opentelemetry-distro-javascript/pull/74))

### Bugs Fixed
- `ENABLE_A365_OBSERVABILITY_EXPORTER` environment variable no longer activates A365 on its own. A365 options must be provided in code; the env var only toggles the exporter within an already-configured A365 setup. ([#43](https://github.com/microsoft/opentelemetry-distro-javascript/issues/43))
- Fix `Agent365Exporter` not emitting `[EVENT]:` export outcome logs to a logger configured via `configureA365Logger` after the exporter was constructed. The exporter previously cached the logger snapshot at construction time, so the distro-bootstrapped exporter never picked up partner-supplied loggers. ([#81](https://github.com/microsoft/opentelemetry-distro-javascript/pull/81))
- Register `A365SpanProcessor` for console fallback path so `telemetry.sdk.*` attributes and baggage-to-span enrichment are present when the A365 exporter is disabled. ([#78](https://github.com/microsoft/opentelemetry-distro-javascript/pull/78))
- Restore `AgenticTokenCache` that was accidentally removed in #66. ([#77](https://github.com/microsoft/opentelemetry-distro-javascript/pull/77))

### Other Changes
- Bump postcss from 8.5.8 to 8.5.10. ([#72](https://github.com/microsoft/opentelemetry-distro-javascript/pull/72))

## [0.1.0-alpha.6] - 2026-04-24

### Breaking Changes
- Remove `A365BaggageOptions` and `A365HostingOptions` configuration types and the `a365.baggage` and `a365.hosting` configuration options. These options were never hooked up to runtime behavior and do not exist in the baseline package. `A365SpanProcessor` is now unconditionally enabled whenever A365 export is enabled. See the [A365 migration guide](./MIGRATION_A365.md) for details. ([#66](https://github.com/microsoft/opentelemetry-distro-javascript/pull/66))

### Features Added
- Add `configureA365Hosting(adapter, options?)` helper for one-line A365 hosting middleware setup. ([#55](https://github.com/microsoft/opentelemetry-distro-javascript/pull/55))
- Add `AgenticTokenCache` for built-in token caching support. ([#68](https://github.com/microsoft/opentelemetry-distro-javascript/pull/68))
- Migrate `PerRequestSpanProcessor` from Agent365-nodejs. ([#70](https://github.com/microsoft/opentelemetry-distro-javascript/pull/70))

### Bugs Fixed
- Fix hosting middleware for plain CloudAdapter activities. ([#64](https://github.com/microsoft/opentelemetry-distro-javascript/pull/64))
- Restore A365 exporter event logs for export outcomes. ([#67](https://github.com/microsoft/opentelemetry-distro-javascript/pull/67))

### Other Changes
- Unify GenAI init order and add distro integration coverage. ([#63](https://github.com/microsoft/opentelemetry-distro-javascript/pull/63))
- Temporarily remove co-code owners. ([#65](https://github.com/microsoft/opentelemetry-distro-javascript/pull/65))
- Update A365 migration guide. ([#69](https://github.com/microsoft/opentelemetry-distro-javascript/pull/69))

## [0.1.0-alpha.5] - 2026-04-24 

### Breaking Changes
- Remove Azure Functions auto-instrumentation support from this package. The `instrumentationOptions.azureFunctions` option is no longer available. ([#45](https://github.com/microsoft/opentelemetry-distro-javascript/pull/45))
- Remove JSON configuration support (`applicationinsights.json`, `APPLICATIONINSIGHTS_CONFIGURATION_FILE`, and `APPLICATIONINSIGHTS_CONFIGURATION_CONTENT`). Configuration now comes only from programmatic options and environment variables. ([#49](https://github.com/microsoft/opentelemetry-distro-javascript/pull/49))
- Remove `PerRequestSpanProcessor` and `PerRequestSpanProcessorOptions` from the public API. ([#47](https://github.com/microsoft/opentelemetry-distro-javascript/pull/47))

### Features Added
- Expose additional A365 public configuration options through `A365Options`: `serviceNamespace`, `exporterOptions`, `observabilityLogLevel`, and `logger`.
- Add A365 logger configuration support with injectable `ILogger`, `configureA365Logger`, `getA365Logger`, and env override via `A365_OBSERVABILITY_LOG_LEVEL`.
- Apply A365 exporter tuning options to batch processor/exporter wiring and support global `service.namespace` resource merge when configured via A365 options.

### Bugs Fixed
- Prevent ESM/CJS interop regressions by removing the problematic Azure Functions instrumentation path and adding explicit built-ESM import regression coverage. ([#45](https://github.com/microsoft/opentelemetry-distro-javascript/pull/45))
- Remove startup noise caused by implicit JSON config file probing in the Microsoft distro. ([#49](https://github.com/microsoft/opentelemetry-distro-javascript/pull/49))

### Other Changes
- Expand PR validation checks to run unit tests, functional tests, and a built ESM import smoke test. ([#45](https://github.com/microsoft/opentelemetry-distro-javascript/pull/45))
- Bump hono from 4.12.12 to 4.12.14. ([#19](https://github.com/microsoft/opentelemetry-distro-javascript/pull/19))
- Expand PR validation checks to run unit tests, functional tests, and a built ESM import smoke test.
- Update README and A365 migration guide with actionable configuration documentation, including `a365.exporterOptions` details and migration-focused steps.

## [0.1.0-alpha.4] - 2026-04-22

### Breaking Changes
- Remove `PerRequestSpanProcessor` and its `PerRequestSpanProcessorOptions` from the public API. The `perRequestExport` option on `A365Options` and the `ENABLE_A365_OBSERVABILITY_PER_REQUEST_EXPORT` environment variable have also been removed. ([#40](https://github.com/microsoft/opentelemetry-distro-javascript/pull/40))
  - **Migration:** If you were relying on per-request export behaviour, use the now-public `Agent365Exporter` together with any OTel-compatible `SpanProcessor`. See the [migration guide](./MIGRATION_A365.md#custom-span-export) for an example.

### Features Added
- Export `Agent365Exporter`, `Agent365ExporterOptions`, and `TokenResolver` as public API to enable custom span processor configurations. ([#40](https://github.com/microsoft/opentelemetry-distro-javascript/pull/40))
- Add console exporter ([#35](https://github.com/microsoft/opentelemetry-distro-javascript/pull/35))
- Conditional azure monitor and readme updates ([#33](https://github.com/microsoft/opentelemetry-distro-javascript/pull/33))
- Add a365 hosting middleware ([#29](https://github.com/microsoft/opentelemetry-distro-javascript/pull/29))

### Bugs Fixed
- Fix A365 scopes producing no-op spans with zeroed trace/span IDs after distro initialization. ([#41](https://github.com/microsoft/opentelemetry-distro-javascript/pull/41))
- Remove legacy useAzureMonitor API and add Azure Monitor E2E tests([#38](https://github.com/microsoft/opentelemetry-distro-javascript/pull/38))

## [0.1.0-alpha.3] - 2026-04-21

### Features Added
- Vendor A365 observability code in-repo: scopes, exporter, processors, baggage, context propagation, and configuration ([#27](https://github.com/microsoft/opentelemetry-distro-javascript/pull/27))
- Add Azure Monitor disable flag ([#30](https://github.com/microsoft/opentelemetry-distro-javascript/pull/30))

### Bugs Fixed
- Fix dual ESM/CJS output ([#30](https://github.com/microsoft/opentelemetry-distro-javascript/pull/30))
- Fix samples build: use local package reference, add `skipLibCheck`, replace deprecated `ChatOpenAI` with `AzureChatOpenAI` ([#28](https://github.com/microsoft/opentelemetry-distro-javascript/pull/28))


## [0.1.0-alpha.2] - 2026-04-20

### Features Added
- Integrate A365 observability with the distro ([#25](https://github.com/microsoft/opentelemetry-distro-javascript/pull/25))
- Move Azure Monitor files into src/azureMonitor/ subdirectory ([#23](https://github.com/microsoft/opentelemetry-distro-javascript/pull/23))
- Add OpenAI Agents SDK instrumentation. ([#14](https://github.com/microsoft/opentelemetry-distro-javascript/pull/14))

## [0.1.0-alpha.1] - 2026-04-10

### Features Added
- `useMicrosoftOpenTelemetry` entry point with Azure Monitor integration.
- `shutdownMicrosoftOpenTelemetry` for clean teardown.
- Modular setup architecture with extension points for OTLP and A365.
- Migrated `@azure/monitor-opentelemetry` distro code in-repo for direct iteration.
- Microsoft OpenTelemetry distro rebranding and configuration support.
- Add langchain instrumentation. ([#10](https://github.com/microsoft/opentelemetry-distro-javascript/pull/10))

### Other Changes
- Initial project scaffolding with TypeScript, ESLint, and Vitest.
- PR validation CI workflow.
- Added `azure-monitor-opentelemetry` package source for Azure Monitor OpenTelemetry distro integration.
