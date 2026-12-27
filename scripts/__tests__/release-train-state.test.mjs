import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  statSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TRAIN_STATE_PATH,
  TRAIN_STATES,
  emptyTrainState,
  emptyTrain,
  normaliseTrainState,
  loadTrainState,
  saveTrainState,
  withTrainLock,
  trainLockPath,
  REAP_GUARD_STALE_MS,
} from "../lib/release-train-state.mjs";
import { DEFAULT_RELEASE_TRAIN_STATE_PATH } from "../lib/github-sync.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Every temp dir a test makes, removed once the file's tests are done (the
// live-holder fixture's lock dir included).
const made = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "release-train-state-"));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("release-train-state: shape", () => {
  it("lives at logs/release-train.json under the repo root, the path the support pipeline reads", () => {
    assert.equal(DEFAULT_TRAIN_STATE_PATH, resolve(HERE, "..", "..", "logs", "release-train.json"));
    assert.equal(DEFAULT_TRAIN_STATE_PATH, DEFAULT_RELEASE_TRAIN_STATE_PATH);
  });

  it("starts off, unbootstrapped and without a train", () => {
    const s = emptyTrainState();
    assert.equal(s.version, 1);
    assert.equal(s.enabled, false);
    assert.equal(s.bootstrapped, false);
    assert.equal(s.train, null);
    assert.deepEqual(s.rollouts, []);
    assert.equal(s.pendingBump, null);
    assert.deepEqual(s.history, []);
    assert.deepEqual(s.lastProd.web, { sha: null, deploymentId: null, at: null });
    assert.deepEqual(s.lastProd.mobile, {
      version: null,
      sha: null,
      iosBuild: null,
      androidVersionCode: null,
      at: null,
    });
    assert.deepEqual(s.lastProd.desktop, { version: null, sha: null, macosBuild: null, at: null });
  });

  it("opens a train collecting, with every pinned key", () => {
    const t = emptyTrain({ issue: 7, itemId: "I", openedAt: "2026-11-28T00:00:00.000Z" });
    assert.equal(t.state, "collecting");
    for (const k of [
      "id",
      "issue",
      "itemId",
      "openedAt",
      "state",
      "blockedFrom",
      "blockedReason",
      "cutSha",
      "cutAt",
      "platforms",
      "versions",
      "bump",
      "lanes",
      "candidates",
      "cards",
      "supportIssues",
      "migrations",
      "hostedConfig",
      "hostedConfigHash",
      "hostedConfigPrs",
      "gateLabels",
      "shownCoverage",
      "armedAt",
      "approval",
      "stores",
      "markers",
    ]) {
      assert.ok(Object.hasOwn(t, k), `train.${k}`);
    }
    assert.equal(t.id, null, "an id only when the orchestrator opens a train");
    assert.equal(emptyTrain({ id: "ab12cd34" }).id, "ab12cd34");
    assert.deepEqual(t.gateLabels, {});
    assert.deepEqual(t.candidates, { ios: null, android: null, macos: null, web: null });
    assert.deepEqual(t.stores, { ios: null, macos: null, android: null, web: null });
    assert.deepEqual(TRAIN_STATES, [
      "collecting",
      "bumping",
      "building",
      "ready",
      "releasing",
      "blocked",
    ]);
  });
});

describe("release-train-state: normalise", () => {
  it("keeps unknown keys at the top, in lastProd and in the train", () => {
    const s = normaliseTrainState({
      enabled: true,
      future: { x: 1 },
      lastProd: { web: { sha: "a", extra: 2 }, newApp: {} },
      train: { issue: 5, state: "ready", someNewField: "kept", candidates: { ios: { build: 1 } } },
    });
    assert.deepEqual(s.future, { x: 1 });
    assert.equal(s.lastProd.web.extra, 2);
    assert.equal(s.lastProd.web.deploymentId, null);
    assert.deepEqual(s.lastProd.newApp, {});
    assert.equal(s.train.someNewField, "kept");
    assert.equal(s.train.state, "ready");
    assert.deepEqual(s.train.candidates.ios, { build: 1 });
    assert.equal(s.train.candidates.web, null);
  });

  it("only a literal true turns enabled / bootstrapped on", () => {
    assert.equal(normaliseTrainState({ enabled: "true", bootstrapped: 1 }).enabled, false);
    assert.equal(normaliseTrainState({ enabled: "true", bootstrapped: 1 }).bootstrapped, false);
    assert.equal(normaliseTrainState({ enabled: true, bootstrapped: true }).enabled, true);
  });

  it("repairs bad types and an unknown state", () => {
    const s = normaliseTrainState({
      rollouts: "x",
      ops: [1, { id: "1" }],
      train: { state: "weird", gateLabels: "x" },
    });
    assert.deepEqual(s.rollouts, []);
    assert.deepEqual(s.ops, [{ id: "1" }]);
    assert.equal(s.train.state, "collecting");
    assert.deepEqual(s.train.gateLabels, {});
    const kept = normaliseTrainState({
      train: {
        id: "ab12cd34",
        gateLabels: { "prod-migrated": { covers: "h", at: "t" } },
        shownCoverage: { "prod-migrated": "h" },
      },
    }).train;
    assert.equal(kept.id, "ab12cd34", "a train keeps its marker id across loads");
    assert.deepEqual(kept.gateLabels, { "prod-migrated": { covers: "h", at: "t" } });
    assert.deepEqual(kept.shownCoverage, { "prod-migrated": "h" });
    assert.deepEqual(
      normaliseTrainState({ train: { shownCoverage: "x" } }).train.shownCoverage,
      {},
    );
    assert.deepEqual(normaliseTrainState(null), emptyTrainState());
    assert.deepEqual(normaliseTrainState([]), emptyTrainState());
  });
});

