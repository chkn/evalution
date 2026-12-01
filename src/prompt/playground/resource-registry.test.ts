// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 Alexander Corrado

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalFileProvider } from "../../file-provider-local.ts";
import { MemoryFileProvider } from "../../file-provider-memory.ts";
import { resolveExecutionInputs } from "../execution-inputs.ts";
import { resource } from "./resource.ts";
import {
  type ResourceBinding,
  type ResourceLease,
  ResourceRegistry,
} from "./resource-registry.ts";

const ROOT = "/proj";
const p = (...segments: string[]) => path.join(ROOT, ...segments);

/**
 * A `file:` URL for the real `resource()` helper.
 *
 * {@link MemoryFileProvider} imports through a `data:` URL, which cannot
 * resolve the bare `"evalution"` specifier a real playground module would use.
 * An absolute URL resolves fine, so fixtures exercise the actual helper rather
 * than a hand-rolled stand-in of its tag.
 */
const HELPER = pathToFileURL(
  path.join(import.meta.dirname, "resource.ts"),
).href;

const importHelper = `import { resource } from ${JSON.stringify(HELPER)};`;

/**
 * Declares `uri` (a resource, or one of its outputs) as an instance on
 * `lease` and acquires it — the shape every run goes through. The instance
 * is named after the resource's export unless `name` says otherwise.
 */
async function acquireUri(
  lease: ResourceLease,
  uri: string,
  binding?: ResourceBinding,
  name?: string,
): Promise<unknown> {
  const [file, fragment] = uri.split("#");
  const [exported, ...output] = fragment.split(".");
  const instanceName = name ?? exported;
  await lease.declare({
    [instanceName]: { uri: `${file}#${exported}`, ...(binding && { binding }) },
  });
  return lease.acquire(
    instanceName,
    output.length > 0 ? output.join(".") : undefined,
  );
}

function registry(files: Record<string, string>) {
  const fileProvider = new MemoryFileProvider(files);
  return {
    fileProvider,
    registry: new ResourceRegistry({ fileProvider, rootDir: ROOT }),
  };
}

