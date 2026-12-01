// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import { describe, expect, it } from "vitest";
import type { EvalProvider } from "../../eval/eval-provider.ts";
import type { EvalRunner } from "../../eval/eval-runner.ts";
import type {
  EvalCheck,
  EvalDefinition,
  NewEvalDefinition,
} from "../../eval/eval-types.ts";
import {
  handleCreateEval,
  handleDeleteRun,
  handleUpdateEval,
} from "./evals.ts";

describe("handleDeleteRun", () => {
  /** A runner with `runId` in flight until `finish` is called. */
  function runnerWith(runId: string) {
    const steps: string[] = [];
    let finish = () => {};
    const finished = new Promise<void>(r => {
      finish = r;
    });
    let running = true;
    const runner = {
      cancel(id: string) {
        if (id !== runId || !running) return false;
        steps.push("cancel");
        return true;
      },
      finished: async () => {
        await finished;
        running = false;
      },
    } as Partial<EvalRunner> as EvalRunner;
    const provider = {
      async deleteRun(id: string) {
        steps.push(`delete ${id}`);
      },
    } as Partial<EvalProvider> as EvalProvider;
    return { runner, provider, steps, finish };
  }

  it("cancels a run in flight, and deletes it only once it has finished", async () => {
    const { runner, provider, steps, finish } = runnerWith("run_1");
    const deleting = handleDeleteRun(runner, provider, "run_1");
    await new Promise(r => setTimeout(r, 0));
    // Rows still in flight would otherwise be recorded after the run is gone.
    expect(steps).toEqual(["cancel"]);

    finish();
    expect(await deleting).toEqual({ status: 204, body: undefined });
    expect(steps).toEqual(["cancel", "delete run_1"]);
  });

  it("deletes a finished run at once, and works with no runner", async () => {
    const { runner, provider, steps } = runnerWith("run_1");
    expect((await handleDeleteRun(runner, provider, "run_2")).status).toBe(204);
    expect((await handleDeleteRun(undefined, provider, "run_3")).status).toBe(
      204,
    );
    expect(steps).toEqual(["delete run_2", "delete run_3"]);
  });
});

describe("saving an eval's checks", () => {
  /** A provider that keeps one eval in memory. */
  function memoryProvider() {
    let saved: EvalDefinition | undefined;
    const provider = {
      async createEval(input: NewEvalDefinition) {
        saved = { ...input, id: "e1", createdAt: 0, updatedAt: 0 };
        return saved;
      },
      async getEval() {
        return saved;
      },
      async updateEval(_id: string, patch: Partial<EvalDefinition>) {
        saved = { ...saved!, ...patch };
        return saved;
      },
    } as Partial<EvalProvider> as EvalProvider;
    return { provider, saved: () => saved! };
  }
  const tool = (id: string): EvalCheck => ({
    id,
    uri: "evalution/checks#toolCalled",
    args: {},
  });
  const body = (checks: EvalCheck[]) => ({
    name: "E",
    prompt: { id: "p#x", providerId: "files" },
    dataset: { providerId: "ds", id: "d1" },
    inputs: { functionInputs: {}, executeInputs: {} },
    checks,
  });

  it("stamps each new check with its check's current version", async () => {
    const { provider, saved } = memoryProvider();
    expect((await handleCreateEval(provider, body([tool("a")]))).status).toBe(
      201,
    );
    expect(saved().checks).toEqual([{ ...tool("a"), version: 2 }]);
  });

  it("stamps a built-in when the prompt's checks can't be listed", async () => {
    const { provider, saved } = memoryProvider();
    await handleCreateEval(provider, body([tool("a")]), async () => undefined);
    expect(saved().checks).toEqual([{ ...tool("a"), version: 2 }]);
  });

  it("keeps the version a check was saved with", async () => {
    const { provider, saved } = memoryProvider();
    await handleCreateEval(provider, body([]));
    // An eval saved before versions has none on its checks.
    await provider.updateEval("e1", { checks: [tool("old")] });
    const update = await handleUpdateEval(provider, "e1", {
      checks: [tool("old"), tool("new")],
    });
    expect(update.status).toBe(200);
    expect(saved().checks).toEqual([
      tool("old"),
      { ...tool("new"), version: 2 },
    ]);
  });

  it("refuses a version that isn't a positive integer", async () => {
    const { provider } = memoryProvider();
    const bad = await handleCreateEval(
      provider,
      body([{ ...tool("a"), version: 0 }]),
    );
    expect(bad).toMatchObject({ status: 400 });
  });
});
