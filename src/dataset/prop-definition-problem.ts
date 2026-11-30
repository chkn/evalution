// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

/**
 * Checks the shape of a {@link PropDefinition} that came from outside — a
 * dataset field sent to the API — before it's stored. A malformed one (e.g.
 * an array whose `element` is a bare type, not a definition) would otherwise
 * be stored as given and break every view that walks it.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The first problem with `def` as a `PropDefinition`, naming where it is
 * (`questions.type.element`), or `undefined` when its shape is sound. Only
 * the structure is checked: that each type has a known `kind`, a `syntax`,
 * and the members that kind needs, recursively.
 */
export function propDefinitionProblem(def: unknown): string | undefined {
  const name = isRecord(def) && typeof def.name === "string" && def.name;
  return memberProblem(def, name || "field");
}

/** A member that must itself be a definition, reported at `path`. */
function memberProblem(value: unknown, path: string): string | undefined {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !isRecord(value.type)
  ) {
    return `${path} must be a definition with a name and type`;
  }
  return typeProblem(value.type, `${path}.type`);
}

function listProblem(
  list: unknown,
  path: string,
  each: (item: unknown, path: string) => string | undefined,
): string | undefined {
  if (!Array.isArray(list)) return `${path} must be an array`;
  for (const [i, item] of list.entries()) {
    const problem = each(item, `${path}[${i}]`);
    if (problem) return problem;
  }
  return undefined;
}

function typeProblem(type: unknown, path: string): string | undefined {
  if (!isRecord(type)) return `${path} must be a type`;
  if (typeof type.syntax !== "string") return `${path} needs a syntax string`;
  switch (type.kind) {
    case "primitive":
    case "constant":
    case "opaque":
      return undefined;
    case "object":
      return listProblem(type.properties, `${path}.properties`, memberProblem);
    case "function":
      return listProblem(type.parameters, `${path}.parameters`, memberProblem);
    case "union":
      return listProblem(type.types, `${path}.types`, typeProblem);
    case "array":
      return memberProblem(type.element, `${path}.element`);
    case "tuple":
      return (
        listProblem(type.elements, `${path}.elements`, memberProblem) ??
        (type.rest === undefined
          ? undefined
          : memberProblem(type.rest, `${path}.rest`))
      );
    case "record":
      return memberProblem(type.value, `${path}.value`);
    default:
      return `${path} has an unknown kind: ${String(type.kind)}`;
  }
}
