// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Regression check for a fresh, lockfile-free install of the packed distro.
// @microsoft/opentelemetry 1.6.0 resolved @azure/monitor-opentelemetry-exporter
// 1.0.0-beta.48 (OpenTelemetry SDK 3.x and @opentelemetry/api 1.10) next to the
// distro's OpenTelemetry SDK 2.x packages. The mixed graph had invalid peers and
// did not export incoming requests.
//
// Set FRESH_INSTALL_VERSION to a published version (for example "1.6.0") to
// check that release instead of the locally built package. Requires
// `npm run build` and registry access.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const CALLER_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const CALLER_SPAN_ID = "b7ad6b7169203331";
const OTEL_SDK_PACKAGES = [
  "@opentelemetry/core",
  "@opentelemetry/resources",
  "@opentelemetry/sdk-metrics",
  "@opentelemetry/sdk-trace-base",
];

const APP_SCRIPT = `
const {
  shutdownMicrosoftOpenTelemetry,
  useMicrosoftOpenTelemetry,
} = require("@microsoft/opentelemetry");

useMicrosoftOpenTelemetry({
  azureMonitor: {
    azureMonitorExporterOptions: {
      connectionString: process.env.TEST_CONNECTION_STRING,
      disableOfflineStorage: true,
    },
    enableLiveMetrics: false,
  },
  instrumentationOptions: { bunyan: { enabled: true } },
  samplingRatio: 1,
  tracesPerSecond: 0,
});

const http = require("node:http");
const bunyan = require("bunyan");
const { trace } = require("@opentelemetry/api");

const logger = bunyan.createLogger({ name: "fresh-install" });
const tracer = trace.getTracer("fresh-install-after-startup");

const server = http.createServer((req, res) => {
  logger.info("fresh-install-log");
  tracer.startActiveSpan("fresh-install-manual-span", (span) => {
    http.get(process.env.TEST_DOWNSTREAM_URL, (downstream) => {
      downstream.resume();
      downstream.on("end", () => {
        span.end();
        res.end("ok");
      });
    });
  });
});

// The test writes to stdin once it has seen the telemetry it waits for.
process.stdin.once("data", async () => {
  await shutdownMicrosoftOpenTelemetry();
  server.close(() => process.exit(0));
});

server.listen(0, "127.0.0.1", () => {
  process.stdout.write("LISTENING " + server.address().port + "\\n");
});
`;

let projectDir;

function run(command, args, options = {}) {
  const useNpmCli = command === "npm" && process.env.npm_execpath?.endsWith(".js");
  const file = useNpmCli ? process.execPath : command;
  const fileArgs = useNpmCli ? [process.env.npm_execpath, ...args] : args;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, fileArgs, {
      shell: command === "npm" && !useNpmCli && process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function findInstalledVersions(dir, names, found = new Map()) {
  let entries;
  try {
    entries = await readdir(join(dir, "node_modules"), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const scopeDir = join(dir, "node_modules", entry.name);
    const packageDirs = entry.name.startsWith("@")
      ? (await readdir(scopeDir, { withFileTypes: true }))
          .filter((child) => child.isDirectory())
          .map((child) => join(scopeDir, child.name))
      : [scopeDir];
    for (const packageDir of packageDirs) {
      try {
        const { name, version } = JSON.parse(
          await readFile(join(packageDir, "package.json"), "utf8"),
        );
        if (names.includes(name)) {
          found.set(name, [...(found.get(name) ?? []), version]);
        }
      } catch {
        // Not a package directory.
      }
      await findInstalledVersions(packageDir, names, found);
    }
  }
  return found;
}

before(async () => {
  projectDir = await mkdtemp(join(tmpdir(), "ms-otel-fresh-install-"));
  let packageSpec = process.env.FRESH_INSTALL_VERSION;
  if (!packageSpec) {
    const pack = await run("npm", ["pack", "--ignore-scripts", "--pack-destination", projectDir], {
      cwd: repoRoot,
    });
    assert.equal(pack.code, 0, `npm pack failed:\n${pack.stderr}`);
    const tarball = pack.stdout.trim().split(/\r?\n/).pop();
    packageSpec = `file:${join(projectDir, tarball)}`;
  }

  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({
      name: "fresh-install-check",
      private: true,
      dependencies: { "@microsoft/opentelemetry": packageSpec, bunyan: "^1.8.15" },
    }),
  );
  const install = await run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: projectDir },
  );
  assert.equal(install.code, 0, `npm install failed:\n${install.stderr}`);
});

after(async () => {
  if (projectDir) {
    await rm(projectDir, { recursive: true, force: true });
  }
});

test("fresh install has no invalid or missing dependencies", async () => {
  const ls = await run("npm", ["ls", "--all", "--json"], { cwd: projectDir });
  const problems = JSON.parse(ls.stdout).problems ?? [];
  assert.deepEqual(problems, [], `npm ls reported problems:\n${problems.join("\n")}`);
  assert.equal(ls.code, 0, `npm ls failed:\n${ls.stderr}`);
});

