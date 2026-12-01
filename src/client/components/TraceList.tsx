// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { TraceSummary, VariationInfo } from "../../shared/types";
import { lookupVariations } from "../api";
import type { TraceListing, TraceRef } from "../hooks/useTraces";
import {
  type SummaryColumn,
  SummaryList,
  TableModeButton,
} from "./SummaryList";
import { SyncingIndicator } from "./SyncingIndicator";
import {
  TraceFilterButton,
  TraceFilterChips,
  TraceGroupButton,
  TraceSearchBox,
} from "./TraceListControls";
import { AnnotationCountBadges } from "./trace/AnnotationChip.tsx";
import { CheckCountBadges } from "./trace/CheckCountBadges.tsx";
import {
  formatCost,
  formatDuration,
  formatTimestampCompact,
  formatTokenCount,
} from "./trace/format.ts";
import {
  ColumnsIcon,
  GrabHandleIcon,
  SearchIcon,
  TrashIcon,
} from "./trace/icons.tsx";
import { traceColumnIcon } from "./trace-column-icon";
import {
  DEFAULT_TRACE_COLUMNS,
  parseTraceColumns,
  reorderTraceColumns,
  TRACE_COLUMN_WIDTH_PX,
  type TraceColumnKey,
  type TraceColumnState,
  tableModeWidth,
  toggleTraceColumn,
  traceVariationLabel,
  traceVersionLabel,
} from "./trace-columns";
import {
  columnGroupItems,
  groupTraces,
  type TraceListItem,
  traceListName,
} from "./trace-groups";
import { setColumnFilter, TRACE_COLUMN_LABELS } from "./trace-list-view";
import { useAnchoredPopover } from "./use-anchored-popover";

const COLUMN_STORAGE_KEY = "trace-list-columns";

function loadColumnState(): TraceColumnState[] {
  try {
    const stored = localStorage.getItem(COLUMN_STORAGE_KEY);
    if (stored) return parseTraceColumns(JSON.parse(stored));
  } catch {
    /* ignore */
  }
  return DEFAULT_TRACE_COLUMNS;
}

/**
 * Trigger + popover for showing/hiding and reordering {@link TraceColumnState}s.
 * Reordering is native HTML5 drag-and-drop off each row's grab handle: the
 * dragged row's index tracks live in `dragIndex`, and dragging over another
 * row reorders immediately (a "live swap" — no separate drop-position math),
 * matching how `Tab.tsx` drags a tab.
 */
