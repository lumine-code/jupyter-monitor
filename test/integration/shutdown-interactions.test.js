const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable, Emitter } = require("lumine");
const etch = require("@lumine-code/etch");

function fakeKernel(t, name, overrides = {}) {
  return {
    id: `kernel-${name}`,
    displayName: name,
    executionState: "idle",
    kernelSpec: { display_name: name },
    isDestroyed: () => false,
    shutdown: t.mock.fn(async () => {}),
    ...overrides,
  };
}

function fakeProvider(kernels, files = new Map()) {
  const events = new Emitter();
  return {
    kernels,
    getRunningKernels() {
      return this.kernels;
    },
    getFilesForKernel: (kernel) => files.get(kernel) || [],
    observeActiveKernel(callback) {
      callback(this.kernels[0] || null);
      return new Disposable();
    },
    onDidChangeKernels: (callback) => events.on("kernels", callback),
    setKernels(next) {
      this.kernels = next;
      events.emit("kernels");
    },
    dispose: () => events.dispose(),
  };
}

function mouse(target, type, button = 1) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
  target.dispatchEvent(event);
  return event;
}

function middleClick(target) {
  mouse(target, "mousedown");
  mouse(target, "mouseup");
}

describe("kernel monitor shutdown interactions", () => {
  let component, provider;

  const flush = () => etch.updateSync(component);
  const rows = () => [...component.element.querySelectorAll(".monitor-row")];
  const shutdownAllButton = () => component.element.querySelector(".monitor-shutdown-all");
  const attach = (kernels, files) => {
    provider = fakeProvider(kernels, files);
    const Monitor = require("../../lib/monitor");
    component = new Monitor({ provider });
    globalThis.attachToDOM(component.element);
    flush();
  };

  afterEach(async () => {
    await component?.destroy();
    provider?.dispose();
    component = null;
    provider = null;
  });

  it("shuts down the middle-clicked row on release regardless of current row, focus or sorting", (t) => {
    const current = fakeKernel(t, "Current");
    const focused = fakeKernel(t, "Focused");
    const clicked = fakeKernel(t, "Clicked");
    attach([current, focused, clicked], new Map([[clicked, ["/tmp/clicked.py"]]]));
    component.move(1);
    component.sortBy("kernel");
    flush();
    assert.equal(component.currentKernel(), current);
    assert.equal(component.focusedKernel(), focused);
    const link = rows()[0].querySelector(".monitor-files a");
    t.mock.method(lumine.workspace, "open", async () => {});

    assert.equal(mouse(link, "mousedown").defaultPrevented, true);
    assert.equal(clicked.shutdown.mock.callCount(), 0);
    mouse(link, "mouseup");
    assert.deepEqual(globalThis.callArgs(clicked.shutdown), [[]]);
    assert.equal(current.shutdown.mock.callCount(), 0);
    assert.equal(focused.shutdown.mock.callCount(), 0);
    assert.equal(mouse(link, "auxclick").defaultPrevented, true);
    assert.equal(clicked.shutdown.mock.callCount(), 1);
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
    assert.equal(component.currentKernel(), current);
    assert.equal(component.focusedKernel(), focused);
  });

  it("ignores other mouse buttons and middle clicks outside a kernel row", (t) => {
    const kernel = fakeKernel(t, "Python");
    attach([kernel]);
    const cell = rows()[0].querySelector(".monitor-status");
    for (const button of [0, 2]) {
      mouse(cell, "mousedown", button);
      mouse(cell, "mouseup", button);
      mouse(cell, "auxclick", button);
    }
    for (const target of [component.element, component.element.querySelector("thead")]) {
      mouse(target, "mousedown");
      mouse(target, "mouseup");
      mouse(target, "auxclick");
    }
    assert.equal(kernel.shutdown.mock.callCount(), 0);
  });

  it("only accepts a complete click on one live row and generation", (t) => {
    const first = fakeKernel(t, "First", { generation: 1 });
    const second = fakeKernel(t, "Second");
    attach([first, second]);
    const [a, b] = rows();
    mouse(a, "mouseup");
    mouse(document.body, "mousedown");
    mouse(b, "mouseup");
    mouse(a, "mousedown");
    mouse(b, "mouseup");
    mouse(a, "mousedown");
    first.generation++;
    mouse(a, "mouseup");
    for (const cancel of [
      () => mouse(document.body, "mouseup"),
      () => mouse(document.body, "mousedown"),
      () => window.dispatchEvent(new FocusEvent("blur")),
      () => a.dispatchEvent(new PointerEvent("pointercancel")),
      () => a.dispatchEvent(new WheelEvent("wheel")),
      () => component.element.dispatchEvent(new Event("scroll")),
      () => {
        component.setVisible(false);
        component.setVisible(true);
      },
    ]) {
      mouse(a, "mousedown");
      cancel();
      mouse(a, "mouseup");
    }
    assert.equal(first.shutdown.mock.callCount(), 0);
    assert.equal(second.shutdown.mock.callCount(), 0);

    mouse(a.querySelector(".monitor-kernel"), "mousedown");
    mouse(a.querySelector(".monitor-status"), "mouseup");
    assert.equal(first.shutdown.mock.callCount(), 1);
  });

  it("does not retarget a removed row to a replacement with the same id", (t) => {
    const current = fakeKernel(t, "Current");
    const removed = fakeKernel(t, "Removed");
    attach([current, removed]);
    const oldCell = rows()[1].querySelector(".monitor-status");
    mouse(oldCell, "mousedown");
    const replacement = fakeKernel(t, "Replacement", { id: removed.id });
    provider.setKernels([current, replacement]);
    flush();

    mouse(oldCell, "mouseup");
    mouse(oldCell, "auxclick");
    assert.equal(current.shutdown.mock.callCount(), 0);
    assert.equal(removed.shutdown.mock.callCount(), 0);
    assert.equal(replacement.shutdown.mock.callCount(), 0);

    const newCell = rows()[1].querySelector(".monitor-status");
    mouse(newCell, "mouseup");
    assert.equal(replacement.shutdown.mock.callCount(), 0);
    middleClick(newCell);
    assert.deepEqual(globalThis.callArgs(replacement.shutdown), [[]]);
  });

  it("rechecks provider ownership and destruction before shutting down a visible row", (t) => {
    const current = fakeKernel(t, "Current");
    const stale = fakeKernel(t, "Stale");
    const destroyed = fakeKernel(t, "Destroyed", { isDestroyed: () => true });
    const unsupported = fakeKernel(t, "Unsupported", { shutdown: null });
    attach([current, stale, destroyed, unsupported]);
    const staleCell = rows()[1].querySelector(".monitor-status");
    mouse(staleCell, "mousedown");
    provider.kernels = [current, destroyed, unsupported];

    mouse(staleCell, "mouseup");
    middleClick(rows()[2].querySelector(".monitor-status"));
    assert.doesNotThrow(() => middleClick(rows()[3].querySelector(".monitor-status")));
    assert.equal(current.shutdown.mock.callCount(), 0);
    assert.equal(stale.shutdown.mock.callCount(), 0);
    assert.equal(destroyed.shutdown.mock.callCount(), 0);
  });

  it("keeps Files sorting beside an accessible native shutdown-all header action", (t) => {
    const kernel = fakeKernel(t, "Python");
    attach([kernel]);
    const header = component.element.querySelector(".monitor-header th:last-child");
    const button = shutdownAllButton();
    assert.equal(header.contains(button), true);
    assert.equal(button.tagName, "BUTTON");
    assert.equal(button.type, "button");
    assert.equal(button.getAttribute("aria-label"), "Shutdown all");
    assert.equal(button.classList.contains("data-table-header-action"), true);
    assert.equal(button.classList.contains("native-key-bindings"), true);
    assert.equal(button.matches(".icon-x") || Boolean(button.querySelector(".icon-x")), true);

    header.querySelector(".data-table-sort").click();
    flush();
    assert.equal(header.getAttribute("aria-sort"), "ascending");
    assert.equal(kernel.shutdown.mock.callCount(), 0);
    button.click();
    assert.deepEqual(globalThis.callArgs(kernel.shutdown), [[]]);
    assert.equal(header.getAttribute("aria-sort"), "ascending");
  });

  it("enables shutdown-all only while the provider has a live callable shutdown", (t) => {
    attach([]);
    const button = shutdownAllButton();
    assert.equal(button.disabled, true);
    assert.equal(
      lumine.commands.canDispatch(component.element, "jupyter-monitor:shutdown-all"),
      false,
    );

    const unsupported = fakeKernel(t, "Unsupported", { shutdown: null });
    const destroyed = fakeKernel(t, "Destroyed", { isDestroyed: () => true });
    provider.setKernels([unsupported, destroyed]);
    flush();
    assert.equal(button.disabled, true);
    assert.equal(
      lumine.commands.canDispatch(component.element, "jupyter-monitor:shutdown-all"),
      false,
    );

    const live = fakeKernel(t, "Live");
    provider.setKernels([unsupported, destroyed, live]);
    flush();
    assert.equal(button.disabled, false);
    assert.equal(
      lumine.commands.canDispatch(component.element, "jupyter-monitor:shutdown-all"),
      true,
    );

    provider.setKernels([]);
    flush();
    assert.equal(button.disabled, true);
    assert.equal(
      lumine.commands.canDispatch(component.element, "jupyter-monitor:shutdown-all"),
      false,
    );
    button.click();
    assert.equal(live.shutdown.mock.callCount(), 0);
  });

  it("runs shutdown-all through its command for every live kernel despite focus and sort", async (t) => {
    const current = fakeKernel(t, "Current");
    const focused = fakeKernel(t, "Focused");
    const other = fakeKernel(t, "Other");
    const unsupported = fakeKernel(t, "Unsupported", { shutdown: null });
    const destroyed = fakeKernel(t, "Destroyed", { isDestroyed: () => true });
    attach([current, focused, other, unsupported, destroyed]);
    component.move(1);
    component.sortBy("kernel");
    flush();

    await lumine.commands.dispatch(shutdownAllButton(), "jupyter-monitor:shutdown-all");
    for (const kernel of [current, focused, other]) {
      assert.deepEqual(globalThis.callArgs(kernel.shutdown), [[]]);
    }
    assert.equal(destroyed.shutdown.mock.callCount(), 0);
    assert.equal(component.currentKernel(), current);
    assert.equal(component.focusedKernel(), focused);
  });

  it("uses a snapshot when shutdown removes rows from the provider synchronously", async (t) => {
    const first = fakeKernel(t, "First");
    const second = fakeKernel(t, "Second");
    const third = fakeKernel(t, "Third");
    attach([first, second, third]);
    for (const kernel of [first, second, third]) {
      kernel.shutdown.mock.mockImplementation(() => {
        provider.kernels.splice(provider.kernels.indexOf(kernel), 1);
      });
    }

    await component.shutdownAll();
    for (const kernel of [first, second, third]) {
      assert.deepEqual(globalThis.callArgs(kernel.shutdown), [[]]);
    }
    assert.deepEqual(provider.kernels, []);
  });

  it("reports each shutdown failure without skipping the remaining kernels", async (t) => {
    const rejected = fakeKernel(t, "Rejected", {
      shutdown: t.mock.fn(
        (
          (error) => () =>
            Promise.reject(error)
        )(new Error("Remote offline")),
      ),
    });
    const thrown = fakeKernel(t, "Thrown", {
      shutdown: t.mock.fn(() => {
        throw new Error("Kernel exited");
      }),
    });
    const successful = fakeKernel(t, "Successful");
    attach([rejected, thrown, successful]);
    t.mock.method(lumine.notifications, "addError", () => {});

    await component.shutdownAll();
    for (const kernel of [rejected, thrown, successful]) {
      assert.deepEqual(globalThis.callArgs(kernel.shutdown), [[]]);
    }
    assert.equal(lumine.notifications.addError.mock.callCount(), 2);
    for (const detail of ["Remote offline", "Kernel exited"]) {
      globalThis.assertCalledWith(lumine.notifications.addError, "Jupyter kernel command failed", {
        detail,
        persistent: true,
      });
    }
  });

  it("coalesces pending shutdowns across middle click, command and shutdown-all", async (t) => {
    let resolveShutdown;
    const completion = new Promise((resolve) => {
      resolveShutdown = resolve;
    });
    const kernel = fakeKernel(t, "Pending", {
      shutdown: t.mock.fn(() => completion),
    });
    attach([kernel]);
    const row = rows()[0];
    middleClick(row);
    const command = lumine.commands.dispatch(row, "jupyter-monitor:shutdown");
    const all = component.shutdownAll();
    middleClick(row);
    assert.deepEqual(globalThis.callArgs(kernel.shutdown), [[]]);

    resolveShutdown();
    await completion;
    await command;
    await all;
    await Promise.resolve();
    await component.shutdownAll();
    assert.equal(kernel.shutdown.mock.callCount(), 2);
  });

  it("retires row events and the shutdown-all command when the component is destroyed", async (t) => {
    const kernel = fakeKernel(t, "Python");
    attach([kernel]);
    const element = component.element;
    const row = rows()[0];
    const button = shutdownAllButton();
    mouse(row, "mousedown");
    await component.destroy();

    mouse(row, "mouseup");
    button.click();
    assert.equal(lumine.commands.canDispatch(element, "jupyter-monitor:shutdown-all"), false);
    await lumine.commands.dispatch(element, "jupyter-monitor:shutdown-all");
    await component.shutdownAll();
    assert.equal(kernel.shutdown.mock.callCount(), 0);
  });
});
