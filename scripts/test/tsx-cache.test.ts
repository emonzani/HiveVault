// tsx runs the server and keeps compiled code in the temporary folder. On a shared host another user
// can create that folder first: tsx must not use it, or it runs the code of that user (CVE-2026-160213).
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

// Windows has no file modes, and its temporary folder belongs to the user
it.skipIf(process.platform === "win32")("tsx does not use a cache folder that others can write", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cb-tsx-"));
  try {
    const uid = process.geteuid!();
    const planted = [`tsx-${uid}`, `tsx-cache-${uid}`].map((name) => path.join(dir, name));
    for (const p of planted) {
      await mkdir(p);
      await chmod(p, 0o777);
    }
    const script = path.join(dir, "probe.ts");
    await writeFile(script, "const n: number = 41;\nconsole.log(n + 1);\n");
    const out = execFileSync(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), script], { env: { ...process.env, TMPDIR: dir }, encoding: "utf8" });
    expect(out.trim()).toBe("42");
    // the socket of the running process (*.pipe) is not code
    for (const p of planted) expect((await readdir(p)).filter((f) => !f.endsWith(".pipe"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
