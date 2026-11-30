import { afterEach, expect, it, vi } from "vitest";
import { parseConfig } from "../apps/api/src/config";
const worker = vi.hoisted(() => ({
  batch: vi.fn(),
  query: vi.fn().mockResolvedValue({ rows: [] }),
  end: vi.fn(),
}));
vi.mock("pg", () => ({
  default: {
    Pool: class {
      query = worker.query;
      end = worker.end;
    },
  },
}));
vi.mock("../apps/api/src/services/emission-pipeline", () => ({
  EmissionPipeline: class {
    runBatch = worker.batch;
  },
}));
import { createApp } from "../apps/api/src/app";
const config = parseConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:54322/postgres",
  SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "synthetic-public",
  SUPABASE_SERVICE_KEY: "synthetic-service",
  SESSION_KEY: "a".repeat(64),
  APP_ORIGIN: "http://127.0.0.1:3100",
  HACIENDA_STAG_EMISSION_ENABLED: "true",
});
let app: Awaited<ReturnType<typeof createApp>> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.clearAllMocks();
});
it("processes an accepted PDF's queued email without waiting for another browser request", async () => {
  let pending: "pdf" | "email" | null = "pdf",
    acceptedByMailProvider = false;
  worker.batch.mockImplementation(async () => {
    if (pending === "pdf") {
      pending = "email";
      return { processed: 1 };
    }
    if (pending === "email") {
      pending = null;
      acceptedByMailProvider = true;
      return { processed: 1 };
    }
    return { processed: 0 };
  });
  app = await createApp(config);
  await app.listen({ port: 0, host: "127.0.0.1" });
  await vi.waitFor(() => expect(acceptedByMailProvider).toBe(true));
  expect(worker.batch).toHaveBeenCalledTimes(3);
});
it("bounds each event's ready work to eight batches instead of continuously polling", async () => {
  worker.batch.mockResolvedValue({ processed: 4 });
  app = await createApp(config);
  await app.listen({ port: 0, host: "127.0.0.1" });
  await vi.waitFor(() => expect(worker.batch).toHaveBeenCalledTimes(8));
  expect(worker.query).toHaveBeenCalledTimes(1);
});
