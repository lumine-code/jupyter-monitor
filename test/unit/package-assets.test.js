const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");

describe("monitor package ownership", () => {
  it("keeps the canonical description in its own manifest and README", () => {
    const manifest = require("../../package.json");
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    assert.equal(readme.split(/\r?\n/)[2], manifest.description);
    assert.ok(!readme.includes("repository is retired"));
    assert.ok(manifest.specPackages.includes("jupyter-repl"));
    assert.equal(
      manifest.consumedServices["jupyter.kernel"].versions["^1.0.0"],
      "consumeJupyterKernel",
    );
    assert.equal(manifest.consumedServices["jupyter.kernel"].activation, undefined);
  });

  it("owns its reveal command and keeps table actions local", () => {
    const keymap = JSON.parse(fs.readFileSync(path.join(root, "keymaps/main.json"), "utf8"));
    assert.deepEqual(keymap["lumine-workspace"], { "alt-j m": "jupyter-monitor:toggle-focus" });
    assert.equal(keymap[".jupyter-monitor .monitor-wrapper"].i, "jupyter-monitor:interrupt");
    assert.equal(keymap[".jupyter-monitor .monitor-wrapper"].r, "jupyter-monitor:restart");
    assert.equal(keymap[".jupyter-monitor .monitor-wrapper"].s, "jupyter-monitor:shutdown");
  });
});
