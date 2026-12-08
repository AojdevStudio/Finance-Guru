#!/usr/bin/env bun
import { createClient, toSfinTimestamp } from "./client";
import { fetchAccountHistory } from "./windows";

const MAX_MONTHS = 120;

export type DumpOptions = {
  months: number;
  postedOnly: boolean;
};

export function parseDumpArgs(argv: string[]): DumpOptions {
  let postedOnly = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === "--posted-only") {
      postedOnly = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown option "${arg}"`);
    }
    positional.push(arg);
  }
  if (positional.length > 1) {
    throw new Error(`expected at most one months argument, got ${positional.length}`);
  }
  const monthsArgument = positional[0] ?? "12";
  const months = Number(monthsArgument);
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) {
    throw new Error(
      `months must be a whole number between 1 and ${MAX_MONTHS}, got "${monthsArgument}"`,
    );
  }
  return { months, postedOnly };
}

function redactCredentials(message: string, accessUrl: string): string {
  let s = message.replaceAll(
    /https?:\/\/[^@\s/]+:[^@\s/]+@/gu,
    "https://[redacted]@",
  );
  if (accessUrl) s = s.split(accessUrl).join("[redacted]");
  return s;
}

if (import.meta.main) {
  const accessUrl = process.env.SIMPLEFIN_ACCESS_URL?.trim();
  if (!accessUrl) {
    console.error("✗ SIMPLEFIN_ACCESS_URL is empty. Run `bun run claim` first.");
    process.exit(1);
  }

  let options: DumpOptions;
  try {
    options = parseDumpArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(`✗ ${message}`);
    process.exit(1);
  }

  const now = Math.floor(Date.now() / 1000);
  const startDate = toSfinTimestamp(
    new Date((now - options.months * 31 * 24 * 60 * 60) * 1000),
  );

  try {
    const client = createClient(accessUrl);
    const data = await fetchAccountHistory(
      client,
      { startDate, pending: !options.postedOnly },
      now,
      (index, total, window) => {
        const from = new Date(window.startDate * 1000).toISOString().slice(0, 10);
        const to = window.endDate === undefined
          ? "now"
          : new Date(window.endDate * 1000).toISOString().slice(0, 10);
        console.error(`SimpleFIN dump window ${index + 1}/${total} ${from}..${to}`);
      },
    );
    process.stdout.write(JSON.stringify(data));
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error(`✗ SimpleFIN dump failed: ${redactCredentials(message, accessUrl)}`);
    process.exit(1);
  }
}
