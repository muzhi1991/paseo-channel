import test from "node:test";
import assert from "node:assert/strict";
import { parseChannelMessage } from "../client/channel-message.ts";
import { formatEvent } from "../server/delivery.ts";

test("renders existing channel envelopes and decodes escaped text exactly once", () => {
  const content = '第一行\n<hello> &lt; "test"\n';
  const meta = {
    user: "someoneLee",
    message_id: "7",
    ts: "2026-11-29T15:44:27.000Z",
    custom: 'x&">\ny',
  };
  const message = parseChannelMessage(
    formatEvent("telegram", { content, meta }),
  )!;
  assert.equal(message.source, "telegram");
  assert.equal(message.content, content);
  assert.deepEqual({ ...message.meta }, meta);
  assert.equal(
    parseChannelMessage(formatEvent("another_channel", { content: "" }))
      ?.content,
    "",
  );
});

test("leaves ordinary messages, quoted examples and malformed envelopes in the native timeline", () => {
  const envelope = formatEvent("telegram", { content: "hello" });
  for (const text of [
    "hello",
    "example:\n" + envelope,
    envelope + "\nquestion",
    envelope + envelope,
    '<channel source="x" stray>\nhi\n</channel>',
    '<channel source="x" source="y">\nhi\n</channel>',
  ]) {
    assert.equal(parseChannelMessage(text), undefined);
  }
});
