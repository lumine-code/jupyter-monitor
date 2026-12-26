const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Monitor rename modal host", () => {
  let view;

  beforeEach(() => globalThis.attachToDOM(lumine.workspace.getElement()));
  afterEach(async () => {
    view?.close();
    await view?.destroyPromise;
  });

  it("confirms through InputDialog and retires the input editor once", async (t) => {
    const RenameView = require("../../lib/rename-view");
    const confirmed = t.mock.fn();
    const baseline = lumine.textEditors.getEditors().length;
    view = new RenameView({ prompt: "Session name", defaultText: "Previous" }, confirmed);
    view.attach();
    const editor = view.miniEditor;
    assert.equal(lumine.textEditors.getEditors().length, baseline + 1);
    assert.equal(editor.getText(), "Previous");
    editor.setText("New session");
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    await view.destroyPromise;
    view.confirm();
    assert.deepEqual(
      confirmed.mock.calls.map((call) => call.arguments),
      [["New session"]],
    );
    assert.equal(editor.isDestroyed(), true);
    assert.equal(lumine.textEditors.getEditors().length, baseline);
  });

  it("lets Escape cancel through the host and delivers cancellation once", async (t) => {
    const RenameView = require("../../lib/rename-view");
    const cancelled = t.mock.fn();
    view = new RenameView({ prompt: "Session name" }, null, cancelled);
    view.attach();
    lumine.commands.dispatch(view.miniEditor.getElement(), "core:cancel");
    await view.destroyPromise;
    view.cancel();
    assert.equal(cancelled.mock.callCount(), 1);
    assert.equal(view.host.isDestroyed(), true);
  });
});
