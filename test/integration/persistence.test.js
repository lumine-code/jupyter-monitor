const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const etch = require("@lumine-code/etch");
const manifest = require("../../package.json");
let main;
const { MONITOR_URI } = require("../../lib/utils");
let MonitorPane;

const DESERIALIZER = "jupyter-monitor/MonitorPane";
const STATE = { deserializer: DESERIALIZER };

function fakeProvider() {
  const kernel = {
    id: "kernel-python",
    displayName: "Python 3",
    executionState: "idle",
    executionCount: 0,
    kernelSpec: {},
    onDidChangeStatus: () => ({ dispose() {} }),
  };
  return {
    kernel,
    getRunningKernels: () => [kernel],
    getFilesForKernel: () => [],
    observeActiveKernel(callback) {
      callback(kernel);
      return { dispose() {} };
    },
    onDidChangeKernels: () => ({ dispose() {} }),
  };
}

describe("jupyter monitor pane persistence", () => {
  let loadedPackage = null;
  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("jupyter-monitor"))
      await lumine.packages.unloadPackage("jupyter-monitor");
    main = require("../../lib/main");
    MonitorPane = require("../../lib/monitor-pane");
  });

  afterEach(async () => {
    if (loadedPackage && lumine.packages.isPackageActive(loadedPackage.name)) {
      await lumine.packages.deactivatePackage(loadedPackage.name);
    } else {
      main.deactivate();
    }
    if (loadedPackage && lumine.packages.isPackageLoaded(loadedPackage.name)) {
      await lumine.packages.unloadPackage(loadedPackage.name);
    }
    loadedPackage = null;
  });

  it("declares the namespaced deserializer and serializes only its identity", () => {
    assert.deepEqual(manifest.deserializers, {
      [DESERIALIZER]: "deserializeMonitorPane",
    });

    main.initialize();
    const restored = main.deserializeMonitorPane();

    assert.deepEqual(restored.serialize(), STATE);
    assert.equal(restored.getDefaultLocation(), "bottom");
    assert.deepEqual(restored.getAllowedLocations(), ["bottom"]);
  });

  it("round-trips through the manifest-registered proxy before activation", (t) => {
    const source = new MonitorPane();
    const state = source.serialize();
    source.destroy();

    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));

    const restored = lumine.deserializers.deserialize(state);

    assert.ok(restored);
    assert.deepEqual(restored.serialize(), state);
    assert.equal(lumine.deserializers.deserialize(restored.serialize()), restored);
    assert.equal(loadedPackage.mainInitialized, true);
    assert.equal(loadedPackage.mainActivated, false);
  });

  it("keeps the restored singleton through activation and recreates it after close", async () => {
    main.initialize();
    const restored = main.deserializeMonitorPane();

    main.activate();
    const opened = await lumine.workspace.open(MONITOR_URI, { searchAllPanes: true });

    assert.equal(opened, restored);
    assert.equal(
      lumine.workspace.getPaneItems().filter((item) => item.getURI?.() === MONITOR_URI).length,
      1,
    );

    restored.destroy();
    const reopened = main.deserializeMonitorPane();
    assert.notEqual(reopened, restored);
  });

  it("restores an empty shell synchronously and swaps in a late provider", async () => {
    main.initialize();
    const restored = main.deserializeMonitorPane();
    const emptyComponent = restored.component;
    etch.updateSync(emptyComponent);

    assert.equal(emptyComponent.element.querySelectorAll(".monitor-row").length, 0);
    assert.equal(
      emptyComponent.element.querySelector(".panel-empty-state li").textContent,
      "Kernel service unavailable",
    );

    main.activate();
    assert.equal(await lumine.workspace.open(MONITOR_URI, { searchAllPanes: true }), restored);
    const provider = fakeProvider();
    const service = main.consumeJupyterKernel(provider);
    etch.updateSync(restored.component);

    assert.notEqual(restored.component, emptyComponent);
    assert.equal(restored.component.provider, provider);
    assert.equal(restored.component.element.querySelectorAll(".monitor-row").length, 1);
    assert.equal(restored.component.element.querySelector(".panel-empty-state"), null);

    service.dispose();
    assert.notEqual(restored.destroyed, true);
    assert.ok(lumine.workspace.getPaneItems().includes(restored));
    assert.deepEqual(restored.component.provider.getRunningKernels(), []);
    etch.updateSync(restored.component);
    assert.equal(
      restored.component.element.querySelector(".panel-empty-state li").textContent,
      "Kernel service unavailable",
    );
  });

  it("opens a real empty table while a provider is unavailable", async () => {
    main.activate();
    const opened = await lumine.workspace.open(MONITOR_URI, { searchAllPanes: true });
    assert.ok(opened);
    assert.deepEqual(opened.serialize(), STATE);
    assert.deepEqual(opened.component.provider.getRunningKernels(), []);
  });

  it("renders hidden kernel changes once with the latest files when the dock returns", async (t) => {
    const provider = fakeProvider();
    let update;
    provider.onDidChangeKernels = (callback) => {
      update = callback;
      return { dispose() {} };
    };
    let path = "old.py";
    provider.getFilesForKernel = t.mock.fn(() => [path]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    const item = new MonitorPane(provider);
    t.after(() => item.destroy());
    const workspace = lumine.workspace;
    workspace.showDockItem(item);
    const link = () => item.element.querySelector(".monitor-files a")?.textContent;
    await globalThis.waitForFrames(() => link() === "old.py");
    workspace.hide(item);
    provider.getFilesForKernel.mock.resetCalls();
    for (path of ["a.py", "b.py", "c.py"]) {
      update();
      await new Promise(requestAnimationFrame);
    }
    assert.equal(provider.getFilesForKernel.mock.callCount(), 0);
    workspace.showDockItem(item);
    assert.equal(link(), "c.py");
    assert.equal(provider.getFilesForKernel.mock.callCount(), 1);
  });
});