describe("playground module discovery", () => {
  it("scopes a *.playground.ts to prompts in its own directory", async () => {
    const { registry: reg } = registry({
      [p("a/tools.playground.ts")]: `${importHelper}
        export const alpha = resource({ create: () => ({ value: 1 }) });`,
      [p("b/other.playground.ts")]: `${importHelper}
        export const beta = resource({ create: () => ({ value: 2 }) });`,
    });

    // Directory membership, not a name pairing — so one module serves every
    // prompt file beside it, and none of the ones elsewhere.
    const forA = await reg.inScopeFor(p("a/first.prompt.ts"));
    const forA2 = await reg.inScopeFor(p("a/second.prompt.ts"));
    const forB = await reg.inScopeFor(p("b/x.prompt.ts"));

    expect(forA.map(r => r.key)).toEqual(["alpha"]);
    expect(forA2.map(r => r.key)).toEqual(["alpha"]);
    expect(forB.map(r => r.key)).toEqual(["beta"]);
  });

  it("merges several files under .evalution/playground into one project scope", async () => {
    const { registry: reg } = registry({
      [p(".evalution/playground/db.ts")]: `${importHelper}
        export const db = resource({ create: () => ({ value: "db" }) });`,
      [p(".evalution/playground/nested/http.ts")]: `${importHelper}
        export const http = resource({ create: () => ({ value: "http" }) });`,
    });

    const anywhere = await reg.inScopeFor(p("deep/nested/x.prompt.ts"));
    expect(anywhere.map(r => r.key).sort()).toEqual(["db", "http"]);
  });

  it("ignores exports it does not recognise", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const helper = (n) => n + 1;
        export const CONSTANT = 42;
        export default { not: "a resource" };
        export const real = resource({ create: () => ({ value: 1 }) });`,
    });

    // The export surface is open: only tagged values are collected, and
    // everything else is a colocated helper rather than an error.
    expect((await reg.all()).map(r => r.key)).toEqual(["real"]);
  });

  it("mints rootDir-relative uris so a saved selection survives a move", async () => {
    const source = `${importHelper}
      export const db = resource({ create: () => ({ value: 1 }) });`;

    const here = new ResourceRegistry({
      fileProvider: new MemoryFileProvider({
        [p(".evalution/playground/db.ts")]: source,
      }),
      rootDir: ROOT,
    });
    const elsewhere = new ResourceRegistry({
      fileProvider: new MemoryFileProvider({
        "/somewhere/else/.evalution/playground/db.ts": source,
      }),
      rootDir: "/somewhere/else",
    });

    expect((await here.all())[0].uri).toBe(".evalution/playground/db.ts#db");
    expect((await elsewhere.all())[0].uri).toBe(
      ".evalution/playground/db.ts#db",
    );
  });

  it("does not load test files under .evalution/playground as modules", async () => {
    const { registry: reg } = registry({
      [p(".evalution/playground/db.ts")]: `${importHelper}
        export const db = resource({ create: () => ({ value: 1 }) });`,
      // Would throw if imported, as a test runner's `describe` does outside one.
      [p(".evalution/playground/db.test.ts")]:
        `throw new Error("not a module");`,
      [p(".evalution/playground/db.pw.tsx")]:
        `throw new Error("not a module");`,
    });

    expect((await reg.all()).map(r => r.key)).toEqual(["db"]);
    expect(await reg.errors()).toEqual([]);
  });

  it("keeps the other modules usable when one throws at import time", async () => {
    const { registry: reg } = registry({
      [p("broken.playground.ts")]: `throw new Error("boom");`,
      [p("fine.playground.ts")]: `${importHelper}
        export const ok = resource({ create: () => ({ value: 1 }) });`,
    });

    // Playground modules are imported eagerly, so one that throws must degrade
    // to "this module's resources are unavailable" rather than take the rest
    // — or the server — with it.
    expect((await reg.all()).map(r => r.key)).toEqual(["ok"]);
    const errors = await reg.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0].modulePath).toBe(p("broken.playground.ts"));
    expect(errors[0].message).toContain("boom");
  });

  it("keeps a module's resources from before when it fails to reload, and says so", async () => {
    const { fileProvider, registry: reg } = registry({
      [p("db.playground.ts")]: `${importHelper}
        export const db = resource({ create: () => ({ value: 1 }) });`,
    });
    expect((await reg.all()).map(r => r.key)).toEqual(["db"]);

    await fileProvider.writeFile(
      p("db.playground.ts"),
      `throw new Error("boom");`,
    );
    await reg.invalidate();

    // Still usable, since the version from before still loads...
    expect((await reg.all()).map(r => r.key)).toEqual(["db"]);
    const lease = reg.lease();
    expect(await acquireUri(lease, "db.playground.ts#db")).toBe(1);
    await lease.release();
    // ...but the panel says the edit wasn't picked up, and why.
    const errors = await reg.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("boom");
    expect(errors[0].message).toMatch(/previous version/);
  });
});

describe("resource lifecycle", () => {
  it("resolves `inputs` by identity and passes the dependency's value in", async () => {
    const { registry: reg } = registry({
      [p("a/seed.playground.ts")]: `${importHelper}
        const db = resource({ create: () => ({ value: { tag: "the-db" } }) });
        export const seeded = resource({
          inputs: { db },
          create: ({ db }) => ({ value: "seeded-with-" + db.tag }),
        });
        export { db };`,
    });

    // `inputs` takes the resource *objects*, not string keys, so the registry
    // resolves them by identity — which is what makes the dependency typed at
    // the call site and immune to key collisions across playground files.
    const lease = reg.lease();
    expect(await acquireUri(lease, "a/seed.playground.ts#seeded")).toBe(
      "seeded-with-the-db",
    );
    await lease.release();
  });

  it("resolves a dependency that lives in another playground module", async () => {
    // Real filesystem: a cross-module `inputs` is a genuine dynamic-import
    // resolution, which the in-memory provider's `data:` URLs cannot do — and
    // importing the project-scoped db from a prompt-scoped module is the
    // motivating idiom, so it is worth exercising for real.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "evalution-pg-"));
    try {
      await fs.mkdir(path.join(dir, ".evalution/playground"), {
        recursive: true,
      });
      await fs.mkdir(path.join(dir, "agents"), { recursive: true });
      await fs.writeFile(
        path.join(dir, ".evalution/playground/db.ts"),
        `${importHelper}
         export const db = resource({ create: () => ({ value: { tag: "real-db" } }) });`,
      );
      await fs.writeFile(
        path.join(dir, "agents/odin.playground.ts"),
        `${importHelper}
         import { db } from "../.evalution/playground/db.ts";
         export const seededRootTask = resource({
           inputs: { db },
           create: ({ db }) => ({ value: "tsk_from_" + db.tag }),
         });`,
      );

      const reg = new ResourceRegistry({
        fileProvider: new LocalFileProvider(),
        rootDir: dir,
      });

      const lease = reg.lease();
      expect(
        await acquireUri(lease, "agents/odin.playground.ts#seededRootTask"),
      ).toBe("tsk_from_real-db");
      await lease.release();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("creates a run-scoped resource once per lease and disposes it once", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__creates = 0;
        globalThis.__disposes = 0;
        export const thing = resource({
          create: () => {
            globalThis.__creates++;
            return { value: ++globalThis.__creates, dispose: () => { globalThis.__disposes++; } };
          },
        });`,
    });

    const lease = reg.lease();
    const first = await acquireUri(lease, "x.playground.ts#thing");
    const second = await acquireUri(lease, "x.playground.ts#thing");
    // One value per run, however many slots reference it — which is why
    // resolution takes every input together.
    expect(second).toBe(first);

    await lease.release();
    await lease.release(); // idempotent
    expect((globalThis as any).__disposes).toBe(1);
  });

  it("memoizes a server-scoped resource across runs, and disposes it on invalidate", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__serverDisposes = 0;
        let n = 0;
        export const thing = resource({
          scope: "server",
          create: () => ({ value: ++n, dispose: () => { globalThis.__serverDisposes++; } }),
        });`,
    });

    const first = reg.lease();
    const a = await acquireUri(first, "x.playground.ts#thing");
    await first.release();

    const second = reg.lease();
    const b = await acquireUri(second, "x.playground.ts#thing");
    await second.release();

    // Releasing a lease must not touch a value that outlives the run.
    expect(b).toBe(a);
    expect((globalThis as any).__serverDisposes).toBe(0);

    await reg.invalidate();
    expect((globalThis as any).__serverDisposes).toBe(1);
  });

  it("doesn't call a server-scoped create that fails mid-invalidate a failed dispose", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const thing = resource({
          scope: "server",
          create: () => new Promise((_, reject) => {
            globalThis.__failThing = () => reject(new Error("boom"));
          }),
        });`,
    });
    const lease = reg.lease();
    const thing = acquireUri(lease, "x.playground.ts#thing");
    await vi.waitFor(() =>
      expect((globalThis as any).__failThing).toBeDefined(),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const invalidated = reg.invalidate();
    (globalThis as any).__failThing();
    await invalidated;
    await expect(thing).rejects.toThrow("boom");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    await lease.release();
  });

  it("rejects a dependency cycle at resolution rather than overflowing", async () => {
    const { registry: reg } = registry({
      [p("cycle.playground.ts")]: `${importHelper}
        const a = { label: "a", create: () => ({ value: 1 }) };
        const b = { label: "b", inputs: {}, create: () => ({ value: 2 }) };
        const A = resource(a);
        const B = resource(b);
        A.inputs = { B };
        B.inputs = { A };
        export { A, B };`,
    });

    const lease = reg.lease();
    await expect(acquireUri(lease, "cycle.playground.ts#A")).rejects.toThrow(
      /cycle/i,
    );
  });

  it("refuses a server-scoped resource that depends on a run-scoped one", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const perRun = resource({ create: () => ({ value: 1 }) });
        export const longLived = resource({
          scope: "server",
          inputs: { perRun },
          create: () => ({ value: 2 }),
        });`,
    });

    // A value that outlives the run must not close over one that doesn't.
    const lease = reg.lease();
    await expect(
      acquireUri(lease, "x.playground.ts#longLived"),
    ).rejects.toThrow(/run-scoped/);
  });

  it("collects receipts so a trace can show what a resource produced", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const seeded = resource({
          create: () => ({ value: "tsk_abc123", receipt: "tsk_abc123" }),
        });`,
    });

    const lease = reg.lease();
    await acquireUri(lease, "x.playground.ts#seeded");
    expect(lease.receipts()).toEqual({
      seeded: "tsk_abc123",
    });
    await lease.release();
  });
});

