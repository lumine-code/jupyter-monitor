const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");
const etch = require("@lumine-code/etch");

describe("monitor provider replacement", () => {
  let main;
  beforeEach(() => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
  });
  afterEach(() => main.deactivate());

  function provider() {
    return {
      getRunningKernels: () => [],
      getFilesForKernel: () => [],
      observeActiveKernel(callback) {
        callback(null);
        return new Disposable();
      },
      onDidChangeKernels: () => new Disposable(),
    };
  }

  it("keeps the pane bound to a newer provider when the old one detaches", () => {
    const pane = main.deserializeMonitorPane();
    const original = main.consumeJupyterKernel(provider());
    const replacementProvider = provider();
    const replacement = main.consumeJupyterKernel(replacementProvider);
    original.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(pane.component.provider, replacementProvider);
    replacement.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.deepEqual(pane.component.provider.getRunningKernels(), []);
  });

  it("keeps a same-object replacement edge until that edge is disposed", () => {
    const current = provider();
    const pane = main.deserializeMonitorPane();
    const old = main.consumeJupyterKernel(current);
    const replacement = main.consumeJupyterKernel(current);
    old.dispose();
    assert.equal(pane.component.provider, current);
    replacement.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.deepEqual(pane.component.provider.getRunningKernels(), []);
  });

  it("retires old row commands when its provider disappears", async (t) => {
    const kernel = {
      id: "retired-kernel",
      displayName: "Retired",
      executionState: "idle",
      interrupt: t.mock.fn(),
    };
    const service = {
      ...provider(),
      getRunningKernels: () => [kernel],
    };
    const edge = main.consumeJupyterKernel(service);
    const pane = main.deserializeMonitorPane();
    const previous = pane.component;
    etch.updateSync(previous);
    const row = previous.element.querySelector(".monitor-row");
    assert.equal(lumine.commands.canDispatch(row, "jupyter-monitor:interrupt"), true);

    edge.dispose();
    assert.equal(previous.destroyed, true);
    assert.equal(lumine.commands.canDispatch(row, "jupyter-monitor:interrupt"), false);
    await lumine.commands.dispatch(row, "jupyter-monitor:interrupt");
    previous.act((target) => target.interrupt(), { target: row });
    assert.equal(kernel.interrupt.mock.callCount(), 0);
    assert.equal(pane.component.providerAvailable, false);
  });

  it("reveals the pane immediately when the runtime is unavailable", (t) => {
    const request = t.mock.method(lumine.packages, "requestService", async () => true);
    main.toggleFocus();
    const pane = main.deserializeMonitorPane();
    const dock = lumine.workspace.getBottomDock();
    assert.equal(dock.isContentVisible(), true);
    assert.equal(dock.getActivePaneItem(), pane);
    assert.equal(pane.component.providerAvailable, false);
    assert.equal(request.mock.callCount(), 0);
  });

  it("does not create UI after deactivation", (t) => {
    const show = t.mock.method(lumine.workspace, "showDockItem", () => {});
    main.deactivate();
    main.toggleFocus();
    assert.equal(show.mock.callCount(), 0);
  });
});
