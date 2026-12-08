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
import { dirname } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4.6.5";
import { type EngineCtx, EngineArgsSchema, instanceDir, runEngine } from "./_lib/engine.ts";

const SUMMARY_RE = /^Synced (\d+) transactions: (\d+) inserted, (\d+) updated, (\d+) skipped\.$/mu;
const PARTIAL_ERROR_RE = /SimpleFIN reported (\d+) partial account error\(s\)/u;
const EXIT_CODE_RE = /failed \(exit (\d+)\)/u;

export const SimpleFinGlobalArgsSchema = EngineArgsSchema.extend({
  bunPath: z.string().optional().describe(
    "Path to bun. A service has a minimal PATH, so set the full path there.",
  ),
});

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
  globalArgs: z.infer<typeof SimpleFinGlobalArgsSchema>;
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

/** Prepend `bunPath`'s directory to PATH so `sync_expenses_db` finds `bun` under a minimal service PATH. */
export function envWithBunPath(bunPath: string | undefined, currentPath?: string): Record<string, string> {
  if (!bunPath) return {};
  const bunDir = dirname(bunPath);
  return { PATH: currentPath ? `${bunDir}:${currentPath}` : bunDir };
}

/** Drop provider account details from stderr before Swamp stores the failure outside the instance. */
export function sanitizeSyncError(message: string): string {
  const partial = message.match(PARTIAL_ERROR_RE);
  if (partial) {
    return `SimpleFIN reported ${partial[1]} partial account error(s). Sync aborted. Run sync_expenses_db in the instance to inspect details.`;
  }
  if (message.includes("SimpleFIN dump timed out")) {
    return "SimpleFIN dump timed out. Run sync_expenses_db in the instance to inspect details.";
  }
  if (message.includes("SimpleFIN dump could not start")) {
    return "SimpleFIN dump could not start. Check bunPath or PATH.";
  }
  const exitMatch = message.match(EXIT_CODE_RE);
  const status = exitMatch ? `exit ${exitMatch[1]}` : "unexpected error";
  return `SimpleFIN sync failed (${status}). Run sync_expenses_db in the instance to inspect details.`;
}

export const behavior = {
  type: "@aojdevstudio/simplefin-sync",
  version: "2026.12.08.1",
  globalArguments: SimpleFinGlobalArgsSchema,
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
        const extraEnv = envWithBunPath(context.globalArgs.bunPath, Deno.env.get("PATH"));
        let output: string;
        try {
          output = await runEngine(
            context,
            "src.integrations.simplefin.sync_expenses_db",
            ["--months", String(args.months)],
            extraEnv,
          );
        } catch (error) {
          // oxlint-disable-next-line eslint/preserve-caught-error -- drop raw stderr so private account IDs stay out of Swamp history
          throw new Error(sanitizeSyncError(error instanceof Error ? error.message : String(error)));
        }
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
