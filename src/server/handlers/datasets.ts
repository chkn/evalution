// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

/**
 * Runtime-neutral handlers for the `/api/datasets` routes — resolved
 * providers in, `{ status, body }` out, in the `annotations.ts` style. Every
 * write is validated here: a malformed cell is a 400 now, not a row that
 * fails later. See `specs/datasets.md` §F, §G.
 */

import {
  DatasetNotFoundError,
  type DatasetProvider,
  DatasetValidationError,
  type NewDatasetRow,
} from "../../dataset/dataset-provider.ts";
import type {
  Dataset,
  DatasetField,
  DatasetRowSource,
  DatasetRowsOverview,
  DatasetRowUpdate,
  DatasetSummary,
} from "../../dataset/dataset-types.ts";
import { propDefinitionProblem } from "../../dataset/prop-definition-problem.ts";
import {
  type ColumnPath,
  InvalidColumnPathError,
  isPathColumn,
  parseColumnPath,
  parseColumnSpecs,
  pathField,
  pathInstance,
} from "../../shared/column-paths.ts";
import {
  fitsPrimitiveBase,
  InvalidCellError,
  parseCell,
  parseResources,
  primitiveBase,
} from "../../shared/dataset-cells.ts";
import {
  isPrimitiveFieldType,
  PRIMITIVE_FIELD_TYPES,
  type PrimitiveFieldType,
  portableDef,
} from "../../shared/dataset-fields.ts";
import { isNonEmptyStringArray } from "../../shared/helpers.ts";
import type {
  CheckInfo,
  ExecutionInput,
  NormalizedPrompt,
  PromptID,
  PropDefinition,
} from "../../shared/types.ts";
import { answerQuery } from "./query.ts";
import type { HandlerResult } from "./result.ts";

/** The body of `GET /api/datasets/:providerId/:id`. */
export interface DatasetWithOverview extends DatasetRowsOverview {
  dataset: Dataset;
}

/** What a dataset handler returns; the route relays it. */
export type DatasetHandlerResult = HandlerResult;

/**
 * Maps a stored prompt link to one the client can open — `undefined` when it
 * no longer resolves, so the client gets an openable link or none at all.
 */
export type ResolvePromptLink = (prompt: PromptID) => PromptID | undefined;

/** A request body that doesn't fit, reported as a 400. */
class BadRequest extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Relays a provider's or validator's failure as the status it deserves. */
function failure(err: unknown): DatasetHandlerResult {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof DatasetNotFoundError) {
    return { status: 404, body: { error: message } };
  }
  if (
    err instanceof DatasetValidationError ||
    err instanceof InvalidCellError ||
    err instanceof InvalidColumnPathError ||
    err instanceof BadRequest
  ) {
    return { status: 400, body: { error: message } };
  }
  return { status: 500, body: { error: message } };
}

function withResolvedPrompt<T extends { prompt?: PromptID }>(
  item: T,
  resolvePrompt: ResolvePromptLink,
): T {
  if (!item.prompt) return item;
  const { prompt, ...rest } = item;
  const resolved = resolvePrompt(prompt);
  return (resolved ? { ...rest, prompt: resolved } : rest) as T;
}

function parsePromptLink(value: unknown): PromptID | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) {
    throw new BadRequest("prompt must be { id, providerId? }");
  }
  if (value.providerId !== undefined && typeof value.providerId !== "string") {
    throw new BadRequest("prompt.providerId must be a string");
  }
  // Only the reference is kept — never inputs, which a link has no use for.
  return {
    id: value.id,
    ...(value.providerId ? { providerId: value.providerId as string } : {}),
  };
}

/**
 * Checks a create body's fields, unique by `(name, type.syntax)` — the one
 * matching rule datasets use (§B). Each is a `{ def }` whose `def` has a name
 * and a type with `syntax` (what the client derives from a prompt), plus
 * `added: true` for a field copied from another dataset where it was added by
 * hand — or, when the caller can look prompts up, any body
 * {@link handleAddField} takes: `{ name, type }` or `{ from, name? }`.
 */
