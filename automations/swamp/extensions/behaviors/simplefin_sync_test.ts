import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.13";
import { parseSyncOutput, SyncArgsSchema } from "./simplefin_sync.ts";

Deno.test("reads the counts from the engine's summary line", () => {
  assertEquals(parseSyncOutput("Synced 42 transactions: 5 inserted, 36 updated, 1 skipped."), {
    transactionsSeen: 42,
    inserted: 5,
    updated: 36,
    skipped: 1,
  });
});

Deno.test("a sync with no transactions gives zero counts", () => {
  assertEquals(parseSyncOutput("Synced 0 transactions: 0 inserted, 0 updated, 0 skipped."), {
    transactionsSeen: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
  });
});

Deno.test("lines before the summary are ignored", () => {
  const stdout = "Loading merchant rules\nFetched 3 accounts\nSynced 7 transactions: 2 inserted, 5 updated, 0 skipped.";
  assertEquals(parseSyncOutput(stdout).inserted, 2);
});

Deno.test("output without a valid summary line is refused", () => {
  assertThrows(() => parseSyncOutput(""), Error, "no summary line");
  assertThrows(() => parseSyncOutput("Sync error: SimpleFIN dump failed"), Error, "no summary line");
  assertThrows(() => parseSyncOutput("Synced 7 transactions: 2 inserted, 5 updated."), Error, "no summary line");
  assertThrows(() => parseSyncOutput("Synced x transactions: 2 inserted, 5 updated, 0 skipped."), Error, "no summary line");
});

Deno.test("months defaults to 2 and accepts 1 through 120", () => {
  assertEquals(SyncArgsSchema.parse({}).months, 2);
  assertEquals(SyncArgsSchema.parse({ months: 1 }).months, 1);
  assertEquals(SyncArgsSchema.parse({ months: 120 }).months, 120);
});

Deno.test("months outside 1 through 120, or not whole, is refused", () => {
  for (const months of [0, 121, 2.5]) {
    assertEquals(SyncArgsSchema.safeParse({ months }).success, false, `months ${months}`);
  }
});
