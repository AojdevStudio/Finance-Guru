/**
 * `@aojdevstudio/simplefin-sync`: keeps the instance's bank and card
 * transactions current.
 *
 * - `sync` runs the engine's SimpleFIN expense sync (`sync_expenses_db`) in the
 *   instance and records its counts. On a partial provider response the
 *   engine stops before it writes, and the run fails.
 *
 * It has its own workflow, so a bank connector failure never fails the
 * SnapTrade checks. `_lib/engine.ts` finds the instance and the engine and
 * runs engine modules.
 *
 * @module
 */
import { z } from "npm:zod@4.6.5";
import { type EngineCtx, EngineArgsSchema, instanceDir, runEngine } from "./_lib/engine.ts";

const SUMMARY_RE = /^Synced (\d+) transactions: (\d+) inserted, (\d+) updated, (\d+) skipped\.$/mu;

export const SyncArgsSchema = z.object({
  months: z.number().int().min(1).max(120).default(2).describe("Months of SimpleFIN transaction history to request"),
});

export const SyncCountsSchema = z.object({
  transactionsSeen: z.number(),
  inserted: z.number(),
  updated: z.number(),
  skipped: z.number().describe("Transactions without a SimpleFIN id"),
});

export type SyncCounts = z.infer<typeof SyncCountsSchema>;

const SyncSchema = SyncCountsSchema.extend({
  instanceDir: z.string(),
  months: z.number(),
  output: z.string().describe("sync_expenses_db stdout"),
  syncedAt: z.string(),
});

type Ctx = EngineCtx & {
  writeResource: (spec: string, instance: string, data: unknown) => Promise<{ name: string }>;
  logger: { info: (msg: string, props: Record<string, unknown>) => void };
};

/** Read the counts from the summary line `sync_expenses_db` prints on success. */
export function parseSyncOutput(stdout: string): SyncCounts {
  const match = stdout.match(SUMMARY_RE);
  if (!match) throw new Error(`sync_expenses_db printed no summary line: ${stdout || "(empty)"}`);
  const [, transactionsSeen, inserted, updated, skipped] = match.map(Number);
  return { transactionsSeen, inserted, updated, skipped };
}

export const behavior = {
  type: "@aojdevstudio/simplefin-sync",
  version: "2026.12.08.1",
  globalArguments: EngineArgsSchema,
  resources: {
    "sync": {
      description: "Counts and output of the engine's SimpleFIN expense sync",
      schema: SyncSchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
  },
  methods: {
    sync: {
      description: "Run the engine's SimpleFIN expense sync so bank and card transactions are current",
      arguments: SyncArgsSchema,
      execute: async (args: z.infer<typeof SyncArgsSchema>, context: Ctx) => {
        const output = await runEngine(context, "src.integrations.simplefin.sync_expenses_db", [
          "--months",
          String(args.months),
        ]);
        const counts = parseSyncOutput(output);
        const handle = await context.writeResource("sync", "expenses", {
          instanceDir: instanceDir(context),
          months: args.months,
          ...counts,
          output,
          syncedAt: new Date().toISOString(),
        });
        context.logger.info("simplefin sync", { months: args.months, ...counts });
        return { dataHandles: [handle] };
      },
    },
  },
};
