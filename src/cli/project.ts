// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

/**
 * Loading a project for the CLI: finding its root, loading its config, and
 * standing up the providers it names (or the defaults). Shared by
 * `evalution ui` and `evalution mcp`.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isTraceSink,
  PLAYGROUND_RESOURCE,
  type TraceIngestor,
} from "@evalution/sdk";
import type { EvalutionConfig } from "../config.ts";
import type { DatasetProvider } from "../dataset/dataset-provider.ts";
import { LocalDirectoryDatasetProvider } from "../dataset/local-directory-dataset-provider.ts";
import type { EvalProvider } from "../eval/eval-provider.ts";
import { LocalEvalProvider } from "../eval/local-eval-provider.ts";
import type { PromptProvider } from "../prompt/prompt-provider.ts";
import { WorkspaceSync } from "../sync/workspace-sync.ts";
import { CheckScopeTraceSink } from "../trace/check-scope.ts";
import { CloudTraceProvider } from "../trace/cloud-trace-provider.ts";
import { CostFetchingTraceSink } from "../trace/cost-fetching-trace-sink.ts";
import { LocalDatabaseTraceProvider } from "../trace/local-database-trace-provider.ts";
import { OtlpTraceIngestor } from "../trace/otlp-trace-ingestor.ts";
import { TraceEventIngestor } from "../trace/trace-event-ingestor.ts";
import type { TraceProvider } from "../trace/trace-provider.ts";
import { linkedCloudClient } from "./cloud.ts";

export async function findRootDir(
  startDir: string,
): Promise<{ rootDir: string; hasConfig: boolean }> {
  let dir = startDir;
  while (true) {
    const configPath = path.join(dir, ".evalution", "config.ts");
    try {
      await fs.access(configPath);
      return { rootDir: dir, hasConfig: true };
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return { rootDir: startDir, hasConfig: false };
}

export async function loadConfig(rootDir: string): Promise<EvalutionConfig> {
  const configPath = path.join(rootDir, ".evalution", "config.ts");
  let mod: { default?: EvalutionConfig };
  try {
    mod = await import(pathToFileURL(configPath).href);
  } catch (err) {
    throw movedExportError(err) ?? err;
  }
  console.log(`⚙️ Loaded config from ${configPath}`);
  return mod.default ?? {};
}

/** Exports that left `evalution` in 2.0, and the package each is now in. */
const MOVED_EXPORTS: Record<string, string> = {
  VercelAISDK: "@evalution/vercel-ai-sdk/config",
  VercelAISDKTelemetry: "@evalution/vercel-ai-sdk",
  TypeSafeSDK: "@evalution/typesafe-sdk/config",
  TypeSafeTelemetry: "@evalution/typesafe-sdk",
  GeminiInteractionsSDK: "@evalution/gemini-interactions-sdk/config",
};

/**
 * If `err` is a config importing something that has moved out of `evalution`,
 * the error telling the user where it went.
 */
export function movedExportError(err: unknown): Error | undefined {
  if (!(err instanceof SyntaxError)) return undefined;
  const name =
    /module 'evalution' does not provide an export named '(\w+)'/.exec(
      err.message,
    )?.[1];
  const target = name && MOVED_EXPORTS[name];
  if (!target) return undefined;
  return new Error(
    `\`${name}\` is no longer exported from 'evalution'. In .evalution/config.ts, ` +
      `import it from '${target}' instead, and install that package.`,
    { cause: err },
  );
}

export function applyDotenv(rootDir: string): void {
  const envPath = path.join(rootDir, ".env");
  try {
    process.loadEnvFile(envPath);
    console.log(`📄 Loaded environment variables from ${envPath}`);
  } catch (err: any) {
    // Missing .env is fine; any other error is worth surfacing.
    if (err?.code !== "ENOENT") {
      console.warn(
        `Warning: failed to load .env from ${envPath}:`,
        err.message,
      );
    }
  }
}

/** The providers a project is served with. */
export interface ProjectProviders {
  promptProviders: PromptProvider[];
  traceProviders: TraceProvider[];
  datasetProviders: DatasetProvider[];
  evalProviders: EvalProvider[];
  /** The config's {@link EvalsConfig.rowTimeoutMs}, if it sets one. */
  rowTimeoutMs?: number | false;
  /**
   * The process's single OTLP ingestor, so an external app can export traces
   * to the server (`POST /v1/traces`) alongside whatever the playground
   * records itself.
   */
  otlpIngestor: OtlpTraceIngestor;
  /**
   * The process's single trace-event ingestor, so an app's `HttpTraceSink`
   * can send traces to the server (`POST /api/traces`).
   */
  traceEventIngestor: TraceEventIngestor;
  /**
   * Syncs the local trace, eval and dataset providers' databases (the
   * config's or the defaults) with Evalution Cloud, when the project is
   * linked and there's a personal key. Close it before exiting, to push
   * what's left.
   */
  sync?: WorkspaceSync;
}

