const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const lockfile = require("proper-lockfile");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "index.js");
const {
  resolveContextPilotCommand,
} = require(path.join(ROOT, "dist", "core", "command-resolution.js"));

function withTempProject(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contextpilot-cli-ux-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runJson(cwd, args) {
  const result = spawnSync("node", [CLI, "--json", ...args], {
    cwd,
    encoding: "utf8",
  });
  const text = result.stdout || result.stderr;
  return {
    code: result.status,
    json: text.trim() ? (text.trimStart().startsWith('{"type":"start"')
      ? JSON.parse(text.trim().split("\n").at(-1)).result
      : JSON.parse(text)) : undefined,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

test("add accepts an interactive terminal unless --no-input is set", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);

    const ttyCode = `process.stdout.isTTY = true; process.argv = [process.execPath, ${JSON.stringify(CLI)}, ...process.argv.slice(1)]; require(${JSON.stringify(CLI)});`;
    const interactive = spawnSync(process.execPath, ["-e", ttyCode, "--", "add", "missing.md"], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(interactive.status, 1);
    assert.match(interactive.stdout, /Path not found:/);

    const noInput = spawnSync(process.execPath, ["-e", ttyCode, "--", "--no-input", "add", "missing.md"], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(noInput.status, 3);
    assert.match(noInput.stderr, /requires human interaction/);

    const headless = runJson(cwd, ["add", "missing.md"]);
    assert.equal(headless.code, 3);
    assert.equal(headless.json.error, "requires_human");
  });
});

test("command resolution prefers project-local install when available", () => {
  withTempProject((cwd) => {
    const localDist = path.join(
      cwd,
      "node_modules",
      "@async-nguyen",
      "contextpilot",
      "dist",
      "index.js",
    );
    fs.mkdirSync(path.dirname(localDist), { recursive: true });
    fs.writeFileSync(localDist, "", "utf8");

    const resolved = resolveContextPilotCommand(cwd);

    assert.equal(resolved.source, "project-local");
    assert.match(resolved.command, /node ".*node_modules\/@async-nguyen\/contextpilot\/dist\/index\.js"/);
  });
});

test("command resolution falls back to dev-repo execution in this workspace", () => {
  const resolved = resolveContextPilotCommand(ROOT);

  assert.equal(resolved.source, "dev-repo");
  assert.match(resolved.command, /node ".*dist\/index\.js"/);
});

test("start reports actionable setup guidance for uninitialized projects", () => {
  withTempProject((cwd) => {
    const result = runJson(cwd, ["start"]);

    assert.equal(result.code, 0);
    assert.equal(result.json.status, "action_needed");
    assert.equal(result.json.initialized, false);
    assert.match(result.json.suggestedCommand, / setup$/);
    assert.equal(result.json.cliResolution.source, "dev-repo");
  });
});

test("start recommends SRS bootstrap when setup finished but greenfield SRS is missing", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const result = runJson(cwd, ["start"]);

    assert.equal(result.code, 0);
    assert.equal(result.json.initialized, true);
    assert.equal(result.json.status, "action_needed");
    assert.equal(result.json.srs.status, "missing");
    assert.match(result.json.suggestedCommand, /srs bootstrap --json$/);
  });
});

test("status --fast returns lightweight diagnostics and skips heavy sections", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const result = runJson(cwd, ["status", "--fast"]);

    assert.equal(result.json.mode, "fast");
    assert.equal(result.json.diagnostics.mode, "fast");
    assert.ok(result.json.diagnostics.sections.some((s) => s.stage === "discover scan" && s.status === "skipped"));
    assert.ok(result.json.diagnostics.sections.some((s) => s.stage === "rule drift scan" && s.status === "skipped"));
    assert.equal(Array.isArray(result.json.newExternal), true);
  });
});

test("sync --preview reports unchanged files instead of rewriting them", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const result = runJson(cwd, ["sync", "--preview"]);

    assert.equal(result.code, 0);
    assert.equal(result.json.status, "preview");
    assert.equal(result.json.written.length, 0);
    assert.ok(result.json.unchanged.length > 0);
    assert.equal(typeof result.json.sizeSummary.deltaBytes, "number");
  });
});

