import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const navigation = `[[Home]]\n[[Privacy]]\n[[Wiki Maintenance]]\n`;
const pages = {
  "Privacy.md": "# Privacy\n",
  "Wiki-Maintenance.md": "# Wiki Maintenance\n",
  "_Sidebar.md": navigation,
  "_Footer.md": "[[Privacy]] [[Wiki Maintenance]]\n",
};

async function fixture(home) {
  const directory = await mkdtemp(join(tmpdir(), "finance-guru-wiki-test-"));
  await Promise.all([
    writeFile(join(directory, "Home.md"), home),
    ...Object.entries(pages).map(([file, content]) =>
      writeFile(join(directory, file), content),
    ),
  ]);
  return directory;
}

function validate(directory) {
  try {
    execFileSync("bun", ["run", "wiki:check-source", "--", directory], {
      encoding: "utf8",
    });
    return { status: 0, output: "" };
  } catch (error) {
    return { status: error.status, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const fixtures = [];
try {
  const createFixture = async (home) => {
    const directory = await fixture(home);
    fixtures.push(directory);
    return directory;
  };

  const accepted = await createFixture(`# Home

API_KEY=your-api-key

\`\`\`python
# not a page heading
[[Not A Page]]
API_KEY=your-api-key
\`\`\`
`);
  const rejectedCredential = await createFixture("# Home\n\nAPI_KEY=real-secret-value\n");
  const rejectedFencedCredential = await createFixture(
    "# Home\n\n```dotenv\nAPI_KEY=real-secret-value\n```\n",
  );
  const rejectedFence = await createFixture("# Home\n\n~~~~\nnot closed\n");
  const rejectedEmptyInlineLink = await createFixture("# Home\n\n[missing destination]()\n");
  const rejectedMissingInlineLink = await createFixture("# Home\n\n[missing page](Missing-Page.md)\n");
  // U+017F (long s) case-folds to "s", so a Unicode case-insensitive scheme check would skip this link.
  const rejectedLookalikeScheme = await createFixture("# Home\n\n[fake](http\u017F://example.com)\n");
  const acceptedExternalAndAnchorLinks = await createFixture(
    "# Home\n\n[GitHub](https://github.com/AojdevStudio/Finance-Guru) [section](#details)\n",
  );

  assert.equal(validate(accepted).status, 0, "placeholder and code examples should pass");
  const credentialResult = validate(rejectedCredential);
  assert.notEqual(credentialResult.status, 0, "real credential values must fail");
  assert.match(credentialResult.output, /private credential value/u);
  const fencedCredentialResult = validate(rejectedFencedCredential);
  assert.notEqual(fencedCredentialResult.status, 0, "real fenced credential values must fail");
  assert.match(fencedCredentialResult.output, /private credential value/u);
  const fenceResult = validate(rejectedFence);
  assert.notEqual(fenceResult.status, 0, "unbalanced tilde fences must fail");
  assert.match(fenceResult.output, /unbalanced fenced code blocks/u);
  const emptyInlineLinkResult = validate(rejectedEmptyInlineLink);
  assert.notEqual(emptyInlineLinkResult.status, 0, "empty inline Markdown link destinations must fail");
  assert.match(emptyInlineLinkResult.output, /malformed inline Markdown link/u);
  const missingInlineLinkResult = validate(rejectedMissingInlineLink);
  assert.notEqual(missingInlineLinkResult.status, 0, "missing inline Markdown link targets must fail");
  assert.match(missingInlineLinkResult.output, /unresolved inline Markdown link/u);
  const lookalikeSchemeResult = validate(rejectedLookalikeScheme);
  assert.notEqual(lookalikeSchemeResult.status, 0, "a non-ASCII lookalike URL scheme must not pass as external");
  assert.match(lookalikeSchemeResult.output, /unresolved inline Markdown link/u);
  assert.equal(
    validate(acceptedExternalAndAnchorLinks).status,
    0,
    "external URLs and anchors should pass",
  );
} finally {
  await Promise.all(
    fixtures.map((dir) => rm(dir, { recursive: true, force: true })),
  );
}

console.log("Wiki source validator regression tests passed.");
