const { describe, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const Monitor = require("../../lib/monitor");

// This panel used to live inside jupyter-repl and read its store directly. It
// now sees kernels only through the `jupyter.kernel` service, so these specs
// stand in for that provider: anything they need that the contract does not
// offer is a gap in the contract, not something to reach around.

const flush = (component) => etch.updateSync(component);

function fakeKernel(displayName, overrides = {}) {
  const listeners = [];
  return {
    id: `kernel-${displayName}`,
    displayName,
    language: "python",
    executionState: "idle",
    executionCount: 0,
    lastExecutionTime: "No execution",
    kernelSpec: { display_name: displayName },
    interrupt() {
      this.interrupted = true;
    },
    restart() {
      this.restarted = true;
    },
    shutdown() {
      this.shutDown = true;
    },
    onDidChangeStatus(callback) {
      listeners.push(callback);
      return {
        dispose() {
          const index = listeners.indexOf(callback);
          if (index > -1) listeners.splice(index, 1);
        },
      };
    },
    emitStatus() {
      listeners.slice().forEach((callback) => callback());
    },
    listenerCount: () => listeners.length,
    ...overrides,
  };
}

// Only the parts of `jupyter.kernel` this panel consumes.
function fakeProvider(kernels, files = new Map()) {
  const kernelsCallbacks = [];
  return {
    kernels,
    active: kernels[0] || null,
    getRunningKernels() {
      return this.kernels;
    },
    getActiveKernel() {
      return this.active;
    },
    getFilesForKernel: (kernel) => files.get(kernel) || [],
    observeActiveKernel(callback) {
      this.activeCallbacks.push(callback);
      callback(this.active);
      return { dispose() {} };
    },
    setActive(kernel) {
      this.active = kernel;
      this.activeCallbacks.slice().forEach((callback) => callback(kernel));
    },
    activeCallbacks: [],
    onDidChangeKernels(callback) {
      kernelsCallbacks.push(callback);
      return { dispose() {} };
    },
    setKernels(next) {
      this.kernels = next;
      this.active = next[0] || null;
      kernelsCallbacks.slice().forEach((callback) => callback());
    },
  };
}

describe("kernel monitor", () => {
  let component;

  afterEach(() => {
    component?.destroy();
    component = null;
  });

  const rows = () => [...component.element.querySelectorAll(".monitor-row")];
  const names = () => rows().map((row) => row.querySelector(".monitor-kernel").textContent);
  const headers = () => [...component.element.querySelectorAll(".monitor-header th")];
  const sort = (column) => {
    headers()[column].querySelector("button").click();
    flush(component);
  };

  it("renders one row per running kernel", () => {
    component = new Monitor({
      provider: fakeProvider([fakeKernel("Python 3"), fakeKernel("R")]),
    });
    flush(component);

    assert.equal(rows().length, 2);
    assert.equal(rows()[0].querySelector(".monitor-kernel").textContent, "Python 3");
    assert.deepEqual(
      headers().map((header) => header.textContent),
      ["Gateway", "Kernel", "Status", "Count", "Last Exec Time", "Files"],
    );
    assert.equal(component.element.querySelector(".monitor-managements"), null);
  });

  it("signals accepted Enter and open-files once even when the monitor has not scrolled", (t) => {
    const kernel = fakeKernel("Python");
    component = new Monitor({ provider: fakeProvider([kernel]) });
    flush(component);
    globalThis.attachToDOM(component.element);
    component.move(1);
    flush(component);
    const open = t.mock.method(component, "openFilesFor", () => {});
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const before = component.element.scrollTop;
    lumine.commands.dispatch(component.element, "core:confirm");
    assert.deepEqual(globalThis.callArgs(open), [[kernel]]);
    assert.deepEqual(globalThis.callArgs(reveal), [[component.element]]);
    assert.equal(component.element.scrollTop, before);
    reveal.mock.resetCalls();
    lumine.commands.dispatch(component.element, "core:confirm");
    assert.equal(reveal.mock.callCount(), 0);
    lumine.commands.dispatch(component.element, "jupyter-monitor:open-files");
    assert.deepEqual(globalThis.callArgs(reveal), [[component.element]]);
  });

  it("keeps native button confirmation and kernel data actions outside navigation activity", (t) => {
    const kernel = fakeKernel("Python");
    component = new Monitor({ provider: fakeProvider([kernel]) });
    flush(component);
    globalThis.attachToDOM(component.element);
    component.move(1);
    flush(component);
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const open = t.mock.method(component, "openFilesFor", () => {});
    lumine.commands.dispatch(headers()[1].querySelector("button"), "core:confirm");
    lumine.commands.dispatch(component.element, "jupyter-monitor:interrupt");
    assert.equal(kernel.interrupted, true);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("says nothing is running when nothing is", () => {
    component = new Monitor({ provider: fakeProvider([]) });
    flush(component);

    assert.equal(rows().length, 0);
    // The header stays, so the panel does not look broken.
    assert.ok(component.element.querySelector(".monitor-header"));
    assert.equal(
      component.element.querySelector(".panel-empty-state li").textContent,
      "No running kernels",
    );
    assert.equal(component.element.querySelector("table .panel-empty-state"), null);
  });

  it("updates the empty body when the provider starts and removes kernels", () => {
    const provider = fakeProvider([]);
    component = new Monitor({ provider });
    flush(component);
    const header = component.element.querySelector("thead");
    assert.notEqual(component.element.querySelector(".panel-empty-state"), null);

    provider.setKernels([fakeKernel("Python 3")]);
    flush(component);
    assert.equal(rows().length, 1);
    assert.equal(component.element.querySelector(".panel-empty-state"), null);

    provider.setKernels([]);
    flush(component);
    assert.equal(rows().length, 0);
    assert.equal(
      component.element.querySelector(".panel-empty-state li").textContent,
      "No running kernels",
    );
    assert.equal(component.element.querySelector("thead"), header);
    sort(1);
    assert.equal(headers()[1].getAttribute("aria-sort"), "ascending");
  });

  it("keeps provider order until a sortable column is chosen and exposes its direction", () => {
    component = new Monitor({
      provider: fakeProvider([
        fakeKernel("Kernel 10"),
        fakeKernel("Kernel 2"),
        fakeKernel("Kernel 1"),
      ]),
    });
    flush(component);
    assert.deepEqual(names(), ["Kernel 10", "Kernel 2", "Kernel 1"]);
    assert.equal(
      headers().filter((header) => header.getAttribute("aria-sort") === "none").length,
      6,
    );
    assert.equal(
      headers().every((header) => header.scope === "col"),
      true,
    );
    assert.notEqual(headers()[5].querySelector("button"), null);

    sort(1);
    assert.deepEqual(names(), ["Kernel 1", "Kernel 2", "Kernel 10"]);
    assert.equal(headers()[1].getAttribute("aria-sort"), "ascending");
    sort(1);
    assert.deepEqual(names(), ["Kernel 10", "Kernel 2", "Kernel 1"]);
    assert.equal(headers()[1].getAttribute("aria-sort"), "descending");
    sort(0);
    assert.equal(headers()[0].getAttribute("aria-sort"), "ascending");
    assert.equal(headers()[1].getAttribute("aria-sort"), "none");
  });

  it("sorts counts numerically without changing provider order or reversing equal values", () => {
    const kernels = Object.freeze([
      fakeKernel("A", { executionCount: 10 }),
      fakeKernel("B", { executionCount: 2 }),
      fakeKernel("C", { executionCount: 2 }),
      fakeKernel("D", { executionCount: 20 }),
    ]);
    const provider = fakeProvider(kernels);
    component = new Monitor({ provider });
    flush(component);

    sort(3);
    assert.deepEqual(names(), ["B", "C", "A", "D"]);
    sort(3);
    assert.deepEqual(names(), ["D", "A", "B", "C"]);
    assert.deepEqual(provider.kernels, kernels);
    assert.deepEqual(
      provider.kernels.map((kernel) => kernel.displayName),
      ["A", "B", "C", "D"],
    );
  });

  it("compares elapsed times across units and leaves unavailable times last in both directions", () => {
    component = new Monitor({
      provider: fakeProvider([
        fakeKernel("Ten seconds", { lastExecutionTime: "10.000 sec" }),
        fakeKernel("One hour", { lastExecutionTime: "1 h 0 m 0 s" }),
        fakeKernel("Not run"),
        fakeKernel("One minute", { lastExecutionTime: "1 min 0 sec" }),
        fakeKernel("Two seconds", { lastExecutionTime: "2.000 sec" }),
        fakeKernel("Unavailable", { lastExecutionTime: "Not available" }),
        fakeKernel("Zero", { lastExecutionTime: "0.000 sec" }),
      ]),
    });
    flush(component);

    sort(4);
    assert.deepEqual(names(), [
      "Zero",
      "Two seconds",
      "Ten seconds",
      "One minute",
      "One hour",
      "Not run",
      "Unavailable",
    ]);
    sort(4);
    assert.deepEqual(names(), [
      "One hour",
      "One minute",
      "Ten seconds",
      "Two seconds",
      "Zero",
      "Not run",
      "Unavailable",
    ]);
  });

  it("sorts gateway names, visible connection status and served files", () => {
    const a = fakeKernel("A", { gatewayName: "Remote 10", executionState: "busy" });
    const b = fakeKernel("B", { gatewayName: "Remote 2", connectionState: "recovering" });
    const c = fakeKernel("C");
    component = new Monitor({
      provider: fakeProvider(
        [a, b, c],
        new Map([
          [a, ["/tmp/z.py"]],
          [b, ["/tmp/a.py"]],
        ]),
      ),
    });
    flush(component);

    sort(0);
    assert.deepEqual(names(), ["C", "B", "A"]);
    sort(2);
    assert.deepEqual(names(), ["A", "C", "B"]);
    sort(5);
    assert.deepEqual(names(), ["B", "A", "C"]);
    sort(5);
    assert.deepEqual(names(), ["A", "B", "C"]);
  });

  it("keeps current and focused kernel identities while navigation follows the sorted rows", () => {
    const a = fakeKernel("A", { executionCount: 3 });
    const b = fakeKernel("B", { executionCount: 1 });
    const c = fakeKernel("C", { executionCount: 2 });
    component = new Monitor({ provider: fakeProvider([a, b, c]) });
    component.move(1);
    flush(component);
    assert.equal(component.focusedKernel(), b);

    sort(3);
    assert.deepEqual(names(), ["B", "C", "A"]);
    assert.equal(rows()[0].classList.contains("focused"), true);
    assert.equal(rows()[2].classList.contains("current"), true);
    component.move(1);
    flush(component);
    assert.equal(component.focusedKernel(), c);

    a.executionCount = 0;
    a.emitStatus();
    flush(component);
    assert.deepEqual(names(), ["A", "B", "C"]);
    assert.equal(rows()[0].classList.contains("current"), true);
    assert.equal(rows()[2].classList.contains("focused"), true);
  });

  it("leaves native header confirmation to its own button", async (t) => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    component = new Monitor({
      provider: fakeProvider([python, r], new Map([[r, ["/tmp/report.R"]]])),
    });
    flush(component);
    globalThis.attachToDOM(component.element);
    component.move(1);
    flush(component);
    t.mock.method(lumine.workspace, "open", globalThis.mockResult.value(Promise.resolve()));
    const header = headers()[1].querySelector("button");
    header.focus();
    await lumine.commands.dispatch(header, "core:confirm");
    assert.equal(lumine.workspace.open.mock.callCount(), 0);
    header.click();
    flush(component);
    assert.equal(document.activeElement, header);
    assert.equal(header.classList.contains("native-key-bindings"), true);
    assert.equal(headers()[1].getAttribute("aria-sort"), "ascending");
  });

  it("tints the observed active kernel's row and follows tab switches", () => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    const provider = fakeProvider([python, r]);
    component = new Monitor({ provider });
    flush(component);

    assert.equal(rows()[0].classList.contains("current"), true);

    // What jupyter-repl announces after the user switches to the R file.
    provider.setActive(r);
    flush(component);

    assert.equal(rows()[0].classList.contains("current"), false);
    assert.equal(rows()[1].classList.contains("current"), true);

    // A tab no kernel serves tints nothing.
    provider.setActive(null);
    flush(component);
    assert.equal(component.element.querySelectorAll(".monitor-row.current").length, 0);
  });

  it("moves a keyboard cursor independently of the current row", () => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    const provider = fakeProvider([python, r]);
    provider.active = python;
    component = new Monitor({ provider });
    flush(component);

    // The first press offsets from the current row: down from the tinted
    // kernel reaches its neighbour. The tint stays put: the cursor is its
    // own mark.
    component.move(1);
    flush(component);
    assert.equal(rows()[0].classList.contains("current"), true);
    assert.equal(rows()[1].classList.contains("focused"), true);

    component.move(-1);
    flush(component);
    assert.equal(rows()[0].classList.contains("focused"), true);

    // With no cursor and no current row, the list is entered from the end
    // the key came from.
    provider.setActive(null);
    component.element.dispatchEvent(new FocusEvent("focusout"));
    component.move(-1);
    flush(component);
    assert.equal(rows()[1].classList.contains("focused"), true);
  });

  it("keeps row selection commands on cores without shared scroll steps", (t) => {
    const scrollbars = lumine.scrollbars;
    const original = Object.getOwnPropertyDescriptor(scrollbars, "createPageScroller");
    const bind = t.mock.method(scrollbars, "bindNavigation");
    Object.defineProperty(scrollbars, "createPageScroller", {
      value: undefined,
      configurable: true,
    });
    try {
      component = new Monitor({ provider: fakeProvider([fakeKernel("Python"), fakeKernel("R")]) });
      globalThis.attachToDOM(component.element);
      flush(component);

      assert.equal(bind.mock.callCount(), 0);
      lumine.commands.dispatch(component.element, "core:move-down");
      flush(component);
      assert.equal(rows()[0].classList.contains("current"), true);
      assert.equal(rows()[1].classList.contains("focused"), true);
    } finally {
      if (original) Object.defineProperty(scrollbars, "createPageScroller", original);
      else delete scrollbars.createPageScroller;
    }
  });

  it("steps off a mid-list current row in both directions", () => {
    const a = fakeKernel("A");
    const b = fakeKernel("B");
    const c = fakeKernel("C");
    const provider = fakeProvider([a, b, c]);
    provider.active = c;
    component = new Monitor({ provider });
    flush(component);
    provider.setActive(b);
    flush(component);
    assert.equal(rows()[1].classList.contains("current"), true);

    // Current is the middle row: up reaches the row above it.
    component.move(-1);
    flush(component);
    assert.equal(rows()[0].classList.contains("focused"), true);

    // And afresh, down reaches the row below it.
    component.element.dispatchEvent(new FocusEvent("focusout"));
    component.move(1);
    flush(component);
    assert.equal(rows()[2].classList.contains("focused"), true);
  });

  it("runs an action against the cursor, or the current row without one", () => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    const provider = fakeProvider([python, r]);
    provider.active = python;
    component = new Monitor({ provider });
    flush(component);

    // No cursor: the current row is the target.
    component.act((kernel) => (kernel.acted = "current"));
    assert.equal(python.acted, "current");

    // Cursor placed and moved off the current row: it wins.
    component.move(1);
    component.move(1);
    component.act((kernel) => (kernel.acted = "focused"));
    assert.equal(r.acted, "focused");
  });

  it("does not transfer the keyboard cursor to a replacement with the same id", () => {
    const first = fakeKernel("First");
    const second = fakeKernel("Second");
    const provider = fakeProvider([first, second]);
    component = new Monitor({ provider });
    component.move(1);
    flush(component);
    assert.equal(component.focusedKernel(), second);
    provider.setKernels([first, fakeKernel("Second")]);
    flush(component);
    assert.equal(component.focusedKernel(), null);
    assert.equal(component.element.querySelector(".monitor-row.focused"), null);
  });

  it("keeps the active row between the sticky header and the horizontal rail", async (t) => {
    await lumine.packages.activatePackage("jupyter-monitor");
    t.after(() => lumine.packages.deactivatePackage("jupyter-monitor"));
    const kernels = Array.from({ length: 20 }, (_, i) => fakeKernel("Session " + i));
    const provider = fakeProvider(kernels);
    provider.setActive(null);
    const host = document.createElement("div");
    host.className = "jupyter-monitor";
    host.style.cssText = "width: 270px; height: 128px;";
    globalThis.attachToDOM(host);
    component = new Monitor({ provider });
    host.appendChild(component.element);
    const port = component.element;
    const check = () => {
      const selected = port.querySelector(".monitor-row.focused");
      if (!selected) return false;
      const rect = selected.getBoundingClientRect();
      const top = port.querySelector("thead").getBoundingClientRect().bottom;
      const { scrollEndInset } = lumine.scrollbars.getGeometry(port);
      const bottom = port.getBoundingClientRect().top + port.clientHeight - scrollEndInset;
      return rect.top >= top - 1 && rect.bottom <= bottom + 1;
    };
    await globalThis.waitForFrames(
      () => port.scrollHeight > port.clientHeight && port.clientHeight > 0,
    );
    assert.equal(port.offsetHeight, host.clientHeight);
    lumine.commands.dispatch(port, "core:move-up");
    await globalThis.waitForFrames(check);
    assert.equal(component.focusedKernel(), kernels.at(-1));
    assert.ok(port.scrollTop > 0);
    for (let i = 0; i < kernels.length; i++) lumine.commands.dispatch(port, "core:move-up");
    await globalThis.waitForFrames(() => rows()[0].classList.contains("focused") && check());
    assert.ok(port.scrollTop <= 1);
  });

  it("reads file bindings once until a change even across status, sort and keyboard updates", (t) => {
    const a = fakeKernel("A");
    const b = fakeKernel("B");
    const files = new Map([
      [a, ["a.py"]],
      [b, ["b.py"]],
    ]);
    const provider = fakeProvider([a, b], files);
    const read = t.mock.method(provider, "getFilesForKernel");
    component = new Monitor({ provider });
    flush(component);
    assert.equal(read.mock.callCount(), 2);
    sort(5);
    component.move(1);
    a.emitStatus();
    flush(component);
    provider.setActive(b);
    flush(component);
    assert.equal(read.mock.callCount(), 2);
    files.set(a, ["z.py"]);
    provider.setKernels([a, b]);
    flush(component);
    assert.equal(read.mock.callCount(), 4);
    assert.equal(rows()[1].querySelector(".monitor-files a").textContent, "z.py");
  });

  it("opens the kernel's files on a row click while the kernel name stays plain", (t) => {
    const python = fakeKernel("Python 3");
    const files = new Map([[python, ["/tmp/analysis.py"]]]);
    component = new Monitor({ provider: fakeProvider([python], files) });
    flush(component);

    const opened = [];
    t.mock.method(lumine.workspace, "open", (uri) => {
      opened.push(uri);
      return Promise.resolve();
    });
    t.mock.method(lumine.notifications, "addInfo", () => {});

    // A plain cell click jumps to the file.
    rows()[0]
      .querySelector(".monitor-status")
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    assert.equal(opened.length, 1);

    const name = rows()[0].querySelector(".monitor-kernel");
    assert.equal(name.textContent, "Python 3");
    assert.equal(name.querySelector("a, button"), null);
    assert.equal(name.hasAttribute("title"), false);
    assert.equal(rows()[0].querySelector(".monitor-files a").hasAttribute("title"), false);
    name.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    assert.equal(opened.length, 1);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
  });

  it("drops the cursor on confirm and on leaving the panel", (t) => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    const provider = fakeProvider(
      [python, r],
      new Map([
        [python, ["/tmp/analysis.py"]],
        [r, ["/tmp/report.R"]],
      ]),
    );
    provider.active = python;
    component = new Monitor({ provider });
    flush(component);
    t.mock.method(lumine.workspace, "open", globalThis.mockResult.value(Promise.resolve()));

    component.move(1);
    flush(component);
    assert.equal(component.element.querySelectorAll(".monitor-row.focused").length, 1);

    // Enter: the journey ends, the cursor goes with it.
    component.confirmFocused();
    flush(component);
    assert.equal(component.element.querySelectorAll(".monitor-row.focused").length, 0);
    assert.ok(lumine.workspace.open.mock.callCount() > 0);

    // Enter with no cursor does nothing.
    lumine.workspace.open.mock.resetCalls();
    component.confirmFocused();
    assert.equal(lumine.workspace.open.mock.callCount(), 0);

    // And leaving the panel clears it too.
    component.move(1);
    flush(component);
    component.element.dispatchEvent(new FocusEvent("focusout", { relatedTarget: null }));
    flush(component);
    assert.equal(component.element.querySelectorAll(".monitor-row.focused").length, 0);
  });

  it("redraws when a kernel reports a status change", () => {
    const python = fakeKernel("Python 3");
    component = new Monitor({ provider: fakeProvider([python]) });
    flush(component);
    assert.equal(rows()[0].querySelector(".monitor-status").textContent, "idle");

    python.executionState = "busy";
    python.emitStatus();
    flush(component);

    assert.equal(rows()[0].querySelector(".monitor-status").textContent, "busy");
  });

  it("re-subscribes when the set of kernels changes", () => {
    const python = fakeKernel("Python 3");
    const r = fakeKernel("R");
    const provider = fakeProvider([python]);
    component = new Monitor({ provider });
    flush(component);
    assert.equal(python.listenerCount(), 1);

    provider.setKernels([r]);
    flush(component);

    assert.equal(rows().length, 1);
    assert.equal(python.listenerCount(), 0);
    assert.equal(r.listenerCount(), 1);
  });

  it("retains status subscriptions when only a file mapping changes", (t) => {
    const python = fakeKernel("Python 3");
    t.mock.method(python, "onDidChangeStatus");
    const provider = fakeProvider([python]);
    component = new Monitor({ provider });
    flush(component);
    provider.setKernels([python]);
    flush(component);
    assert.equal(python.onDidChangeStatus.mock.callCount(), 1);
    assert.equal(python.listenerCount(), 1);
  });

  it("reports an asynchronous restart failure from the row command", async (t) => {
    const python = fakeKernel("Python 3", {
      restart: () => Promise.reject(new Error("Kernel exited")),
    });
    component = new Monitor({ provider: fakeProvider([python]) });
    flush(component);
    t.mock.method(lumine.notifications, "addError", () => {});
    await lumine.commands.dispatch(rows()[0], "jupyter-monitor:restart");
    await Promise.resolve();
    globalThis.assertCalledWith(lumine.notifications.addError, "Jupyter kernel command failed", {
      detail: "Kernel exited",
      persistent: true,
    });
  });

  it("reports a revoked wrapper's synchronous command failure", async (t) => {
    const python = fakeKernel("Python 3", {
      interrupt: () => {
        throw new Error("Kernel destroyed");
      },
    });
    component = new Monitor({ provider: fakeProvider([python]) });
    flush(component);
    t.mock.method(lumine.notifications, "addError", () => {});
    await lumine.commands.dispatch(component.element, "jupyter-monitor:interrupt");
    globalThis.assertCalledWith(lumine.notifications.addError, "Jupyter kernel command failed", {
      detail: "Kernel destroyed",
      persistent: true,
    });
  });

  it("lists the files a kernel serves", () => {
    const python = fakeKernel("Python 3");
    const files = new Map([[python, ["Unsaved Editor 7"]]]);
    component = new Monitor({ provider: fakeProvider([python], files) });
    flush(component);

    assert.ok(rows()[0].querySelector(".monitor-files").textContent.includes("Unsaved Editor 7"));
  });

  it("offers a rename only for a session with the public capability", async (t) => {
    const local = fakeKernel("Python 3");
    const remote = fakeKernel("Remote", {
      gatewayName: "gateway-1",
      capabilities: { rename: true },
      rename() {},
    });
    component = new Monitor({ provider: fakeProvider([local, remote]) });
    flush(component);

    assert.equal(lumine.commands.canDispatch(rows()[0], "jupyter-monitor:rename-session"), false);
    assert.equal(lumine.commands.canDispatch(rows()[1], "jupyter-monitor:rename-session"), true);
    const rename = t.mock.method(component, "promptRename", () => {});
    await lumine.commands.dispatch(rows()[0], "jupyter-monitor:rename-session");
    assert.equal(rename.mock.callCount(), 0);
    await lumine.commands.dispatch(rows()[1], "jupyter-monitor:rename-session");
    assert.deepEqual(globalThis.callArgs(rename), [[remote]]);
    remote.capabilities.rename = false;
    remote.emitStatus();
    flush(component);
    assert.equal(lumine.commands.canDispatch(rows()[1], "jupyter-monitor:rename-session"), false);
    assert.equal(rows()[1].querySelector(".monitor-gateway").textContent, "gateway-1");
  });

  describe("row context commands", () => {
    let menu;
    let host;

    beforeEach(() => {
      menu = lumine.contextMenu.add(require("../../menus/main.json")["context-menu"]);
      host = document.createElement("div");
      host.className = "jupyter-monitor";
      globalThis.attachToDOM(host);
    });

    afterEach(() => {
      menu.dispose();
      host.remove();
    });

    const attach = (provider) => {
      component = new Monitor({ provider });
      host.append(component.element);
      flush(component);
    };

    it("runs the clicked row's actions while another kernel is current and focused", async (t) => {
      const current = fakeKernel("Current");
      const focused = fakeKernel("Focused");
      const clicked = fakeKernel("Clicked", { capabilities: { rename: true }, rename() {} });
      attach(fakeProvider([current, focused, clicked]));
      component.move(1);
      flush(component);
      const target = rows()[2].querySelector(".monitor-kernel");
      const template = lumine.contextMenu.templateForEvent({ target });
      const commands = template.map((item) => item.command).filter(Boolean);
      assert.deepEqual(commands, [
        "jupyter-monitor:open-files",
        "jupyter-monitor:show-kernel-spec",
        "jupyter-monitor:interrupt",
        "jupyter-monitor:restart",
        "jupyter-monitor:rename-session",
        "jupyter-monitor:shutdown",
      ]);
      t.mock.method(lumine.notifications, "addInfo", () => {});
      await lumine.commands.dispatch(target, "jupyter-monitor:show-kernel-spec");
      assert.deepEqual(globalThis.callArgs(lumine.notifications.addInfo), [
        [
          "Kernel Spec",
          {
            detail: JSON.stringify(clicked.kernelSpec, null, 2),
            persistent: true,
          },
        ],
      ]);
      const rename = t.mock.method(component, "promptRename", () => {});
      for (const action of ["interrupt", "restart", "shutdown"]) {
        t.mock.method(current, action, () => {});
        t.mock.method(focused, action, () => {});
        t.mock.method(clicked, action, () => {});
        await lumine.commands.dispatch(target, `jupyter-monitor:${action}`);
        assert.equal(clicked[action].mock.callCount(), 1);
        assert.equal(current[action].mock.callCount(), 0);
        assert.equal(focused[action].mock.callCount(), 0);
      }
      await lumine.commands.dispatch(target, "jupyter-monitor:rename-session");
      assert.deepEqual(globalThis.callArgs(rename), [[clicked]]);
      assert.equal(component.focusedKernel(), focused);
      assert.equal(component.currentKernel(), current);
    });

    it("never retargets an old row to the current kernel or a replacement with the same id", async (t) => {
      const current = fakeKernel("Current");
      const removed = fakeKernel("Removed");
      const provider = fakeProvider([current, removed]);
      attach(provider);
      const oldRow = rows()[1];
      const target = oldRow.querySelector(".monitor-status");
      const replacement = fakeKernel("Replacement", { id: removed.id });
      t.mock.method(current, "interrupt", () => {});
      t.mock.method(removed, "interrupt", () => {});
      t.mock.method(replacement, "interrupt", () => {});
      provider.setKernels([current, replacement]);
      flush(component);

      assert.notEqual(rows()[1], oldRow);
      assert.equal(component.kernelForEvent({ target }), null);
      assert.equal(lumine.commands.canDispatch(target, "jupyter-monitor:interrupt"), false);
      await lumine.commands.dispatch(target, "jupyter-monitor:interrupt");
      component.act((kernel) => kernel.interrupt(), { target });
      assert.equal(current.interrupt.mock.callCount(), 0);
      assert.equal(removed.interrupt.mock.callCount(), 0);
      assert.equal(replacement.interrupt.mock.callCount(), 0);

      await lumine.commands.dispatch(rows()[1], "jupyter-monitor:interrupt");
      assert.equal(replacement.interrupt.mock.callCount(), 1);
    });
  });

  it("drops every kernel subscription when destroyed", () => {
    const python = fakeKernel("Python 3");
    component = new Monitor({ provider: fakeProvider([python]) });
    flush(component);
    assert.equal(python.listenerCount(), 1);

    component.destroy();
    component = null;

    assert.equal(python.listenerCount(), 0);
  });
});

