// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

/**
 * One-line previews of dataset cells for the dataset table. Pure. The table
 * has no `inputSources` to label a resource with, so a resource is shown by
 * its export name — the part of its `uri` after `#`.
 */

import {
  type ColumnPath,
  type PathRow,
  readColumnPath,
} from "./column-paths.ts";
import type { ExecutionInput, PropValue } from "./types.ts";

/** How long a preview may get before it's cut with an ellipsis. */
const MAX_PREVIEW = 60;

function truncate(text: string, max = MAX_PREVIEW): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A template's text, its interpolations spelled `${expr}`. */
function templateText(value: Extract<PropValue, { kind: "template" }>): string {
  return value.value
    .map(part => (typeof part === "string" ? part : `\${${part.expr}}`))
    .join("");
}

/** A compact, single-line rendering of a `PropValue`. Templates show their text. */
export function previewPropValue(value: PropValue): string {
  switch (value.kind) {
    case "primitive":
      return value.value === undefined
        ? "—"
        : typeof value.value === "string"
          ? JSON.stringify(value.value)
          : String(value.value);
    case "template":
      return `"${templateText(value)}"`;
    case "object": {
      const keys = Object.keys(value.properties);
      return keys.length === 0 ? "{}" : `{ ${keys.join(", ")} }`;
    }
    case "array":
    case "tuple":
      return `[${value.elements.length}]`;
    case "functionCall":
      return `${value.callee}(…)`;
    case "reference":
      return value.path.join(".");
    case "lambda":
      return `(${value.parameters.join(", ")}) => …`;
    case "raw":
      return value.sourceText;
  }
}

/** A resource's display name: its export, after `#` (the whole `uri` if none). */
export function resourceName(uri: string): string {
  const hash = uri.lastIndexOf("#");
  return hash >= 0 ? uri.slice(hash + 1) : uri;
}

/**
 * How a cell of a kind this client doesn't know is shown — say, an inline
 * `resource` node stored before named instances replaced it
 * (`specs/resource-instances.md` §A.1).
 */
export const UNSUPPORTED_PREVIEW = "(unsupported)";

/** A one-line preview of any cell. */
export function previewCell(input: ExecutionInput): string {
  switch (input.kind) {
    case "value":
      return truncate(previewPropValue(input.value));
    case "object":
      return "{…}";
    case "array":
      return `[${input.elements.length}]`;
    case "instance":
      return input.output === undefined
        ? input.name
        : `${input.name}.${input.output}`;
    case "dataset":
      return `= column ${input.field}`;
    case "input":
      return `= ${input.half === "execute" ? "execute." : ""}${input.path}`;
    default:
      return UNSUPPORTED_PREVIEW;
  }
}

/**
 * A `PropValue` as the plain data it spells, for a JSON tree: literals as
 * themselves, a template as its text, objects and arrays recursively.
 * Anything that isn't data — a call, a reference, a lambda — is its preview.
 */
export function propValueToJson(value: PropValue): unknown {
  switch (value.kind) {
    case "primitive":
      return value.value ?? null;
    case "template":
      return templateText(value);
    case "object":
      return Object.fromEntries(
        Object.entries(value.properties).map(([key, child]) => [
          key,
          propValueToJson(child),
        ]),
      );
    case "array":
    case "tuple":
      return value.elements.map(propValueToJson);
    default:
      return previewPropValue(value);
  }
}

/**
 * What names `row` when `path` is its dataset's row label: the value there,
 * a string as itself rather than quoted, or `undefined` when the row has
 * nothing there to name it by.
 */
export function rowLabelText(
  row: PathRow,
  path: ColumnPath,
): string | undefined {
  const found = readColumnPath(row, path);
  if (typeof found === "string") return undefined;
  if (found.kind === "value" && found.value.kind === "primitive") {
    const { value } = found.value;
    return value === undefined || value === null || value === ""
      ? undefined
      : String(value);
  }
  return previewCell(found);
}