async function parseFields(
  value: unknown,
  lookupPrompt?: LookupFieldSourcePrompt,
): Promise<Omit<DatasetField, "id">[]> {
  if (!Array.isArray(value)) throw new BadRequest("fields must be an array");
  const seen = new Set<string>();
  const fields: Omit<DatasetField, "id">[] = [];
  for (const [i, field] of value.entries()) {
    const def = isRecord(field) ? field.def : undefined;
    let parsed: PropDefinition;
    // A field given as a name and type, or a copy of one parameter, rather
    // than as a definition, is added by hand: it isn't stale when it matches
    // none of the linked prompt's parameters.
    const byHand = def === undefined && !!lookupPrompt && isRecord(field);
    if (byHand) {
      try {
        parsed = await parseNewField(field, lookupPrompt);
      } catch (err) {
        throw err instanceof BadRequest
          ? new BadRequest(`fields[${i}]: ${err.message}`)
          : err;
      }
    } else if (
      !isRecord(def) ||
      typeof def.name !== "string" ||
      !def.name ||
      !isRecord(def.type) ||
      typeof def.type.syntax !== "string"
    ) {
      throw new BadRequest(
        `fields[${i}].def must be a PropDefinition with a name and type`,
      );
    } else {
      const problem = propDefinitionProblem(def);
      if (problem) throw new BadRequest(`fields[${i}].def: ${problem}`);
      parsed = def as unknown as PropDefinition;
    }
    const key = `${parsed.name}\u0000${parsed.type.syntax}`;
    if (seen.has(key)) {
      throw new BadRequest(
        `fields[${i}] duplicates "${parsed.name}: ${parsed.type.syntax}"`,
      );
    }
    seen.add(key);
    // A field copied from another dataset keeps its `added` flag, so a field
    // added by hand there isn't reported as stale here.
    const added = byHand || (isRecord(field) && field.added === true);
    fields.push({ def: parsed, ...(added && { added: true as const }) });
  }
  return fields;
}

function parseSource(
  value: unknown,
  path: string,
): DatasetRowSource | undefined {
  if (value === undefined || value === null) return undefined;
  if (isRecord(value)) {
    if (
      value.kind === "playground" &&
      typeof value.promptId === "string" &&
      typeof value.providerId === "string"
    ) {
      return {
        kind: "playground",
        promptId: value.promptId,
        providerId: value.providerId,
      };
    }
    if (
      value.kind === "trace" &&
      typeof value.traceId === "string" &&
      typeof value.traceProviderId === "string"
    ) {
      return {
        kind: "trace",
        traceId: value.traceId,
        traceProviderId: value.traceProviderId,
      };
    }
  }
  throw new BadRequest(`${path} is not a valid row source`);
}

function parseRows(value: unknown): NewDatasetRow[] {
  if (!isRecord(value) || !Array.isArray(value.rows)) {
    throw new BadRequest("body must be { rows: [...] }");
  }
  return value.rows.map((row, i) => {
    if (!isRecord(row) || !isRecord(row.cells)) {
      throw new BadRequest(`rows[${i}].cells must be an object`);
    }
    const cells: Record<string, ExecutionInput> = {};
    for (const [fieldId, cell] of Object.entries(row.cells)) {
      if (cell === undefined || cell === null) continue;
      cells[fieldId] = parseCell(cell, `rows[${i}].cells.${fieldId}`);
    }
    const source = parseSource(row.source, `rows[${i}].source`);
    const resources =
      row.resources === undefined || row.resources === null
        ? undefined
        : parseResources(row.resources, { path: `rows[${i}].resources` });
    return {
      cells,
      ...(source && { source }),
      ...(resources && Object.keys(resources).length > 0 && { resources }),
    };
  });
}

/**
 * Checks an update body against the dataset's fields. Every cell gets the
 * shape check {@link parseRows} applies, and a typed-in value set on a field
 * of type `string`, `number`, or `boolean` must also be of that type, since
 * it's what the grid's editors write. Other kinds of cell (e.g. a resource)
 * are taken as adding a row takes them. `null` clears. Unknown field ids are
 * left for the provider to reject, so the rule lives in one place.
 */
