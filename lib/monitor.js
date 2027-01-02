const etch = require("@lumine-code/etch");
const { dom } = etch;

// An addEventListener paired with its removal, in the shape CompositeDisposable takes.
function addDomListener(element, event, handler) {
  element.addEventListener(event, handler);
  return { dispose: () => element.removeEventListener(event, handler) };
}
const { CompositeDisposable } = require("lumine");
const { unsavedEditorId, tildify } = require("./utils");

const showKernelSpec = (kernel) => {
  lumine.notifications.addInfo("Kernel Spec", {
    detail: JSON.stringify(kernel.kernelSpec, null, 2),
    persistent: true,
  });
};

function runKernelAction(kernel, action, ...args) {
  const reportError = (error) => {
    lumine.notifications.addError("Jupyter kernel command failed", {
      detail: error.message || String(error),
      persistent: true,
    });
  };
  try {
    const result = kernel[action](...args);
    return result?.catch ? result.catch(reportError) : result;
  } catch (error) {
    reportError(error);
  }
}

const interrupt = (kernel) => runKernelAction(kernel, "interrupt");
const restart = (kernel) => runKernelAction(kernel, "restart");
const shutdown = (kernel) => runKernelAction(kernel, "shutdown");

const kernelNames = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const getKernelStatus = (kernel) =>
  kernel.connectionState && kernel.connectionState !== "ready"
    ? kernel.connectionState
    : kernel.executionState || "unknown";

// The service exposes the last execution's elapsed duration as display text,
// using seconds, minutes and hours. Unavailable values belong after real times.
function executionDuration(value) {
  if (typeof value !== "string") return null;
  const pattern = /(\d+(?:\.\d+)?)\s*(ms|min|sec|h|m|s)\b/g;
  const parts = [...value.matchAll(pattern)];
  if (!parts.length || value.replace(pattern, "").trim()) return null;
  const units = { ms: 1, min: 60000, sec: 1000, h: 3600000, m: 60000, s: 1000 };
  const duration = parts.reduce(
    (total, [, amount, unit]) => total + Number(amount) * units[unit],
    0,
  );
  return Number.isFinite(duration) ? duration : null;
}

const openEditor = (filePath, editorId = unsavedEditorId(filePath)) => {
  const target = editorId === null ? filePath : lumine.workspace.getTextEditorForId(editorId);
  if (!target) return;
  lumine.workspace.open(target, { searchAllPanes: true }).catch((error) => {
    lumine.notifications.addError("Unable to open the kernel source", {
      detail: `Path: ${filePath}\n\n${error.message || String(error)}`,
    });
  });
};

/**
 * Every running kernel, with its state and the files it serves.
 */
