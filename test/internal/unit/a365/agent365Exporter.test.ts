// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExportResultCode } from "@opentelemetry/core";
import { SpanKind, SpanStatusCode, TraceFlags } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { Agent365Exporter } from "../../../../src/a365/exporter/Agent365Exporter.js";
import { applicationPartition } from "../../../../src/a365/exporter/durable/PersistentStore.js";
import {
  DURABLE_RECORD_VERSION,
  DurableDeliveryManager,
  PersistentStore,
} from "../../../../src/a365/exporter/durable/index.js";
import {
  partitionByIdentity,
  parseIdentityKey,
  hexTraceId,
  hexSpanId,
  kindName,
  statusName,
  resolveAgent365Endpoint,
  truncateSpan,
  estimateSpanBytes,
  estimateValueBytes,
  chunkBySize,
  MAX_SPAN_SIZE_BYTES,
} from "../../../../src/a365/exporter/utils.js";
import { ResolvedExporterOptions } from "../../../../src/a365/exporter/Agent365ExporterOptions.js";
import { configureA365Logger, _resetA365LoggerForTest } from "../../../../src/a365/logging.js";

const TENANT_ID = "tenant-11111111-1111-1111-1111-111111111111";
const AGENT_ID = "agent-22222222-2222-2222-2222-222222222222";
const temporaryDirectories: string[] = [];

function makeSpan(overrides: Partial<ReadableSpan> = {}): ReadableSpan {
  return {
    name: "test-span",
    kind: SpanKind.INTERNAL,
    spanContext: () => ({
      traceId: "aaaabbbbccccddddeeee111122223333",
      spanId: "1111222233334444",
      traceFlags: TraceFlags.SAMPLED,
    }),
    parentSpanContext: undefined,
    startTime: [1700000000, 0],
    endTime: [1700000001, 0],
    status: { code: SpanStatusCode.OK },
    attributes: {
      "microsoft.tenant.id": TENANT_ID,
      "gen_ai.agent.id": AGENT_ID,
      "gen_ai.operation.name": "invoke_agent",
    },
    events: [],
    links: [],
    resource: { attributes: {} },
    instrumentationScope: { name: "test-scope", version: "1.0.0" },
    instrumentationLibrary: { name: "test-scope", version: "1.0.0" },
    duration: [1, 0],
    ended: true,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    ...overrides,
  } as unknown as ReadableSpan;
}

/** Helper: export a single span and return the parsed payload attributes. */
function createTestExporter(
  options: ConstructorParameters<typeof Agent365Exporter>[0] = {},
): Agent365Exporter {
  return new Agent365Exporter({
    ...options,
    durableDelivery: {
      enabled: false,
      ...options.durableDelivery,
    },
  });
}

async function exportAndGetPayload(
  fetchSpy: ReturnType<typeof vi.fn>,
  attrs: Record<string, unknown>,
  exporterOptions?: ConstructorParameters<typeof Agent365Exporter>[0],
) {
  const exporter = createTestExporter({
    tokenResolver: () => "tok",
    ...exporterOptions,
  });

  const span = makeSpan({
    attributes: {
      "microsoft.tenant.id": TENANT_ID,
      "gen_ai.agent.id": AGENT_ID,
      "gen_ai.operation.name": "invoke_agent",
      ...attrs,
    },
  });

  const result = await new Promise<number>((resolve) => {
    exporter.export([span], (r) => resolve(r.code));
  });

  const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
  const exportedSpan = body.resourceSpans[0].scopeSpans[0].spans[0];
  return { result, exportedSpan, span, body };
}

async function createStorageDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "a365-exporter-"));
  temporaryDirectories.push(directory);
  return directory;
}

function durableStorageRoot(directory: string): string {
  return join(directory, applicationPartition());
}

