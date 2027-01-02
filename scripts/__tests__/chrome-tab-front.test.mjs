import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  FRONT_TAB_SCRIPT,
  FRONT_TIMEOUT_MS,
  OSASCRIPT,
  bringTabToFront,
} from "../lib/chrome-tab-front.mjs";

// Guards the helper the browser guard's post hook uses to bring the runner's
// tab to the front after resize_window (ADR-0122): the tab id reaches
// osascript only as an argument to a fixed script, a bad id runs nothing, the
// script never launches or activates Chrome, every outcome maps to one result,
// and nothing ever throws. execFileSync is stubbed, so no test runs osascript.

// A stub execFileSync that records each call and answers with `respond`.
function stub(respond = () => "fronted\n") {
  const calls = [];
  const execFileSync = (file, args, opts) => {
    calls.push({ file, args, opts });
    return respond(file, args, opts);
  };
  return { calls, execFileSync };
}

function failWith(fields) {
  return () => {
    throw Object.assign(new Error(fields.message ?? "Command failed"), fields);
  };
}

describe("bringTabToFront: what runs", () => {
  it("runs /usr/bin/osascript with the fixed script and the tab id as its only argument", () => {
    const { calls, execFileSync } = stub();
    assert.deepEqual(bringTabToFront(1264169916, { execFileSync }), {
      ok: true,
      result: "fronted",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "/usr/bin/osascript");
    assert.equal(OSASCRIPT, "/usr/bin/osascript");
    assert.deepEqual(calls[0].args, ["-e", FRONT_TAB_SCRIPT, "1264169916"]);
  });

  it("keeps the script text the same for every id and never puts the id in it", () => {
    const { calls, execFileSync } = stub();
    for (const id of [1, 42, "1264169910", 9007199254740991]) {
      bringTabToFront(id, { execFileSync });
    }
    assert.equal(calls.length, 4);
    for (const c of calls) {
      assert.equal(c.args.length, 3);
      assert.equal(c.args[0], "-e");
      assert.equal(c.args[1], FRONT_TAB_SCRIPT);
    }
    assert.deepEqual(
      calls.map((c) => c.args[2]),
      ["1", "42", "1264169910", "9007199254740991"],
    );
    assert.doesNotMatch(FRONT_TAB_SCRIPT, /[0-9]{2,}/);
  });

  it("treats a number and its digit string alike", () => {
    const { calls, execFileSync } = stub();
    bringTabToFront(4242, { execFileSync });
    bringTabToFront("4242", { execFileSync });
    assert.deepEqual(calls[0].args, calls[1].args);
  });

  it("passes a 5-second timeout, utf8 output and no stdin by default", () => {
    const { calls, execFileSync } = stub();
    bringTabToFront(7, { execFileSync });
    assert.equal(FRONT_TIMEOUT_MS, 5000);
    assert.equal(calls[0].opts.timeout, 5000);
    assert.equal(calls[0].opts.encoding, "utf8");
    assert.deepEqual(calls[0].opts.stdio, ["ignore", "pipe", "pipe"]);
  });

  it("uses a given timeoutMs, and the default for one that isn't a positive integer", () => {
    const { calls, execFileSync } = stub();
    bringTabToFront(7, { execFileSync, timeoutMs: 1234 });
    bringTabToFront(7, { execFileSync, timeoutMs: 0 });
    bringTabToFront(7, { execFileSync, timeoutMs: "9" });
    assert.deepEqual(
      calls.map((c) => c.opts.timeout),
      [1234, 5000, 5000],
    );
  });

  it("refuses an id that isn't 1-16 digits without running anything", () => {
    const { calls, execFileSync } = stub();
    const bad = [
      "",
      "abc",
      "12a",
      "-1",
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      "12345678901234567",
      "9999999999999999",
      " 42",
      "42\n",
      "4 2",
      "0x1F",
      "1e3",
      '42; do shell script "id"',
      null,
      undefined,
      true,
      {},
      [42],
      42n,
      Symbol("42"),
    ];
    for (const id of bad) {
      assert.deepEqual(
        bringTabToFront(id, { execFileSync }),
        { ok: false, reason: "osascript-failed" },
        `id ${String(id)}`,
      );
    }
    assert.equal(calls.length, 0);
  });
});

describe("FRONT_TAB_SCRIPT", () => {
  it("reads the id from argv and compares ids as numbers", () => {
    assert.match(FRONT_TAB_SCRIPT, /^on run argv\n/);
    assert.match(FRONT_TAB_SCRIPT, /set wanted to \(item 1 of argv\) as number/);
    assert.match(FRONT_TAB_SCRIPT, /\(\(item i of ids\) as number\) = wanted/);
  });

  it("does nothing unless Chrome is already running, and never activates or launches it", () => {
    const running = FRONT_TAB_SCRIPT.indexOf('if application "Google Chrome" is running then');
    const tell = FRONT_TAB_SCRIPT.indexOf('tell application "Google Chrome"');
    assert.ok(running >= 0, "checks that Chrome is running");
    assert.ok(tell > running, "talks to Chrome only inside the running check");
    assert.doesNotMatch(FRONT_TAB_SCRIPT, /activate|launch|reopen|\bopen\b/i);
    assert.match(FRONT_TAB_SCRIPT, /return "chrome-not-running"/);
  });

  it("changes nothing but the active tab index of the window holding the tab", () => {
    const sets = FRONT_TAB_SCRIPT.match(/\bset [a-z ]+? (?:of \w+ )?to\b/g);
    assert.deepEqual(sets, [
      "set wanted to",
      "set ids to",
      "set hit to",
      "set hit to",
      "set active tab index of w to",
    ]);
    assert.doesNotMatch(FRONT_TAB_SCRIPT, /\b(close|delete|make|execute|do shell script|URL)\b/i);
  });
});

describe("bringTabToFront: results", () => {
  for (const result of ["fronted", "not-found", "chrome-not-running"]) {
    it(`maps "${result}" on stdout to { ok: true, result: "${result}" }`, () => {
      const { execFileSync } = stub(() => `${result}\n`);
      assert.deepEqual(bringTabToFront(5, { execFileSync }), { ok: true, result });
    });
  }

  it("reads a Buffer from an execFileSync that ignores encoding", () => {
    const { execFileSync } = stub(() => Buffer.from("not-found\n"));
    assert.deepEqual(bringTabToFront(5, { execFileSync }), { ok: true, result: "not-found" });
  });

  for (const out of ["", "yes", "fronted extra", "FRONTED", null, undefined, 42]) {
    it(`treats unexpected stdout ${JSON.stringify(out)} as osascript-failed`, () => {
      const { execFileSync } = stub(() => out);
      assert.deepEqual(bringTabToFront(5, { execFileSync }), {
        ok: false,
        reason: "osascript-failed",
      });
    });
  }

  it("maps error -1743 to automation-denied", () => {
    const stderr =
      "0:300: execution error: Not authorized to send Apple events to Google Chrome. (-1743)\n";
    for (const fields of [
      { status: 1, stderr },
      { status: 1, stderr: Buffer.from(stderr) },
      { status: 1, message: `Command failed: /usr/bin/osascript\n${stderr}` },
    ]) {
      const { execFileSync } = stub(failWith(fields));
      assert.deepEqual(bringTabToFront(5, { execFileSync }), {
        ok: false,
        reason: "automation-denied",
      });
    }
  });

  it("maps a killed or timed-out osascript to timeout", () => {
    for (const fields of [
      { code: "ETIMEDOUT", signal: "SIGTERM", status: null },
      { killed: true },
      { signal: "SIGKILL", status: null },
    ]) {
      const { execFileSync } = stub(failWith(fields));
      assert.deepEqual(bringTabToFront(5, { execFileSync }), { ok: false, reason: "timeout" });
    }
  });

  it("maps any other failure to osascript-failed", () => {
    for (const fields of [
      { status: 1, stderr: "0:12: syntax error: Expected end of line. (-2741)\n" },
      { code: "ENOENT", message: "spawnSync /usr/bin/osascript ENOENT" },
      { status: 1, stderr: "error -17430" },
      { status: 1 },
    ]) {
      const { execFileSync } = stub(failWith(fields));
      assert.deepEqual(bringTabToFront(5, { execFileSync }), {
        ok: false,
        reason: "osascript-failed",
      });
    }
  });
});

describe("bringTabToFront: never throws", () => {
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error("getter blew up");
      },
    },
  );
  const odd = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "boom"],
    ["a number", 42],
    ["an object whose every property throws", hostile],
  ];
  for (const [label, value] of odd) {
    it(`returns osascript-failed when execFileSync throws ${label}`, () => {
      const execFileSync = () => {
        throw value;
      };
      assert.deepEqual(bringTabToFront(5, { execFileSync }), {
        ok: false,
        reason: "osascript-failed",
      });
    });
  }

  it("returns osascript-failed when stdout can't be read as text", () => {
    const execFileSync = () => ({
      toString() {
        throw new Error("no text");
      },
    });
    assert.deepEqual(bringTabToFront(5, { execFileSync }), {
      ok: false,
      reason: "osascript-failed",
    });
  });

  it("returns osascript-failed when execFileSync isn't a function", () => {
    assert.deepEqual(bringTabToFront(5, { execFileSync: 42 }), {
      ok: false,
      reason: "osascript-failed",
    });
  });

  it("works with no options object at all for a refused id", () => {
    assert.deepEqual(bringTabToFront("nope"), { ok: false, reason: "osascript-failed" });
  });
});