describe("static value resources", () => {
  it("resolves a `value` resource without a create()", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const apiKey = resource({ value: "secret" });`,
    });

    const lease = reg.lease();
    expect(await acquireUri(lease, "x.playground.ts#apiKey")).toBe("secret");
    await lease.release();
  });

  it("defaults an unscoped value resource to 'server' in the panel description", async () => {
    // A literal has nothing to create per run, so it defaults to 'server' —
    // memoized for the life of the process — the same as `instantiate()`
    // treats it. `describe()` must agree, or the execute panel's chip lies
    // about whether the value is recreated on every run.
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const apiKey = resource({ value: "secret" });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.scope).toBe("server");
  });

  it("lets a server-scoped resource depend on a value resource", async () => {
    // A value resource defaults to 'server' scope (see above), so it must
    // pass the "server can't depend on run-scoped" check just like an
    // explicitly server-scoped dependency would.
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const apiKey = resource({ value: "secret" });
        export const client = resource({
          scope: "server",
          inputs: { apiKey },
          create: ({ apiKey }) => ({ value: "client-" + apiKey }),
        });`,
    });

    const lease = reg.lease();
    expect(await acquireUri(lease, "x.playground.ts#client")).toBe(
      "client-secret",
    );
    await lease.release();
  });

  it("does not call dispose on a value resource when a lease releases", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const apiKey = resource({ value: "secret" });`,
    });

    const lease = reg.lease();
    await acquireUri(lease, "x.playground.ts#apiKey");
    // A literal has no lifecycle to tear down; releasing must not throw
    // trying to call a `dispose` it never had.
    await expect(lease.release()).resolves.toBeUndefined();
  });
});

describe("value previews in the panel description", () => {
  it("ships a static `value` resource's value, since it's known before any run", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const workspace = resource({
          value: { id: "ws_1", tags: ["a", "b"] },
        });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.value).toEqual({ id: "ws_1", tags: ["a", "b"] });
  });

  it("ships a server-scoped resource's value only after it's actually been created", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const config = resource({
          scope: "server",
          create: () => ({ value: { host: "localhost" } }),
        });`,
    });

    // Nothing to peek yet — showing a value here would mean either creating
    // it just to preview it (defeating the point of lazy 'server' scope) or
    // showing a stale one from nowhere.
    const [beforeRun] = reg.describe(await reg.sources());
    expect(beforeRun.value).toBeUndefined();

    const lease = reg.lease();
    await acquireUri(lease, "x.playground.ts#config");
    await lease.release();

    const [afterRun] = reg.describe(await reg.sources());
    expect(afterRun.value).toEqual({ host: "localhost" });
  });

  it("never ships a run-scoped resource's value, even after acquiring it", async () => {
    // A run-scoped instance is disposed with the lease that created it — the
    // registry itself never memoizes one, so there's nothing later to peek.
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const seeded = resource({
          create: () => ({ value: "tsk_1" }),
        });`,
    });

    const lease = reg.lease();
    await acquireUri(lease, "x.playground.ts#seeded");
    await lease.release();

    const [described] = reg.describe(await reg.sources());
    expect(described.value).toBeUndefined();
  });

  it("does not ship a value that isn't plain JSON data, even though it's known", async () => {
    // A live handle survives `JSON.stringify` (it just silently drops the
    // methods that make it a handle) — that's exactly the misleading preview
    // this must not produce.
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        class FakeDb { query() {} }
        export const db = resource({ value: new FakeDb() });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.value).toBeUndefined();
  });

  it("ships a detached snapshot, not the registry's own live object", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const workspace = resource({ value: { tags: ["a"] } });`,
    });

    const [described] = reg.describe(await reg.sources());
    (described.value as { tags: string[] }).tags.push("mutated");

    const [again] = reg.describe(await reg.sources());
    expect(again.value).toEqual({ tags: ["a"] });
  });
});

describe("combined execute inputs (specs/combined-execute-inputs.md §C.2)", () => {
  it("creates a run-scoped resource once even when four member paths reference it", async () => {
    const { registry: reg } = registry({
      [p("db.playground.ts")]: `${importHelper}
        globalThis.__creates = 0;
        globalThis.__disposes = 0;
        export const db = resource({
          create: () => {
            globalThis.__creates++;
            return { value: { conn: globalThis.__creates }, dispose: () => { globalThis.__disposes++; } };
          },
        });`,
    });

    const lease = reg.lease();
    // The shape combined mode expands `db` into: one `instance` node per tool
    // member, all naming the same instance — created once, however many
    // times it's referenced.
    const instanceNode = { kind: "instance" as const, name: "db" };
    const executeInputs = {
      toolsContext: {
        kind: "object" as const,
        properties: {
          list_tasks: {
            kind: "object" as const,
            properties: { db: instanceNode },
          },
          create_task: {
            kind: "object" as const,
            properties: { db: instanceNode },
          },
          update_task: {
            kind: "object" as const,
            properties: { db: instanceNode },
          },
          post_message: {
            kind: "object" as const,
            properties: { db: instanceNode },
          },
        },
      },
    };

    const { executeValues } = await resolveExecutionInputs(
      { executeInputs, resources: { db: { uri: "db.playground.ts#db" } } },
      lease,
    );

    const ctx = executeValues.toolsContext as Record<string, { db: unknown }>;
    expect(ctx.list_tasks.db).toBe(ctx.create_task.db);
    expect(ctx.update_task.db).toBe(ctx.post_message.db);
    expect(ctx.list_tasks.db).toBe(ctx.post_message.db);
    expect((globalThis as any).__creates).toBe(1);

    await lease.release();
    expect((globalThis as any).__disposes).toBe(1);
  });
});

/**
 * A provider that models Node's module cache, which neither of the providers
 * above does.
 *
 * A cache-busted import (`fresh`) re-evaluates a module and produces *new*
 * resource objects; a plain one hands back the first evaluation. A module's
 * own `import` of a sibling carries no cache-busting query, so it always binds
 * the plain instance — which means the object arriving through `inputs` is not
 * the object discovery registered. Vitest's module runner collapses the two
 * into one instance, so the condition has to be modelled to be tested at all.
 */
function duplicatingProvider(
  modules: Record<
    string,
    (deps: Record<string, any>, fresh: boolean) => Record<string, any>
  >,
) {
  const plain = new Map<string, Record<string, any>>();

  // A module's dependencies are always the plain instances, whether the module
  // itself was re-evaluated or not. Resolved on access, the way an `import`
  // is, so a module that imports nothing pulls in nothing.
  const deps = new Proxy({} as Record<string, any>, {
    get: (_, key) => load(String(key), false),
  });

  const load = (filePath: string, fresh: boolean): Record<string, any> => {
    if (!fresh && plain.has(filePath)) return plain.get(filePath)!;
    const namespace = modules[filePath](deps, fresh);
    if (!fresh) plain.set(filePath, namespace);
    return namespace;
  };

  return {
    async *glob() {
      yield* Object.keys(modules);
    },
    async import(filePath: string, { fresh = false } = {}) {
      return load(filePath, fresh);
    },
  } as unknown as MemoryFileProvider;
}

