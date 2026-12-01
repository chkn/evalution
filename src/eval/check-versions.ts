// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import type { CheckInfo } from "../shared/types.ts";
import type { EvalCheck } from "./eval-types.ts";

/**
 * `checks`, about to be saved, with each one's {@link EvalCheck.version}
 * filled in: kept when given, carried over from `previous` when the eval
 * already had the check (same id and URI) — so one saved before its check
 * had versions stays version 1 — and otherwise the check's current version
 * from `infos`. A check at version 1, or one `infos` doesn't list, is left
 * without one.
 */
export function stampCheckVersions(
  checks: EvalCheck[],
  previous: readonly EvalCheck[],
  infos: readonly CheckInfo[],
): EvalCheck[] {
  return checks.map(check => {
    if (check.version !== undefined) return check;
    const saved = previous.find(p => p.id === check.id && p.uri === check.uri);
    const version = saved
      ? saved.version
      : infos.find(i => i.uri === check.uri)?.version;
    return version === undefined ? check : { ...check, version };
  });
}