async function durablePendingFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(durableStorageRoot(directory))).filter((name) =>
      name.endsWith(".pending"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function durablePendingCount(directory: string): Promise<number> {
  return (await durablePendingFiles(directory)).length;
}

async function seedDurablePendingRecord(
  directory: string,
  fileName: string,
  contents: string,
): Promise<void> {
  await mkdir(durableStorageRoot(directory), { recursive: true, mode: 0o700 });
  await writeFile(join(durableStorageRoot(directory), fileName), contents, "utf8");
}

async function exportResult(exporter: Agent365Exporter, spans: ReadableSpan[]): Promise<number> {
  return new Promise<number>((resolve) => {
    void exporter.export(spans, (result) => resolve(result.code));
  });
}

async function waitFor(predicate: () => boolean, timeoutMilliseconds = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Agent365Exporter", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue({
      status: 200,
      headers: new Map([["x-ms-correlation-id", "corr-123"]]),
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
    _resetA365LoggerForTest();
    vi.restoreAllMocks();
  });

  describe("export", () => {
    it.each([0, 1])(
      "chunks at the fixed 2 MiB estimated target with %i excess bytes",
      async (excessBytes) => {
        const exporter = createTestExporter({ tokenResolver: () => "token" });
        const attributes = { ...makeSpan().attributes, payload: "" };
        const baseSize = estimateSpanBytes({ name: "test-span", attributes });
        const contentSize = 2_097_152 / 2 - baseSize;
        const spans = [0, excessBytes].map((extra) =>
          makeSpan({ attributes: { ...attributes, payload: "x".repeat(contentSize + extra) } }),
        );

        assert.strictEqual(await exportResult(exporter, spans), ExportResultCode.SUCCESS);
        assert.strictEqual(fetchSpy.mock.calls.length, excessBytes === 0 ? 1 : 2);
        const exportedSpans = fetchSpy.mock.calls.flatMap(
          ([, request]) => JSON.parse(request.body).resourceSpans[0].scopeSpans[0].spans,
        );
        assert.deepStrictEqual(
          exportedSpans.map((span) => span.attributes.payload),
          spans.map((span) => span.attributes.payload),
        );
        await exporter.shutdown();
      },
    );

    it("should return success immediately with no spans", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const result = await new Promise<number>((resolve) => {
        exporter.export([], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    });

    it("should export spans successfully", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const span = makeSpan();
      const result = await new Promise<number>((resolve) => {
        exporter.export([span], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);

      const [url, options] = fetchSpy.mock.calls[0];
      assert.ok(url.includes(`/observability/tenants/${TENANT_ID}/otlp/agents/${AGENT_ID}/traces`));
      assert.strictEqual(options.method, "POST");
      assert.strictEqual(options.headers["authorization"], "Bearer test-token");
      assert.strictEqual(options.headers["x-ms-tenant-id"], TENANT_ID);
      assert.strictEqual(options.headers["content-type"], "application/json");
    });

    it("should use provided token resolver and set authorization header", async () => {
      const token = "abc123";
      const exporter = createTestExporter({
        tokenResolver: () => token,
      });

      const span = makeSpan({
        attributes: {
          "microsoft.tenant.id": TENANT_ID,
          "gen_ai.agent.id": AGENT_ID,
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.caller.client_ip": "10.0.0.5",
        },
      });

      const result = await new Promise<number>((resolve) => {
        exporter.export([span], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      const [, options] = fetchSpy.mock.calls[0];
      assert.strictEqual(options.headers["authorization"], `Bearer ${token}`);

      const payload = JSON.parse(options.body);
      const exportedSpan = payload.resourceSpans[0].scopeSpans[0].spans[0];
      assert.ok(exportedSpan.attributes);
      assert.strictEqual(exportedSpan.attributes["microsoft.tenant.id"], TENANT_ID);
      assert.strictEqual(exportedSpan.attributes["gen_ai.agent.id"], AGENT_ID);
      assert.strictEqual(exportedSpan.attributes["gen_ai.caller.client_ip"], "10.0.0.5");
    });

    it("should use async token resolver", async () => {
      const exporter = createTestExporter({
        tokenResolver: async () => "async-token",
      });

      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      const [, options] = fetchSpy.mock.calls[0];
      assert.strictEqual(options.headers["authorization"], "Bearer async-token");
    });

    it("should export to default prod endpoint", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "tok-prod",
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const [url] = fetchSpy.mock.calls[0];
      assert.ok(url.startsWith("https://agent365.svc.cloud.microsoft/observability/tenants/"));
      assert.ok(url.includes("/otlp/agents/"));
    });

    it("should use S2S endpoint when configured", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
        useS2SEndpoint: true,
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const [url] = fetchSpy.mock.calls[0];
      assert.ok(url.includes("/observabilityService/tenants/"));
      assert.ok(url.includes(`/otlp/agents/${AGENT_ID}/traces`));
    });

    it("should use S2S endpoint with domain override", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "tok-s2s-custom",
        useS2SEndpoint: true,
        domainOverride: "https://custom.domain",
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const [url, options] = fetchSpy.mock.calls[0];
      assert.ok(url.startsWith("https://custom.domain/observabilityService/tenants/"));
      assert.ok(url.includes("/otlp/agents/"));
      assert.strictEqual(options.headers["authorization"], "Bearer tok-s2s-custom");
      assert.strictEqual(options.headers["x-ms-tenant-id"], TENANT_ID);
    });

    it("should use domain override when configured", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
        domainOverride: "https://custom.example.com",
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const [url] = fetchSpy.mock.calls[0];
      assert.ok(url.startsWith("https://custom.example.com/"));
    });

    it("should skip export when no token resolver", async () => {
      const exporter = createTestExporter({});

      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    });

    it("should skip spans missing identity attributes", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const spanNoIdentity = makeSpan({ attributes: {} });
      const result = await new Promise<number>((resolve) => {
        exporter.export([spanNoIdentity], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    });

    it("should skip spans missing only tenant ID", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const span = makeSpan({ attributes: { "gen_ai.agent.id": AGENT_ID } });
      const result = await new Promise<number>((resolve) => {
        exporter.export([span], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    });

    it("should skip spans missing only agent ID", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const span = makeSpan({ attributes: { "microsoft.tenant.id": TENANT_ID } });
      const result = await new Promise<number>((resolve) => {
        exporter.export([span], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    });

    it("should fail after shutdown", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      await exporter.shutdown();

      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
    });

    it("should be idempotent on multiple shutdown calls", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      await exporter.shutdown();
      await exporter.shutdown();

      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
    });

    it("should support forceFlush as a no-op", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });
      // Should not throw
      await exporter.forceFlush();
    });

    it("should build correct OTLP payload", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const [, options] = fetchSpy.mock.calls[0];
      const payload = JSON.parse(options.body);

      assert.ok(payload.resourceSpans);
      assert.strictEqual(payload.resourceSpans.length, 1);
      assert.ok(payload.resourceSpans[0].scopeSpans);
      assert.strictEqual(payload.resourceSpans[0].scopeSpans.length, 1);
      assert.strictEqual(payload.resourceSpans[0].scopeSpans[0].scope.name, "test-scope");

      const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
      assert.strictEqual(span.name, "test-span");
      assert.strictEqual(span.kind, "INTERNAL");
      assert.strictEqual(span.status.code, "OK");
    });

    it("should preserve all attribute types in exported payload", async () => {
      const { exportedSpan } = await exportAndGetPayload(fetchSpy, {
        string_attr: "hello",
        number_attr: 42,
        boolean_attr: true,
        string_array_attr: ["a", "b", "c"],
        number_array_attr: [1, 2, 3],
      });

      assert.strictEqual(exportedSpan.attributes["string_attr"], "hello");
      assert.strictEqual(exportedSpan.attributes["number_attr"], 42);
      assert.strictEqual(exportedSpan.attributes["boolean_attr"], true);
      assert.deepStrictEqual(exportedSpan.attributes["string_array_attr"], ["a", "b", "c"]);
      assert.deepStrictEqual(exportedSpan.attributes["number_array_attr"], [1, 2, 3]);
    });

    it("should preserve GenAI request attributes in the A365 payload", async () => {
      const { exportedSpan } = await exportAndGetPayload(fetchSpy, {
        "gen_ai.output.type": "json",
        "gen_ai.request.frequency_penalty": 0.1,
        "gen_ai.request.max_tokens": 512,
        "gen_ai.request.presence_penalty": -0.2,
        "gen_ai.request.seed": 42,
        "gen_ai.request.stop_sequences": ["DONE", "STOP"],
        "gen_ai.request.stream": false,
        "gen_ai.request.temperature": 0.2,
        "gen_ai.request.top_k": 40,
        "gen_ai.request.top_p": 0.8,
      });

      assert.strictEqual(exportedSpan.attributes["gen_ai.output.type"], "json");
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.frequency_penalty"], 0.1);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.max_tokens"], 512);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.presence_penalty"], -0.2);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.seed"], 42);
      assert.deepStrictEqual(exportedSpan.attributes["gen_ai.request.stop_sequences"], [
        "DONE",
        "STOP",
      ]);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.stream"], false);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.temperature"], 0.2);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.top_k"], 40);
      assert.strictEqual(exportedSpan.attributes["gen_ai.request.top_p"], 0.8);
    });

    it("should partition spans by identity and export separately", async () => {
      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const span1 = makeSpan({
        attributes: {
          "microsoft.tenant.id": "t1",
          "gen_ai.agent.id": "a1",
          "gen_ai.operation.name": "invoke_agent",
        },
      });
      const span2 = makeSpan({
        attributes: {
          "microsoft.tenant.id": "t2",
          "gen_ai.agent.id": "a2",
          "gen_ai.operation.name": "invoke_agent",
        },
      });

      await new Promise<void>((resolve) => {
        exporter.export([span1, span2], () => resolve());
      });

      assert.strictEqual(fetchSpy.mock.calls.length, 2);
    });

    it("should include events in exported spans", async () => {
      const span = makeSpan({
        events: [
          {
            name: "test-event",
            time: [1700000000, 500000000],
            attributes: { "event.attr": "val" },
          },
        ],
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      await new Promise<void>((resolve) => {
        exporter.export([span], () => resolve());
      });

      const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const exportedSpan = payload.resourceSpans[0].scopeSpans[0].spans[0];
      assert.ok(exportedSpan.events);
      assert.strictEqual(exportedSpan.events.length, 1);
      assert.strictEqual(exportedSpan.events[0].name, "test-event");
    });

    it("should include links in exported spans", async () => {
      const span = makeSpan({
        links: [
          {
            context: {
              traceId: "ddddeeeeffffaaaa1111222233334444",
              spanId: "5555666677778888",
              traceFlags: TraceFlags.SAMPLED,
            },
            attributes: { "link.attr": "val" },
          },
        ],
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      await new Promise<void>((resolve) => {
        exporter.export([span], () => resolve());
      });

      const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const exportedSpan = payload.resourceSpans[0].scopeSpans[0].spans[0];
      assert.ok(exportedSpan.links);
      assert.strictEqual(exportedSpan.links.length, 1);
    });

    it("should include parent span ID when present", async () => {
      const span = makeSpan({
        parentSpanContext: {
          traceId: "aaaabbbbccccddddeeee111122223333",
          spanId: "9999aaaa0000bbbb",
          traceFlags: TraceFlags.SAMPLED,
        },
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      await new Promise<void>((resolve) => {
        exporter.export([span], () => resolve());
      });

      const payload = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const exportedSpan = payload.resourceSpans[0].scopeSpans[0].spans[0];
      assert.ok(exportedSpan.parentSpanId);
    });

    it("should pass httpRequestTimeoutMilliseconds to fetch AbortSignal.timeout", async () => {
      const customTimeout = 12345;
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

      const exporter = createTestExporter({
        tokenResolver: () => "tok",
        httpRequestTimeoutMilliseconds: customTimeout,
      });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      assert.ok(timeoutSpy.mock.calls.some((call) => call[0] === customTimeout));
      timeoutSpy.mockRestore();
    });

    it("should emit exporter and group success event logs", async () => {
      const customLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const infoLines = customLogger.info.mock.calls.map((call) => String(call[0]));
      assert.ok(
        infoLines.some(
          (line) =>
            line.includes("[EVENT]: export-group succeeded in") &&
            line.includes("chunk(s) exported successfully") &&
            line.includes(`"tenantId":"${TENANT_ID}"`) &&
            line.includes(`"agentId":"${AGENT_ID}"`),
        ),
      );
      assert.ok(
        infoLines.some(
          (line) =>
            line.includes("[EVENT]: agent365-export succeeded in") &&
            line.includes("All spans exported successfully"),
        ),
      );
    });

    it("should emit exporter and group failure event logs", async () => {
      fetchSpy.mockResolvedValue({
        status: 400,
        headers: new Map([["x-ms-correlation-id", "corr-failure"]]),
      });

      const customLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
      const errorLines = customLogger.error.mock.calls.map((call) => String(call[0]));
      assert.ok(
        errorLines.some(
          (line) =>
            line.includes("[EVENT]: export-group failed in") &&
            line.includes(`"correlationId":"corr-failure"`),
        ),
      );
      assert.ok(
        errorLines.some(
          (line) =>
            line.includes("[EVENT]: agent365-export failed in") &&
            line.includes("One or more export groups failed"),
        ),
      );
    });
  });

  describe("late-configured logger", () => {
    it("should emit event logs when logger is configured after exporter construction", async () => {
      const exporter = createTestExporter({ tokenResolver: () => "tok" });

      const customLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });

      await new Promise<void>((resolve) => {
        exporter.export([makeSpan()], () => resolve());
      });

      const infoLines = customLogger.info.mock.calls.map((call) => String(call[0]));
      assert.ok(
        infoLines.some(
          (line) =>
            line.includes("[EVENT]: export-group succeeded in") &&
            line.includes("chunk(s) exported successfully"),
        ),
        "Expected export-group success event log",
      );
      assert.ok(
        infoLines.some(
          (line) =>
            line.includes("[EVENT]: agent365-export succeeded in") &&
            line.includes("All spans exported successfully"),
        ),
        "Expected agent365-export success event log",
      );
    });
  });

  describe("retry", () => {
    it("should retry on 500 errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount < 3) {
          return Promise.resolve({
            status: 500,
            headers: new Map([["x-ms-correlation-id", "corr"]]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({
        tokenResolver: () => "test-token",
      });

      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.ok(callCount >= 3);
    });

    it("should retry on 429 errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount < 2) {
          return Promise.resolve({
            status: 429,
            headers: new Map([["x-ms-correlation-id", "corr"]]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.ok(callCount >= 2);
    });

    it("should retry on 408 errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount < 2) {
          return Promise.resolve({
            status: 408,
            headers: new Map([["x-ms-correlation-id", "corr"]]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.ok(callCount >= 2);
    });

    it("should not retry on 400 errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        return Promise.resolve({
          status: 400,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
      assert.strictEqual(callCount, 1);
    });

    it("should not retry on 403 errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        return Promise.resolve({
          status: 403,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
      assert.strictEqual(callCount, 1);
    });

    it("should retry on network errors", async () => {
      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount < 3) {
          return Promise.reject(new Error("network failure"));
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.ok(callCount >= 3);
    });

    it("should fail after max retries exhausted", async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve({
          status: 500,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        }),
      );

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.FAILED);
      // DEFAULT_MAX_RETRIES = 3, so 1 initial + 3 retries = 4 total
      assert.strictEqual(fetchSpy.mock.calls.length, 4);
    });

    it("should respect Retry-After header (seconds) on 429", async () => {
      const sleepCalls: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(
        (fn: (...args: unknown[]) => void, ms?: number) => {
          if (ms && ms > 0) sleepCalls.push(ms);
          // Execute immediately for test speed
          fn();
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
      );

      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            status: 429,
            headers: new Map([
              ["x-ms-correlation-id", "corr"],
              ["retry-after", "5"],
            ]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(callCount, 2);
      // Retry-After of 5s = 5000ms, which exceeds the default backoff (~200-300ms)
      assert.ok(
        sleepCalls.some((ms) => ms >= 5000),
        `Expected a sleep >= 5000ms, got: ${sleepCalls}`,
      );
    });

    it("should respect Retry-After header (seconds) on 503", async () => {
      const sleepCalls: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(
        (fn: (...args: unknown[]) => void, ms?: number) => {
          if (ms && ms > 0) sleepCalls.push(ms);
          fn();
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
      );

      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            status: 503,
            headers: new Map([
              ["x-ms-correlation-id", "corr"],
              ["retry-after", "10"],
            ]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(callCount, 2);
      assert.ok(
        sleepCalls.some((ms) => ms >= 10000),
        `Expected a sleep >= 10000ms, got: ${sleepCalls}`,
      );
    });

    it("should respect Retry-After header (HTTP-date format)", async () => {
      // Pin Date.now() so the HTTP-date assertion is deterministic
      const fakeNow = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(fakeNow);

      const sleepCalls: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(
        (fn: (...args: unknown[]) => void, ms?: number) => {
          if (ms && ms > 0) sleepCalls.push(ms);
          fn();
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
      );

      // Set Retry-After to 8 seconds from the pinned "now"
      const futureDate = new Date(fakeNow + 8000).toUTCString();

      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            status: 429,
            headers: new Map([
              ["x-ms-correlation-id", "corr"],
              ["retry-after", futureDate],
            ]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(callCount, 2);
      // toUTCString() has second-level precision so parsed delay can be 7000-8000ms;
      // verify it lands in the expected range rather than matching some unrelated default.
      assert.ok(
        sleepCalls.some((ms) => ms >= 7000 && ms <= 9000),
        `Expected a sleep in 7000-9000ms range, got: ${sleepCalls}`,
      );
    });

    it("should use default backoff when Retry-After header is absent", async () => {
      const sleepCalls: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(
        (fn: (...args: unknown[]) => void, ms?: number) => {
          if (ms && ms > 0) sleepCalls.push(ms);
          fn();
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
      );

      let callCount = 0;
      fetchSpy.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({
            status: 429,
            headers: new Map([["x-ms-correlation-id", "corr"]]),
          });
        }
        return Promise.resolve({
          status: 200,
          headers: new Map([["x-ms-correlation-id", "corr"]]),
        });
      });

      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      const result = await new Promise<number>((resolve) => {
        exporter.export([makeSpan()], (r) => resolve(r.code));
      });

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(callCount, 2);
      // Default backoff for attempt 0 is 200 * 1 + random(0-99) = 200-299ms
      assert.ok(
        sleepCalls.every((ms) => ms < 1000),
        `Expected default backoff < 1000ms, got: ${sleepCalls}`,
      );
    });
  });

  it("exports ApplyGuardrailScope span with all guardrail attributes and finding event", async () => {
    const exporter = createTestExporter({
      tokenResolver: () => "tok-guardrail",
    });

    const spans = [
      makeSpan({
        name: "apply_guardrail Azure Content Safety llm_input",
        attributes: {
          "gen_ai.operation.name": "apply_guardrail",
          "microsoft.tenant.id": TENANT_ID,
          "gen_ai.agent.id": AGENT_ID,
          "gen_ai.agent.name": "Guardrail Agent",
          // Guardian attributes
          "microsoft.guardian.id": "azure-content-safety-001",
          "microsoft.guardian.name": "Azure Content Safety",
          "microsoft.guardian.provider.name": "Azure",
          "microsoft.guardian.version": "2.0.0",
          // Decision attributes
          "microsoft.security.decision.type": "deny",
          "microsoft.security.target.type": "llm_input",
          "microsoft.security.target.id": "msg-12345",
          "microsoft.security.decision.reason": "Content violates hate speech policy",
          "microsoft.security.decision.code": "HATE_SPEECH_001",
          // Policy attributes
          "microsoft.security.policy.id": "policy-abc",
          "microsoft.security.policy.name": "Content Safety Policy",
          "microsoft.security.policy.version": "1.2.0",
          // Content attributes
          "microsoft.security.content.input.hash": "sha256:abc123def456",
          "microsoft.security.content.modified": false,
          "microsoft.security.content.output.value": "sanitized-hash-output",
          "microsoft.security.external_event_id": "ext-event-789",
        },
        events: [
          {
            name: "microsoft.security.finding",
            time: [Math.floor(Date.now() / 1000), 0],
            attributes: {
              "microsoft.security.risk.category": "hate_speech",
              "microsoft.security.risk.severity": "high",
              "microsoft.security.policy.decision.type": "deny",
              "microsoft.security.policy.id": "policy-abc",
              "microsoft.security.risk.score": 0.95,
            },
          },
        ],
      }),
    ];

    const result = await new Promise<number>((resolve) => {
      exporter.export(spans, (r) => resolve(r.code));
    });
    assert.strictEqual(result, ExportResultCode.SUCCESS);
    assert.strictEqual(fetchSpy.mock.calls.length, 1);

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    const exportedSpan = body.resourceSpans[0].scopeSpans[0].spans[0];

    // Verify span name
    assert.strictEqual(exportedSpan.name, "apply_guardrail Azure Content Safety llm_input");

    // Verify guardrail attributes survived export
    assert.strictEqual(
      exportedSpan.attributes["microsoft.guardian.id"],
      "azure-content-safety-001",
    );
    assert.strictEqual(exportedSpan.attributes["microsoft.guardian.name"], "Azure Content Safety");
    assert.strictEqual(exportedSpan.attributes["microsoft.security.decision.type"], "deny");
    assert.strictEqual(exportedSpan.attributes["microsoft.security.target.type"], "llm_input");
    assert.strictEqual(exportedSpan.attributes["microsoft.security.policy.id"], "policy-abc");
    assert.strictEqual(
      exportedSpan.attributes["microsoft.security.content.input.hash"],
      "sha256:abc123def456",
    );
    assert.strictEqual(exportedSpan.attributes["microsoft.security.content.modified"], false);
    assert.strictEqual(
      exportedSpan.attributes["microsoft.security.content.output.value"],
      "sanitized-hash-output",
    );
    assert.strictEqual(
      exportedSpan.attributes["microsoft.security.external_event_id"],
      "ext-event-789",
    );

    // Verify finding event survived export
    assert.strictEqual(exportedSpan.events.length, 1);
    assert.strictEqual(exportedSpan.events[0].name, "microsoft.security.finding");
    assert.strictEqual(
      exportedSpan.events[0].attributes["microsoft.security.risk.category"],
      "hate_speech",
    );
    assert.strictEqual(
      exportedSpan.events[0].attributes["microsoft.security.risk.severity"],
      "high",
    );
    assert.strictEqual(exportedSpan.events[0].attributes["microsoft.security.risk.score"], 0.95);
  });

  describe("getBufferConfig", () => {
    it("returns the A365 exporter defaults when no batching options are supplied", () => {
      const exporter = createTestExporter({ tokenResolver: () => "tok" });
      assert.deepStrictEqual(exporter.getBufferConfig(), {
        maxQueueSize: 2048,
        scheduledDelayMillis: 5000,
        maxExportBatchSize: 512,
        exportTimeoutMillis: 90000,
      });
    });

    it("honors caller-supplied values while keeping A365 defaults for the rest", () => {
      const exporter = createTestExporter({
        tokenResolver: () => "tok",
        maxQueueSize: 4096,
      });
      assert.deepStrictEqual(exporter.getBufferConfig(), {
        maxQueueSize: 4096,
        scheduledDelayMillis: 5000,
        maxExportBatchSize: 512,
        exportTimeoutMillis: 90000,
      });
    });

    it("maps every supported A365 option to the corresponding BufferConfig key", () => {
      const exporter = createTestExporter({
        tokenResolver: () => "tok",
        maxQueueSize: 4096,
        scheduledDelayMilliseconds: 1234,
        maxExportBatchSize: 256,
        exporterTimeoutMilliseconds: 45000,
      });
      assert.deepStrictEqual(exporter.getBufferConfig(), {
        maxQueueSize: 4096,
        scheduledDelayMillis: 1234,
        maxExportBatchSize: 256,
        exportTimeoutMillis: 45000,
      });
    });

    it("returns an independent object on each call so callers cannot mutate internal state", () => {
      const exporter = createTestExporter({
        tokenResolver: () => "tok",
        maxQueueSize: 4096,
      });
      const first = exporter.getBufferConfig();
      first.maxQueueSize = 1;
      assert.strictEqual(exporter.getBufferConfig().maxQueueSize, 4096);
    });
  });

  it("waits for an accepted network-only export to settle during shutdown", async () => {
    let notifyRequestStarted: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      notifyRequestStarted = resolve;
    });
    let resolveFetch: ((value: { status: number; headers: Headers }) => void) | undefined;
    fetchSpy.mockImplementation(() => {
      notifyRequestStarted!();
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    });
    const exporter = createTestExporter({
      tokenResolver: () => "token",
      durableDelivery: { enabled: false, shutdownTimeoutMilliseconds: 50 },
    });

    const result = exportResult(exporter, [makeSpan()]);
    await requestStarted;

    let shutdownSettled = false;
    const shutdown = exporter.shutdown().finally(() => {
      shutdownSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.isFalse(shutdownSettled);

    resolveFetch!({ status: 200, headers: new Headers() });

    await expect(shutdown).resolves.toBeUndefined();
    assert.isTrue(shutdownSettled);
    assert.strictEqual(await result, ExportResultCode.SUCCESS);
  });

  it("rejects network-only shutdown after the shared deadline when an accepted export never settles", async () => {
    vi.useFakeTimers();
    try {
      let notifyRequestStarted: (() => void) | undefined;
      const requestStarted = new Promise<void>((resolve) => {
        notifyRequestStarted = resolve;
      });
      let resolveFetch: ((value: { status: number; headers: Headers }) => void) | undefined;
      fetchSpy.mockImplementation(() => {
        notifyRequestStarted!();
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      });
      const exporter = createTestExporter({
        tokenResolver: () => "token",
        httpRequestTimeoutMilliseconds: 1,
        durableDelivery: { enabled: false, shutdownTimeoutMilliseconds: 5 },
      });

      const result = exportResult(exporter, [makeSpan()]);
      await requestStarted;

      const shutdown = exporter.shutdown().then(
        () => ({ status: "resolved" as const }),
        (error) => ({ status: "rejected" as const, error }),
      );
      await vi.advanceTimersByTimeAsync(5);

      const shutdownResult = await shutdown;
      assert.strictEqual(shutdownResult.status, "rejected");
      if (shutdownResult.status !== "rejected") {
        assert.fail("Expected shutdown to reject");
      }
      assert.instanceOf(shutdownResult.error, Error);
      assert.match(shutdownResult.error.message, /exporter shutdown timed out/i);
      assert.match(shutdownResult.error.message, /accepted exports to settle/i);
      assert.notInclude(shutdownResult.error.message, "durable delivery");

      resolveFetch!({ status: 200, headers: new Headers() });
      await expect(result).resolves.toBe(ExportResultCode.SUCCESS);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("durable delivery", () => {
    it("hands a retryable failure to durable storage after one attempt", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValue({
        status: 503,
        headers: new Headers({ "retry-after": "60" }),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "durable-token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const result = await exportResult(exporter, [makeSpan()]);
      const pending = await durablePendingFiles(directory);

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      assert.strictEqual(pending.length, 1);
      assert.notInclude(
        await readFile(join(durableStorageRoot(directory), pending[0]), "utf8"),
        "durable-token",
      );
      await exporter.shutdown();
    });

    it("persists a durable record after an HTTP 401 response", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValue({
        status: 401,
        headers: new Headers(),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "durable-token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const result = await exportResult(exporter, [makeSpan()]);
      const pending = await durablePendingFiles(directory);

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      assert.strictEqual(pending.length, 1);
      await exporter.shutdown();
    });

    it("persists one durable record for each serialized chunk", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValue({
        status: 503,
        headers: new Headers(),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const spans = ["first-span", "second-span"].map((name) =>
        makeSpan({
          name,
          attributes: { ...makeSpan().attributes, payload: "x".repeat(1100 * 1024) },
        }),
      );
      const result = await exportResult(exporter, spans);
      const pending = await durablePendingFiles(directory);

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      assert.strictEqual(pending.length, 2);
      await exporter.shutdown();
    });

    it("fails when durable persistence fails but still handles another identity", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValue({
        status: 503,
        headers: new Headers(),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: {
          enabled: true,
          storageDirectory: directory,
          maxStorageBytes: 4096,
        },
      });
      const oversizedFirstIdentity = makeSpan({
        attributes: {
          "microsoft.tenant.id": "tenant-first",
          "gen_ai.agent.id": "agent-first",
          "gen_ai.operation.name": "invoke_agent",
          oversized: "x".repeat(10_000),
        },
      });
      const secondIdentity = makeSpan({
        attributes: {
          "microsoft.tenant.id": "tenant-second",
          "gen_ai.agent.id": "agent-second",
          "gen_ai.operation.name": "invoke_agent",
        },
      });

      const result = await exportResult(exporter, [oversizedFirstIdentity, secondIdentity]);
      const pending = await durablePendingFiles(directory);

      assert.strictEqual(result, ExportResultCode.FAILED);
      assert.strictEqual(fetchSpy.mock.calls.length, 2);
      assert.strictEqual(pending.length, 1);
      await exporter.shutdown();
    });

    it("persists for replay when a durable export has no token", async () => {
      const directory = await createStorageDirectory();
      const exporter = new Agent365Exporter({
        tokenResolver: () => null,
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const result = await exportResult(exporter, [makeSpan()]);

      assert.strictEqual(result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
      assert.strictEqual(await durablePendingCount(directory), 1);
      await exporter.shutdown();
    });

    it("fails durable live exports to a non-HTTPS endpoint without resolving a token", async () => {
      const directory = await createStorageDirectory();
      const customLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });
      const resolver = vi.fn().mockReturnValue("token");

      const exporter = new Agent365Exporter({
        tokenResolver: resolver,
        domainOverride: "http://plaintext.example.com",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const result = await exportResult(exporter, [makeSpan()]);

      assert.strictEqual(result, ExportResultCode.FAILED);
      assert.strictEqual(resolver.mock.calls.length, 0);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
      assert.strictEqual(await durablePendingCount(directory), 0);
      assert.ok(
        customLogger.error.mock.calls.some((call) =>
          String(call[0]).includes("Live export endpoint must use HTTPS"),
        ),
      );
      await exporter.shutdown();
    });

    it("fails without persisting after a durable permanent response", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValue({
        status: 400,
        headers: new Headers(),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      const result = await exportResult(exporter, [makeSpan()]);

      assert.strictEqual(result, ExportResultCode.FAILED);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      assert.isEmpty(await durablePendingFiles(directory));
      await exporter.shutdown();
    });

    it("replays persisted records with a fresh token after exporter restart without forceFlush", async () => {
      const directory = await createStorageDirectory();
      fetchSpy.mockResolvedValueOnce({
        status: 503,
        headers: new Headers(),
      });
      const failingExporter = new Agent365Exporter({
        tokenResolver: () => "initial-token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      assert.strictEqual(
        await exportResult(failingExporter, [makeSpan()]),
        ExportResultCode.SUCCESS,
      );
      await failingExporter.shutdown();

      fetchSpy.mockClear();
      fetchSpy.mockResolvedValue({
        status: 200,
        headers: new Headers(),
      });
      const freshToken = "fresh-token";
      const resolver = vi.fn().mockResolvedValue(freshToken);
      const restartedExporter = new Agent365Exporter({
        tokenResolver: resolver,
        durableDelivery: {
          enabled: true,
          storageDirectory: directory,
          replayIntervalMilliseconds: 5,
        },
      });

      await waitFor(() => fetchSpy.mock.calls.length === 1);

      assert.strictEqual(resolver.mock.calls.length, 1);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      assert.strictEqual(
        fetchSpy.mock.calls[0][1].headers.authorization,
        ["Bearer", freshToken].join(" "),
      );
      assert.isEmpty(await durablePendingFiles(directory));
      await restartedExporter.shutdown();
    });

    it.each([
      {
        label: "a non-HTTPS current domain override",
        domainOverride: "http://plaintext.example.com",
        expectedWarning: "Replay endpoint must use HTTPS before resolving a bearer token",
      },
      {
        label: "a malformed current domain override",
        domainOverride: "not a url",
        expectedWarning: "Replay endpoint is invalid or malformed before resolving a bearer token",
      },
      {
        label: "a hostless current domain override",
        domainOverride: "https://",
        expectedWarning: "Replay endpoint is invalid or malformed before resolving a bearer token",
      },
    ])(
      "retains replay records and skips token resolution for %s",
      async ({ domainOverride, expectedWarning }) => {
        const directory = await createStorageDirectory();
        const customLogger = {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        };
        configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });

        const legacyRecord = {
          version: DURABLE_RECORD_VERSION,
          id: "legacy-record",
          createdAt: 1_725_000_000_000,
          tenantId: TENANT_ID,
          agentId: AGENT_ID,
          agenticUserId: "legacy-user",
          clusterCategory: "prod",
          domainOverride: "https://legacy.example.com",
          useS2SEndpoint: false,
          body: '{"resourceSpans":[]}',
        };
        await seedDurablePendingRecord(
          directory,
          `${legacyRecord.createdAt}-${legacyRecord.id}.pending`,
          JSON.stringify(legacyRecord),
        );

        const resolver = vi.fn().mockResolvedValue("fresh-token");
        const exporter = new Agent365Exporter({
          tokenResolver: resolver,
          domainOverride,
          durableDelivery: {
            enabled: true,
            storageDirectory: directory,
            replayIntervalMilliseconds: 60_000,
          },
        });

        await exporter.forceFlush();

        assert.strictEqual(resolver.mock.calls.length, 0);
        assert.strictEqual(fetchSpy.mock.calls.length, 0);
        assert.strictEqual(await durablePendingCount(directory), 1);
        assert.ok(
          customLogger.warn.mock.calls.some((call) => String(call[0]).includes(expectedWarning)),
        );
        await exporter.shutdown();
      },
    );

    it("replays legacy records with the current domain override", async () => {
      const directory = await createStorageDirectory();
      const legacyRecord = {
        version: DURABLE_RECORD_VERSION,
        id: "legacy-record",
        createdAt: 1_725_000_000_000,
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        agenticUserId: "legacy-user",
        clusterCategory: "prod",
        domainOverride: "https://legacy.example.com",
        useS2SEndpoint: false,
        body: '{"resourceSpans":[]}',
      };
      await seedDurablePendingRecord(
        directory,
        `${legacyRecord.createdAt}-${legacyRecord.id}.pending`,
        JSON.stringify(legacyRecord),
      );

      fetchSpy.mockResolvedValue({
        status: 200,
        headers: new Headers(),
      });
      const freshToken = "fresh-token";
      const restartedExporter = new Agent365Exporter({
        tokenResolver: () => freshToken,
        domainOverride: "https://current.example.com",
        durableDelivery: {
          enabled: true,
          storageDirectory: directory,
          replayIntervalMilliseconds: 5,
        },
      });

      await waitFor(() => fetchSpy.mock.calls.length === 1);

      const [url, options] = fetchSpy.mock.calls[0];
      assert.ok(url.startsWith("https://current.example.com/observability/tenants/"));
      assert.notInclude(url, "legacy.example.com");
      assert.strictEqual(options.headers.authorization, ["Bearer", freshToken].join(" "));
      assert.isEmpty(await durablePendingFiles(directory));
      await restartedExporter.shutdown();
    });

    it.each([
      { label: "a non-HTTPS", domainOverride: "http://plaintext.example.com" },
      { label: "a malformed", domainOverride: "not a url" },
      { label: "a hostless", domainOverride: "https://" },
    ])(
      "fails network-only live exports to $label endpoint without resolving a token",
      async ({ domainOverride }) => {
        const resolver = vi.fn().mockReturnValue("token");
        const exporter = createTestExporter({ tokenResolver: resolver, domainOverride });

        const result = await exportResult(exporter, [makeSpan()]);

        assert.strictEqual(result, ExportResultCode.FAILED);
        assert.strictEqual(resolver.mock.calls.length, 0);
        assert.strictEqual(fetchSpy.mock.calls.length, 0);
        await exporter.shutdown();
      },
    );

    it("rejects a hostless durable live override before resolving a token or persisting spans", async () => {
      const directory = await createStorageDirectory();
      const resolver = vi.fn().mockReturnValue("token");
      const exporter = new Agent365Exporter({
        tokenResolver: resolver,
        domainOverride: "https://",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.FAILED);
      assert.strictEqual(resolver.mock.calls.length, 0);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
      assert.strictEqual(await durablePendingCount(directory), 0);
      await exporter.shutdown();
    });

    it("preserves every admitted chunk when shutdown aborts a multi-chunk export", async () => {
      const directory = await createStorageDirectory();
      let signal: AbortSignal | undefined;
      let notifyRequestStarted: (() => void) | undefined;
      const requestStarted = new Promise<void>((resolve) => {
        notifyRequestStarted = resolve;
      });
      let requestCount = 0;
      fetchSpy.mockImplementation((_url, request) => {
        requestCount += 1;
        if (requestCount > 1) {
          return Promise.resolve({ status: 503, headers: new Headers() });
        }

        signal = request.signal as AbortSignal;
        notifyRequestStarted!();
        return new Promise((_resolve, reject) => {
          signal!.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("request aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });
      const spans = ["first-span", "second-span"].map((name) =>
        makeSpan({
          name,
          attributes: { ...makeSpan().attributes, payload: "x".repeat(1100 * 1024) },
        }),
      );
      const result = exportResult(exporter, spans);

      await requestStarted;
      await exporter.shutdown();

      assert.isTrue(signal!.aborted);
      assert.strictEqual(await result, ExportResultCode.SUCCESS);
      assert.strictEqual(await durablePendingCount(directory), 2);
    });

    it("does not initialize durable delivery after shutdown", async () => {
      const directory = await createStorageDirectory();
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      await exporter.shutdown();

      const getDurableManager = (exporter as unknown as { getDurableManager(): Promise<unknown> })
        .getDurableManager;
      await expect(getDurableManager.call(exporter)).rejects.toThrow(/shut down/);
    });

    it("falls back to network delivery when durable initialization fails and the export succeeds", async () => {
      vi.spyOn(PersistentStore, "create").mockRejectedValue(new Error("disk unavailable"));
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true },
      });

      const result = exportResult(exporter, [makeSpan()]);
      await exporter.forceFlush();

      assert.strictEqual(await result, ExportResultCode.SUCCESS);
      assert.strictEqual(fetchSpy.mock.calls.length, 1);
      await exporter.shutdown();
    });

    it
      .skipIf(process.platform === "win32")
      .each(["absent", "blank", "relative", "missing", "file"])(
      "logs and disables only offline delivery for a Unix %s root, including subsequent exports and flush",
      async (kind) => {
        const directory = await createStorageDirectory();
        const file = join(directory, "file");
        await writeFile(file, "not a directory");
        const storageDirectory =
          kind === "absent"
            ? undefined
            : kind === "blank"
              ? " \t"
              : kind === "relative"
                ? "relative"
                : kind === "missing"
                  ? join(directory, "missing")
                  : file;
        const customLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        configureA365Logger({ logger: customLogger, logLevel: "info|warn|error" });
        const create = vi.spyOn(PersistentStore, "create");
        const replay = vi.spyOn(DurableDeliveryManager.prototype, "startReplay");
        fetchSpy.mockResolvedValue({ status: 200, headers: new Headers() });
        const exporter = new Agent365Exporter({
          tokenResolver: () => "token",
          durableDelivery: { enabled: true, storageDirectory },
        });

        try {
          assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.SUCCESS);
          await exporter.forceFlush();
          assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.SUCCESS);
          expect(create).toHaveBeenCalledTimes(1);
          expect(replay).not.toHaveBeenCalled();
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          assert.deepEqual(await readdir(directory), ["file"]);
          assert.isTrue(
            customLogger.error.mock.calls.some(([message]) =>
              String(message).includes("Durable delivery initialization failed"),
            ),
          );
        } finally {
          await exporter.shutdown();
        }
      },
    );

    it("bypasses all storage initialization when explicitly disabled", async () => {
      const create = vi.spyOn(PersistentStore, "create");
      const replay = vi.spyOn(DurableDeliveryManager.prototype, "startReplay");
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: false, storageDirectory: "invalid-relative-root" },
      });
      try {
        assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.SUCCESS);
        await exporter.forceFlush();
      } finally {
        await exporter.shutdown();
      }
      expect(create).not.toHaveBeenCalled();
      expect(replay).not.toHaveBeenCalled();
    });
    it("fails retryable exports when durable initialization fails and records cannot be persisted", async () => {
      vi.spyOn(PersistentStore, "create").mockRejectedValue(new Error("disk unavailable"));
      fetchSpy.mockResolvedValue({
        status: 503,
        headers: new Headers(),
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true },
      });

      assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.FAILED);
      assert.isAtLeast(fetchSpy.mock.calls.length, 1);
      await exporter.shutdown();
    });

    it("aborts an in-flight durable request during shutdown", async () => {
      const directory = await createStorageDirectory();
      let signal: AbortSignal | undefined;
      let notifyRequestStarted: (() => void) | undefined;
      const requestStarted = new Promise<void>((resolve) => {
        notifyRequestStarted = resolve;
      });
      fetchSpy.mockImplementation((_url, request) => {
        signal = request.signal as AbortSignal;
        notifyRequestStarted!();
        return new Promise((_resolve, reject) => {
          signal!.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("request aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });
      const result = exportResult(exporter, [makeSpan()]);

      await requestStarted;
      await exporter.shutdown();

      assert.isTrue(signal!.aborted);
      assert.strictEqual(await result, ExportResultCode.SUCCESS);
      assert.strictEqual(await durablePendingCount(directory), 1);
    });

    it("rejects shutdown after the durable deadline when an in-flight request ignores abort", async () => {
      const directory = await createStorageDirectory();
      let notifyRequestStarted: (() => void) | undefined;
      const requestStarted = new Promise<void>((resolve) => {
        notifyRequestStarted = resolve;
      });
      fetchSpy.mockImplementation(() => {
        notifyRequestStarted!();
        return new Promise(() => {});
      });
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        httpRequestTimeoutMilliseconds: 1,
        durableDelivery: {
          enabled: true,
          storageDirectory: directory,
          shutdownTimeoutMilliseconds: 5,
        },
      });
      void exportResult(exporter, [makeSpan()]);

      await requestStarted;
      let shutdownError: unknown;
      try {
        await exporter.shutdown();
      } catch (error) {
        shutdownError = error;
      }

      assert.instanceOf(shutdownError, Error);
      assert.match((shutdownError as Error).message, /shutdown timed out/);
    });

    it("is idempotent after completed durable shutdown", async () => {
      const directory = await createStorageDirectory();
      const exporter = new Agent365Exporter({
        tokenResolver: () => "token",
        durableDelivery: { enabled: true, storageDirectory: directory },
      });

      await exporter.shutdown();
      await exporter.shutdown();

      assert.strictEqual(await exportResult(exporter, [makeSpan()]), ExportResultCode.FAILED);
    });
  });
});

describe("Exporter utils", () => {
  describe("partitionByIdentity", () => {
    it("should group spans by tenant:agent key", () => {
      const spans = [
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": "invoke_agent",
          },
        }),
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": "chat",
          },
        }),
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t2",
            "gen_ai.agent.id": "a2",
            "gen_ai.operation.name": "execute_tool",
          },
        }),
      ];
      const groups = partitionByIdentity(spans);
      assert.strictEqual(groups.size, 2);
      assert.strictEqual(groups.get("t1:a1")?.length, 2);
      assert.strictEqual(groups.get("t2:a2")?.length, 1);
    });

    it("should retain inference spans with canonical multiword operation names", () => {
      const spans = ["text_completion", "generate_content"].map((operationName) =>
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": operationName,
          },
        }),
      );

      const groups = partitionByIdentity(spans);

      assert.strictEqual(groups.get("t1:a1")?.length, 2);
    });

    it("should skip spans without identity attributes", () => {
      const spans = [
        makeSpan({ attributes: { "gen_ai.operation.name": "invoke_agent" } }),
        makeSpan({
          attributes: { "microsoft.tenant.id": "t1", "gen_ai.operation.name": "invoke_agent" },
        }),
      ];
      const groups = partitionByIdentity(spans);
      assert.strictEqual(groups.size, 0);
    });

    it("should handle empty spans array", () => {
      const groups = partitionByIdentity([]);
      assert.strictEqual(groups.size, 0);
    });

    it("should handle spans with same tenant but different agents", () => {
      const spans = [
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": "invoke_agent",
          },
        }),
        makeSpan({
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a2",
            "gen_ai.operation.name": "invoke_agent",
          },
        }),
      ];
      const groups = partitionByIdentity(spans);
      assert.strictEqual(groups.size, 2);
    });

    it("should skip spans with missing or unknown gen_ai.operation.name", () => {
      const spans = [
        makeSpan({
          name: "genai-span",
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": "invoke_agent",
          },
        }),
        makeSpan({
          name: "http-span",
          attributes: { "microsoft.tenant.id": "t1", "gen_ai.agent.id": "a1" },
        }),
        makeSpan({
          name: "unknown-op",
          attributes: {
            "microsoft.tenant.id": "t1",
            "gen_ai.agent.id": "a1",
            "gen_ai.operation.name": "some_random_op",
          },
        }),
      ];
      const groups = partitionByIdentity(spans);
      assert.strictEqual(groups.size, 1);
      assert.strictEqual(groups.get("t1:a1")?.length, 1);
      assert.strictEqual(groups.get("t1:a1")?.[0].name, "genai-span");
    });
  });

  describe("parseIdentityKey", () => {
    it("should split key into tenantId and agentId", () => {
      const result = parseIdentityKey("tenant-1:agent-1");
      assert.strictEqual(result.tenantId, "tenant-1");
      assert.strictEqual(result.agentId, "agent-1");
    });

    it("should handle agent IDs containing colons", () => {
      const result = parseIdentityKey("tenant-1:agent:with:colons");
      assert.strictEqual(result.tenantId, "tenant-1");
      assert.strictEqual(result.agentId, "agent:with:colons");
    });
  });

  describe("hexTraceId / hexSpanId", () => {
    it("should pad string trace IDs to 32 chars", () => {
      assert.strictEqual(hexTraceId("abc").length, 32);
    });

    it("should pad string span IDs to 16 chars", () => {
      assert.strictEqual(hexSpanId("abc").length, 16);
    });

    it("should convert numeric trace IDs", () => {
      assert.strictEqual(hexTraceId(255), "000000000000000000000000000000ff");
    });

    it("should convert numeric span IDs", () => {
      assert.strictEqual(hexSpanId(255), "00000000000000ff");
    });

    it("should strip 0x prefix from trace IDs", () => {
      const result = hexTraceId("0xabcdef");
      assert.ok(!result.includes("0x"));
      assert.strictEqual(result.length, 32);
    });

    it("should strip 0x prefix from span IDs", () => {
      const result = hexSpanId("0xabcdef");
      assert.ok(!result.includes("0x"));
      assert.strictEqual(result.length, 16);
    });

    it("should pass through already-correct-length IDs", () => {
      const traceId = "aaaabbbbccccddddeeee111122223333";
      assert.strictEqual(hexTraceId(traceId), traceId);
    });
  });

  describe("kindName / statusName", () => {
    it("should map span kinds", () => {
      assert.strictEqual(kindName(SpanKind.INTERNAL), "INTERNAL");
      assert.strictEqual(kindName(SpanKind.SERVER), "SERVER");
      assert.strictEqual(kindName(SpanKind.CLIENT), "CLIENT");
      assert.strictEqual(kindName(SpanKind.PRODUCER), "PRODUCER");
      assert.strictEqual(kindName(SpanKind.CONSUMER), "CONSUMER");
    });

    it("should return UNSPECIFIED for unknown kind", () => {
      assert.strictEqual(kindName(999 as SpanKind), "UNSPECIFIED");
    });

    it("should map status codes", () => {
      assert.strictEqual(statusName(SpanStatusCode.OK), "OK");
      assert.strictEqual(statusName(SpanStatusCode.ERROR), "ERROR");
      assert.strictEqual(statusName(SpanStatusCode.UNSET), "UNSET");
    });

    it("should return UNSET for unknown status code", () => {
      assert.strictEqual(statusName(999 as SpanStatusCode), "UNSET");
    });
  });

  describe("resolveAgent365Endpoint", () => {
    it("should return prod endpoint for prod category", () => {
      assert.strictEqual(resolveAgent365Endpoint("prod"), "https://agent365.svc.cloud.microsoft");
    });

    it("should throw for unsupported cluster categories", () => {
      assert.throws(
        () => resolveAgent365Endpoint("preprod"),
        /Unsupported Agent365 cluster category "preprod"/,
      );
    });
  });

  describe("ResolvedExporterOptions", () => {
    it("should apply defaults", () => {
      const opts = new ResolvedExporterOptions();
      assert.strictEqual(opts.clusterCategory, "prod");
      assert.strictEqual(opts.useS2SEndpoint, false);
      assert.strictEqual(opts.maxQueueSize, 2048);
      assert.strictEqual(opts.scheduledDelayMilliseconds, 5000);
      assert.strictEqual(opts.exporterTimeoutMilliseconds, 90000);
      assert.strictEqual(opts.httpRequestTimeoutMilliseconds, 30000);
      assert.strictEqual(opts.maxExportBatchSize, 512);
      assert.strictEqual(opts.domainOverride, undefined);
      assert.strictEqual(opts.tokenResolver, undefined);
    });

    it("should accept overrides", () => {
      const opts = new ResolvedExporterOptions({
        clusterCategory: "preprod",
        maxQueueSize: 1024,
        httpRequestTimeoutMilliseconds: 10000,
      });
      assert.strictEqual(opts.clusterCategory, "preprod");
      assert.strictEqual(opts.maxQueueSize, 1024);
      assert.strictEqual(opts.httpRequestTimeoutMilliseconds, 10000);
    });

    it("should accept all options", () => {
      const tokenResolver = () => "tok";
      const opts = new ResolvedExporterOptions({
        clusterCategory: "gov",
        tokenResolver,
        useS2SEndpoint: true,
        domainOverride: "https://custom.com",
        maxQueueSize: 4096,
        scheduledDelayMilliseconds: 10000,
        exporterTimeoutMilliseconds: 120000,
        httpRequestTimeoutMilliseconds: 60000,
        maxExportBatchSize: 256,
      });
      assert.strictEqual(opts.clusterCategory, "gov");
      assert.strictEqual(opts.tokenResolver, tokenResolver);
      assert.strictEqual(opts.useS2SEndpoint, true);
      assert.strictEqual(opts.domainOverride, "https://custom.com");
      assert.strictEqual(opts.maxQueueSize, 4096);
      assert.strictEqual(opts.scheduledDelayMilliseconds, 10000);
      assert.strictEqual(opts.exporterTimeoutMilliseconds, 120000);
      assert.strictEqual(opts.httpRequestTimeoutMilliseconds, 60000);
      assert.strictEqual(opts.maxExportBatchSize, 256);
    });
  });

  describe("truncateSpan", () => {
    it("preserves a span at 1.25 MiB and truncates one byte above it", () => {
      const attributes = { key: "" };
      const overhead = Buffer.byteLength(JSON.stringify({ attributes }), "utf8");
      const span = { attributes: { key: "x".repeat(1_310_720 - overhead) } };
      assert.strictEqual(truncateSpan(span), span);

      const oversized = { attributes: { key: span.attributes.key + "x" } };
      const result = truncateSpan(oversized);
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 1_310_720);
      assert.ok(result.attributes.key.endsWith("[truncated]"));
      assert.strictEqual(oversized.attributes.key, span.attributes.key + "x");
    });

    it("should return span unchanged if under size limit", () => {
      const span = { attributes: { key: "small value" } };
      const result = truncateSpan(span);
      assert.strictEqual(result.attributes!["key"], "small value");
    });

    it("should truncate large string attributes", () => {
      const largeValue = "x".repeat(MAX_SPAN_SIZE_BYTES + 1000);
      const span = { attributes: { key: largeValue } };
      const result = truncateSpan(span);
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(
        size <= MAX_SPAN_SIZE_BYTES,
        `Truncated span is ${size} bytes, expected <= ${MAX_SPAN_SIZE_BYTES}`,
      );
      assert.ok((result.attributes!["key"] as string).endsWith("[truncated]"));
    });

    it("should trim oversized string attribute and preserve smaller attributes", () => {
      const span = {
        attributes: {
          small_string: "keep me",
          small_number: 123,
          small_boolean: false,
          small_array: ["x", "y"],
          large_string: "x".repeat(MAX_SPAN_SIZE_BYTES),
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      assert.ok((result.attributes!["large_string"] as string).includes("… [truncated]"));
      assert.strictEqual(result.attributes!["small_string"], "keep me");
      assert.strictEqual(result.attributes!["small_number"], 123);
      assert.strictEqual(result.attributes!["small_boolean"], false);
      assert.deepStrictEqual(result.attributes!["small_array"], ["x", "y"]);
    });

    it("should trim both large string attributes when each exceeds limit", () => {
      const span = {
        attributes: {
          "gen_ai.input.messages": "a".repeat(MAX_SPAN_SIZE_BYTES),
          "gen_ai.output.messages": "b".repeat(MAX_SPAN_SIZE_BYTES),
          small_attr: "keep me",
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      assert.ok((result.attributes!["gen_ai.input.messages"] as string).includes("[truncated]"));
      assert.ok((result.attributes!["gen_ai.output.messages"] as string).includes("[truncated]"));
      assert.strictEqual(result.attributes!["small_attr"], "keep me");
    });

    it("should not mutate the original span attributes", () => {
      const largeValue = "x".repeat(MAX_SPAN_SIZE_BYTES);
      const originalAttrs = { key: largeValue };
      const span = { attributes: originalAttrs };
      truncateSpan(span);
      assert.strictEqual(originalAttrs["key"], largeValue);
    });

    it("should guarantee exported span is within 1.25 MiB after truncation", () => {
      const span = {
        attributes: {
          "gen_ai.input.messages": "x".repeat(MAX_SPAN_SIZE_BYTES),
          "gen_ai.output.messages": "y".repeat(MAX_SPAN_SIZE_BYTES),
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(size <= MAX_SPAN_SIZE_BYTES);
    });

    it("should truncate blob parts in message attributes", () => {
      const blobContent = "b".repeat(MAX_SPAN_SIZE_BYTES);
      const messageWrapper = JSON.stringify([
        {
          role: "user",
          parts: [
            { type: "blob", modality: "image", mime_type: "image/png", content: blobContent },
            { type: "text", content: "Keep this text" },
          ],
        },
      ]);
      const span = {
        attributes: {
          "gen_ai.input.messages": messageWrapper,
          small_attr: "keep me",
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(size <= MAX_SPAN_SIZE_BYTES);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.strictEqual(parsed[0].parts[0].content, "[blob truncated]");
      assert.strictEqual(parsed[0].parts[1].content, "Keep this text");
      assert.strictEqual(result.attributes!["small_attr"], "keep me");
    });

    it("should shrink tool_call arguments with sentinel", () => {
      const largeArgs = { data: "x".repeat(MAX_SPAN_SIZE_BYTES) };
      const messageWrapper = JSON.stringify([
        {
          role: "assistant",
          parts: [
            { type: "tool_call", name: "search", id: "call_1", arguments: largeArgs },
            { type: "text", content: "short text" },
          ],
        },
      ]);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.strictEqual(parsed[0].parts[0].arguments, "[truncated]");
      assert.strictEqual(parsed[0].parts[0].name, "search");
      assert.strictEqual(parsed[0].parts[1].content, "short text");
    });

    it("should shrink tool_call_response response with sentinel", () => {
      const largeResponse = { data: "x".repeat(MAX_SPAN_SIZE_BYTES) };
      const messageWrapper = JSON.stringify([
        {
          role: "tool",
          parts: [
            { type: "tool_call_response", id: "call_1", response: largeResponse },
            { type: "text", content: "short text" },
          ],
        },
      ]);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.strictEqual(parsed[0].parts[0].response, "[truncated]");
      assert.strictEqual(parsed[0].parts[0].id, "call_1");
      assert.strictEqual(parsed[0].parts[1].content, "short text");
    });

    it("should shrink server_tool_call payload with sentinel", () => {
      const largePayload = { type: "web_search", query: "x".repeat(MAX_SPAN_SIZE_BYTES) };
      const messageWrapper = JSON.stringify([
        {
          role: "assistant",
          parts: [
            {
              type: "server_tool_call",
              name: "web_search",
              id: "stc_1",
              server_tool_call: largePayload,
            },
            { type: "text", content: "keep me" },
          ],
        },
      ]);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.strictEqual(parsed[0].parts[0].server_tool_call, "[truncated]");
      assert.strictEqual(parsed[0].parts[0].name, "web_search");
      assert.strictEqual(parsed[0].parts[1].content, "keep me");
    });

    it("should shrink server_tool_call_response payload with sentinel", () => {
      const largePayload = {
        type: "web_search_result",
        results: "x".repeat(MAX_SPAN_SIZE_BYTES),
      };
      const messageWrapper = JSON.stringify([
        {
          role: "tool",
          parts: [
            {
              type: "server_tool_call_response",
              id: "stc_1",
              server_tool_call_response: largePayload,
            },
            { type: "text", content: "keep me" },
          ],
        },
      ]);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.strictEqual(parsed[0].parts[0].server_tool_call_response, "[truncated]");
      assert.strictEqual(parsed[0].parts[0].id, "stc_1");
      assert.strictEqual(parsed[0].parts[1].content, "keep me");
    });

    it("should trim text content in message attributes when oversized", () => {
      const largeText = "y".repeat(MAX_SPAN_SIZE_BYTES);
      const messageWrapper = JSON.stringify([
        { role: "user", parts: [{ type: "text", content: largeText }] },
      ]);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.ok(parsed[0].parts[0].content.includes("… [truncated]"));
      assert.ok(parsed[0].parts[0].content.length < largeText.length);
      const spanSize = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(spanSize <= MAX_SPAN_SIZE_BYTES);
    });

    it("should trim utf8 text content without splitting code points", () => {
      const largeEmojiText = "🙂".repeat(Math.ceil(MAX_SPAN_SIZE_BYTES / 3));
      const messageWrapper = JSON.stringify([
        { role: "user", parts: [{ type: "text", content: largeEmojiText }] },
      ]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: {
          "gen_ai.input.messages": messageWrapper,
          other_large_text: "x".repeat(MAX_SPAN_SIZE_BYTES),
        } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      const trimmedContent = parsed[0].parts[0].content as string;
      assert.ok(trimmedContent.includes("… [truncated]"));
      const prefix = trimmedContent.slice(0, -"… [truncated]".length);
      assert.ok(Array.from(prefix).every((cp: string) => cp === "🙂"));
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should handle spans with no attributes", () => {
      const span = { attributes: null };
      const result = truncateSpan(span);
      assert.strictEqual(result.attributes, null);
    });

    it("should handle non-serializable attribute values gracefully", () => {
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: {
          normal_attr: "hello",
          bigint_attr: BigInt(999),
        } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      assert.strictEqual(result.attributes!["normal_attr"], "hello");
      assert.strictEqual(result.attributes!["bigint_attr"], BigInt(999));
    });

    it("should shrink blobs alongside other fields by size priority", () => {
      const blobSize = Math.ceil(MAX_SPAN_SIZE_BYTES / 6);
      const numBlobs = 8;
      const blobParts = Array.from({ length: numBlobs }, () => ({
        type: "blob" as const,
        modality: "image",
        mime_type: "image/png",
        content: "x".repeat(blobSize),
      }));
      const textPart = { type: "text" as const, content: "y".repeat(1024) };
      const messageWrapper = JSON.stringify([{ role: "user", parts: [...blobParts, textPart] }]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: { "gen_ai.input.messages": messageWrapper } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const resultSize = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(resultSize <= MAX_SPAN_SIZE_BYTES);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      const sentinelCount = parsed[0].parts.filter(
        (p: Record<string, unknown>) => p.type === "blob" && p.content === "[blob truncated]",
      ).length;
      assert.ok(sentinelCount > 0);
      assert.ok(sentinelCount <= numBlobs);
    });

    it("should repeatedly shrink candidates by size priority until span fits", () => {
      const regularParts = [
        { type: "text", content: "a".repeat(MAX_SPAN_SIZE_BYTES / 2) },
        { type: "reasoning", content: "b".repeat(MAX_SPAN_SIZE_BYTES / 2) },
        { type: "text", content: "c".repeat(MAX_SPAN_SIZE_BYTES / 2) },
        { type: "reasoning", content: "d".repeat(MAX_SPAN_SIZE_BYTES / 2) },
      ];
      const messageWrapper = JSON.stringify([{ role: "user", parts: regularParts }]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: { "gen_ai.input.messages": messageWrapper } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const resultSize = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(resultSize <= MAX_SPAN_SIZE_BYTES);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      const truncatedCount = parsed[0].parts.filter(
        (part: Record<string, unknown>) =>
          typeof part.content === "string" && (part.content as string).includes("… [truncated]"),
      ).length;
      assert.ok(truncatedCount > 1);
    });

    it("should not throw when shrink actions are exhausted and span still exceeds limit", () => {
      const hugeArray = new Array(MAX_SPAN_SIZE_BYTES).fill(42);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: {
          non_shrinkable_1: hugeArray,
          non_shrinkable_2: hugeArray,
          small_string: "hello",
        } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      assert.ok(result.attributes);
      // Phase 2 fallback replaces string attributes with overlimit sentinel
      assert.strictEqual(result.attributes!["small_string"], "[overlimit]");
      const resultSize = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(resultSize > MAX_SPAN_SIZE_BYTES);
    });

    it("should only trim the excess bytes, preserving as much content as possible", () => {
      const textSize = MAX_SPAN_SIZE_BYTES + 5000;
      const messageWrapper = JSON.stringify([
        { role: "user", parts: [{ type: "text", content: "x".repeat(textSize) }] },
      ]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: { "gen_ai.input.messages": messageWrapper } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      const trimmedContent = parsed[0].parts[0].content as string;
      assert.ok(trimmedContent.includes("… [truncated]"));
      const trimmedLength = Buffer.byteLength(trimmedContent, "utf8");
      assert.ok(trimmedLength > textSize * 0.9);
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should leave other fields untouched when trimming the largest is sufficient", () => {
      const largeContent = "L".repeat(MAX_SPAN_SIZE_BYTES);
      const mediumContent = "M".repeat(50 * 1024);
      const messageWrapper = JSON.stringify([
        {
          role: "user",
          parts: [
            { type: "text", content: largeContent },
            { type: "text", content: mediumContent },
          ],
        },
      ]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: { "gen_ai.input.messages": messageWrapper } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      assert.ok((parsed[0].parts[0].content as string).includes("… [truncated]"));
      assert.strictEqual(parsed[0].parts[1].content, mediumContent);
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should skip strings shorter than 50 bytes during truncation", () => {
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: {
          short_a: "a".repeat(49),
          short_b: "b".repeat(30),
          large_string: "x".repeat(MAX_SPAN_SIZE_BYTES),
        } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      assert.strictEqual(result.attributes!["short_a"], "a".repeat(49));
      assert.strictEqual(result.attributes!["short_b"], "b".repeat(30));
      assert.ok((result.attributes!["large_string"] as string).includes("… [truncated]"));
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should only remove enough blobs to fit under the limit", () => {
      const blobSize = Math.ceil(MAX_SPAN_SIZE_BYTES / 5);
      const numBlobs = 6;
      const blobParts = Array.from({ length: numBlobs }, () => ({
        type: "blob" as const,
        modality: "image",
        mime_type: "image/png",
        content: "x".repeat(blobSize),
      }));
      const messageWrapper = JSON.stringify([{ role: "user", parts: blobParts }]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: { "gen_ai.input.messages": messageWrapper } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const resultSize = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(resultSize <= MAX_SPAN_SIZE_BYTES);
      const parsed = JSON.parse(result.attributes!["gen_ai.input.messages"] as string);
      const sentinelCount = parsed[0].parts.filter(
        (p: Record<string, unknown>) => p.content === "[blob truncated]",
      ).length;
      const preservedCount = parsed[0].parts.filter(
        (p: Record<string, unknown>) => p.content !== "[blob truncated]",
      ).length;
      assert.ok(sentinelCount > 0);
      assert.ok(preservedCount > 0);
    });

    it("should use structured overflow sentinel for message attributes in phase 2 fallback", () => {
      const hugeArray = new Array(MAX_SPAN_SIZE_BYTES).fill(42);
      const messageWrapper = JSON.stringify([
        { role: "user", parts: [{ type: "text", content: "hello user" }] },
        { role: "assistant", parts: [{ type: "text", content: "hello back" }] },
        { role: "user", parts: [{ type: "text", content: "another msg" }] },
      ]);
      const span = {
        traceId: "00000000000000000000000000000001",
        spanId: "0000000000000002",
        name: "test",
        kind: "INTERNAL",
        startTimeUnixNano: 0,
        endTimeUnixNano: 1,
        attributes: {
          non_shrinkable: hugeArray,
          "gen_ai.input.messages": messageWrapper,
        } as Record<string, unknown>,
        status: { code: "UNSET" },
      };
      const result = truncateSpan(span);
      const sentinelValue = result.attributes!["gen_ai.input.messages"] as string;
      const parsed = JSON.parse(sentinelValue);
      assert.ok(Array.isArray(parsed));
      assert.strictEqual(parsed.length, 1);
      assert.strictEqual(parsed[0].role, "system");
      assert.strictEqual(parsed[0].parts[0].type, "text");
      assert.ok(parsed[0].parts[0].content.includes("3 messages exceeded limit"));
    });

    it("should truncate oversized raw dict in gen_ai.output.messages", () => {
      const rawDict = JSON.stringify({ result: "x".repeat(MAX_SPAN_SIZE_BYTES) });
      const span = {
        attributes: {
          "microsoft.tenant.id": TENANT_ID,
          "gen_ai.agent.id": AGENT_ID,
          "gen_ai.output.messages": rawDict,
          other_large: "y".repeat(100 * 1024),
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      // Raw dict without version field is treated as a plain string and trimmed
      const outputMsg = result.attributes!["gen_ai.output.messages"] as string;
      assert.ok(outputMsg.length < rawDict.length);
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should preserve small raw dict in gen_ai.output.messages when within limit", () => {
      const smallDict = JSON.stringify({ result: "ok", count: 42 });
      const span = {
        attributes: {
          "gen_ai.output.messages": smallDict,
          "gen_ai.agent.id": "test-agent",
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      assert.strictEqual(result.attributes!["gen_ai.output.messages"], smallDict);
    });

    it("should use message-aware shrinking for array wrapper in gen_ai.output.messages", () => {
      const messageWrapper = JSON.stringify([
        {
          role: "assistant",
          parts: [{ type: "text", content: "z".repeat(MAX_SPAN_SIZE_BYTES) }],
        },
      ]);
      const span = {
        attributes: {
          "gen_ai.output.messages": messageWrapper,
          other_large: "a".repeat(100 * 1024),
        } as Record<string, unknown>,
      };
      const result = truncateSpan(span);
      const output = result.attributes!["gen_ai.output.messages"] as string;
      assert.notStrictEqual(output, "[overlimit]");
      const parsed = JSON.parse(output);
      assert.ok(Array.isArray(parsed));
      assert.strictEqual(parsed[0].parts[0].type, "text");
      assert.ok(parsed[0].parts[0].content.length < MAX_SPAN_SIZE_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MAX_SPAN_SIZE_BYTES);
    });

    it("should fall back to overlimit sentinel for message attributes", () => {
      const messages = Array.from({ length: 50 }, () => ({
        role: "user",
        parts: [{ type: "text", content: "y".repeat(MAX_SPAN_SIZE_BYTES / 25) }],
      }));
      const messageWrapper = JSON.stringify(messages);
      const span = { attributes: { "gen_ai.input.messages": messageWrapper } };
      const result = truncateSpan(span);
      const size = Buffer.byteLength(JSON.stringify(result), "utf8");
      assert.ok(size <= MAX_SPAN_SIZE_BYTES);
    });
  });

  describe("estimateValueBytes", () => {
    it("should estimate string values", () => {
      const result = estimateValueBytes("hello");
      assert.ok(result >= 40 + 5);
    });

    it("should estimate empty arrays", () => {
      assert.strictEqual(estimateValueBytes([]), 60);
    });

    it("should estimate string arrays", () => {
      const result = estimateValueBytes(["a", "bb"]);
      assert.ok(result > 60);
    });

    it("should estimate numeric arrays", () => {
      const result = estimateValueBytes([1, 2, 3]);
      assert.strictEqual(result, 60 + 50 * 3);
    });

    it("should estimate primitives", () => {
      assert.strictEqual(estimateValueBytes(42), 40);
      assert.strictEqual(estimateValueBytes(true), 40);
      assert.strictEqual(estimateValueBytes(null), 40);
    });
  });

  describe("estimateSpanBytes", () => {
    it("should include base overhead", () => {
      const result = estimateSpanBytes({ name: "test", attributes: null });
      assert.ok(result >= 2000);
    });

    it("should account for attributes", () => {
      const small = estimateSpanBytes({ name: "test", attributes: null });
      const large = estimateSpanBytes({
        name: "test",
        attributes: { key1: "value1", key2: "value2" },
      });
      assert.ok(large > small);
    });

    it("should account for events", () => {
      const noEvents = estimateSpanBytes({ name: "test", attributes: null, events: null });
      const withEvents = estimateSpanBytes({
        name: "test",
        attributes: null,
        events: [{ name: "event1", attributes: null }],
      });
      assert.ok(withEvents > noEvents);
    });
  });

  describe("chunkBySize", () => {
    it("should return empty array for empty input", () => {
      const result = chunkBySize([], () => 100, 1000);
      assert.deepStrictEqual(result, []);
    });

    it("should keep all items in one chunk when they fit", () => {
      const items = [1, 2, 3];
      const result = chunkBySize(items, () => 100, 1000);
      assert.strictEqual(result.length, 1);
      assert.deepStrictEqual(result[0], [1, 2, 3]);
    });

    it("should split into multiple chunks when items exceed limit", () => {
      const items = [1, 2, 3, 4, 5];
      const result = chunkBySize(items, () => 300, 500);
      assert.ok(result.length > 1);
      const flat = result.flat();
      assert.deepStrictEqual(flat, [1, 2, 3, 4, 5]);
    });

    it("should preserve order across chunks", () => {
      const items = [10, 20, 30, 40];
      const result = chunkBySize(items, () => 400, 500);
      const flat = result.flat();
      assert.deepStrictEqual(flat, [10, 20, 30, 40]);
    });

    it("should put oversized single item in its own chunk", () => {
      const items = ["small", "HUGE"];
      const result = chunkBySize(items, (s) => (s === "HUGE" ? 2000 : 100), 500);
      assert.ok(result.some((chunk) => chunk.length === 1 && chunk[0] === "HUGE"));
    });

    it("should never produce empty chunks", () => {
      const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const result = chunkBySize(items, () => 150, 500);
      for (const chunk of result) {
        assert.ok(chunk.length > 0);
      }
    });
  });
});
