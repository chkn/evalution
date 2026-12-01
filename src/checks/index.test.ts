// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import type { Span, TraceWithSpans } from "@evalution/sdk";
import { describe, expect, it } from "vitest";
import type { CheckRun } from "../prompt/playground/check.ts";
import {
  builtinCheck,
  builtinCheckInfos,
  finalText,
  maxCost,
  maxDuration,
  outputContains,
  outputEquals,
  toolCalled,
  toolCalls,
  traceDuration,
} from "./index.ts";

function span(partial: Partial<Span> & Pick<Span, "id" | "kind">): Span {
  return {
    traceId: "t",
    name: partial.id,
    startTime: 0,
    endTime: 10,
    ...partial,
  };
}

function runOf(spans: Span[], extra: Partial<CheckRun> = {}): CheckRun {
  const trace: TraceWithSpans = {
    trace: { id: "t", name: "t", startTime: 0, endTime: 100, status: "ok" },
    spans,
  };
  return {
    trace,
    row: { id: "r", cells: {}, createdAt: 0 },
    status: "ok",
    ...extra,
  };
}

const spans: Span[] = [
  span({ id: "root", kind: "AGENT", startTime: 0, endTime: 100 }),
  span({
    id: "llm1",
    kind: "LLM",
    parentId: "root",
    startTime: 1,
    llm: { output: "first", cost: { prompt: 0.01, completion: 0.02 } },
  }),
  span({
    id: "tool",
    kind: "TOOL",
    parentId: "root",
    startTime: 2,
    tool: { toolName: "create_task", input: { title: "x" } },
  }),
  span({
    id: "llm2",
    kind: "LLM",
    parentId: "root",
    startTime: 3,
    llm: { output: "Created Set up CI", cost: { prompt: 0.01, completion: 0 } },
  }),
];

describe("trace helpers", () => {
  it("reads the final text, tool calls, and duration", () => {
    const { trace } = runOf(spans);
    expect(finalText(trace)).toBe("Created Set up CI");
    expect(toolCalls(trace)).toEqual([
      { name: "create_task", input: { title: "x" } },
    ]);
    expect(traceDuration(trace)).toBe(100);
  });
});

/** Runs a built-in with already-validated inputs. */
const judge = (c: { run: (i: any, r: CheckRun) => unknown }, inputs: object) =>
  c.run(inputs, runOf(spans));

describe("built-in checks", () => {
  it("outputContains, case-insensitive by default", () => {
    expect(judge(outputContains, { text: "set up ci" })).toEqual({
      pass: true,
    });
    expect(
      judge(outputContains, { text: "set up ci", caseSensitive: true }),
    ).toMatchObject({ pass: false });
  });

  it("outputEquals, as text or as JSON", () => {
    expect(judge(outputEquals, { expected: "Created Set up CI" })).toEqual({
      pass: true,
    });
    const json = runOf([
      span({ id: "l", kind: "LLM", llm: { output: { a: 1, b: [2] } } }),
    ]);
    expect(outputEquals.run({ expected: '{"b":[2],"a":1}' }, json)).toEqual({
      pass: true,
    });
  });

  it("toolCalled, at least and/or at most a number of times", () => {
    // The trace calls create_task once.
    const tc = (atLeast?: number, atMost?: number) =>
      judge(toolCalled, { name: "create_task", atLeast, atMost });
    expect(tc()).toMatchObject({ skipped: true });
    expect(tc(1)).toEqual({ pass: true });
    expect(tc(undefined, 1)).toEqual({ pass: true });
    expect(tc(1, 1)).toEqual({ pass: true });
    expect(tc(0, 0)).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not 0",
    });
    expect(tc(2)).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not at least 2",
    });
    expect(tc(undefined, 0)).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not at most 0",
    });
    expect(tc(2, 3)).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not 2 to 3",
      details: { calls: 1 },
    });
    expect(
      judge(toolCalled, { name: "success", atLeast: 1, atMost: null }),
    ).toMatchObject({
      pass: false,
      message: "'success' was called 0 times, not at least 1",
    });
    expect(() => tc(3, 2)).toThrow(/atLeast \(3\) is more than atMost \(2\)/);
  });

  it("toolCalled, as an eval saved before its bounds expects it", () => {
    // Version 1: exactly `times`, if set, else at least once.
    const legacy = (inputs: object, names = spans) =>
      toolCalled.run(inputs as never, { ...runOf(names), checkVersion: 1 });
    expect(legacy({ name: "create_task" })).toEqual({ pass: true });
    expect(legacy({ name: "success" })).toMatchObject({
      pass: false,
      message: "'success' was called 0 times, not at least 1",
    });
    expect(legacy({ name: "create_task", times: 1 })).toEqual({ pass: true });
    expect(legacy({ name: "create_task", times: 0 })).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not 0",
    });
    // A bound set since, as the editor shows it, is judged as given.
    expect(legacy({ name: "create_task", atLeast: 2 })).toMatchObject({
      pass: false,
      message: "'create_task' was called 1 time, not at least 2",
    });
    expect(legacy({ name: "success", atMost: 1 })).toEqual({ pass: true });
    // The current version doesn't have `times`.
    expect(judge(toolCalled, { name: "create_task", times: 0 })).toMatchObject({
      skipped: true,
    });
  });

  it("maxCost and maxDuration", () => {
    expect(judge(maxCost, { usd: 0.05 })).toMatchObject({ pass: true });
    expect(judge(maxCost, { usd: 0.01 })).toMatchObject({ pass: false });
    expect(judge(maxDuration, { ms: 50 })).toMatchObject({ pass: false });
  });

  it("refuses to guess from an incomplete trace", () => {
    expect(() =>
      outputContains.run(
        { text: "x", caseSensitive: undefined },
        runOf(spans, { traceIncomplete: true }),
      ),
    ).toThrow(/didn't finish arriving/);
  });

  it("are listed and looked up by URI", () => {
    const infos = builtinCheckInfos();
    expect(infos.map(i => i.uri)).toContain("evalution/checks#toolCalled");
    expect(builtinCheck("evalution/checks#toolCalled")).toBe(toolCalled);
    expect(builtinCheck("checks.ts#toolCalled")).toBeUndefined();
  });
});
