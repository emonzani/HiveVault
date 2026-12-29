// Page cache: an answer that was already on its way when the entry was dropped (a save) or the
// cache cleared (logout) must not come back into the cache.
// $state is replaced by the identity function and the module is imported through a non-literal
// path, as in session.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

interface Page {
  version: number;
}
interface Lib {
  pageCache: { peek(id: string): Page | undefined; get(id: string, force?: boolean): Promise<Page>; clear(): void };
  pageEvents: { notify(id: string): void };
}

const MODULE = "../src/lib/pages.svelte.ts";
let lib: Lib;
let answers: ((version: number) => void)[];

beforeAll(async () => {
  vi.stubGlobal("$state", <T>(v: T) => v);
  vi.stubGlobal(
    "fetch",
    () => new Promise<Response>((resolve) => answers.push((version) => resolve(new Response(JSON.stringify({ version }), { status: 200, headers: { "content-type": "application/json" } })))),
  );
  lib = (await import(MODULE)) as Lib;
});

beforeEach(() => {
  answers = [];
  lib.pageCache.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("page cache", () => {
  it("a read started before a save does not replace the saved page", async () => {
    const before = lib.pageCache.get("p1");
    lib.pageEvents.notify("p1");
    const after = lib.pageCache.get("p1", true);
    answers[1]!(2);
    await after;
    answers[0]!(1);
    await before;
    expect(lib.pageCache.peek("p1")).toEqual({ version: 2 });
  });

  it("a read started before the logout leaves nothing for the next user", async () => {
    const before = lib.pageCache.get("p1");
    lib.pageCache.clear();
    answers[0]!(1);
    await before;
    expect(lib.pageCache.peek("p1")).toBeUndefined();
  });
});
