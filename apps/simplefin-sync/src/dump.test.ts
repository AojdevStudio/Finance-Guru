import { describe, expect, test } from "bun:test";
import { parseDumpArgs } from "./dump";

describe("parseDumpArgs", () => {
  test("defaults to 12 months with pending included", () => {
    expect(parseDumpArgs([])).toEqual({ months: 12, postedOnly: false });
  });

  test("accepts months and --posted-only in either order", () => {
    expect(parseDumpArgs(["2", "--posted-only"])).toEqual({ months: 2, postedOnly: true });
    expect(parseDumpArgs(["--posted-only", "6"])).toEqual({ months: 6, postedOnly: true });
    expect(parseDumpArgs(["--posted-only"])).toEqual({ months: 12, postedOnly: true });
  });

  test("rejects invalid months, unknown flags, and extra arguments", () => {
    expect(() => parseDumpArgs(["0"])).toThrow("months");
    expect(() => parseDumpArgs(["121"])).toThrow("months");
    expect(() => parseDumpArgs(["--unknown"])).toThrow("unknown option");
    expect(() => parseDumpArgs(["2", "3"])).toThrow("at most one");
  });
});
