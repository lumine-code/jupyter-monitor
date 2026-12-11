const { CompositeDisposable, Disposable } = require("lumine");

describe("Monitor surviving provider connections", () => {
  let leases, pane;
  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    spyOn(lumine.clipboard, "write");
    leases = [];
    jasmine.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-monitor");
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    pane?.destroy();
    if (lumine.packages.isPackageLoaded("jupyter-monitor"))
      await lumine.packages.unloadPackage("jupyter-monitor");
    await lumine.fileWatchClient.settlePendingTeardown();
  });
  function provider(name) {
    const kernel = {
      id: "owned-" + name,
      displayName: name,
      executionState: "idle",
      kernelSpec: {},
      interrupt: jasmine.createSpy("interrupt " + name).and.resolveTo(),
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
    expect(pane.element.querySelector(".monitor-kernel")?.textContent).toBe(
      service.kernel.displayName,
    );
    await lumine.commands.dispatch(pane.getFocusTarget(), "jupyter-monitor:interrupt");
    expect(service.kernel.interrupt).toHaveBeenCalledTimes(1);
  }
  it("keeps a shared provider's row and command after its newest connection retires", async () => {
    const service = provider("shared");
    const watchActive = spyOn(service, "observeActiveKernel").and.callThrough();
    provide(service);
    const latest = provide(service);
    await open();
    latest.dispose();
    await flush();
    expect(watchActive).toHaveBeenCalledTimes(1);
    await interrupt(service);
  });
  it("restores the surviving provider's row and command when its replacement retires", async () => {
    const a = provider("original"),
      b = provider("replacement");
    provide(a);
    const replacement = provide(b);
    await open();
    replacement.dispose();
    await flush();
    await interrupt(a);
    expect(b.kernel.interrupt).not.toHaveBeenCalled();
  });
  it("rejects the retiring row during earlier activation cleanup and binds the surviving row", async () => {
    const surviving = provider("surviving");
    const retiring = provider("retiring");
    const disconnectActive = jasmine.createSpy("disconnect active kernel");
    const disconnectList = jasmine.createSpy("disconnect kernel list");
    const disconnectStatus = jasmine.createSpy("disconnect kernel status");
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
    const running = spyOn(retiring, "getRunningKernels").and.callThrough();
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
    expect(row?.querySelector(".monitor-kernel")?.textContent).toBe("retiring");
    pane.focus();
    const openSource = spyOn(lumine.workspace, "open").and.resolveTo();
    running.calls.reset();

    publications.registrations.dispose();
    await command;

    expect(available).toBeFalse();
    expect(running).not.toHaveBeenCalled();
    expect(openSource).not.toHaveBeenCalled();
    expect(retiring.kernel.interrupt).not.toHaveBeenCalled();
    expect(disconnectActive).toHaveBeenCalledTimes(1);
    expect(disconnectList).toHaveBeenCalledTimes(1);
    expect(disconnectStatus).toHaveBeenCalledTimes(1);
    await flush();
    expect(pane.element.ownerDocument.activeElement).toBe(pane.getFocusTarget());
    await interrupt(surviving);
  });
  it("keeps a newer view when it connects during the previous provider's subscription", async () => {
    provide(provider("initial"));
    await open();
    const intermediate = provider("intermediate");
    const final = provider("final");
    const disconnect = jasmine.createSpy("disconnect intermediate observation");
    const watchIntermediate = spyOn(intermediate, "onDidChangeKernels").and.callThrough();
    let newest;
    intermediate.observeActiveKernel = (callback) => {
      newest ??= provide(final);
      callback(intermediate.kernel);
      return new Disposable(disconnect);
    };

    provide(intermediate);
    await flush();

    expect(pane.component.provider).toBe(final);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(watchIntermediate).not.toHaveBeenCalled();
    await interrupt(final);
    newest.dispose();
    await flush();
    await interrupt(intermediate);
  });
  it("keeps the ordinary latest live provider as the command target", async () => {
    const a = provider("original"),
      b = provider("replacement");
    const first = provide(a);
    provide(b);
    await open();
    first.dispose();
    await flush();
    await interrupt(b);
    expect(a.kernel.interrupt).not.toHaveBeenCalled();
  });
});