function ColumnPickerButton({
  columns,
  onToggle,
  onReorder,
}: {
  columns: TraceColumnState[];
  onToggle: (key: TraceColumnKey) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const { triggerRef, popoverRef, style } =
    useAnchoredPopover<HTMLButtonElement>({
      open,
      onClose: () => setOpen(false),
      matchTriggerWidth: false,
    });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`tree-toolbar-btn${open ? " tree-toolbar-btn-active" : ""}`}
        title="Columns"
        onClick={() => setOpen(v => !v)}
      >
        <ColumnsIcon />
      </button>
      {open &&
        createPortal(
          <div className="trace-column-picker" ref={popoverRef} style={style}>
            {columns.map((column, i) => (
              <div
                key={column.key}
                className={`trace-column-picker-row${dragIndex === i ? " trace-column-picker-row-dragging" : ""}`}
                onDragOver={e => {
                  e.preventDefault();
                  if (dragIndex === null || dragIndex === i) return;
                  onReorder(dragIndex, i);
                  setDragIndex(i);
                }}
                onDrop={e => e.preventDefault()}
              >
                <span
                  className="trace-column-picker-grab"
                  draggable
                  onDragStart={e => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", column.key);
                    setDragIndex(i);
                  }}
                  onDragEnd={() => setDragIndex(null)}
                  title="Drag to reorder"
                >
                  <GrabHandleIcon />
                </span>
                <label className="trace-column-picker-check">
                  <input
                    type="checkbox"
                    checked={column.visible}
                    onChange={() => onToggle(column.key)}
                  />
                  <span className="trace-column-picker-icon">
                    {traceColumnIcon(column.key)}
                  </span>
                  <span>{TRACE_COLUMN_LABELS[column.key]}</span>
                </label>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

interface TraceListProps {
  /** The traces to show, and the search, filters and grouping that chose them. */
  listing: TraceListing;
  selectedTraceKey: string | null;
  onSelect: (trace: TraceSummary) => void;
  /** The sidebar's current width, in px — read by the table-mode toggle to know what to restore. */
  sidebarWidth: number;
  /** Resizes the sidebar — how the table-mode toggle widens it and restores it. */
  onResizeSidebar: (width: number) => void;
  /** The trace database is being brought into the project's sync. */
  syncing?: boolean;
  /** Called with the traces a row's delete button deleted. */
  onDeleted?: (traces: TraceRef[]) => void;
}

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A row's tooltip: a trace's name, or what a group gathers. */
function groupTitle(item: TraceListItem): string {
  const { children, group } = item;
  if (group) return `${item.name} — ${plural(group.count, "trace")}`;
  if (!children) {
    const name = traceListName(item);
    return name === item.name ? name : `${name} — ${item.name}`;
  }
  const count = plural(children.length, item.evalRun ? "trace" : "run");
  return item.evalRun
    ? `${item.name} — eval run started ${formatTimestampCompact(item.evalRun.startedAt)}, ${count}`
    : `Playground — ${count}`;
}

const traceKey = (t: { providerId: string; id: string }) =>
  `${t.providerId}:${t.id}`;

/** A trace's running duration, or `undefined` while it's still in flight. */
function traceDuration(t: TraceSummary): number | undefined {
  return t.endTime !== undefined ? t.endTime - t.startTime : undefined;
}

/** How each {@link TraceColumnKey} renders and sorts — every column except `annotations` and `checks` is sortable, since their counts don't collapse into one value. */
const COLUMN_DEFS: Record<
  Exclude<TraceColumnKey, "version" | "variation">,
  Omit<SummaryColumn<TraceSummary>, "key" | "label" | "icon" | "width">
> = {
  startTime: {
    cell: t => formatTimestampCompact(t.startTime),
    sortValue: t => t.startTime,
  },
  spanCount: {
    // A bare count in the table, where the header says what it counts.
    cell: t => t.spanCount,
    card: t => `${t.spanCount} span${t.spanCount === 1 ? "" : "s"}`,
    sortValue: t => t.spanCount,
  },
  duration: {
    cell: t => {
      const duration = traceDuration(t);
      return duration !== undefined ? formatDuration(duration) : "running…";
    },
    sortValue: traceDuration,
  },
  totalTokens: {
    cell: t =>
      t.totalTokens !== undefined ? formatTokenCount(t.totalTokens) : "—",
    sortValue: t => t.totalTokens,
  },
  model: {
    cell: t => t.model ?? "—",
    sortValue: t => t.model,
  },
  effort: {
    cell: t => t.effort ?? "—",
    sortValue: t => t.effort,
  },
  environment: {
    cell: t => t.environment ?? "—",
    sortValue: t => t.environment,
  },
  cost: {
    cell: t => (t.cost !== undefined ? formatCost(t.cost) : "—"),
    sortValue: t => t.cost,
  },
  annotations: {
    cell: t => (
      <AnnotationCountBadges
        counts={t.annotationCounts}
        empty={<span className="trace-annotation-counts-empty">—</span>}
      />
    ),
  },
  checks: {
    cell: t => (
      <CheckCountBadges
        counts={t.checkCounts}
        empty={<span className="trace-annotation-counts-empty">—</span>}
      />
    ),
  },
};

/**
 * Descriptions of the prompt variations the listed traces ran, looked up only
 * while their column is shown, and of those the list is filtered or grouped
 * by; only for ids not already known — they are immutable, so nothing ever
 * needs re-fetching.
 */
function useVariationLookups(
  listing: TraceListing,
  columns: TraceColumnState[],
) {
  const [variations, setVariations] = useState<Record<string, VariationInfo>>(
    {},
  );
  const showVariations = columns.some(c => c.key === "variation" && c.visible);
  const { traces, groups, members, view } = listing;
  const listed = showVariations
    ? [...traces, ...Object.values(members).flatMap(m => m ?? [])].flatMap(
        t => t.promptVariation ?? [],
      )
    : [];
  const named = [...view.filters, ...(groups ?? []).map(g => g.filter)].flatMap(
    filter =>
      filter.column === "variation" &&
      (filter.op === "in" || filter.op === "notIn")
        ? filter.values.flatMap(value => value ?? [])
        : [],
  );
  const variationIds = [...new Set([...listed, ...named])]
    .filter(id => !(id in variations))
    .join(",");

  useEffect(() => {
    if (!variationIds) return;
    lookupVariations(variationIds.split(","))
      .then(found => setVariations(prev => ({ ...prev, ...found })))
      .catch(() => {});
  }, [variationIds]);

  return variations;
}

/**
 * A row's delete button: deletes its trace, or every trace in its group —
 * those the list shows under it, fetched first for a column's group — once
 * the user confirms.
 */
function DeleteRowButton({
  item,
  listing,
  onDeleted,
}: {
  item: TraceListItem;
  listing: TraceListing;
  onDeleted?: (traces: TraceRef[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const count = item.group?.count ?? item.children?.length;
  const what =
    count === undefined
      ? `“${traceListName(item)}”`
      : `the ${plural(count, "trace")} in “${item.name}”`;

  const remove = async () => {
    if (!globalThis.confirm(`Delete ${what}? This can't be undone.`)) return;
    setBusy(true);
    try {
      const traces = item.group
        ? await listing.listGroup(item.group)
        : (item.children ?? [item]);
      if (traces.length > 0) await listing.deleteTraces(traces);
      onDeleted?.(traces);
    } catch (err: any) {
      globalThis.alert(`Could not delete ${what}: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="summary-row-action"
      title={count === undefined ? "Delete trace" : "Delete these traces"}
      aria-label={`Delete ${what}`}
      disabled={busy}
      onClick={() => void remove()}
    >
      <TrashIcon />
    </button>
  );
}

function TraceList({
  listing,
  selectedTraceKey,
  onSelect,
  sidebarWidth,
  onResizeSidebar,
  syncing = false,
  onDeleted,
}: TraceListProps) {
  const [columns, setColumns] = useState<TraceColumnState[]>(loadColumnState);
  const variations = useVariationLookups(listing, columns);
  const { traces, groups, members, view, setView, loadGroup } = listing;
  const { grouping } = view;
  const items = useMemo<TraceListItem[]>(
    () =>
      grouping === "runs"
        ? groupTraces(traces)
        : grouping === "none"
          ? traces
          : columnGroupItems(groups ?? [], members, grouping, variations),
    [grouping, traces, groups, members, variations],
  );
  const [searchVisible, setSearchVisible] = useState(view.search !== "");
  const searching = view.search.trim() !== "" || view.filters.length > 0;

  useEffect(() => {
    try {
      localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(columns));
    } catch {
      /* ignore */
    }
  }, [columns]);

  const visibleColumns: SummaryColumn<TraceSummary>[] = columns
    .filter(c => c.visible)
    .map(({ key }) => ({
      key,
      label: TRACE_COLUMN_LABELS[key],
      icon: traceColumnIcon(key),
      width: TRACE_COLUMN_WIDTH_PX[key],
      ...(key === "version"
        ? {
            cell: (t: TraceSummary) => traceVersionLabel(t),
            sortValue: (t: TraceSummary) => t.promptVersion,
          }
        : key === "variation"
          ? {
              cell: (t: TraceSummary) => traceVariationLabel(t, variations),
              sortValue: (t: TraceSummary) =>
                traceVariationLabel(t, variations),
            }
          : COLUMN_DEFS[key]),
    }));

  return (
    <SummaryList<TraceListItem>
      title="Traces"
      headerActions={
        <>
          {syncing && <SyncingIndicator />}
          <button
            type="button"
            className={`tree-toolbar-btn${searchVisible ? " tree-toolbar-btn-active" : ""}`}
            title="Toggle search"
            aria-pressed={searchVisible}
            onClick={() => {
              if (searchVisible && view.search !== "") {
                setView({ ...view, search: "" });
              }
              setSearchVisible(v => !v);
            }}
          >
            <SearchIcon />
          </button>
          <TraceFilterButton listing={listing} variations={variations} />
          <TraceGroupButton
            grouping={grouping}
            onChange={next => setView({ ...view, grouping: next })}
          />
          <ColumnPickerButton
            columns={columns}
            onToggle={key => setColumns(prev => toggleTraceColumn(prev, key))}
            onReorder={(fromIndex, toIndex) =>
              setColumns(prev => reorderTraceColumns(prev, fromIndex, toIndex))
            }
          />
          <TableModeButton
            sidebarWidth={sidebarWidth}
            onResizeSidebar={onResizeSidebar}
            tableWidth={tableModeWidth(columns)}
            storageKey="traces"
          />
        </>
      }
      toolbar={
        <>
          {searchVisible && (
            <TraceSearchBox
              value={view.search}
              onChange={search => setView({ ...view, search })}
              onEscape={() => {
                setSearchVisible(false);
                if (view.search !== "") setView({ ...view, search: "" });
              }}
            />
          )}
          <TraceFilterChips
            filters={view.filters}
            variations={variations}
            onRemove={filter =>
              setView({
                ...view,
                filters: setColumnFilter(
                  view.filters,
                  filter.column,
                  undefined,
                ),
              })
            }
          />
        </>
      }
      loading={listing.loading}
      error={listing.error}
      empty={
        searching ? (
          <>
            <p>No traces match.</p>
            <button
              type="button"
              className="trace-list-clear"
              onClick={() => setView({ ...view, search: "", filters: [] })}
            >
              Clear search and filters
            </button>
          </>
        ) : (
          <>
            <p>No traces yet.</p>
            <p className="trace-list-hint">Run a prompt to create one.</p>
          </>
        )
      }
      items={items}
      columns={visibleColumns}
      itemKey={traceKey}
      itemName={traceListName}
      itemTitle={groupTitle}
      itemChildren={t => t.children}
      itemGroupCount={t => t.group?.count}
      onExpandGroup={t => t.group && loadGroup(t.group)}
      itemMarker={t => (
        <span className={`trace-status-dot trace-status-${t.status}`} />
      )}
      itemActions={t => (
        <DeleteRowButton item={t} listing={listing} onDeleted={onDeleted} />
      )}
      selectedKey={selectedTraceKey}
      onSelect={onSelect}
      defaultSort={{ key: "startTime", dir: "desc" }}
    />
  );
}

export default TraceList;
