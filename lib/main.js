const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const { MONITOR_URI } = require("./utils");

let subscriptions = null;
let pane;
let kernelSelection = new ServiceSelection();

// The workspace may restore this pane before activation and before the kernel
// service arrives. Initialize the singleton slot ahead of both paths.
function initialize() {
  pane ??= null;
}

function activate() {
  initialize();
  if (subscriptions) return;
  subscriptions = new CompositeDisposable(
    lumine.commands.add("lumine-workspace", {
      "jupyter-monitor:toggle-focus": () => toggleFocus(),
    }),
    lumine.workspace.addOpener((uri) => (uri === MONITOR_URI ? getMonitorPane() : undefined)),
    new Disposable(() => destroyPane()),
  );
}

function deactivate() {
  kernelSelection.dispose();
  kernelSelection = new ServiceSelection();
  subscriptions?.dispose();
  subscriptions = null;
  destroyPane();
}

function ownsProvider(selection, provider) {
  return selection === kernelSelection && (selection.current ?? null) === provider;
}

function refreshProvider(selection = kernelSelection) {
  if (!pane || selection !== kernelSelection) return;
  const provider = selection.current ?? null;
  pane.setProvider(provider, () => ownsProvider(selection, provider));
}

function consumeJupyterKernel(provider, delivery) {
  const selection = kernelSelection;
  const edge = selection.add(provider, delivery);
  try {
    refreshProvider(selection);
  } catch (error) {
    edge.dispose();
    throw error;
  }
  return new Disposable(() => {
    edge.dispose();
    refreshProvider(selection);
  });
}

function getMonitorPane() {
  initialize();
  if (!pane) {
    require("@lumine-code/etch").setScheduler(lumine.views);
    const MonitorPane = require("./monitor-pane");
    const selection = kernelSelection;
    const provider = selection.current ?? null;
    const created = new MonitorPane(provider, () => ownsProvider(selection, provider));
    created.onDidDestroy(() => {
      if (pane === created) {
        pane = null;
      }
    });
    pane = created;
  }
  refreshProvider();
  return pane;
}

function destroyPane() {
  pane?.destroy();
  pane = null;
}

function deserializeMonitorPane() {
  return getMonitorPane();
}

// Toggle, but focus it when it is being shown: the table is driven by the
// keyboard, so opening it without focus would be half a command.
function toggleFocus() {
  if (!subscriptions || subscriptions.disposed) return;
  const item = getMonitorPane();
  if (item.element.contains(item.element.ownerDocument.activeElement)) {
    lumine.workspace.getCenter().activate();
  } else {
    lumine.workspace.showDockItem(item, { focus: true })?.focus?.();
  }
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "jupyter-monitor",
      tips: [
        "You can see every running kernel, and interrupt or restart any of them, with {{ 'jupyter-monitor:toggle-focus' | keystroke }}",
      ],
    };
  },

  initialize,
  activate,
  deactivate,
  deserializeMonitorPane,
  consumeJupyterKernel,
  toggleFocus,
};