/**
 * Stands up the providers `config` names — or the defaults, a local trace
 * database, dataset directory, and eval database under `<rootDir>/.evalution`
 * — and wires
 * every prompt provider's trace ingestion into the trace stores. When the
 * project is linked to Evalution Cloud and there's a personal key, its
 * production traces are added as one more trace provider.
 */
export async function setUpProject(
  rootDir: string,
  config: EvalutionConfig,
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {},
): Promise<ProjectProviders> {
  if (config.useDotenv !== false) {
    applyDotenv(rootDir);
  }

  const promptProviders = config.promptProviders ?? [];
  let traceProviders = config.traceProviders;

  const { client } = linkedCloudClient(config, { env });

  if (!traceProviders) {
    // An explicit `rootDir`-relative path rather than `LocalDatabaseTraceProvider`'s
    // own CWD-relative default, so this never depends on the caller having
    // `chdir`ed to `rootDir` first.
    const provider = new LocalDatabaseTraceProvider({
      path: path.join(rootDir, ".evalution", "traces", "local.db"),
    });
    traceProviders = [provider];
  }

  if (client) {
    traceProviders = [...traceProviders, new CloudTraceProvider({ client })];
  }

  // As for traces: `rootDir`-relative, not the provider's CWD-relative default.
  const datasetProviders = config.datasetProviders ?? [
    new LocalDirectoryDatasetProvider({
      dir: path.join(rootDir, ".evalution", "datasets"),
    }),
  ];

  const evalProviders = config.evalProviders ?? [
    new LocalEvalProvider({
      path: path.join(rootDir, ".evalution", "evals", "evals.db"),
    }),
  ];

  // Every local provider syncs, whichever made it: each names its databases
  // in the cloud by its id.
  const sync = client && new WorkspaceSync({ cloud: client });
  if (sync) {
    sync.syncProviders({
      traces: traceProviders,
      datasets: datasetProviders,
      evals: evalProviders,
    });
    sync.start();
    // Fetches the datasets this machine doesn't have yet.
    void sync.pullAll();
  }

  // Each adapter runs its own SDK-specific setup and returns the resulting
  // ingestor — we stand up nothing here beyond the default provider.
  const collected = (
    await Promise.all(promptProviders.map(p => p.setupTraceIngestion?.()))
  ).filter(i => !!i);

  // Drop ingestors a kept one reports redundant (e.g. a 2nd OTelTraceIngestor
  // — OTel is one process-global pipeline).
  const ingestors: TraceIngestor[] = [];
  for (const ing of collected) {
    if (!ingestors.some(kept => kept.isRedundant?.(ing))) ingestors.push(ing);
  }

  // Everything those record is a run this server made itself — from the
  // playground, an eval, or an MCP client. The OTLP ingestor below keeps
  // whatever resource the exporting app sends.
  for (const ingestor of ingestors) {
    ingestor.setResource?.(PLAYGROUND_RESOURCE);
  }

  // The process's single OTLP ingestor, so an external app can export traces
  // to this server (`POST /v1/traces`) alongside whatever the playground
  // records itself.
  const otlpIngestor = new OtlpTraceIngestor();
  ingestors.push(otlpIngestor);

  // Likewise for an app whose SDK adapter sends its traces here with an
  // `HttpTraceSink` (`POST /api/traces`).
  const traceEventIngestor = new TraceEventIngestor();
  ingestors.push(traceEventIngestor);

  // Stamp `llm.cost` on LLM spans before they reach any provider, rather
  // than in each provider, so every trace store gets costed spans for free.
  const costSink = new CostFetchingTraceSink();
  const traceSinks = traceProviders.filter(p => isTraceSink(p));
  for (const sink of traceSinks) {
    costSink.addSink(sink);
  }
  // What an eval check traces while judging a run (an LLM judge's call)
  // goes into the run's own trace, under the check's span.
  const checkScopeSink = new CheckScopeTraceSink();
  checkScopeSink.addSink(costSink);
  for (const ingestor of ingestors) {
    ingestor.addSink(checkScopeSink);
  }

  const rowTimeoutMs = config.evals?.rowTimeoutMs;
  return {
    promptProviders,
    traceProviders,
    datasetProviders,
    evalProviders,
    ...(rowTimeoutMs !== undefined && { rowTimeoutMs }),
    otlpIngestor,
    traceEventIngestor,
    ...(sync && { sync }),
  };
}