describe("resource outputs (specs/resource-hierarchy.md §A, §C)", () => {
  it("registers four sources for a resource with three outputs: the root, plus one per output", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          label: "Task A",
          outputs: { id: "Task ID", title: "Task Name", info: "Task Info" },
          create: () => ({ value: { id: "tsk_a", title: "Fix it", info: { title: "Fix it" } } }),
        });`,
    });

    const sources = await reg.sources();
    expect(sources.map(s => s.uri)).toEqual([
      "tasks.playground.ts#taskA",
      "tasks.playground.ts#taskA.id",
      "tasks.playground.ts#taskA.title",
      "tasks.playground.ts#taskA.info",
    ]);
    expect(sources.map(s => s.key)).toEqual(["taskA", "id", "title", "info"]);
    expect(sources.map(s => s.label)).toEqual([
      "Task A",
      "Task ID",
      "Task Name",
      "Task Info",
    ]);
  });

  it("creates one instance and disposes it once when two outputs of a resource are acquired in a lease", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        globalThis.__creates = 0;
        globalThis.__disposes = 0;
        export const taskA = resource({
          outputs: { id: "Task ID", title: "Task Name" },
          create: () => {
            globalThis.__creates++;
            return {
              value: { id: "tsk_a", title: "Fix it" },
              dispose: () => { globalThis.__disposes++; },
            };
          },
        });`,
    });

    const lease = reg.lease();
    const id = await acquireUri(lease, "tasks.playground.ts#taskA.id");
    const title = await acquireUri(lease, "tasks.playground.ts#taskA.title");
    expect(id).toBe("tsk_a");
    expect(title).toBe("Fix it");
    expect((globalThis as any).__creates).toBe(1);

    await lease.release();
    expect((globalThis as any).__disposes).toBe(1);
  });

  it("fails naming the instance and the key when create() doesn't return a declared value", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          outputs: { title: "Task Name" },
          create: () => ({ value: { id: "tsk_a" } }),
        });`,
    });

    const lease = reg.lease();
    await expect(
      acquireUri(lease, "tasks.playground.ts#taskA.title"),
    ).rejects.toThrow("Resource instance 'taskA': no output 'title'");
  });

  it("records the instance's own receipt for an output reference too, not the output's bare value (specs/resource-arguments.md §E)", async () => {
    // A root reference and an output reference name the *same* instance, so
    // both must record that instance's receipt — even where the output's own
    // value happens to be plain JSON, which is what the pre-arguments
    // behaviour substituted instead. That behaviour is reverted because a
    // receipt is now fed back to `create()` on a replay, and handing it the
    // output's bare string where it expects its own receipt shape would be
    // wrong.
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        class Handle { query() {} }
        export const taskA = resource({
          outputs: { id: "Task ID", handle: "Handle" },
          create: () => ({
            value: { id: "tsk_a", handle: new Handle() },
            receipt: "taskA-receipt",
          }),
        });`,
    });

    const lease = reg.lease();
    await acquireUri(lease, "tasks.playground.ts#taskA.id");
    await acquireUri(lease, "tasks.playground.ts#taskA.handle");
    expect(lease.receipts()).toEqual({ taskA: "taskA-receipt" });
  });

  it("previews each declared value of a static `value` resource through describe", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          outputs: { id: "Task ID", title: "Task Name" },
          value: { id: "tsk_a", title: "Fix it" },
        });`,
    });

    const described = reg.describe(await reg.sources());
    expect(
      described.find(d => d.uri === "tasks.playground.ts#taskA.id")?.value,
    ).toBe("tsk_a");
    expect(
      described.find(d => d.uri === "tasks.playground.ts#taskA.title")?.value,
    ).toBe("Fix it");
  });

  it("never lets `group` appear in any uri", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          group: "Tasks/Regressions",
          outputs: { id: "Task ID" },
          create: () => ({ value: { id: "tsk_a" } }),
        });`,
    });

    const sources = await reg.sources();
    for (const s of sources) {
      expect(s.uri).not.toContain("Tasks");
      expect(s.uri).not.toContain("Regressions");
    }
  });
});

describe("resource groups (specs/resource-hierarchy.md §B, §D)", () => {
  it("splits and trims a `/`-separated group into ResourceInfo.group segments", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          group: "Tasks / Regressions",
          create: () => ({ value: 1 }),
        });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.group).toEqual(["Tasks", "Regressions"]);
  });

  it("leaves `group` absent for a top-level resource", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const solo = resource({ create: () => ({ value: 1 }) });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.group).toBeUndefined();
  });

  it("sets parent and siblings on a value source, and leaves them absent on the root", async () => {
    const { registry: reg } = registry({
      [p("tasks.playground.ts")]: `${importHelper}
        export const taskA = resource({
          outputs: { id: "Task ID", title: "Task Name" },
          create: () => ({ value: { id: "tsk_a", title: "Fix it" } }),
        });`,
    });

    const described = reg.describe(await reg.sources());
    const root = described.find(d => d.uri === "tasks.playground.ts#taskA")!;
    const id = described.find(d => d.uri === "tasks.playground.ts#taskA.id")!;

    expect(root.parent).toBeUndefined();
    expect(root.siblings).toBeUndefined();
    expect(id.parent).toBe("tasks.playground.ts#taskA");
    expect(id.siblings).toBe(2);
  });

  it("still resolves and describes a plain resource — no outputs, no group — exactly as before this change", async () => {
    // A stored selection made before `outputs`/`group` existed is a bare uri
    // like `db.ts#db`; this is the regression that would catch grouping (or
    // anything else new) leaking into identity or into the described shape.
    const { registry: reg } = registry({
      [p("db.playground.ts")]: `${importHelper}
        export const db = resource({ create: () => ({ value: "db_1" }) });`,
    });

    const lease = reg.lease();
    expect(await acquireUri(lease, "db.playground.ts#db")).toBe("db_1");
    await lease.release();

    const sources = await reg.sources();
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      uri: "db.playground.ts#db",
      key: "db",
      outputPath: [],
    });

    const [described] = reg.describe(sources);
    expect(described).toEqual({
      uri: "db.playground.ts#db",
      label: "db",
      scope: "run",
      value: undefined,
    });
  });
});

describe("duplicate module instances", () => {
  /** A `db` whose value says which evaluation of its module produced it. */
  const dbModule = (_deps: Record<string, any>, fresh: boolean) => {
    let created = 0;
    return {
      db: resource({
        create: () => ({
          value: { tag: fresh ? "fresh" : "stale", created: ++created },
        }),
      }),
    };
  };

  it("resolves an `inputs` dependency that arrives as a different module instance", async () => {
    const reg = new ResourceRegistry({
      fileProvider: duplicatingProvider({
        [p("db.playground.ts")]: dbModule,
        [p("odin.playground.ts")]: deps => ({
          seeded: resource({
            inputs: { db: deps[p("db.playground.ts")].db },
            create: ({ db }: any) => ({ value: `tsk_from_${db.tag}` }),
          }),
        }),
      }),
      rootDir: ROOT,
    });

    const lease = reg.lease();
    // The dependency object came from the plain instance while the registry
    // registered the freshly-evaluated one. Resolving by identity alone would
    // fail here with "not exported from any playground module".
    expect(await acquireUri(lease, "odin.playground.ts#seeded")).toBe(
      // …and the value has to come from the re-evaluated module: the instance
      // the dependency points at is a key, never something to create from, or
      // an edit to the resource would never take effect.
      "tsk_from_fresh",
    );
    await lease.release();
  });

  it("creates one instance per run whichever way the resource is reached", async () => {
    const reg = new ResourceRegistry({
      fileProvider: duplicatingProvider({
        [p("db.playground.ts")]: dbModule,
        [p("odin.playground.ts")]: deps => ({
          seeded: resource({
            inputs: { db: deps[p("db.playground.ts")].db },
            create: ({ db }: any) => ({ value: `tsk_${db.tag}_${db.created}` }),
          }),
        }),
      }),
      rootDir: ROOT,
    });

    const lease = reg.lease();
    // Picked directly for one slot and pulled in as a dependency for another:
    // one `create()`, or the seeded row lands in a different database than the
    // one the tools query.
    const direct: any = await acquireUri(lease, "db.playground.ts#db");
    const viaNeeds = await acquireUri(lease, "odin.playground.ts#seeded");
    expect(direct).toEqual({ tag: "fresh", created: 1 });
    expect(viaNeeds).toBe("tsk_fresh_1");
    await lease.release();
  });
});

