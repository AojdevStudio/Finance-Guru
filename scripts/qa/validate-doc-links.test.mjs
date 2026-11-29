import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const validator = resolve(import.meta.dir, "validate-doc-links.mjs");

async function fixture(readme) {
  const directory = await mkdtemp(join(tmpdir(), "finance-guru-doc-links-test-"));
  await mkdir(join(directory, "docs"));
  await Promise.all([
    writeFile(join(directory, "README.md"), readme),
    writeFile(join(directory, "RELEASE_NOTES.md"), "# Release notes\n"),
    writeFile(join(directory, "PRIVACY.md"), "# Privacy\n"),
    writeFile(join(directory, "docs", "index.md"), "# Docs\n"),
  ]);
  return directory;
}

function validate(directory) {
  try {
    execFileSync("bun", ["run", validator], { cwd: directory, encoding: "utf8" });
    return { status: 0, output: "" };
  } catch (error) {
    return { status: error.status, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const fixtures = [];
try {
  const createFixture = async (readme) => {
    const directory = await fixture(readme);
    fixtures.push(directory);
    return directory;
  };

  const accepted = await createFixture(
    "# Home\n\n[docs](docs/index.md) [site](https://example.com) [mail](mailto:a@example.com) [top](#home)\n",
  );
  const rejectedMissing = await createFixture("# Home\n\n[missing](docs/missing.md)\n");
  // U+212A (Kelvin sign) case-folds to "k", so a Unicode case-insensitive scheme check would skip this link.
  const rejectedLookalikeScheme = await createFixture("# Home\n\n[fake](\u212A:missing.md)\n");

  assert.equal(validate(accepted).status, 0, "existing files, URLs, and anchors should pass");
  const missingResult = validate(rejectedMissing);
  assert.notEqual(missingResult.status, 0, "a missing relative target must fail");
  assert.match(missingResult.output, /docs\/missing\.md/u);
  const lookalikeResult = validate(rejectedLookalikeScheme);
  assert.notEqual(lookalikeResult.status, 0, "a non-ASCII lookalike URL scheme must not pass as external");
} finally {
  await Promise.all(fixtures.map((dir) => rm(dir, { recursive: true, force: true })));
}

console.log("Documentation link validator regression tests passed.");