test("sync emits NDJSON and times out while a state lock is held", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "contextpilot-timeout-"));
  try {
    runJson(cwd, ["setup", "--no-git"]);
    const statePath = path.join(cwd, ".contextpilot", "state.json");
    const release = await lockfile.lock(statePath, { realpath: false });
    try {
      const result = spawnSync("node", [CLI, "--json", "sync", "--timeout", "1"], { cwd, encoding: "utf8", timeout: 10000 });
      const events = result.stdout.trim().split("\n").map(JSON.parse);
      assert.equal(result.status, 1);
      assert.equal(events[0].type, "start");
      assert.equal(events.at(-1).type, "error");
      assert.match(events.at(-1).message, /Timed out/);
      assert.ok(fs.existsSync(events.at(-1).logPath));
    } finally {
      await release();
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("ingest alias points to the canonical command", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const result = spawnSync("node", [CLI, "--json", "ingest", "--path", "docs/srs"], { cwd, encoding: "utf8" });
    assert.match(result.stderr, /contextpilot srs ingest/);
  });
});

test("sync reconciles stale generated metadata without rewriting the artifact", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const config = JSON.parse(fs.readFileSync(path.join(cwd, ".contextpilot", "harness.config.json"), "utf8"));
    const statePath = path.resolve(cwd, config.stateFile);
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const artifact = Object.keys(state.generated)[0];
    state.generated[artifact].hash = "stale-baseline";
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    const beforePreview = fs.readFileSync(statePath, "utf8");

    const preview = runJson(cwd, ["sync", "--preview"]);
    assert.deepEqual(preview.json.written, []);
    assert.deepEqual(preview.json.metadataRefreshed, [path.join(cwd, artifact)]);
    assert.equal(fs.readFileSync(statePath, "utf8"), beforePreview, "preview must not write state");

    const status = runJson(cwd, ["status", "--fast"]);
    assert.equal(status.json.health, "degraded");
    assert.ok(status.json.generatedArtifacts.some((item) => item.path === path.join(cwd, artifact) && item.state === "metadata_stale" && item.action === "refresh_metadata"));

    const diagnosis = runJson(cwd, ["diagnose-drift"]);
    assert.equal(diagnosis.json.health, "degraded");
    assert.ok(diagnosis.json.artifacts.some((item) => item.path === path.join(cwd, artifact) && item.state === "metadata_stale"));

    const synced = runJson(cwd, ["sync"]);
    assert.deepEqual(synced.json.metadataRefreshed, [path.join(cwd, artifact)]);
    assert.equal(runJson(cwd, ["status", "--fast"]).json.health, "healthy");
    assert.equal(runJson(cwd, ["doctor"]).json.artifactHealth, "healthy");
  });
});

test("diagnosis distinguishes missing and content-drifted generated artifacts", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    const state = JSON.parse(fs.readFileSync(path.join(cwd, ".contextpilot", "state.json"), "utf8"));
    const [drifted, missing] = Object.keys(state.generated);
    fs.appendFileSync(path.join(cwd, drifted), "manual edit\n", "utf8");
    fs.rmSync(path.join(cwd, missing));

    const diagnosis = runJson(cwd, ["diagnose-drift"]);
    assert.equal(diagnosis.json.health, "degraded");
    assert.ok(diagnosis.json.artifacts.some((item) => item.path === path.join(cwd, drifted) && item.state === "content_drift"));
    assert.ok(diagnosis.json.artifacts.some((item) => item.path === path.join(cwd, missing) && item.state === "missing"));
    assert.equal(runJson(cwd, ["doctor"]).json.health, "degraded");

    runJson(cwd, ["sync"]);
    assert.equal(runJson(cwd, ["status", "--fast"]).json.health, "healthy");
  });
});

test("impact reports direct, transitive, and test dependents without writing project files", () => {
  withTempProject((cwd) => {
    runJson(cwd, ["setup", "--no-git"]);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(cwd, "src", "b.ts"), "import { a } from './a'; export const b = a;\n");
    fs.writeFileSync(path.join(cwd, "src", "c.ts"), "import { b } from './b'; export const c = b;\n");
    fs.writeFileSync(path.join(cwd, "src", "a.test.ts"), "import { a } from './a'; void a;\n");
    const statePath = path.join(cwd, ".contextpilot", "state.json");
    const before = fs.readFileSync(statePath, "utf8");

    const result = runJson(cwd, ["impact", "--file", "src/a.ts"]);

    assert.equal(result.code, 0);
    assert.deepEqual(result.json.changed, ["src/a.ts"]);
    assert.ok(result.json.directDependents.includes("src/b.ts"));
    assert.ok(result.json.transitiveDependents.includes("src/c.ts"));
    assert.ok(result.json.relatedTests.includes("src/a.test.ts"));
    assert.equal(fs.readFileSync(statePath, "utf8"), before, "impact must be read-only");
  });
});

test("gate precommit fail-opens when ContextPilot is not initialized", () => {
  withTempProject((cwd) => {
    const result = runJson(cwd, ["gate", "precommit"]);

    assert.equal(result.code, 0);
  });
});