/**
 * A provider whose modules are evaluated once per *generation*, the way the
 * fresh-import hook evaluates them: every import within a generation shares
 * one instance, and `bump()` starts a new one — as a fresh import of a prompt
 * does when anything it loaded has changed, playground module or not.
 */
function generationalProvider(
  modules: Record<string, (generation: number) => Record<string, any>>,
) {
  let generation = 0;
  const loaded = new Map<string, Record<string, any>>();
  const provider = {
    async *glob() {
      yield* Object.keys(modules);
    },
    async import(filePath: string) {
      const key = `${filePath}?gen=${generation}`;
      if (!loaded.has(key)) loaded.set(key, modules[filePath](generation));
      return loaded.get(key)!;
    },
    async moduleGeneration() {
      return generation;
    },
  } as unknown as MemoryFileProvider;
  return {
    provider,
    bump: () => {
      generation++;
    },
  };
}

describe("module generations", () => {
  it("hands a run resources from the module generation its prompt is imported in", async () => {
    // The prompt is imported after its resources are made, and that import
    // starts a new generation when any file it loaded has changed — a prompt
    // edit, not just a playground one. Resources from the old generation
    // would then be built from other evaluations of the very modules the
    // prompt uses: another class, failing the prompt's `instanceof`.
    const { provider, bump } = generationalProvider({
      [p("x.playground.ts")]: generation => ({
        thing: resource({ create: () => ({ value: `gen-${generation}` }) }),
      }),
    });
    const reg = new ResourceRegistry({ fileProvider: provider, rootDir: ROOT });

    const first = reg.lease();
    expect(await acquireUri(first, "x.playground.ts#thing")).toBe("gen-0");
    await first.release();

    bump();
    const second = reg.lease();
    expect(await acquireUri(second, "x.playground.ts#thing")).toBe("gen-1");
    await second.release();
  });

  it("disposes an old generation's server-scoped instances once the runs using them finish", async () => {
    // An edit while an eval is running moves the generation on under the
    // rows still in flight: they keep the instances they started with.
    const disposed: number[] = [];
    const { provider, bump } = generationalProvider({
      [p("x.playground.ts")]: generation => ({
        db: resource({
          scope: "server",
          create: () => ({
            value: generation,
            dispose: () => {
              disposed.push(generation);
            },
          }),
        }),
      }),
    });
    const reg = new ResourceRegistry({ fileProvider: provider, rootDir: ROOT });

    const inFlight = reg.lease();
    expect(await acquireUri(inFlight, "x.playground.ts#db")).toBe(0);

    bump();
    const next = reg.lease();
    expect(await acquireUri(next, "x.playground.ts#db")).toBe(1);
    expect(disposed).toEqual([]);

    await inFlight.release();
    expect(disposed).toEqual([0]);
    await next.release();
    expect(disposed).toEqual([0]);
  });

  it("keeps server-scoped instances while the generation stays the same", async () => {
    let creates = 0;
    const { provider } = generationalProvider({
      [p("x.playground.ts")]: () => ({
        db: resource({
          scope: "server",
          create: () => ({ value: ++creates }),
        }),
      }),
    });
    const reg = new ResourceRegistry({ fileProvider: provider, rootDir: ROOT });

    for (let i = 0; i < 2; i++) {
      const lease = reg.lease();
      expect(await acquireUri(lease, "x.playground.ts#db")).toBe(1);
      await lease.release();
    }
  });
});

/**
 * A minimal inline Standard Schema, embedded as source text so fixture
 * modules can declare arguments without depending on a real validator
 * library — `MemoryFileProvider` imports through a `data:` URL, which cannot
 * resolve a bare specifier like `"zod"`.
 */
const schemaHelper = `
  function str(opts) {
    opts = opts || {};
    return {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => {
          if (value === undefined && "default" in opts) return { value: opts.default };
          if (typeof value !== "string") return { issues: [{ message: "expected a string" }] };
          return { value };
        },
      },
    };
  }
`;

