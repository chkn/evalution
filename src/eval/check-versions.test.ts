// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import { describe, expect, it } from "vitest";
import type { CheckInfo } from "../shared/types.ts";
import { stampCheckVersions } from "./check-versions.ts";
import type { EvalCheck } from "./eval-types.ts";

const infos: CheckInfo[] = [
  { uri: "evalution/checks#toolCalled", label: "", parameters: [], version: 2 },
  { uri: "checks.ts#plain", label: "", parameters: [] },
];
const tool = (id: string, version?: number): EvalCheck => ({
  id,
  uri: "evalution/checks#toolCalled",
  args: {},
  ...(version !== undefined && { version }),
});

describe("stampCheckVersions", () => {
  it("stamps a new check with its check's current version", () => {
    expect(stampCheckVersions([tool("a")], [], infos)).toEqual([tool("a", 2)]);
  });

  it("leaves a check without versions unstamped", () => {
    const plain = { id: "p", uri: "checks.ts#plain", args: {} };
    const unknown = { id: "u", uri: "checks.ts#gone", args: {} };
    expect(stampCheckVersions([plain, unknown], [], infos)).toEqual([
      plain,
      unknown,
    ]);
  });

  it("keeps the version a saved check had, including none", () => {
    expect(
      stampCheckVersions([tool("old"), tool("new")], [tool("old")], infos),
    ).toEqual([tool("old"), tool("new", 2)]);
    expect(stampCheckVersions([tool("a")], [tool("a", 1)], infos)).toEqual([
      tool("a", 1),
    ]);
  });

  it("treats a saved check that now names another check as new", () => {
    const was = { id: "a", uri: "checks.ts#plain", args: {} };
    expect(stampCheckVersions([tool("a")], [was], infos)).toEqual([
      tool("a", 2),
    ]);
  });

  it("keeps a version given", () => {
    expect(stampCheckVersions([tool("a", 1)], [], infos)).toEqual([
      tool("a", 1),
    ]);
  });
});