describe("kernel monitor pane", () => {
  const MonitorPane = require("../../lib/monitor-pane");

  globalThis.itWithDocumentFocus(
    "hands focus to the current table after a provider swap",
    async () => {
      const pane = new MonitorPane(fakeProvider([]));
      try {
        globalThis.attachToDOM(pane.element);
        const previous = pane.getFocusTarget();
        pane.element.focus();
        assert.equal(pane.focusFrame.pending, true);
        pane.setProvider(fakeProvider([fakeKernel("replacement")]));
        assert.notEqual(pane.getFocusTarget(), previous);
        await window.waitForFrames(() => !pane.focusFrame.pending);
        assert.equal(pane.element.ownerDocument.activeElement, pane.getFocusTarget());
      } finally {
        pane.destroy();
      }
    },
  );

  // Losing the kernel service destroys the item directly rather than through
  // `pane.destroyItem`, and a pane only drops an item that tells it so.
  it("leaves no tab behind when destroyed directly", () => {
    const pane = new MonitorPane(fakeProvider([]));
    const workspacePane = lumine.workspace.getBottomDock().getActivePane();
    workspacePane.addItem(pane);

    assert.ok(workspacePane.getItems().includes(pane));

    pane.destroy();

    assert.ok(!workspacePane.getItems().includes(pane));
  });

  it("survives being destroyed twice", () => {
    const pane = new MonitorPane(fakeProvider([]));
    pane.destroy();
    assert.doesNotThrow(() => pane.destroy());
  });
});
