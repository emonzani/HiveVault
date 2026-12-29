import { expect, it } from "vitest";
import { latest } from "../src/lib/latest.ts";

it("only the newest turn is current, and each guard counts on its own", () => {
  const turn = latest();
  const other = latest();
  const first = turn();
  expect(first()).toBe(true);
  const second = turn();
  other();
  expect(first()).toBe(false);
  expect(second()).toBe(true);
});
