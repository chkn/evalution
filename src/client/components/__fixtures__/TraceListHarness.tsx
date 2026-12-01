// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import { filterTraces, groupTraceSummaries } from "@evalution/sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TraceSummary } from "../../../shared/types";
import { type TraceSource, useTraces } from "../../hooks/useTraces";
import TraceList from "../TraceList";

/**
 * Mounts TraceList against a fixed set of traces, searched, filtered and
 * grouped in the page the way the server would, tracking the selection and
 * (given `initialSidebarWidth`) the sidebar width — an inline-width wrapper
 * that mirrors the `aside` `App.tsx` constrains TraceList's width with, which
 * is what its table-mode toggle resizes. Omitting `initialSidebarWidth`
 * leaves the wrapper unconstrained (fills the mount root, as before it
 * existed), for tests that size the table/card layout off the viewport
 * directly. Deleting a trace removes it from what the harness serves, and
 * the ids `onDeleted` reported are listed in `[data-testid=deleted]`.
 */
export function TraceListHarness({
  traces: initial,
  initialSidebarWidth,
}: {
  traces: TraceSummary[];
  initialSidebarWidth?: number;
}) {
  // What's left of `initial` once the list deletes some, as the server keeps
  // them — read by the source at call time, as the server's store would be.
  const stored = useRef(initial);
  const [deleted, setDeleted] = useState<string[]>([]);
  const source = useMemo<TraceSource>(() => {
    stored.current = initial;
    return {
      list: async query => filterTraces(stored.current, query),
      groups: async query =>
        groupTraceSummaries(
          filterTraces(stored.current, query),
          query.groupBy,
          query.timeZone,
        ),
      delete: async refs => {
        const keys = new Set(refs.map(t => `${t.providerId}:${t.id}`));
        const before = stored.current.length;
        stored.current = stored.current.filter(
          t => !keys.has(`${t.providerId}:${t.id}`),
        );
        return before - stored.current.length;
      },
    };
  }, [initial]);
  const listing = useTraces(source);
  const { refetch } = listing;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetches for a new source
  useEffect(() => {
    void refetch();
  }, [refetch, source]);
  const [selectedTraceKey, setSelectedTraceKey] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(initialSidebarWidth ?? 0);
  return (
    <div
      style={
        initialSidebarWidth !== undefined ? { width: sidebarWidth } : undefined
      }
    >
      <TraceList
        listing={listing}
        selectedTraceKey={selectedTraceKey}
        onSelect={t => setSelectedTraceKey(`${t.providerId}:${t.id}`)}
        sidebarWidth={sidebarWidth}
        onResizeSidebar={setSidebarWidth}
        onDeleted={traces =>
          setDeleted(prev => [...prev, ...traces.map(t => t.id)])
        }
      />
      <output data-testid="deleted">{deleted.join(",")}</output>
    </div>
  );
}