function parseUpdates(
  value: unknown,
  fields: DatasetField[],
): DatasetRowUpdate[] {
  if (!isRecord(value) || !Array.isArray(value.updates)) {
    throw new BadRequest("body must be { updates: [...] }");
  }
  const byId = new Map(fields.map(f => [f.id, f]));
  return value.updates.map((update, i) => {
    if (
      !isRecord(update) ||
      typeof update.rowId !== "string" ||
      !isRecord(update.cells)
    ) {
      throw new BadRequest(`updates[${i}] must be { rowId, cells }`);
    }
    const cells: Record<string, ExecutionInput | null> = {};
    for (const [fieldId, cell] of Object.entries(update.cells)) {
      const path = `updates[${i}].cells.${fieldId}`;
      if (cell === null) {
        cells[fieldId] = null;
        continue;
      }
      const parsed = parseCell(cell, path);
      const field = byId.get(fieldId);
      const base = field && primitiveBase(field.def.type);
      if (
        base &&
        parsed.kind === "value" &&
        !fitsPrimitiveBase(parsed.value, base)
      ) {
        throw new BadRequest(
          `${path} must be a ${base} value for "${field.def.name}: ${field.def.type.syntax}"`,
        );
      }
      cells[fieldId] = parsed;
    }
    if (update.resources === undefined) return { rowId: update.rowId, cells };
    if (!isRecord(update.resources)) {
      throw new BadRequest(`updates[${i}].resources must be an object`);
    }
    // `null` removes an instance; everything else is checked as a row's
    // resources are when it's added.
    const set = Object.fromEntries(
      Object.entries(update.resources).filter(([, v]) => v !== null),
    );
    const parsed = parseResources(set, { path: `updates[${i}].resources` });
    const resources = Object.fromEntries(
      Object.keys(update.resources).map(name => [name, parsed[name] ?? null]),
    );
    return { rowId: update.rowId, cells, resources };
  });
}

function parseName(body: unknown): string {
  const name = isRecord(body) ? body.name : undefined;
  if (typeof name !== "string" || !name.trim()) {
    throw new BadRequest("name must be a non-empty string");
  }
  return name.trim();
}

