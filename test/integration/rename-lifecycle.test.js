const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

describe("public session rename ownership", () => {
  let main, pane, events, views, session, edges, attachRename;

  beforeEach((t) => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
    edges = new CompositeDisposable();
    views = [];
    events = new Emitter();
    session = {
      id: "rename-session",
      generation: 1,
      displayName: "Remote",
      gatewayName: "gateway",
      capabilities: { rename: true },
      executionState: "idle",
      isDestroyed: () => false,
      onDidChangeStatus: (callback) => events.on("status", callback),
      onDidChangeGeneration: (callback) => events.on("generation", callback),
      onDidDestroy: (callback) => events.on("destroy", callback),
      rename: t.mock.fn(async () => true),
      interrupt: t.mock.fn(),
      restart: t.mock.fn(),
      shutdown: t.mock.fn(),
    };
    const provider = {
      getRunningKernels: () => [session],
      getFilesForKernel: () => [],
      observeActiveKernel(callback) {
        callback(session);
        return new Disposable();
      },
      onDidChangeKernels: () => new Disposable(),
    };
    edges.add(main.consumeJupyterKernel(provider));
    pane = main.deserializeMonitorPane();
    const RenameView = require("../../lib/rename-view");
    attachRename = RenameView.prototype.attach;
    t.mock.method(RenameView.prototype, "attach", function () {
      views.push(this);
    });
  });
  afterEach(async () => {
    edges.dispose();
    main.deactivate();
    await Promise.all(views.map((view) => view.destroyPromise));
    events.dispose();
  });

  it("uses the public rename method once and releases its input editor", () => {
    const baseline = lumine.textEditors.getEditors().length;
    pane.component.promptRename(session);
    assert.equal(lumine.textEditors.getEditors().length, baseline);
    views[0].miniEditor.setText("Renamed session");
    views[0].confirm();
    views[0].confirm();
    assert.deepEqual(
      session.rename.mock.calls.map((call) => call.arguments),
      [["Renamed session"]],
    );
    assert.equal(lumine.textEditors.getEditors().length, baseline);
    assert.ok(pane.component.pendingRenames.size === 0);
  });

  it("cancels the rename input on generation replacement", () => {
    pane.component.promptRename(session);
    session.generation++;
    events.emit("generation", session.generation);
    assert.equal(views[0].closed, true);
    views[0].confirm();
    assert.equal(session.rename.mock.callCount(), 0);
  });

  it("retires pending rename ownership when its modal panel is destroyed", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const baseline = lumine.textEditors.getEditors().length;
    pane.component.promptRename(session);
    const view = views[0];
    attachRename.call(view);
    const editor = view.miniEditor;
    assert.equal(pane.component.pendingRenames.size, 1);
    view.host.getPanel().destroy();
    await view.destroyPromise;
    assert.equal(view.closed, true);
    assert.equal(view.dialog.isDestroyed(), true);
    assert.equal(editor.isDestroyed(), true);
    assert.equal(lumine.textEditors.getEditors().length, baseline);
    assert.ok(pane.component.pendingRenames.size === 0);
    assert.equal(session.rename.mock.callCount(), 0);
  });

  it("closes old rename inputs on provider withdrawal without shutting down sessions", () => {
    pane.component.promptRename(session);
    const previous = pane.component;
    edges.dispose();
    assert.equal(views[0].closed, true);
    assert.equal(previous.destroyed, true);
    assert.notEqual(pane.destroyed, true);
    assert.deepEqual(pane.component.provider.getRunningKernels(), []);
    assert.equal(session.shutdown.mock.callCount(), 0);
    assert.equal(session.rename.mock.callCount(), 0);
    assert.equal(events.handlersByEventName.status, undefined);
    assert.equal(events.handlersByEventName.generation, undefined);
  });

  it("does not build rename UI when the public capability is absent", () => {
    session.capabilities.rename = false;
    pane.component.promptRename(session);
    assert.deepEqual(views, []);
    assert.equal(session.rename.mock.callCount(), 0);
  });
});
