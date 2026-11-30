// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import { describe, expect, it } from "vitest";
import { propDefinitionProblem } from "./prop-definition-problem.ts";

const str = { kind: "primitive", syntax: "string", base: "string" };
const def = (type: unknown, name = "f") => ({ name, type, optional: false });

describe("propDefinitionProblem", () => {
  it("accepts every kind of type, nested", () => {
    const element = def(
      {
        kind: "object",
        syntax: "{ q: string; a: true | undefined }",
        properties: [
          def(str, "q"),
          def(
            {
              kind: "union",
              syntax: "true | undefined",
              types: [
                { kind: "constant", syntax: "true", value: true },
                { kind: "constant", syntax: "undefined" },
              ],
            },
            "a",
          ),
        ],
      },
      "",
    );
    expect(
      propDefinitionProblem(
        def({ kind: "array", syntax: "{ q: string }[]", element }),
      ),
    ).toBeUndefined();
    expect(
      propDefinitionProblem(
        def({
          kind: "tuple",
          syntax: "[string, ...number[]]",
          elements: [def(str, "")],
          rest: def({ kind: "primitive", syntax: "number" }, ""),
        }),
      ),
    ).toBeUndefined();
    expect(
      propDefinitionProblem(
        def({
          kind: "record",
          syntax: "Record<string, string>",
          value: def(str, ""),
        }),
      ),
    ).toBeUndefined();
    expect(
      propDefinitionProblem(
        def({
          kind: "function",
          syntax: "(x: string) => void",
          parameters: [def(str, "x")],
        }),
      ),
    ).toBeUndefined();
    expect(
      propDefinitionProblem(def({ kind: "opaque", syntax: "Foo" })),
    ).toBeUndefined();
  });

  it("rejects an array whose element is a type rather than a definition", () => {
    expect(
      propDefinitionProblem(
        def({ kind: "array", syntax: "string[]", element: str }),
      ),
    ).toBe("f.type.element must be a definition with a name and type");
  });

  it("names the path to a problem deep inside", () => {
    expect(
      propDefinitionProblem(
        def({
          kind: "union",
          syntax: "{ x: ? } | undefined",
          types: [
            { kind: "constant", syntax: "undefined" },
            {
              kind: "object",
              syntax: "{ x: ? }",
              properties: [def({ syntax: "?" }, "x")],
            },
          ],
        }),
      ),
    ).toBe("f.type.types[1].properties[0].type has an unknown kind: undefined");
  });

  it("rejects a definition without a name, type or syntax", () => {
    expect(propDefinitionProblem({ type: str })).toMatch(/name/);
    expect(propDefinitionProblem({ name: "f" })).toMatch(/type/);
    expect(propDefinitionProblem(def({ kind: "primitive" }))).toBe(
      "f.type needs a syntax string",
    );
  });

  it("rejects a kind missing the list it needs", () => {
    expect(propDefinitionProblem(def({ kind: "union", syntax: "a | b" }))).toBe(
      "f.type.types must be an array",
    );
    expect(propDefinitionProblem(def({ kind: "object", syntax: "{}" }))).toBe(
      "f.type.properties must be an array",
    );
  });
});
