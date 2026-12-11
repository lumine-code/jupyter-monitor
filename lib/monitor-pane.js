const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const { MONITOR_URI } = require("./utils");
const Monitor = require("./monitor");

// A restored monitor must be constructible before the kernel service is
// available. This adapter renders the real empty table without pretending any
// live kernel state survived the reload.
const EMPTY_PROVIDER = Object.freeze({
  getRunningKernels: () => [],
  getFilesForKernel: () => [],
  observeActiveKernel(callback) {
    callback(null);
    return new Disposable();
  },
  onDidChangeKernels: () => new Disposable(),
});

class MonitorPane {
  constructor(provider = null, isProviderLive) {
    this.emitter = new Emitter();
    this.element = document.createElement("div");
    this.element.classList.add("jupyter-monitor", "tab-content-separated");
    this.element.tabIndex = -1;

    this.component = null;
    this.setProvider(provider, isProviderLive);

    this.element.addEventListener("focus", this.redirectFocus);
    this.disposer = new CompositeDisposable(
      new Disposable(() => this.element.removeEventListener("focus", this.redirectFocus)),
      new Disposable(() => this.component?.destroy()),
      new Disposable(() => cancelAnimationFrame(this.focusFrame)),
    );
  }

  getTitle = () => "Kernel Monitor";
  getIconName = () => "pulse";
  getURI = () => MONITOR_URI;
  getDefaultLocation = () => "bottom";
  getAllowedLocations = () => ["bottom"];

  // The table is what takes the keyboard, not the pane wrapper around it.
  getFocusTarget() {
    return this.element.querySelector(".monitor-wrapper") || this.element;
  }

  redirectFocus = (event) => {
    if (event.target !== this.element) {
      return;
    }
    const target = this.getFocusTarget();
    if (target !== this.element) {
      cancelAnimationFrame(this.focusFrame);
      this.focusFrame = requestAnimationFrame(() => {
        // Stand down when focus moved on while this was pending: an explicit
        // focusExpression() — or the user clicking anywhere — must not be
        // overridden by a deferred hand-off from an earlier focus.
        if (!this.destroyed && document.activeElement === this.element) {
          this.getFocusTarget().focus?.({ preventScroll: true });
        }
      });
    }
  };

  focus = () => {
    this.getFocusTarget().focus?.({ preventScroll: true });
  };

  // Service consumption can follow startup deserialization. Rebuild the view
  // against the live provider while keeping the same pane item and dock slot.
  setProvider(provider, isProviderLive = () => true) {
    if (this.destroyed) return;
    const previous = this.component;
    if (previous?.provider === (provider || EMPTY_PROVIDER) || !isProviderLive()) return;
    const replacement = new Monitor({
      provider: provider || EMPTY_PROVIDER,
      providerAvailable: Boolean(provider),
      isProviderLive,
    });
    // Providers may synchronously change while the new view subscribes.
    if (this.destroyed || this.component !== previous || !isProviderLive()) {
      replacement.destroy();
      return;
    }
    const hadFocus = previous?.element.contains(this.element.ownerDocument.activeElement);
    this.component = replacement;
    previous?.destroy();
    if (this.destroyed || this.component !== replacement) return;
    this.element.replaceChildren(replacement.element);
    if (hadFocus) this.focus();
  }

  serialize() {
    return { deserializer: "jupyter-monitor/MonitorPane" };
  }

  /**
   * Notify the workspace when this item is destroyed directly.
   *
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.disposer.dispose();
    this.element.remove();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

module.exports = MonitorPane;