/** `GET /api/datasets` */
export async function handleListDatasets(
  providers: Iterable<DatasetProvider>,
  resolvePrompt: ResolvePromptLink,
): Promise<DatasetHandlerResult> {
  try {
    const lists = await Promise.all(
      Array.from(providers, p => p.listDatasets()),
    );
    const summaries: DatasetSummary[] = lists
      .flat()
      .map(s => withResolvedPrompt(s, resolvePrompt))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { status: 200, body: summaries };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `POST /api/datasets/:providerId` — body `{ name, fields, prompt? }`. With
 * `lookupPrompt`, a field may also be given as {@link handleAddField} takes
 * one, rather than as a `{ def }`.
 */
export async function handleCreateDataset(
  provider: DatasetProvider,
  body: unknown,
  resolvePrompt: ResolvePromptLink,
  lookupPrompt?: LookupFieldSourcePrompt,
): Promise<DatasetHandlerResult> {
  try {
    const name = parseName(body);
    const fields = await parseFields(
      isRecord(body) ? body.fields : undefined,
      lookupPrompt,
    );
    const prompt = parsePromptLink(isRecord(body) ? body.prompt : undefined);
    const dataset = await provider.createDataset({
      name,
      fields,
      ...(prompt && { prompt }),
    });
    return {
      status: 201,
      body: withResolvedPrompt<Dataset>(dataset, resolvePrompt),
    };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `GET /api/datasets/:providerId/:id` — the dataset and a
 * {@link DatasetRowsOverview} of its rows, but not the rows themselves: they
 * grow without bound, so a client pages them in from
 * {@link handleListRows}.
 */
export async function handleGetDataset(
  provider: DatasetProvider,
  datasetId: string,
  resolvePrompt: ResolvePromptLink,
): Promise<DatasetHandlerResult> {
  try {
    const dataset = await provider.getDataset(datasetId);
    if (!dataset) throw new DatasetNotFoundError(datasetId);
    const overview = await provider.describeRows(datasetId);
    return {
      status: 200,
      body: {
        dataset: withResolvedPrompt(dataset, resolvePrompt),
        ...overview,
      } satisfies DatasetWithOverview,
    };
  } catch (err) {
    return failure(err);
  }
}

/** The most rows one {@link handleListRows} request returns. */
export const MAX_ROWS_PAGE = 1000;

/** Parses an optional non-negative integer query parameter. */
function parseCount(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new BadRequest(`${name} must be a non-negative integer`);
  }
  return n;
}

/**
 * `GET /api/datasets/:providerId/:id/rows?offset=&limit=` — one page of rows,
 * oldest first. `limit` defaults to, and is capped at, {@link MAX_ROWS_PAGE}.
 */
export async function handleListRows(
  provider: DatasetProvider,
  datasetId: string,
  query: { offset?: string; limit?: string },
): Promise<DatasetHandlerResult> {
  try {
    const offset = parseCount(query.offset, "offset") ?? 0;
    const limit = Math.min(
      parseCount(query.limit, "limit") ?? MAX_ROWS_PAGE,
      MAX_ROWS_PAGE,
    );
    if (!(await provider.getDataset(datasetId))) {
      throw new DatasetNotFoundError(datasetId);
    }
    const rows = await provider.listRows(datasetId, { offset, limit });
    return { status: 200, body: rows };
  } catch (err) {
    return failure(err);
  }
}

/** `PATCH /api/datasets/:providerId/:id` — rename. */
export async function handleRenameDataset(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
  resolvePrompt: ResolvePromptLink,
): Promise<DatasetHandlerResult> {
  try {
    const dataset = await provider.renameDataset(datasetId, parseName(body));
    return { status: 200, body: withResolvedPrompt(dataset, resolvePrompt) };
  } catch (err) {
    return failure(err);
  }
}

/** `DELETE /api/datasets/:providerId/:id` */
export async function handleDeleteDataset(
  provider: DatasetProvider,
  datasetId: string,
): Promise<DatasetHandlerResult> {
  try {
    await provider.deleteDataset(datasetId);
    return { status: 204, body: undefined };
  } catch (err) {
    return failure(err);
  }
}

/** `POST /api/datasets/:providerId/:id/rows` — body `{ rows: [{ cells, source?, resources? }] }`. */
export async function handleAddRows(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  try {
    const rows = parseRows(body);
    const added = await provider.addRows(datasetId, rows);
    return { status: 201, body: added };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `PATCH /api/datasets/:providerId/:id/rows` — body
 * `{ updates: [{ rowId, cells, resources? }] }`, where a `null` cell or
 * resource clears it. All or
 * nothing: one bad update rejects the batch.
 */
export async function handleUpdateRows(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  try {
    const dataset = await provider.getDataset(datasetId);
    if (!dataset) throw new DatasetNotFoundError(datasetId);
    await provider.updateRows(datasetId, parseUpdates(body, dataset.fields));
    return { status: 204, body: undefined };
  } catch (err) {
    return failure(err);
  }
}

/**
 * The parameters a `{ from }` field lookup can copy — the server's own view of
 * a prompt, never one the client sends.
 */
export type FieldSourcePrompt = Pick<
  NormalizedPrompt,
  "functionParameters" | "executeParameters" | "inputSources"
>;

/**
 * Looks up the check a `POST …/fields` `{ from: { checkUri } }` names,
 * `undefined` when it doesn't exist.
 */
export type LookupFieldSourceCheck = (
  providerId: string,
  uri: string,
) => Promise<Pick<CheckInfo, "parameters"> | undefined>;

/**
 * Looks up the prompt a `POST …/fields` `{ from }` names, `null` or
 * `undefined` when it doesn't exist.
 */
export type LookupFieldSourcePrompt = (
  providerId: string,
  promptId: string,
) => Promise<FieldSourcePrompt | null | undefined>;

/**
 * A primitive field's definition, built rather than accepted: its syntax and
 * its structure are the same thing, so there's nothing for a checker to
 * resolve. The only shape the server takes without a parameter lookup
 * (`specs/datasets.md` §P.1).
 */
export function primitiveFieldDef(
  name: string,
  type: PrimitiveFieldType,
): PropDefinition {
  return {
    name,
    optional: true,
    type: { kind: "primitive", syntax: type, base: type },
  };
}

/**
 * The definition at dotted slot `path` (`taskId`, `ctx.db`) among `defs` —
 * the path grammar `PromptInputSources` uses — descending into object
 * properties.
 */
function defAtPath(
  defs: readonly PropDefinition[],
  path: string,
): PropDefinition | undefined {
  let level: readonly PropDefinition[] = defs;
  let found: PropDefinition | undefined;
  for (const segment of path.split(".")) {
    found = level.find(d => d.name === segment);
    if (!found) return undefined;
    level = found.type.kind === "object" ? found.type.properties : [];
  }
  return found;
}

/**
 * The definition of a resource's input, for `{ from: { providerId, promptId,
 * resourceUri, path } }`: looked up on the resource as the prompt has it in
 * scope, since that's where the server learns a resource's parameters.
 */
async function resourceFieldDef(
  body: Record<string, unknown>,
  from: Record<string, unknown>,
  lookupPrompt: LookupFieldSourcePrompt,
): Promise<PropDefinition> {
  if (
    typeof from.providerId !== "string" ||
    typeof from.promptId !== "string" ||
    typeof from.resourceUri !== "string" ||
    typeof from.path !== "string" ||
    !from.path
  ) {
    throw new BadRequest(
      "from must be { providerId, promptId, resourceUri, path } with string values",
    );
  }
  const prompt = await lookupPrompt(from.providerId, from.promptId);
  if (!prompt) {
    throw new BadRequest(
      `Prompt not found: ${from.promptId} (provider ${from.providerId})`,
    );
  }
  // A value read off a resource (`parent` set) shares its root's inputs.
  const resource = prompt.inputSources?.resources.find(
    r => r.uri === from.resourceUri && r.parent === undefined,
  );
  if (!resource) {
    throw new BadRequest(
      `${from.promptId} has no resource ${from.resourceUri} in scope`,
    );
  }
  const found = defAtPath(resource.parameters ?? [], from.path);
  if (!found) {
    throw new BadRequest(`${from.resourceUri} has no input "${from.path}"`);
  }
  const def = portableDef(found);
  return body.name === undefined ? def : { ...def, name: parseName(body) };
}

/**
 * The definition a `POST …/fields` body asks for: built for `{ name, type }`,
 * looked up for `{ from }`. Never a definition the client wrote.
 */
async function parseNewField(
  body: unknown,
  lookupPrompt: LookupFieldSourcePrompt,
  lookupCheck?: LookupFieldSourceCheck,
): Promise<PropDefinition> {
  if (!isRecord(body)) {
    throw new BadRequest("body must be { name, type } or { from }");
  }
  if (body.def !== undefined) {
    throw new BadRequest(
      "a field's definition is built by the server: send { name, type } or { from }",
    );
  }
  if (body.from === undefined) {
    const name = parseName(body);
    const type = body.type;
    if (!isPrimitiveFieldType(type)) {
      throw new BadRequest(
        `type must be one of ${PRIMITIVE_FIELD_TYPES.join(", ")}`,
      );
    }
    return primitiveFieldDef(name, type);
  }

  if (body.type !== undefined) {
    throw new BadRequest("send either type or from, not both");
  }
  const from = body.from;
  if (!isRecord(from)) {
    throw new BadRequest("from must be { providerId, promptId, half?, path }");
  }
  if (from.checkUri !== undefined) {
    // A check's parameter (`specs/evals.md` §F.1): "＋ New column from this
    // check parameter" in the eval editor.
    if (
      typeof from.providerId !== "string" ||
      typeof from.checkUri !== "string" ||
      typeof from.path !== "string" ||
      !from.path
    ) {
      throw new BadRequest(
        "from must be { providerId, checkUri, path } with string values",
      );
    }
    const check = await lookupCheck?.(from.providerId, from.checkUri);
    if (!check) {
      throw new BadRequest(
        `Check not found: ${from.checkUri} (provider ${from.providerId})`,
      );
    }
    const found = defAtPath(check.parameters, from.path);
    if (!found) {
      throw new BadRequest(`${from.checkUri} has no parameter "${from.path}"`);
    }
    const def = portableDef(found);
    return body.name === undefined ? def : { ...def, name: parseName(body) };
  }
  if (from.resourceUri !== undefined) {
    return resourceFieldDef(body, from, lookupPrompt);
  }
  if (
    typeof from.providerId !== "string" ||
    typeof from.promptId !== "string" ||
    typeof from.path !== "string" ||
    !from.path
  ) {
    throw new BadRequest(
      "from must be { providerId, promptId, half?, path } with string values",
    );
  }
  const half = from.half ?? "function";
  if (half !== "function" && half !== "execute") {
    throw new BadRequest('from.half must be "function" or "execute"');
  }
  const prompt = await lookupPrompt(from.providerId, from.promptId);
  if (!prompt) {
    throw new BadRequest(
      `Prompt not found: ${from.promptId} (provider ${from.providerId})`,
    );
  }
  const params =
    half === "function"
      ? prompt.functionParameters
      : (prompt.executeParameters ?? []);
  const found = defAtPath(params, from.path);
  if (!found) {
    throw new BadRequest(
      `${from.promptId} has no ${half} parameter at "${from.path}"`,
    );
  }
  const def = portableDef(found);
  // The parameter's own name is the default; a name in the body overrides it.
  return body.name === undefined ? def : { ...def, name: parseName(body) };
}

/**
 * `POST /api/datasets/:providerId/:id/fields` — body `{ name, type }` with a
 * `type` of `string`, `number`, or `boolean`, or `{ from: { providerId,
 * promptId, half?, path }, name? }` to copy a prompt parameter's definition,
 * or `{ from: { providerId, checkUri, path }, name? }` to copy a check's, or
 * `{ from: { providerId, promptId, resourceUri, path }, name? }` to copy a
 * resource's input. See `specs/datasets.md` §P.1 and `specs/evals.md` §F.1.
 */
export async function handleAddField(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
  lookupPrompt: LookupFieldSourcePrompt,
  lookupCheck?: LookupFieldSourceCheck,
): Promise<DatasetHandlerResult> {
  try {
    const def = await parseNewField(body, lookupPrompt, lookupCheck);
    const field = await provider.addField(datasetId, def);
    return { status: 201, body: field };
  } catch (err) {
    return failure(err);
  }
}

/** `DELETE /api/datasets/:providerId/:id/rows/:rowId` */
export async function handleDeleteRow(
  provider: DatasetProvider,
  datasetId: string,
  rowId: string,
): Promise<DatasetHandlerResult> {
  try {
    await provider.deleteRows(datasetId, [rowId]);
    return { status: 204, body: undefined };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `DELETE /api/datasets/:providerId/:id/rows` — body `{ rowIds }`: deletes
 * rows all at once (see {@link DatasetProvider.deleteRows}), answering
 * `{ deleted }`, how many there were.
 */
export async function handleDeleteRows(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  try {
    const rowIds = isRecord(body) ? body.rowIds : undefined;
    if (!isNonEmptyStringArray(rowIds)) {
      throw new BadRequest("body must be { rowIds: string[] }, not empty");
    }
    const deleted = await provider.deleteRows(datasetId, rowIds);
    return { status: 200, body: { deleted } };
  } catch (err) {
    return failure(err);
  }
}

/** The answer for a provider without an optional capability. */
function unsupported(what: string): DatasetHandlerResult {
  return {
    status: 405,
    body: { error: `This dataset provider does not support ${what}` },
  };
}

/** `PATCH /api/datasets/:providerId/:id/fields/:fieldId` — body `{ name }`: rename a field. */
export async function handleRenameField(
  provider: DatasetProvider,
  datasetId: string,
  fieldId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  if (!provider.renameField) return unsupported("renaming fields");
  try {
    const field = await provider.renameField(
      datasetId,
      fieldId,
      parseName(body),
    );
    return { status: 200, body: field };
  } catch (err) {
    return failure(err);
  }
}

/** `DELETE /api/datasets/:providerId/:id/fields/:fieldId` — a field and its cells. */
export async function handleDeleteField(
  provider: DatasetProvider,
  datasetId: string,
  fieldId: string,
): Promise<DatasetHandlerResult> {
  if (!provider.deleteField) return unsupported("deleting fields");
  try {
    await provider.deleteField(datasetId, fieldId);
    return { status: 204, body: undefined };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `POST /api/datasets/:providerId/:id/query` — body `{ sql, maxRows? }`: one
 * read-only SQL query against a `rows` view of the dataset, a column per
 * field (see `src/dataset/dataset-query.ts`).
 */
export async function handleQueryRows(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  const { queryRows } = provider;
  if (!queryRows) return unsupported("SQL queries");
  return answerQuery(
    body,
    (sql, options) => queryRows.call(provider, datasetId, sql, options),
    failure,
  );
}

/**
 * Checks that `path`'s root exists: a field in `dataset`'s schema, or one of
 * `instances`.
 */
function checkPathRoot(
  path: ColumnPath,
  dataset: Dataset,
  instances: ReadonlySet<string>,
  at: string,
): void {
  const field = pathField(path);
  if (field !== undefined) {
    if (!dataset.fields.some(f => f.id === field)) {
      throw new BadRequest(`${at}: the dataset has no field "${field}"`);
    }
    return;
  }
  const instance = pathInstance(path);
  if (instance !== undefined && !instances.has(instance)) {
    throw new BadRequest(
      `${at}: no row declares a resource instance "${instance}"`,
    );
  }
}

/** The instances `dataset`'s stored layout and row label are rooted at. */
function storedInstances(dataset: Dataset): Set<string> {
  const paths = (dataset.columns ?? []).flatMap(c =>
    isPathColumn(c) ? [c.path] : [],
  );
  if (dataset.rowLabel) paths.push(dataset.rowLabel);
  return new Set(paths.flatMap(p => pathInstance(p) ?? []));
}

/**
 * `POST /api/datasets/:providerId/:id/paths` — body `{ path }`: the keys one
 * level inside `path`, each with a sample (see
 * {@link DatasetProvider.describePath}). See `specs/datasets.md` §Q.2.
 */
export async function handleDescribePath(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
): Promise<DatasetHandlerResult> {
  try {
    const path = parseColumnPath(isRecord(body) ? body.path : undefined);
    const dataset = await provider.getDataset(datasetId);
    if (!dataset) throw new DatasetNotFoundError(datasetId);
    const field = pathField(path);
    if (field !== undefined && !dataset.fields.some(f => f.id === field)) {
      throw new BadRequest(`path: the dataset has no field "${field}"`);
    }
    return { status: 200, body: await provider.describePath(datasetId, path) };
  } catch (err) {
    return failure(err);
  }
}

/**
 * `PATCH /api/datasets/:providerId/:id/columns` — body `{ columns, rowLabel }`:
 * replace the grid's shared column layout and row label (`null` clears the
 * label). Each path's root must be a field of the dataset, or an instance
 * some row declares or the stored layout or row label already reads — so a
 * layout whose instance no row declares any more can still be saved — and
 * its keys non-empty strings. Columns of a kind this version doesn't know
 * are stored as they are. See `specs/datasets.md` §Q.3.
 */
export async function handleSetColumns(
  provider: DatasetProvider,
  datasetId: string,
  body: unknown,
  resolvePrompt: ResolvePromptLink,
): Promise<DatasetHandlerResult> {
  try {
    if (!isRecord(body))
      throw new BadRequest("body must be { columns, rowLabel }");
    const columns = parseColumnSpecs(body.columns);
    const rowLabel =
      body.rowLabel === undefined || body.rowLabel === null
        ? undefined
        : parseColumnPath(body.rowLabel, "rowLabel");
    const dataset = await provider.getDataset(datasetId);
    if (!dataset) throw new DatasetNotFoundError(datasetId);
    const paths = columns.flatMap((c, i) =>
      isPathColumn(c) ? [{ path: c.path, at: `columns[${i}].path` }] : [],
    );
    if (rowLabel) paths.push({ path: rowLabel, at: "rowLabel" });
    // An instance the layout already reads stays valid however the rows
    // change, so a layout can always be saved; only a new one is looked up
    // in the rows.
    const instances = storedInstances(dataset);
    if (
      paths.some(({ path }) => {
        const instance = pathInstance(path);
        return instance !== undefined && !instances.has(instance);
      })
    ) {
      const overview = await provider.describeRows(datasetId);
      for (const name of Object.keys(overview.instances)) instances.add(name);
    }
    for (const { path, at } of paths) {
      checkPathRoot(path, dataset, instances, at);
    }
    const updated = await provider.setColumns(datasetId, columns, rowLabel);
    return { status: 200, body: withResolvedPrompt(updated, resolvePrompt) };
  } catch (err) {
    return failure(err);
  }
}
