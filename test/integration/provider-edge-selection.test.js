const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable } = require("lumine");

describe("Monitor surviving provider connections", () => {
  let leases, pane;
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    leases = [];
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-monitor");
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    pane?.destroy();
    if (lumine.packages.isPackageLoaded("jupyter-monitor"))
      await lumine.packages.unloadPackage("jupyter-monitor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });
  function provider(t, name) {
    const kernel = {
      id: "owned-" + name,
      displayName: name,
      executionState: "idle",
      kernelSpec: {},
      interrupt: t.mock.fn(async () => {}),
    };
    return {
      kernel,
      getRunningKernels: () => [kernel],
      getFilesForKernel: () => [],
      observeActiveKernel(callback) {
        callback(kernel);
        return new Disposable();
      },
      onDidChangeKernels: () => new Disposable(),
    };
  }
  function provide(service) {
    const lease = lumine.packages.serviceHub.provide("jupyter.kernel", "1.0.0", service);
    leases.push(lease);
    return lease;
  }
  async function open() {
    pane = await lumine.workspace.open("lumine://jupyter-monitor", { searchAllPanes: true });
    await flush();
  }
  const flush = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function interrupt(service) {
    assert.equal(
      pane.element.querySelector(".monitor-kernel")?.textContent,
      service.kernel.displayName,
    );
    await lumine.commands.dispatch(pane.getFocusTarget(), "jupyter-monitor:interrupt");
    assert.equal(service.kernel.interrupt.mock.callCount(), 1);
  }
  it("keeps a shared provider's row and command after its newest connection retires", async (t) => {
    const service = provider(t, "shared");
    const watchActive = t.mock.method(service, "observeActiveKernel");
    provide(service);
    const latest = provide(service);
    await open();
    latest.dispose();
    await flush();
    assert.equal(watchActive.mock.callCount(), 1);
    await interrupt(service);
  });
  it("restores the surviving provider's row and command when its replacement retires", async (t) => {
    const a = provider(t, "original"),
      b = provider(t, "replacement");
    provide(a);
    const replacement = provide(b);
    await open();
    replacement.dispose();
    await flush();
    await interrupt(a);
    assert.equal(b.kernel.interrupt.mock.callCount(), 0);
  });
  it("rejects the retiring row during earlier activation cleanup and binds the surviving row", async (t) => {
    const surviving = provider(t, "surviving");
    const retiring = provider(t, "retiring");
    const disconnectActive = t.mock.fn();
    const disconnectList = t.mock.fn();
    const disconnectStatus = t.mock.fn();
    retiring.getFilesForKernel = () => ["C:/owned/monitor-retired.py"];
    let activeChanged, listChanged, statusChanged;
    retiring.observeActiveKernel = (callback) => {
      activeChanged = callback;
      callback(retiring.kernel);
      return new Disposable(disconnectActive);
    };
    retiring.onDidChangeKernels = (callback) => {
      listChanged = callback;
      return new Disposable(disconnectList);
    };
    retiring.kernel.onDidChangeStatus = (callback) => {
      statusChanged = callback;
      return new Disposable(disconnectStatus);
    };
    const running = t.mock.method(retiring, "getRunningKernels");
    provide(surviving);
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    let row, available, command;
    leases.push(
      hub.consume(
        "spec.before-monitor-kernel",
        "1.0.0",
        () =>
          new Disposable(() => {
            if (!row) return;
            activeChanged(null);
            listChanged();
            statusChanged();
            row.querySelector("a").click();
            available = lumine.commands.canDispatch(row, "jupyter-monitor:interrupt");
            command = lumine.commands.dispatch(row, "jupyter-monitor:interrupt");
          }),
      ),
      publications.registrations,
    );
    hub.provideForActivation("spec.before-monitor-kernel", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.kernel", { "1.0.0": retiring }, publications);
    await open();
    row = pane.element.querySelector(".monitor-row.current");
    assert.equal(row?.querySelector(".monitor-kernel")?.textContent, "retiring");
    pane.focus();
    const openSource = t.mock.method(lumine.workspace, "open", async () => {});
    running.mock.resetCalls();

    publications.registrations.dispose();
    await command;

    assert.equal(available, false);
    assert.equal(running.mock.callCount(), 0);
    assert.equal(openSource.mock.callCount(), 0);
    assert.equal(retiring.kernel.interrupt.mock.callCount(), 0);
    assert.equal(disconnectActive.mock.callCount(), 1);
    assert.equal(disconnectList.mock.callCount(), 1);
    assert.equal(disconnectStatus.mock.callCount(), 1);
    await flush();
    assert.equal(pane.element.ownerDocument.activeElement, pane.getFocusTarget());
    await interrupt(surviving);
  });
  it("keeps a newer view when it connects during the previous provider's subscription", async (t) => {
    provide(provider(t, "initial"));
    await open();
    const intermediate = provider(t, "intermediate");
    const final = provider(t, "final");
    const disconnect = t.mock.fn();
    const watchIntermediate = t.mock.method(intermediate, "onDidChangeKernels");
    let newest;
    intermediate.observeActiveKernel = (callback) => {
      newest ??= provide(final);
      callback(intermediate.kernel);
      return new Disposable(disconnect);
    };

    provide(intermediate);
    await flush();

    assert.equal(pane.component.provider, final);
    assert.equal(disconnect.mock.callCount(), 1);
    assert.equal(watchIntermediate.mock.callCount(), 0);
    await interrupt(final);
    newest.dispose();
    await flush();
    await interrupt(intermediate);
  });
  it("keeps the ordinary latest live provider as the command target", async (t) => {
    const a = provider(t, "original"),
      b = provider(t, "replacement");
    const first = provide(a);
    provide(b);
    await open();
    first.dispose();
    await flush();
    await interrupt(b);
    assert.equal(a.kernel.interrupt.mock.callCount(), 0);
  });
});