test("fresh install resolves a single OpenTelemetry SDK major version", async () => {
  const installed = await findInstalledVersions(projectDir, OTEL_SDK_PACKAGES);
  const majors = new Set([...installed.values()].flat().map((version) => version.split(".")[0]));
  assert.equal(
    majors.size,
    1,
    `mixed OpenTelemetry SDK majors installed: ${JSON.stringify(Object.fromEntries(installed))}`,
  );
});

test("fresh install exports correlated telemetry to Azure Monitor", async (t) => {
  // The exporter upgrades ingestion endpoints to HTTPS, so serve a throwaway
  // self-signed certificate that only the app process trusts.
  const keyPath = join(projectDir, "ingestion-key.pem");
  const certPath = join(projectDir, "ingestion-cert.pem");
  const openssl = await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    keyPath,
    "-out",
    certPath,
  ]);
  assert.equal(openssl.code, 0, `openssl failed:\n${openssl.stderr}`);

  const envelopes = [];
  const ingestion = createHttpsServer(
    { key: await readFile(keyPath), cert: await readFile(certPath) },
    (request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        let body = Buffer.concat(chunks);
        if (request.headers["content-encoding"] === "gzip") {
          body = gunzipSync(body);
        }
        const items = request.url.includes("/track") ? JSON.parse(body.toString("utf8")) : [];
        envelopes.push(...items);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ itemsReceived: items.length, itemsAccepted: items.length, errors: [] }),
        );
      });
    },
  );
  const downstream = createServer((_request, response) => response.end("downstream"));
  ingestion.listen(0, "127.0.0.1");
  downstream.listen(0, "127.0.0.1");
  await Promise.all([once(ingestion, "listening"), once(downstream, "listening")]);
  t.after(() => {
    ingestion.close();
    downstream.close();
  });

  const app = spawn(process.execPath, ["--eval", APP_SCRIPT], {
    cwd: projectDir,
    env: {
      ...process.env,
      APPLICATIONINSIGHTS_SDKSTATS_DISABLED: "true",
      APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL: "true",
      MICROSOFT_OTEL_SDKSTATS_DISABLED: "true",
      NODE_EXTRA_CA_CERTS: certPath,
      TEST_CONNECTION_STRING:
        "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
        `IngestionEndpoint=https://127.0.0.1:${ingestion.address().port}/`,
      TEST_DOWNSTREAM_URL: `http://127.0.0.1:${downstream.address().port}/downstream`,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  app.stderr.on("data", (chunk) => (output += chunk));
  const exited = once(app, "exit");
  t.after(() => app.kill());
  const port = await new Promise((resolvePort, reject) => {
    app.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /LISTENING (\d+)/.exec(output);
      if (match) resolvePort(Number(match[1]));
    });
    app.on("exit", (code) => reject(new Error(`app exited with ${code}:\n${output}`)));
  });

  const response = await fetch(`http://127.0.0.1:${port}/incoming`, {
    headers: { traceparent: `00-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01` },
  });
  assert.equal(await response.text(), "ok");

  const inOperation = (envelope) => envelope.tags?.["ai.operation.id"] === CALLER_TRACE_ID;
  const ofType = (baseType) => envelopes.filter((e) => e.data?.baseType === baseType);
  const hasStandardRequestMetric = () =>
    ofType("MetricData").some(
      (m) => m.data.baseData.properties?.["_MS.MetricId"] === "requests/duration",
    );

  // Standard metrics are exported on a fixed 60 second interval.
  const deadline = Date.now() + 90_000;
  while (!hasStandardRequestMetric() && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
  }
  app.stdin.end("shutdown\n");
  const [exitCode] = await exited;
  assert.equal(exitCode, 0, `app failed:\n${output}`);

  const request = ofType("RequestData").find(inOperation);
  assert(request, `expected a correlated incoming request, got:\n${JSON.stringify(envelopes)}`);
  assert.equal(request.tags["ai.operation.parentId"], CALLER_SPAN_ID);
  assert.match(request.tags["ai.internal.sdkVersion"] ?? "", /\S/);

  const dependencies = ofType("RemoteDependencyData").filter(inOperation);
  assert(
    dependencies.some((d) => d.data.baseData.type === "Http"),
    "expected a correlated outgoing HTTP dependency",
  );
  assert(
    dependencies.some((d) => d.data.baseData.name === "fresh-install-manual-span"),
    "expected a span from a tracer obtained after startup",
  );

  assert(
    ofType("MessageData")
      .filter(inOperation)
      .some((m) => m.data.baseData.message.includes("fresh-install-log")),
    "expected a correlated Bunyan log",
  );

  assert(hasStandardRequestMetric(), "expected the standard requests/duration metric");
});