describe("resource arguments (specs/resource-arguments.md)", () => {
  it("passes resolved dependencies and validated arguments to create in one object", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        const db = resource({ create: () => ({ value: { tag: "the-db" } }) });
        export const seeded = resource({
          inputs: { db, title: str() },
          create: ({ db, title }) => ({ value: db.tag + ":" + title }),
        });
        export { db };`,
    });

    const lease = reg.lease();
    const result = await acquireUri(lease, "x.playground.ts#seeded", {
      resolve: async () => ({ title: "hi" }),
    });
    expect(result).toBe("the-db:hi");
    await lease.release();
  });

  it("fails naming the instance and the parameter when a value fails its schema, before create runs", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        globalThis.__creates = 0;
        export const seeded = resource({
          inputs: { title: str() },
          create: ({ title }) => { globalThis.__creates++; return { value: title }; },
        });`,
    });

    const lease = reg.lease();
    await expect(
      acquireUri(lease, "x.playground.ts#seeded", {
        resolve: async () => ({ title: 42 }),
      }),
    ).rejects.toThrow(
      "Resource 'seeded (x.playground.ts#seeded)': invalid value for 'title'",
    );
    expect((globalThis as any).__creates).toBe(0);
  });

  it("applies a schema's default when the panel sends nothing", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        export const seeded = resource({
          inputs: { status: str({ default: "triaged" }) },
          create: ({ status }) => ({ value: status }),
        });`,
    });

    const lease = reg.lease();
    expect(await acquireUri(lease, "x.playground.ts#seeded")).toBe("triaged");
    await lease.release();
  });

  it("resolves an instance's arguments once, however often it's acquired", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        export const seeded = resource({
          inputs: { title: str() },
          create: ({ title }) => ({ value: title }),
        });`,
    });

    const lease = reg.lease();
    const resolve = vi.fn(async () => ({ title: "Todo app" }));
    await lease.declare({
      seeded: { uri: "x.playground.ts#seeded", binding: { resolve } },
    });
    await lease.acquire("seeded");
    await lease.acquire("seeded");
    expect(resolve).toHaveBeenCalledTimes(1);
    await lease.release();
  });

  it("reports a server-scoped resource declaring arguments with an error, and throws if args reach it anyway", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        export const bad = resource({
          scope: "server",
          inputs: { title: str() },
          create: ({ title }) => ({ value: title }),
        });`,
    });

    const [described] = reg.describe(await reg.sources());
    expect(described.error).toMatch(/server-scoped.*arguments/i);

    const lease = reg.lease();
    await expect(
      acquireUri(lease, "x.playground.ts#bad", {
        resolve: async () => ({ title: "x" }),
      }),
    ).rejects.toThrow(/server-scoped.*arguments/i);
  });

  it("throws when an `inputs` entry is neither a resource nor a schema", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const bad = resource({
          label: "bad",
          inputs: { title: "not a resource or a schema" },
          create: ({ title }) => ({ value: title }),
        });`,
    });

    const sources = await reg.sources();
    expect(() => reg.describe(sources)).toThrow(
      /'bad': input 'title' must be a resource or a Standard Schema.*not a string/i,
    );

    const lease = reg.lease();
    await expect(acquireUri(lease, "x.playground.ts#bad")).rejects.toThrow(
      /'bad': input 'title' must be a resource or a Standard Schema.*not a string/i,
    );
  });

  it("fails naming the URI when arguments are passed to a static resource", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const apiKey = resource({ value: "secret" });`,
    });

    const lease = reg.lease();
    await expect(
      acquireUri(lease, "x.playground.ts#apiKey", {
        resolve: async () => ({ x: 1 }),
      }),
    ).rejects.toThrow(
      /x\.playground\.ts#apiKey.*static resources take no arguments/i,
    );
  });

  it("fails with a cycle error when an argument names the instance itself", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        export const self = resource({
          inputs: { title: str() },
          create: ({ title }) => ({ value: title }),
        });`,
    });

    const lease = reg.lease();
    await lease.declare({
      self: {
        uri: "x.playground.ts#self",
        binding: {
          resolve: async () => ({ title: await lease.acquire("self") }),
        },
      },
    });
    await expect(lease.acquire("self")).rejects.toThrow(/cycle/i);
  });

  it("fails with the lifetime error when a server-scoped resource is given a run-scoped resource as an argument", async () => {
    // Reached the same way any `inputs` dependency is: an argument that
    // resolves to a resource goes through the same `ResourceLease.acquire`
    // path, so the existing server/run scope check fires without anything
    // argument-specific needing to know about it (specs/resource-arguments.md §D).
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const perRun = resource({ create: () => ({ value: 1 }) });
        export const longLived = resource({
          scope: "server",
          inputs: { perRun },
          create: ({ perRun }) => ({ value: perRun }),
        });`,
    });

    const lease = reg.lease();
    await expect(
      acquireUri(lease, "x.playground.ts#longLived"),
    ).rejects.toThrow(/run-scoped/);
  });
});

describe("named instances (specs/resource-instances.md)", () => {
  const tasksModule = `${importHelper}
    ${schemaHelper}
    export const db = resource({
      inputs: { name: str({ default: "main" }) },
      create: ({ name }) => ({ value: { name } }),
    });
    export const task = resource({
      inputs: { db, title: str(), parentId: str({ default: "" }) },
      create: ({ db, title, parentId }) => {
        const id = "tsk_" + (globalThis.__created.length + 1);
        globalThis.__created.push({ id, title, parentId, db: db.name });
        return {
          value: { id, title },
          receipt: { id },
          dispose: () => { globalThis.__disposed.push(id); },
        };
      },
    });`;

  beforeEach(() => {
    (globalThis as any).__created = [];
    (globalThis as any).__disposed = [];
  });

  const titled = (
    title: string,
    extra: () => Promise<Record<string, unknown>> = async () => ({}),
  ) => ({ resolve: async () => ({ title, ...(await extra()) }) });

  it("creates two instances of one resource even with identical arguments", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      a: { uri: "x.playground.ts#task", binding: titled("Same") },
      b: { uri: "x.playground.ts#task", binding: titled("Same") },
    });
    const a: any = await lease.acquire("a");
    const b: any = await lease.acquire("b");
    expect(a.id).not.toBe(b.id);
    expect(await lease.acquire("a")).toBe(a);
    expect((globalThis as any).__created).toHaveLength(2);
    await lease.release();
    expect((globalThis as any).__disposed).toEqual(
      expect.arrayContaining([a.id, b.id]),
    );
  });

  it("lets one instance take another instance of the same resource as an argument", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      root: { uri: "x.playground.ts#task", binding: titled("Root") },
      child: {
        uri: "x.playground.ts#task",
        binding: titled("Child", async () => ({
          parentId: await lease.acquire("root", "id"),
        })),
      },
    });
    const child: any = await lease.acquire("child");
    const root: any = await lease.acquire("root");
    expect((globalThis as any).__created).toEqual([
      { id: root.id, title: "Root", parentId: "", db: "main" },
      { id: child.id, title: "Child", parentId: root.id, db: "main" },
    ]);
    await lease.release();
  });

  it("fails with a cycle error naming both when two instances take each other's output", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      a: {
        uri: "x.playground.ts#task",
        binding: titled("A", async () => ({
          parentId: await lease.acquire("b", "id"),
        })),
      },
      b: {
        uri: "x.playground.ts#task",
        binding: titled("B", async () => ({
          parentId: await lease.acquire("a", "id"),
        })),
      },
    });
    await expect(lease.acquire("a")).rejects.toThrow(
      /cycle: a \(x\.playground\.ts#task\) → b \(x\.playground\.ts#task\) → a/i,
    );
  });

  it("fails, rather than hanging, when instances acquired in parallel wait on each other", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      a: {
        uri: "x.playground.ts#task",
        binding: titled("A", async () => ({
          parentId: await lease.acquire("b", "id"),
        })),
      },
      b: {
        uri: "x.playground.ts#task",
        binding: titled("B", async () => ({
          parentId: await lease.acquire("a", "id"),
        })),
      },
    });
    // Each starts on its own path, so neither's chain holds the other.
    const results = await Promise.allSettled([
      lease.acquire("a"),
      lease.acquire("b"),
    ]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(String((results[0] as PromiseRejectedResult).reason)).toMatch(
      /cycle: .*→ .*→/i,
    );
    await lease.release();
  });

  it("fails, rather than hanging, on a cycle through a code-wired dependency", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        ${schemaHelper}
        export const y = resource({
          inputs: { ref: str() },
          create: ({ ref }) => ({ value: { id: "y", ref } }),
        });
        export const x = resource({
          inputs: { y },
          create: () => ({ value: { id: "x" } }),
        });`,
    });
    const lease = reg.lease();
    await lease.declare({
      x: { uri: "x.playground.ts#x" },
      y: {
        uri: "x.playground.ts#y",
        binding: {
          resolve: async () => ({ ref: await lease.acquire("x", "id") }),
        },
      },
    });
    const results = await Promise.allSettled([
      lease.acquire("x"),
      lease.acquire("y"),
    ]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(String((results[0] as PromiseRejectedResult).reason)).toMatch(
      /cycle/i,
    );
    await lease.release();
  });

  it("creates nothing once released, so a creation still in flight can't make a second root", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    let releaseNow!: () => void;
    const released = new Promise<void>(resolve => {
      releaseNow = resolve;
    });
    await lease.declare({
      root: { uri: "x.playground.ts#task", binding: titled("Root") },
      child: {
        uri: "x.playground.ts#task",
        binding: titled("Child", async () => {
          // The run ends (another instance failed, say) while this one is
          // still resolving its arguments.
          await released;
          return { parentId: await lease.acquire("root", "id") };
        }),
      },
    });
    await lease.acquire("root");
    const child = lease.acquire("child");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await lease.release();
    releaseNow();
    await expect(child).rejects.toThrow(/already finished/);
    // Refused, not a dispose that failed: nothing to warn about.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    expect((globalThis as any).__created.map((t: any) => t.title)).toEqual([
      "Root",
    ]);
    expect((globalThis as any).__disposed).toHaveLength(1);
  });

  it("wires a code dependency to the run's one declared instance of it, arguments and all", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      staging: {
        uri: "x.playground.ts#db",
        binding: { resolve: async () => ({ name: "staging" }) },
      },
      t: { uri: "x.playground.ts#task", binding: titled("T") },
    });
    await lease.acquire("t");
    expect((globalThis as any).__created[0].db).toBe("staging");
    expect(await lease.acquire("staging")).toEqual({ name: "staging" });
    await lease.release();
  });

  it("refuses a code dependency the run declares more than one instance of", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      db1: { uri: "x.playground.ts#db" },
      db2: { uri: "x.playground.ts#db" },
      t: { uri: "x.playground.ts#task", binding: titled("T") },
    });
    await expect(lease.acquire("t")).rejects.toThrow(
      /more than one instance of it \(db1, db2\)/,
    );
  });

  it("refuses a server-scoped resource declared under two names", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const shared = resource({ scope: "server", create: () => ({ value: 1 }) });`,
    });
    await expect(
      reg.lease().declare({
        one: { uri: "x.playground.ts#shared" },
        two: { uri: "x.playground.ts#shared" },
      }),
    ).rejects.toThrow(/server-scoped.*'one' and 'two'/);
  });

  it("refuses an invalid name, an output uri, and a resource that doesn't exist", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await expect(
      lease.declare({ "1st": { uri: "x.playground.ts#db" } }),
    ).rejects.toThrow(/Invalid resource instance name '1st'/);
    await expect(
      lease.declare({ t: { uri: "x.playground.ts#task.id" } }),
    ).rejects.toThrow(/names an output, not a resource/);
    await expect(
      lease.declare({ t: { uri: "x.playground.ts#nope" } }),
    ).rejects.toThrow(/'x\.playground\.ts#nope' not found/);
    await expect(lease.acquire("never")).rejects.toThrow(
      "No resource instance named 'never'",
    );
  });

  it("fails naming the instance when an output it doesn't have is read", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      t: { uri: "x.playground.ts#task", binding: titled("T") },
    });
    await expect(lease.acquire("t", "nope")).rejects.toThrow(
      "Resource instance 't': no output 'nope'",
    );
    await lease.release();
  });

  it("keys receipts by instance name", async () => {
    const { registry: reg } = registry({ [p("x.playground.ts")]: tasksModule });
    const lease = reg.lease();
    await lease.declare({
      first: { uri: "x.playground.ts#task", binding: titled("1") },
      second: { uri: "x.playground.ts#task", binding: titled("2") },
      main: { uri: "x.playground.ts#db" },
    });
    await lease.acquire("first");
    await lease.acquire("second");
    await lease.acquire("main");
    expect(lease.receipts()).toEqual({
      first: { id: "tsk_1" },
      second: { id: "tsk_2" },
    });
    await lease.release();
  });
});

describe("receipt round trip (specs/resource-arguments.md §E)", () => {
  it("passes undefined to create on a fresh run and the recorded receipt on a replay", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__receiptsSeen = [];
        export const seeded = resource({
          create: (_inputs, receipt) => {
            globalThis.__receiptsSeen.push(receipt);
            return { value: receipt?.taskId ?? "tsk_new", receipt: { taskId: receipt?.taskId ?? "tsk_new" } };
          },
        });`,
    });

    const fresh = reg.lease();
    const freshValue = await acquireUri(fresh, "x.playground.ts#seeded");
    await fresh.release();
    expect(freshValue).toBe("tsk_new");

    const replay = reg.lease();
    const replayValue = await acquireUri(replay, "x.playground.ts#seeded", {
      receipt: { taskId: "tsk_abc123" },
    });
    await replay.release();
    expect(replayValue).toBe("tsk_abc123");
    expect((globalThis as any).__receiptsSeen).toEqual([
      undefined,
      { taskId: "tsk_abc123" },
    ]);
  });

  it("still runs, mints, and records a new receipt when create ignores the one it was handed", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        let n = 0;
        export const seeded = resource({
          create: () => ({ value: ++n, receipt: "receipt-" + n }),
        });`,
    });

    const lease = reg.lease();
    const value = await acquireUri(lease, "x.playground.ts#seeded", {
      receipt: "ignored",
    });
    expect(value).toBe(1);
    expect(lease.receipts()).toEqual({ seeded: "receipt-1" });
    await lease.release();
  });
});

describe("failures in author-written resource code", () => {
  it("names the resource when create() throws, keeping the original as the cause", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const broken = resource({
          create: () => { throw new TypeError("boom"); },
        });`,
    });

    const error = (await acquireUri(
      reg.lease(),
      "x.playground.ts#broken",
    ).catch(e => e)) as Error;
    expect(error.message).toBe(
      "Resource 'broken (x.playground.ts#broken)': create() failed — boom",
    );
    expect(error.cause).toBeInstanceOf(TypeError);
    expect((error.cause as Error).message).toBe("boom");
  });

  it("includes the error's causes, which a wrapping library leaves out of its message", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const broken = resource({
          create: () => {
            const driver = new Error("D1_ERROR: storage operation exceeded timeout");
            throw new Error("Failed query: select 1", { cause: driver });
          },
        });`,
    });

    const error = (await acquireUri(
      reg.lease(),
      "x.playground.ts#broken",
    ).catch(e => e)) as Error;
    expect(error.message).toBe(
      "Resource 'broken (x.playground.ts#broken)': create() failed — Failed query: select 1\n" +
        "Caused by: D1_ERROR: storage operation exceeded timeout",
    );
  });

  it("stops at a cause chain that loops", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const broken = resource({
          create: () => {
            const a = new Error("a");
            const b = new Error("b", { cause: a });
            a.cause = b;
            throw a;
          },
        });`,
    });

    const error = (await acquireUri(
      reg.lease(),
      "x.playground.ts#broken",
    ).catch(e => e)) as Error;
    expect(error.message).toBe(
      "Resource 'broken (x.playground.ts#broken)': create() failed — a\nCaused by: b",
    );
  });

  it("names the resource when reset() throws", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const db = resource({
          scope: "server",
          create: () => ({
            value: "db",
            reset: async () => { const t = undefined; return t._.name; },
          }),
        });`,
    });

    const error = (await acquireUri(reg.lease(), "x.playground.ts#db").catch(
      e => e,
    )) as Error;
    expect(error.message).toMatch(
      /^Resource 'db \(x\.playground\.ts#db\)': reset\(\) failed — /,
    );
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it("names only the failing dependency, not each resource that needed it", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const dep = resource({ create: () => { throw new Error("nope"); } });
        export const top = resource({ inputs: { dep }, create: () => ({ value: 1 }) });`,
    });

    await expect(
      acquireUri(reg.lease(), "x.playground.ts#top"),
    ).rejects.toThrow("Resource 'x.playground.ts#dep': create() failed — nope");
  });
});

