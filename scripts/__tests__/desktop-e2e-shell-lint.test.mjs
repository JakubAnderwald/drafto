import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The desktop E2E and In-Test harness scripts (apps/desktop/e2e/**/*.sh) run under macOS's
// bash 3.2 with `set -u`, by an operator, against production. A crash there costs a person a
// round trip, so two cheap checks run here:
// - every script parses (`bash -n`);
// - no unbraced `$NAME` is directly followed by a non-ASCII character. Under a UTF-8 locale,
//   bash 3.2 takes the character's first byte as part of the name, so
//   `echo "build $TARGET_BUILD…"` dies with "TARGET_BUILD?: unbound variable". The #488
//   upgrade scenario stopped that way on 2026-12-06. Write `${TARGET_BUILD}…`.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..", "..");
const ROOT = path.join(REPO, "apps", "desktop", "e2e");

function shellScripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "bin" ? [] : shellScripts(full);
    return entry.name.endsWith(".sh") ? [full] : [];
  });
}

// An unbraced expansion ($NAME, not ${NAME} or $1) followed by a non-ASCII character.
const UNBRACED_BEFORE_NON_ASCII = /\$[A-Za-z_][A-Za-z0-9_]*(?=[^\x00-\x7F])/;

describe("desktop E2E shell scripts", () => {
  const scripts = shellScripts(ROOT);

  it("finds the harness and its scenarios", () => {
    const rel = scripts.map((f) => path.relative(ROOT, f));
    assert.ok(rel.includes(path.join("in-test", "lib", "harness.sh")), rel.join(", "));
    assert.ok(
      rel.some((f) => f.startsWith(path.join("in-test", "scenarios"))),
      rel.join(", "),
    );
  });

  it("every script parses", () => {
    const failures = scripts
      .map((file) => ({ file, r: spawnSync("bash", ["-n", file], { encoding: "utf8" }) }))
      .filter(({ r }) => r.status !== 0)
      .map(({ file, r }) => `${path.relative(REPO, file)}: ${r.stderr.trim()}`);
    assert.deepEqual(failures, []);
  });

  it("brace every variable that a non-ASCII character follows (bash 3.2 reads it as part of the name)", () => {
    const hits = [];
    for (const file of scripts) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (line.trimStart().startsWith("#")) return;
          if (UNBRACED_BEFORE_NON_ASCII.test(line)) {
            hits.push(`${path.relative(REPO, file)}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    assert.deepEqual(hits, []);
  });

  it("the pattern catches the 2026-12-06 bug and passes its fix", () => {
    assert.ok(UNBRACED_BEFORE_NON_ASCII.test('echo "to become build $TARGET_BUILD…"'));
    assert.ok(!UNBRACED_BEFORE_NON_ASCII.test('echo "to become build ${TARGET_BUILD}…"'));
    assert.ok(!UNBRACED_BEFORE_NON_ASCII.test('echo "$NAME → done"'));
  });
});
