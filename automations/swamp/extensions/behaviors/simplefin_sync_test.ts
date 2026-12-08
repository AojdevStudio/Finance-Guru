import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@1.0.13";
import { envWithBunPath, parseSyncOutput, sanitizeSyncError, SyncArgsSchema } from "./simplefin_sync.ts";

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

Deno.test("output without a valid summary line is refused without leaking stdout", () => {
  assertThrows(() => parseSyncOutput(""), Error, "no summary line");
  const secretErr = assertThrows(
    () => parseSyncOutput("Sync error: ACT-99999-SECRET"),
    Error,
    "no summary line",
  );
  assertEquals(secretErr.message.includes("ACT-99999-SECRET"), false);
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

Deno.test("envWithBunPath prepends the bun binary directory to PATH", () => {
  assertEquals(envWithBunPath(undefined, "/usr/bin:/bin"), {});
  assertEquals(envWithBunPath("/Users/example/.bun/bin/bun", "/usr/bin:/bin"), {
    PATH: "/Users/example/.bun/bin:/usr/bin:/bin",
  });
  assertEquals(envWithBunPath("/opt/homebrew/bin/bun"), {
    PATH: "/opt/homebrew/bin",
  });
});

Deno.test("sanitizeSyncError strips private account details while preserving error counts", () => {
  const raw =
    "python -m src.integrations.simplefin.sync_expenses_db failed (exit 1): \n" +
    "Sync error: SimpleFIN reported 2 partial account error(s); sync aborted: Connection failed for ACT-99999-SECRET (Bank Example 1234)";
  const cleaned = sanitizeSyncError(raw);
  assertStringIncludes(cleaned, "2 partial account error(s)");
  assertEquals(cleaned.includes("ACT-99999-SECRET"), false);
  assertEquals(cleaned.includes("Bank Example"), false);
});

Deno.test("sanitizeSyncError classifies timeouts, missing bun, and generic failures without leaking stderr", () => {
  assertStringIncludes(
    sanitizeSyncError("python -m src.integrations.simplefin.sync_expenses_db failed (exit 1): \nSync error: SimpleFIN dump timed out after 900 seconds"),
    "timed out",
  );
  assertStringIncludes(
    sanitizeSyncError("python -m src.integrations.simplefin.sync_expenses_db failed (exit 1): \nSync error: SimpleFIN dump could not start: [Errno 2] No such file or directory: 'bun'"),
    "bunPath",
  );
  const generic = sanitizeSyncError(
    "python -m src.integrations.simplefin.sync_expenses_db failed (exit 1): \nSync error: secret-account-payload",
  );
  assertStringIncludes(generic, "exit 1");
  assertEquals(generic.includes("secret-account-payload"), false);
});