describe("resource reset (specs/resource-arguments.md §F)", () => {
  it("calls reset once per lease, before the value is used, on a server-scoped instance", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__resets = 0;
        globalThis.__creates = 0;
        export const db = resource({
          scope: "server",
          create: () => {
            globalThis.__creates++;
            return { value: "db", reset: async () => { globalThis.__resets++; } };
          },
        });`,
    });

    const first = reg.lease();
    await acquireUri(first, "x.playground.ts#db");
    await acquireUri(first, "x.playground.ts#db"); // same lease, same instance: no extra reset
    await first.release();
    expect((globalThis as any).__creates).toBe(1);
    expect((globalThis as any).__resets).toBe(1);

    const second = reg.lease();
    await acquireUri(second, "x.playground.ts#db");
    await second.release();
    expect((globalThis as any).__creates).toBe(1); // memoized: still one create()
    expect((globalThis as any).__resets).toBe(2); // reset again for the new lease
  });

  it("never calls reset on a run-scoped instance", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__resets = 0;
        export const thing = resource({
          create: () => ({ value: 1, reset: async () => { globalThis.__resets++; } }),
        });`,
    });

    const lease = reg.lease();
    await acquireUri(lease, "x.playground.ts#thing");
    await lease.release();
    expect((globalThis as any).__resets).toBe(0);
  });

  it("makes a second lease's acquire of a resettable instance wait for the first to release", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__order = [];
        export const db = resource({
          scope: "server",
          create: () => ({
            value: "db",
            reset: async () => { globalThis.__order.push("reset"); },
          }),
        });`,
    });

    const first = reg.lease();
    await acquireUri(first, "x.playground.ts#db");
    (globalThis as any).__order.push("first-acquired");

    let secondAcquired = false;
    const second = reg.lease();
    const secondAcquire = acquireUri(second, "x.playground.ts#db").then(() => {
      secondAcquired = true;
      (globalThis as any).__order.push("second-acquired");
    });

    // Give the second lease a chance to run if it (wrongly) didn't wait.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(secondAcquired).toBe(false);

    await first.release();
    await secondAcquire;
    expect(secondAcquired).toBe(true);
    expect((globalThis as any).__order).toEqual([
      "reset",
      "first-acquired",
      "reset",
      "second-acquired",
    ]);
    await second.release();
  });

  it("acquires two resettable instances in sorted-URI order regardless of request order, without deadlocking", async () => {
    const { registry: reg } = registry({
      [p("a.playground.ts")]: `${importHelper}
        export const res = resource({ scope: "server", create: () => ({ value: "a", reset: async () => {} }) });`,
      [p("b.playground.ts")]: `${importHelper}
        export const res = resource({ scope: "server", create: () => ({ value: "b", reset: async () => {} }) });`,
    });

    // Lease one wants a.ts then b.ts; lease two wants b.ts then a.ts. Neither
    // request order should be able to deadlock the other — sorted acquisition
    // means both leases end up holding (or waiting for) the same two locks in
    // the same relative order.
    const leaseOne = reg.lease();
    const leaseTwo = reg.lease();

    const oneDone = (async () => {
      await acquireUri(leaseOne, "a.playground.ts#res");
      await acquireUri(leaseOne, "b.playground.ts#res");
      await leaseOne.release();
    })();
    const twoDone = (async () => {
      await acquireUri(leaseTwo, "b.playground.ts#res");
      await acquireUri(leaseTwo, "a.playground.ts#res");
      await leaseTwo.release();
    })();

    await Promise.race([
      Promise.all([oneDone, twoDone]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("deadlocked")), 2000),
      ),
    ]);
  });

  it("lets one lease acquire a resettable instance concurrently, resetting it once before any use", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        globalThis.__order = [];
        export const db = resource({
          scope: "server",
          create: () => ({
            value: { conn: "db", id: 1 },
            reset: async () => {
              await new Promise(r => setTimeout(r, 5));
              globalThis.__order.push("reset");
            },
          }),
        });
        export const task = resource({
          inputs: { db },
          create: ({ db }) => ({ value: "task in " + db.conn }),
        });`,
    });

    // As an execute request's inputs resolve: in parallel, several reaching
    // the same resettable instance — directly, by an output path, and through
    // another resource's inputs.
    const lease = reg.lease();
    const all = Promise.all(
      [
        "x.playground.ts#db.conn",
        "x.playground.ts#db.id",
        "x.playground.ts#task",
        "x.playground.ts#db",
      ].map(uri =>
        acquireUri(lease, uri).then(value => {
          (globalThis as any).__order.push(uri);
          return value;
        }),
      ),
    );
    const values = await Promise.race([
      all,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("deadlocked")), 2000),
      ),
    ]);
    expect(values).toEqual(["db", 1, "task in db", { conn: "db", id: 1 }]);
    // One reset, and nothing used the instance before it finished.
    expect((globalThis as any).__order[0]).toBe("reset");
    expect(
      (globalThis as any).__order.filter((e: string) => e === "reset"),
    ).toHaveLength(1);
    await lease.release();
  });

  it("lets one lease enter two resettable instances concurrently, out of order, while another lease contends", async () => {
    const { registry: reg } = registry({
      [p("a.playground.ts")]: `${importHelper}
        export const res = resource({ scope: "server", create: () => ({ value: "a", reset: async () => {} }) });`,
      [p("b.playground.ts")]: `${importHelper}
        export const res = resource({ scope: "server", create: () => ({ value: "b", reset: async () => {} }) });`,
    });

    const leaseOne = reg.lease();
    const leaseTwo = reg.lease();
    const oneDone = (async () => {
      await Promise.all([
        acquireUri(leaseOne, "b.playground.ts#res"),
        acquireUri(leaseOne, "a.playground.ts#res"),
        acquireUri(leaseOne, "b.playground.ts#res"),
      ]);
      await leaseOne.release();
    })();
    const twoDone = (async () => {
      await Promise.all([
        acquireUri(leaseTwo, "a.playground.ts#res"),
        acquireUri(leaseTwo, "b.playground.ts#res"),
      ]);
      await leaseTwo.release();
    })();

    await Promise.race([
      Promise.all([oneDone, twoDone]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("deadlocked")), 2000),
      ),
    ]);
  });

  it("warns at first use rather than resetting a run-scoped resource's declared reset", async () => {
    const { registry: reg } = registry({
      [p("x.playground.ts")]: `${importHelper}
        export const thing = resource({ create: () => ({ value: 1, reset: async () => {} }) });`,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const lease = reg.lease();
      await acquireUri(lease, "x.playground.ts#thing");
      await lease.release();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/run-scoped/i));
    } finally {
      warn.mockRestore();
    }
  });
});