class Monitor {
  constructor({ provider, providerAvailable = true, isProviderLive = () => true, visible = true }) {
    this.provider = provider;
    this.providerAvailable = providerAvailable;
    this.isProviderLive = isProviderLive;
    this.sortColumn = null;
    this.sortDirection = "ascending";
    // Two independent row states, the way the diagnostics panel draws its list:
    // `current` marks the kernel of the file active in the workspace centre
    // and is always tinted; `focused` is the keyboard cursor, an outline the
    // stylesheet only shows while the panel has focus.
    this.focusedSession = null;
    this.activeKernel = null;
    this.visible = visible;
    this.fileColumns = new WeakMap();
    // One status subscription per kernel, rebuilt whenever the set changes.
    this.kernelSubscriptions = new Map();
    this.pendingRenames = new Set();
    this.pendingShutdowns = new Map();
    this.rowKernels = new WeakMap();

    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      lumine.commands.add(this.element, {
        "core:move-up": (event) => {
          event.stopPropagation();
          this.move(-1);
        },
        "core:move-down": (event) => {
          event.stopPropagation();
          this.move(1);
        },
        "core:confirm": (event) => {
          event.stopPropagation();
          if (event.target.closest?.("button")) return;
          this.confirmFocused();
        },
        ...lumine.scrollbars.navigationCommands(() => this.element, {
          "jupyter-monitor:open-files": {
            description: "Open the file the selected kernel is serving.",
            isAvailable: (event) => Boolean(this.kernelForEvent(event)),
            didDispatch: (event) => this.openFiles(event),
          },
        }),
        "core:cancel": (event) => {
          event.stopPropagation();
          this.cancelFocus();
        },
        "jupyter-monitor:show-kernel-spec": {
          description: "Show the selected kernel's launch specification.",
          isAvailable: (event) => Boolean(this.kernelForEvent(event)),
          didDispatch: (event) => this.act(showKernelSpec, event),
        },
        "jupyter-monitor:interrupt": {
          description: "Interrupt the kernel selected in the monitor.",
          isAvailable: (event) => this.canAct(event, "interrupt"),
          didDispatch: (event) => this.act(interrupt, event),
        },
        "jupyter-monitor:restart": {
          description: "Restart the kernel selected in the monitor.",
          isAvailable: (event) => this.canAct(event, "restart"),
          didDispatch: (event) => this.act(restart, event),
        },
        "jupyter-monitor:rename-session": {
          description: "Rename the selected remote session.",
          isAvailable: (event) =>
            this.canAct(event, "rename") &&
            Boolean(this.kernelForEvent(event)?.capabilities?.rename),
          didDispatch: (event) => this.act((kernel) => this.promptRename(kernel), event),
        },
        "jupyter-monitor:shutdown": {
          description: "Shut down the kernel selected in the monitor.",
          isAvailable: (event) => this.canShutdownKernel(this.kernelForEvent(event)),
          didDispatch: (event) => this.shutdownKernel(this.kernelForEvent(event)),
        },
        "jupyter-monitor:shutdown-all": {
          description: "Shut down every running kernel in the monitor.",
          isAvailable: () => this.canShutdownAny(this.runningKernels()),
          didDispatch: () => this.shutdownAll(),
        },
      }),
      addDomListener(this.element, "mousedown", (event) => this.beginMiddleClick(event)),
      addDomListener(this.element, "auxclick", (event) => {
        if (event.button === 1 && event.target.closest?.(".monitor-row")) {
          event.preventDefault();
          event.stopPropagation();
        }
      }),
      // Leaving the panel ends the keyboard journey too: the cursor does not
      // lie in wait to reappear on the next visit.
      addDomListener(this.element, "focusout", (event) => {
        if (this.focusedSession && !this.element.contains(event.relatedTarget)) {
          this.focusedSession = null;
          this.update();
          lumine.commands.invalidateAvailability();
        }
      }),
    );
    // Older cores bind arrows as well and would compete with row selection.
    if (typeof lumine.scrollbars.createPageScroller === "function") {
      this.navigation = lumine.scrollbars.bindNavigation(this.element, {
        wheel: true,
        stepsOnly: true,
      });
      this.disposables.add(this.navigation);
    }
    if (this.ownsProvider()) {
      this.disposables.add(
        this.provider.observeActiveKernel((kernel) => {
          if (!this.ownsProvider()) return;
          this.activeKernel = kernel;
          this.update();
          lumine.commands.invalidateAvailability();
        }),
      );
    }
    if (this.ownsProvider())
      this.disposables.add(
        this.provider.onDidChangeKernels(() => {
          this.fileColumns = new WeakMap();
          this.watchKernels();
        }),
      );

    const shutdownButton = this.element.querySelector(".monitor-shutdown-all");
    this.disposables.add(
      lumine.tooltips.add(shutdownButton, {
        html: false,
        title: () => shutdownButton.dataset.tooltip,
      }),
    );

