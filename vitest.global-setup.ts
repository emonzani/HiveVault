// Runs once per `vitest run`, before any test file: every run starts from an empty test database.
import { resetTestDb } from "@cb/db/testing";

export default async function setup(): Promise<void> {
  await resetTestDb();
}
