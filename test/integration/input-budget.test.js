const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");

describe("Monitor rename input budget", () => {
  let view;
  beforeEach(() => {});
  afterEach(async () => {
    view?.close();
    await view?.destroyPromise;
  });
  it("preserves an oversized name and resumes confirmation after shortening", async (t) => {
    const RenameView = require("../../lib/rename-view"),
      confirmed = t.mock.fn();
    view = new RenameView({ prompt: "Name", defaultText: "previous" }, confirmed);
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    const editor = view.miniEditor,
      original = editor.getText;
    t.mock.method(editor, "getText", () => {
      if (editor.getBuffer().getLength() > 4096) throw new Error("oversized name was read");
      return original.call(editor);
    });
    editor.getBuffer().setText(source);
    view.confirm();
    assert.equal(confirmed.mock.callCount(), 0);
    assert.notEqual(view.closed, true);
    assert.equal(view.dialog.getQueryStatus().available, false);
    assert.equal(view.confirmButton.disabled, true);
    await require("@lumine-code/etch").getScheduler().getNextUpdatePromise();
    assert.notEqual(view.element.querySelector(".message-line.text-warning"), null);
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    editor.setText("new name");
    assert.equal(view.dialog.getQueryStatus().available, true);
    assert.equal(view.confirmButton.disabled, false);
    view.confirm();
    assert.deepEqual(
      confirmed.mock.calls.map((call) => call.arguments),
      [["new name"]],
    );
    assert.equal(view.closed, true);
  });
});