    this.watchKernels();
  }

  // Releasing a middle-button pan that started elsewhere must never stop a
  // session. Rows can move under a stationary pointer when status sorting
  // changes, and a restarted session can still occupy the very same row.
  beginMiddleClick(event) {
    if (event.button !== 1) return;
    const row = event.target.closest?.(".monitor-row");
    if (!row) return;
    event.preventDefault();
    const kernel = this.rowKernels.get(row);
    if (!this.visible || !this.canShutdownKernel(kernel)) return;
    const generation = kernel.generation;
    const owner = this.element.ownerDocument.defaultView;
    const press = (this.middlePress = new AbortController());
    const cancel = () => this.cancelMiddleClick();
    const options = { signal: press.signal, capture: true };
    owner.addEventListener("blur", cancel, { signal: press.signal });
    owner.addEventListener("pointercancel", cancel, options);
    owner.addEventListener("mousedown", cancel, options);
    this.element.addEventListener("scroll", cancel, options);
    this.element.addEventListener("wheel", cancel, { ...options, passive: true });
    owner.addEventListener(
      "mouseup",
      (release) => {
        if (release.button !== 1) return;
        cancel();
        if (
          release.target.closest?.(".monitor-row") !== row ||
          !this.element.contains(row) ||
          this.rowKernels.get(row) !== kernel ||
          !this.liveKernel(kernel) ||
          generation !== kernel.generation
        )
          return;
        release.preventDefault();
        this.shutdownKernel(kernel);
      },
      options,
    );
  }

  cancelMiddleClick() {
    this.middlePress?.abort();
    this.middlePress = null;
  }

  promptRename(kernel) {
    if (!this.liveKernel(kernel) || !kernel.capabilities?.rename) return;
    const InputView = require("./rename-view");
    const generation = kernel.generation;
    const ownership = new CompositeDisposable();
    let view;
    const close = () => {
      this.pendingRenames.delete(close);
      ownership.dispose();
      view?.close();
    };
    view = new InputView(
      { prompt: "Name your current session", defaultText: kernel.displayName, allowCancel: true },
      (name) => {
        close();
        if (!this.liveKernel(kernel) || generation !== kernel.generation) return;
        runKernelAction(kernel, "rename", name);
      },
      close,
    );
    this.pendingRenames.add(close);
    if (kernel.onDidChangeGeneration) ownership.add(kernel.onDidChangeGeneration(close));
    if (kernel.onDidDestroy) ownership.add(kernel.onDidDestroy(close));
    view.attach();
  }

  // Each row shows a kernel's live state, which only that kernel announces, so
  // the table listens to every running kernel rather than to the provider alone.
  watchKernels() {
    if (!this.ownsProvider()) return;
    const kernels = new Set(this.runningKernels());
    if (!kernels.has(this.focusedSession)) this.focusedSession = null;
    for (const [kernel, subscription] of this.kernelSubscriptions) {
      if (!kernels.has(kernel)) {
        subscription.dispose();
        this.kernelSubscriptions.delete(kernel);
      }
    }
    for (const kernel of kernels) {
      if (!this.kernelSubscriptions.has(kernel) && kernel.onDidChangeStatus) {
        const update = () => {
          if (this.ownsProvider() && this.kernelSubscriptions.has(kernel)) {
            this.update();
            lumine.commands.invalidateAvailability();
          }
        };
        const subscriptions = new CompositeDisposable(kernel.onDidChangeStatus(update));
        if (kernel.onDidChangeConnectionState)
          subscriptions.add(kernel.onDidChangeConnectionState(update));
        this.kernelSubscriptions.set(kernel, subscriptions);
      }
    }
    this.update();
    lumine.commands.invalidateAvailability();
  }

  ownsProvider() {
    return !this.destroyed && this.isProviderLive();
  }

  runningKernels() {
    if (!this.ownsProvider()) return [];
    const kernels = this.provider.getRunningKernels();
    return this.ownsProvider() ? kernels : [];
  }

  filesForKernel(kernel) {
    if (!this.ownsProvider()) return [];
    const files = this.provider.getFilesForKernel(kernel);
    return this.ownsProvider() ? files : [];
  }

  // Kernel status and keyboard navigation do not change document bindings.
  // Reuse the links until the provider announces a membership or file change.
  fileColumn(kernel) {
    const columns = this.fileColumns;
    let column = columns.get(kernel);
    if (!column) {
      const files = this.filesForKernel(kernel);
      column = {
        sortValue: files.map(tildify).join(" | ") || null,
        node: dom("td", { className: "monitor-files" }, this.renderFileLinks(kernel, files)),
      };
      columns.set(kernel, column);
    }
    return column;
  }

  kernels() {
    const kernels = [...this.runningKernels()];
    if (!this.sortColumn) return kernels;
    const direction = this.sortDirection === "ascending" ? 1 : -1;
    return kernels
      .map((kernel, index) => ({ kernel, index, value: this.sortValue(kernel) }))
      .sort((left, right) => {
        if (left.value === null || right.value === null) {
          if (left.value !== right.value) return left.value === null ? 1 : -1;
        } else {
          const difference =
            typeof left.value === "number"
              ? left.value - right.value
              : kernelNames.compare(left.value, right.value);
          if (difference) return difference * direction;
        }
        return left.index - right.index;
      })
      .map(({ kernel }) => kernel);
  }

  sortValue(kernel) {
    switch (this.sortColumn) {
      case "gateway":
        return kernel.gatewayName || "Local";
      case "kernel":
        return kernel.displayName || "Unknown";
      case "status":
        return getKernelStatus(kernel);
      case "count":
        return Number.isFinite(kernel.executionCount) ? kernel.executionCount : 0;
      case "time":
        return executionDuration(kernel.lastExecutionTime);
      case "files":
        return this.fileColumn(kernel).sortValue;
      default:
        return null;
    }
  }

  sortBy(column) {
    this.sortDirection =
      this.sortColumn === column && this.sortDirection === "ascending" ? "descending" : "ascending";
    this.sortColumn = column;
    this.update();
  }

  // The kernel of the file active in the workspace centre — as observed off
  // the provider, so every change arrives after jupyter-repl has processed
  // it. No kernel for the active file means no current row.
  currentKernel(kernels = this.kernels()) {
    if (this.activeKernel && kernels.includes(this.activeKernel)) {
      return this.activeKernel;
    }
    return null;
  }

  // The keyboard cursor's kernel, when the cursor is on a live row.
  focusedKernel(kernels = this.kernels()) {
    return kernels.includes(this.focusedSession) ? this.focusedSession : null;
  }

  // What a keyboard action operates on: the cursor when it is placed,
  // otherwise the current row.
  targetKernel(kernels = this.kernels()) {
    return this.focusedKernel(kernels) || this.currentKernel(kernels);
  }

  liveKernel(kernel) {
    if (!kernel || !this.runningKernels().includes(kernel) || kernel.isDestroyed?.()) return null;
    return this.ownsProvider() ? kernel : null;
  }

  // A context command belongs to the clicked row, even when another kernel
  // owns the keyboard cursor. Removed rows must never fall back to that cursor.
  kernelForEvent(event) {
    if (this.destroyed) return null;
    const row = event?.target?.closest?.(".monitor-row");
    if (row) {
      return this.element.contains(row) ? this.liveKernel(this.rowKernels.get(row)) : null;
    }
    return this.liveKernel(this.targetKernel());
  }

  canAct(event, action) {
    return typeof this.kernelForEvent(event)?.[action] === "function";
  }

  canShutdownKernel(kernel) {
    return Boolean(this.liveKernel(kernel) && this.shutdownAvailable(kernel));
  }

  shutdownAvailable(kernel) {
    return typeof kernel.shutdown === "function" && !this.pendingShutdowns.has(kernel);
  }

  canShutdownAny(kernels) {
    return kernels.some(
      (kernel) => this.ownsProvider() && !kernel.isDestroyed?.() && this.shutdownAvailable(kernel),
    );
  }

  shutdownKernel(kernel) {
    if (this.pendingShutdowns.has(kernel)) return this.pendingShutdowns.get(kernel);
    if (!this.canShutdownKernel(kernel)) return Promise.resolve();
    // Mark the operation before calling into the provider: a synchronous
    // removal or another gesture must not submit the same shutdown twice.
    this.pendingShutdowns.set(kernel, null);
    const result = shutdown(kernel);
    const completion = Promise.resolve(result).finally(() => {
      this.pendingShutdowns.delete(kernel);
      if (this.ownsProvider()) {
        this.update();
        lumine.commands.invalidateAvailability();
      }
    });
    this.pendingShutdowns.set(kernel, completion);
    if (this.ownsProvider()) {
      this.update();
      lumine.commands.invalidateAvailability();
    }
    return completion;
  }

  shutdownAll() {
    const kernels = [...new Set(this.runningKernels())];
    return Promise.all(kernels.map((kernel) => this.shutdownKernel(kernel)));
  }

  move(delta) {
    const kernels = this.kernels();
    if (!kernels.length) {
      return;
    }
    this.navigation?.interrupt();
    lumine.scrollbars.reveal(this.element);
    // The cursor moves relative to where it is — or, on the first press,
    // relative to the current row, so going down from the tinted kernel
    // reaches its neighbour rather than re-marking it. With neither, the
    // list is entered from the end the key came from.
    const origin = this.focusedKernel(kernels) || this.currentKernel(kernels);
    let index;
    if (origin) {
      index = Math.min(kernels.length - 1, Math.max(0, kernels.indexOf(origin) + delta));
    } else {
      index = delta > 0 ? 0 : kernels.length - 1;
    }
    this.focusedSession = kernels[index];
    this.revealFocused = true;
    this.update();
    lumine.commands.invalidateAvailability();
  }

  readAfterUpdate() {
    if (!this.revealFocused) return;
    this.revealFocused = false;
    if (!this.visible || !this.focusedSession || !this.element.isConnected) return;
    const row = this.element.querySelector(".monitor-row.focused");
    if (this.rowKernels.get(row) !== this.focusedSession) return;
    const rect = row.getBoundingClientRect();
    const top = this.element.querySelector("thead").getBoundingClientRect().bottom;
    const { scrollEndInset } = lumine.scrollbars.getGeometry(this.element);
    const bottom =
      this.element.getBoundingClientRect().top + this.element.clientHeight - scrollEndInset;
    if (rect.top < top || rect.height > bottom - top) this.element.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) this.element.scrollTop += rect.bottom - bottom;
  }

  // Enter is the end of a keyboard journey: it needs a cursor, opens that
  // kernel's files, and takes the cursor with it.
  confirmFocused() {
    const kernel = this.focusedKernel();
    if (!kernel) {
      return;
    }
    lumine.scrollbars.reveal(this.element);
    this.navigation?.interrupt();
    this.focusedSession = null;
    this.update();
    lumine.commands.invalidateAvailability();
    this.openFilesFor(kernel);
  }

  // Escape drops the cursor and hands focus back to the editor.
  cancelFocus() {
    this.focusedSession = null;
    this.update();
    lumine.commands.invalidateAvailability();
    lumine.workspace.getCenter().activate();
  }

  act(fn, event) {
    const kernel = this.kernelForEvent(event);
    if (kernel) {
      return fn(kernel);
    }
  }

  openFiles(event) {
    this.openFilesFor(this.kernelForEvent(event));
  }

  openFilesFor(kernel) {
    if (!this.liveKernel(kernel)) {
      return;
    }
    for (const filePath of this.filesForKernel(kernel)) openEditor(filePath);
  }

  // The row opens the kernel's files. Its plain kernel-name cell is passive,
  // while individual file links keep their own navigation.
  // The keyboard cursor stays where it is: only keyboard navigation places it.
  handleRowClick(event, kernel) {
    if (event.button !== 0 || event.target.closest("a, button, .monitor-kernel")) {
      return;
    }
    this.openFilesFor(kernel);
  }

  renderFileLinks(kernel, files) {
    return files.map((filePath, index) => {
      const editorId = unsavedEditorId(filePath);
      const openFile = () => {
        if (!this.liveKernel(kernel)) return;
        openEditor(filePath, editorId);
      };

      return dom(
        "span",
        { key: filePath },
        index === 0 ? "" : "  |  ",
        dom("a", { onClick: openFile }, editorId === null ? tildify(filePath) : filePath),
      );
    });
  }

  renderRow(kernel) {
    const kernelName = kernel.displayName || "Unknown";
    const classes = ["monitor-row", "data-table-row"];
    if (kernel === this.activeKernel) {
      classes.push("current");
    }
    if (kernel === this.focusedSession) {
      classes.push("focused");
    }

    return dom(
      "tr",
      {
        key: kernel,
        ref: (row) => {
          if (row) this.rowKernels.set(row, kernel);
        },
        className: classes.join(" "),
        onClick: (event) => this.handleRowClick(event, kernel),
      },
      dom("td", { className: "monitor-gateway" }, kernel.gatewayName || "Local"),
      dom("td", { className: "monitor-kernel" }, kernelName),
      dom("td", { className: "monitor-status" }, getKernelStatus(kernel)),
      dom("td", { className: "monitor-count" }, String(kernel.executionCount ?? 0)),
      dom("td", { className: "monitor-time" }, kernel.lastExecutionTime || "N/A"),
      this.fileColumn(kernel).node,
    );
  }

  renderHeader(column, label, kernels) {
    const sort = dom(
      "button",
      {
        type: "button",
        className: "data-table-sort native-key-bindings",
        onClick: () => this.sortBy(column),
      },
      dom("span", { className: "data-table-sort-label" }, label),
    );
    return dom(
      "th",
      {
        scope: "col",
        attributes: { "aria-sort": this.sortColumn === column ? this.sortDirection : "none" },
      },
      column === "files"
        ? dom(
            "div",
            { className: "data-table-header-controls" },
            sort,
            dom("button", {
              type: "button",
              className: `monitor-shutdown-all data-table-header-action native-key-bindings icon ${lumine.icons.classNameFor("x")}`,
              dataset: { tooltip: "Shutdown all" },
              attributes: { "aria-label": "Shutdown all" },
              disabled: !this.canShutdownAny(kernels),
              onClick: () => this.shutdownAll(),
            }),
          )
        : sort,
    );
  }

  render() {
    if (!this.visible && this.virtualNode) {
      this.renderPending = true;
      return this.virtualNode;
    }
    this.renderPending = false;
    const kernels = this.kernels();

    return dom(
      "div",
      {
        className: `monitor-wrapper data-table-container${kernels.length ? "" : " is-empty"}`,
        tabIndex: -1,
        attributes: { "data-scrollbar": "auto" },
      },
      dom(
        "table",
        { className: "monitor-table data-table" },
        dom(
          "thead",
          null,
          dom(
            "tr",
            { className: "monitor-header" },
            this.renderHeader("gateway", "Gateway"),
            this.renderHeader("kernel", "Kernel"),
            this.renderHeader("status", "Status"),
            this.renderHeader("count", "Count"),
            this.renderHeader("time", "Last Exec Time"),
            this.renderHeader("files", "Files", kernels),
          ),
        ),
        dom(
          "tbody",
          null,
          kernels.map((kernel) => this.renderRow(kernel)),
        ),
      ),
      kernels.length
        ? null
        : dom(
            "div",
            { className: "panel-empty-state" },
            dom(
              "background-tips",
              null,
              dom(
                "ul",
                { className: "centered background-message" },
                dom(
                  "li",
                  null,
                  this.providerAvailable && this.ownsProvider()
                    ? "No running kernels"
                    : "Kernel service unavailable",
                ),
              ),
            ),
          ),
    );
  }

  setVisible(visible) {
    this.visible = visible;
    if (!visible) {
      this.cancelMiddleClick();
      this.navigation?.interrupt();
      this.revealFocused = false;
    } else if (this.renderPending) {
      etch.updateSync(this);
    }
  }

  update() {
    this.renderPending = true;
    if (this.visible) return etch.update(this);
  }

  destroy() {
    if (this.destroyed) return Promise.resolve();
    this.destroyed = true;
    this.cancelMiddleClick();
    for (const close of this.pendingRenames) close();
    for (const subscription of this.kernelSubscriptions.values()) subscription.dispose();
    this.kernelSubscriptions.clear();
    this.disposables.dispose();
    return etch.destroy(this);
  }
}

module.exports = Monitor;
