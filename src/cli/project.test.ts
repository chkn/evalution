// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import type { Span } from "@evalution/sdk";
import { BaseTraceIngestor } from "@evalution/sdk";
import { describe, expect, it, vi } from "vitest";
import type { EvalutionConfig } from "../config.ts";
import type { DatasetProvider } from "../dataset/dataset-provider.ts";
import type { EvalProvider } from "../eval/eval-provider.ts";
import type { PromptProvider } from "../prompt/prompt-provider.ts";
import { MemoryTraceProvider } from "../trace/memory-trace-provider.ts";
import { movedExportError, setUpProject } from "./project.ts";

/** An in-process ingestor, as an SDK adapter's `setupTraceIngestion` returns one. */
class InProcessIngestor extends BaseTraceIngestor {
  async record(span: Span) {
    await this.recordSpanStart(span);
    await this.recordSpanEnd(span);
  }
}

const span = (traceId: string): Span => ({
  id: `${traceId}:root`,
  traceId,
  name: "run",
  kind: "DEFAULT",
  startTime: 1,
  endTime: 2,
  status: "ok",
});

describe("setUpProject", () => {
  it("marks the runs it records itself as playground runs, but not an app's", async () => {
    const ingestor = new InProcessIngestor();
    const traces = new MemoryTraceProvider();
    const { otlpIngestor, traceEventIngestor } = await setUpProject(
      "/project",
      {
        useDotenv: false,
        promptProviders: [
          {
            setupTraceIngestion: async () => ingestor,
          } as unknown as PromptProvider,
        ],
        traceProviders: [traces],
        datasetProviders: [],
        evalProviders: [],
      },
    );

    await ingestor.record(span("ours"));
    await otlpIngestor.ingest([
      {
        traceId: "app",
        spanId: "app:root",
        name: "run",
        startTimeMs: 1,
        endTimeMs: 2,
        statusCode: "ok",
        attributes: {},
        resource: { "deployment.environment.name": "production" },
      },
    ]);
    await traceEventIngestor.ingest([
      {
        type: "span-start",
        span: {
          ...span("sent"),
          resource: { "deployment.environment.name": "staging" },
        },
      },
    ]);

    expect((await traces.getTrace("ours"))?.spans[0]?.resource).toEqual({
      "service.name": "evalution",
      "deployment.environment.name": "playground",
    });
    expect(
      Object.fromEntries(
        (await traces.getAllTraces()).map(t => [t.id, t.environment]),
      ),
    ).toEqual({ ours: "playground", app: "production", sent: "staging" });
  });

  describe("with Evalution Cloud", () => {
    const base = {
      useDotenv: false,
      traceProviders: [new MemoryTraceProvider()],
      datasetProviders: [],
      evalProviders: [],
    };
    const providerIds = async (
      config: EvalutionConfig,
      env: NodeJS.ProcessEnv,
    ) =>
      (await setUpProject("/project", config, { env })).traceProviders.map(
        p => p.id,
      );

    it("adds the linked project's production traces", async () => {
      const ids = await providerIds(
        { ...base, cloud: { project: "prj_1" } },
        { EVALUTION_API_KEY: "evl_user_x" },
      );
      expect(ids).toEqual(["memory", "cloud"]);
    });

    it.each([
      ["no key", {}, { project: "prj_1" }],
      [
        "an ingest key",
        { EVALUTION_API_KEY: "evl_ingest_x" },
        { project: "prj_1" },
      ],
      ["no linked project", { EVALUTION_API_KEY: "evl_user_x" }, undefined],
    ])("adds nothing with %s", async (_name, env, cloud) => {
      expect(await providerIds({ ...base, cloud }, env)).toEqual(["memory"]);
    });

    it("syncs the project's databases", async () => {
      const { sync } = await setUpProject(
        "/project",
        { ...base, cloud: { project: "prj_1" } },
        { env: { EVALUTION_API_KEY: "evl_user_x" } },
      );
      expect(sync).toBeDefined();
      await sync?.close();
    });

    it("syncs the providers the config names, not only the defaults", async () => {
      const syncable = <T extends object>(provider: T) =>
        Object.assign(provider, { _ecSetSync: vi.fn() });
      const traces = syncable(new MemoryTraceProvider());
      const datasets = syncable({ id: "shared-datasets" });
      const evals = syncable({ id: "team-evals" });

      const { sync } = await setUpProject(
        "/project",
        {
          ...base,
          traceProviders: [traces],
          datasetProviders: [datasets as unknown as DatasetProvider],
          evalProviders: [evals as unknown as EvalProvider],
          cloud: { project: "prj_1" },
        },
        { env: { EVALUTION_API_KEY: "evl_user_x" } },
      );

      for (const provider of [traces, datasets, evals]) {
        expect(provider._ecSetSync).toHaveBeenCalledWith(sync);
      }
      await sync?.close();
    });

    it.each([
      ["no key", {}, { project: "prj_1" }],
      ["no linked project", { EVALUTION_API_KEY: "evl_user_x" }, undefined],
    ])("syncs nothing with %s", async (_name, env, cloud) => {
      const { sync } = await setUpProject(
        "/project",
        { ...base, cloud },
        { env },
      );
      expect(sync).toBeUndefined();
    });
  });

  it("carries the config's eval settings through", async () => {
    const base = {
      useDotenv: false,
      traceProviders: [new MemoryTraceProvider()],
      datasetProviders: [],
      evalProviders: [],
    };
    expect(
      (
        await setUpProject("/project", {
          ...base,
          evals: { rowTimeoutMs: false },
        })
      ).rowTimeoutMs,
    ).toBe(false);
    expect((await setUpProject("/project", base)).rowTimeoutMs).toBeUndefined();
  });
});

describe("movedExportError", () => {
  it("says where an export that left `evalution` went", () => {
    const err = new SyntaxError(
      "The requested module 'evalution' does not provide an export named 'VercelAISDK'",
    );
    expect(movedExportError(err)?.message).toContain(
      "import it from '@evalution/vercel-ai-sdk/config'",
    );
  });

  it.each([
    ["VercelAISDKTelemetry", "@evalution/vercel-ai-sdk"],
    ["TypeSafeSDK", "@evalution/typesafe-sdk/config"],
    ["TypeSafeTelemetry", "@evalution/typesafe-sdk"],
    ["GeminiInteractionsSDK", "@evalution/gemini-interactions-sdk/config"],
  ])("sends %s to %s", (name, target) => {
    const err = new SyntaxError(
      `The requested module 'evalution' does not provide an export named '${name}'`,
    );
    expect(movedExportError(err)?.message).toContain(`'${target}'`);
  });

  it("leaves another module's missing export alone", () => {
    const err = new SyntaxError(
      "The requested module './mine.ts' does not provide an export named 'VercelAISDK'",
    );
    expect(movedExportError(err)).toBeUndefined();
  });

  it("leaves any other missing export alone", () => {
    const err = new SyntaxError(
      "The requested module 'evalution' does not provide an export named 'Nope'",
    );
    expect(movedExportError(err)).toBeUndefined();
    expect(movedExportError(new Error("boom"))).toBeUndefined();
  });
});
