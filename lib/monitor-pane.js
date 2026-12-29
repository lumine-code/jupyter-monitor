const { AnimationFrame, CompositeDisposable, Disposable, Emitter } = require("lumine");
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
    this.visible = false;
    this.setProvider(provider, isProviderLive);

    this.focusFrame = new AnimationFrame();
    this.element.addEventListener("focus", this.redirectFocus);
    this.disposer = new CompositeDisposable(
      this.focusFrame,
      lumine.workspace.observeDockItemVisibility(this, (visible) => {
        this.visible = visible;
        this.component?.setVisible(visible);
      }),
      new Disposable(() => this.element.removeEventListener("focus", this.redirectFocus)),
      new Disposable(() => this.component?.destroy()),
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

  didAttachToWindow() {
    if (this.focusFrame.pending) this.redirectFocus();
  }

  redirectFocus = () => {
    const document = this.element.ownerDocument;
    if (document.activeElement !== this.element) return this.focusFrame.cancel();
    this.focusFrame.schedule(document.defaultView, () => {
      // Re-resolve the target after any render or provider replacement.
      if (
        this.element.ownerDocument === document &&
        document.activeElement === this.element &&
        document.hasFocus()
      )
        this.focus();
    });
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
      visible: this.visible,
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
