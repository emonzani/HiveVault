/**
 * Long computations of the server process, written as generators that `yield` where they can pause.
 * `breathe` gives the event loop back every few milliseconds, so requests are answered meanwhile.
 */
import { setImmediate } from "node:timers/promises";

const SLICE_MS = 20;

/** Runs the whole computation at once. */
export function drain<T>(steps: Generator<void, T>): T {
  let r = steps.next();
  while (!r.done) r = steps.next();
  return r.value;
}

/** Runs it in slices of about 20 ms. */
export async function breathe<T>(steps: Generator<void, T>): Promise<T> {
  let since = performance.now();
  let r = steps.next();
  while (!r.done) {
    if (performance.now() - since > SLICE_MS) {
      await setImmediate();
      since = performance.now();
    }
    r = steps.next();
  }
  return r.value;
}
