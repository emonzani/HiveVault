import os from "node:os";
import { describe, expect, it } from "vitest";
import { gpuSnapshot, hostInfo } from "../src/index.ts";

describe("host", () => {
  it("hostInfo describes the machine", () => {
    const info = hostInfo(os.tmpdir());
    expect(info.cores).toBeGreaterThan(0);
    expect(info.memTotal).toBeGreaterThan(0);
    expect(info.hostname).toBe(os.hostname());
  });

  it("calls of gpuSnapshot close together share one run", () => {
    expect(gpuSnapshot()).toBe(gpuSnapshot());
  });
});