describe("release-train-state: load / save", () => {
  it("loads a missing file as the empty state", async () => {
    const dir = tmp();
    assert.deepEqual(await loadTrainState(join(dir, "nope.json")), emptyTrainState());
  });

  it("refuses a corrupt file instead of starting over", async () => {
    const dir = tmp();
    for (const [i, body] of ["{not json", "  \n", "", "null", "[]", "42", '"x"'].entries()) {
      const f = join(dir, `bad-${i}.json`);
      writeFileSync(f, body);
      await assert.rejects(() => loadTrainState(f), `refuses ${JSON.stringify(body)}`);
    }
  });

  it("saves atomically with mode 600 and round-trips", async () => {
    const dir = tmp();
    const file = join(dir, "logs", "release-train.json");
    const s = emptyTrainState();
    s.enabled = true;
    s.unknown = "kept";
    await saveTrainState(s, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(dir, "logs")), ["release-train.json"], "no temp file left");
    const back = await loadTrainState(file);
    assert.equal(back.enabled, true);
    assert.equal(back.unknown, "kept");
    assert.ok(readFileSync(file, "utf8").endsWith("\n"));
  });
});

describe("release-train-state: withTrainLock", () => {
  it("runs fn under the lock and removes it afterwards, also when fn throws", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const seen = await withTrainLock(async () => existsSync(trainLockPath(file)), { file });
    assert.equal(seen, true);
    assert.equal(existsSync(trainLockPath(file)), false);
    await assert.rejects(() =>
      withTrainLock(
        async () => {
          throw new Error("boom");
        },
        { file },
      ),
    );
    assert.equal(existsSync(trainLockPath(file)), false);
  });

  it("refuses while a live holder has it, after waitMs", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    mkdirSync(trainLockPath(file));
    writeFileSync(join(trainLockPath(file), "pid"), `${process.pid}\n`);
    await assert.rejects(
      () => withTrainLock(async () => "never", { file, waitMs: 50, pollMs: 10, pid: 999999 }),
      /busy/,
    );
    assert.ok(existsSync(trainLockPath(file)), "a live holder's lock is never taken");
  });

  it("reaps a lock whose holder is dead", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    mkdirSync(trainLockPath(file));
    writeFileSync(join(trainLockPath(file), "pid"), "424242\n");
    const r = await withTrainLock(async () => "ran", {
      file,
      waitMs: 50,
      isPidAlive: (p) => p !== 424242,
    });
    assert.equal(r, "ran");
  });

  it("reaps a pid-less lock only once it is older than staleMs", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    mkdirSync(trainLockPath(file));
    const born = statSync(trainLockPath(file)).mtimeMs;
    let t = born + 1000;
    await assert.rejects(() =>
      withTrainLock(async () => "x", { file, waitMs: 30, pollMs: 5, now: () => (t += 5) }),
    );
    const r = await withTrainLock(async () => "ran", {
      file,
      waitMs: 30,
      staleMs: 5000,
      now: () => born + 60_000,
    });
    assert.equal(r, "ran");
  });

  it("fails with the real error when the lock path can't be stat'ed", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    // A self-loop: mkdir reports EEXIST, stat reports ELOOP.
    symlinkSync("release-train.json.lock", trainLockPath(file));
    await assert.rejects(
      () => withTrainLock(async () => "never", { file, waitMs: 30, pollMs: 5 }),
      {
        code: "ELOOP",
      },
    );
    assert.equal(existsSync(`${trainLockPath(file)}.reap`), false);
  });

  it("never reaps an old lock whose pid can't be read", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const lock = trainLockPath(file);
    mkdirSync(lock);
    mkdirSync(join(lock, "pid")); // reading it fails with EISDIR, not ENOENT
    const born = statSync(lock).mtimeMs;
    let t = born + 60_000;
    await assert.rejects(
      () =>
        withTrainLock(async () => "x", {
          file,
          staleMs: 5000,
          waitMs: 30,
          pollMs: 5,
          now: () => (t += 5),
        }),
      /busy/,
    );
    assert.ok(existsSync(join(lock, "pid")));
  });

  it("removes its own lock dir when the pid write fails", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    await assert.rejects(
      () =>
        withTrainLock(async () => "never", {
          file,
          writePid: () => {
            throw Object.assign(new Error("no space"), { code: "ENOSPC" });
          },
        }),
      { code: "ENOSPC" },
    );
    assert.equal(existsSync(trainLockPath(file)), false);
    assert.equal(await withTrainLock(async () => "ran", { file, waitMs: 30, pollMs: 5 }), "ran");
  });

  it("never deletes a lock taken after its own stale verdict", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const lock = trainLockPath(file);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "424242\n");
    const LIVE = 515151;
    let swapped = false;
    // Between B's "424242 is dead" verdict and B's reap, another contender
    // reaps that lock and takes it with a live pid.
    const isPidAlive = (p) => {
      if (p === 424242 && !swapped) {
        swapped = true;
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
        writeFileSync(join(lock, "pid"), `${LIVE}\n`);
        return false;
      }
      return p === LIVE;
    };
    await assert.rejects(
      () =>
        withTrainLock(async () => "B ran", {
          file,
          waitMs: 30,
          pollMs: 5,
          isPidAlive,
          pid: 616161,
        }),
      /busy/,
    );
    assert.equal(readFileSync(join(lock, "pid"), "utf8").trim(), String(LIVE), "left alone");
    assert.equal(existsSync(`${lock}.reap`), false, "the reap guard is released");
  });

  it("two contenders of one dead holder never run at once", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const lock = trainLockPath(file);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "424242\n");
    const A = 515151;
    const B = 616161;
    const alive = (p) => p === A || p === B;
    let inside = 0;
    let overlap = false;
    const order = [];
    const body = (name, ms) => async () => {
      inside++;
      if (inside > 1) overlap = true;
      order.push(`${name}-in`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${name}-out`);
      inside--;
    };
    // A reaps the dead lock and takes it while B is still deciding that the
    // same dead lock is stale.
    let a = null;
    const bIsPidAlive = (p) => {
      if (p === 424242 && !a) {
        a = withTrainLock(body("a", 40), { file, pid: A, isPidAlive: alive });
      }
      return alive(p);
    };
    const b = withTrainLock(body("b", 1), { file, pid: B, pollMs: 5, isPidAlive: bIsPidAlive });
    assert.ok(a, "A started inside B's stale check");
    await Promise.all([a, b]);
    assert.equal(overlap, false);
    assert.deepEqual(order, ["a-in", "a-out", "b-in", "b-out"]);
    assert.equal(existsSync(lock), false);
  });

  it("waits out a live reap guard, and removes one a dead reaper left behind", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const lock = trainLockPath(file);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "424242\n");
    mkdirSync(`${lock}.reap`);
    const isPidAlive = (p) => p !== 424242;
    await assert.rejects(
      () => withTrainLock(async () => "x", { file, waitMs: 30, pollMs: 5, isPidAlive }),
      /busy/,
      "another reaper is at it: no second reap",
    );
    assert.equal(readFileSync(join(lock, "pid"), "utf8").trim(), "424242");
    let t = statSync(`${lock}.reap`).mtimeMs + REAP_GUARD_STALE_MS + 1000;
    const r = await withTrainLock(async () => "ran", {
      file,
      waitMs: 30,
      pollMs: 5,
      isPidAlive,
      now: () => (t += 1),
    });
    assert.equal(r, "ran");
    assert.equal(existsSync(`${lock}.reap`), false);
    assert.equal(existsSync(lock), false);
  });

  it("serialises two holders", async () => {
    const dir = tmp();
    const file = join(dir, "release-train.json");
    const order = [];
    const a = withTrainLock(
      async () => {
        order.push("a-in");
        await new Promise((r) => setTimeout(r, 60));
        order.push("a-out");
      },
      { file, pid: process.pid },
    );
    await new Promise((r) => setTimeout(r, 5));
    const b = withTrainLock(
      async () => {
        order.push("b-in");
      },
      { file, pid: process.pid + 100000, pollMs: 10 },
    );
    await Promise.all([a, b]);
    assert.deepEqual(order, ["a-in", "a-out", "b-in"]);
  });
});
