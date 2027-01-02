import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  buildAnchoredRecallMarker,
  cleanupRecallStore,
  expandRecallMarkers,
} from "../src/recall";
import { parseAnthropicRequest } from "../src/translate/anthropic";
import type { GatewayMessage, RecallStore } from "../src/translate/types";

const ANCHOR = "11111111-1111-4111-8111-111111111111";

/** How anchors were fingerprinted up to 0.41.1: raw blocks, no normalizing. */
function releasedFingerprint(messages: GatewayMessage[]): string {
  const hash = createHash("sha256");
  messages.forEach((message, index) => {
    const payload = JSON.stringify([
      index,
      message.role,
      message.provenanceContent ?? message.content,
    ]);
    hash.update(`${Buffer.byteLength(payload)}:${payload}`);
  });
  return hash.digest("hex");
}

test("recalls stored by an earlier release are still replayed", () => {
  const history = [
    { role: "user", content: [{ type: "text", text: "Hi" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Hm.", signature: "sig-1" },
        { type: "text", text: "Hello." },
      ],
    },
    { role: "user", content: [{ type: "text", text: "Search memory" }] },
  ];
  const parse = (messages: unknown[]) =>
    parseAnthropicRequest({ model: "m", max_tokens: 1, messages }, {});
  const store: RecallStore = new Map([
    [
      `anchor:${ANCHOR}`,
      {
        toolUseId: "toolu_1",
        anchorId: ANCHOR,
        anchorContextId: releasedFingerprint(parse(history).messages),
        input: { query: "kafka", scope: "all" },
        position: 0,
        result: "## Recall Results",
      },
    ],
  ]);
  const marker = buildAnchoredRecallMarker(
    "kafka",
    "all",
    undefined,
    undefined,
    ANCHOR,
  );
  const next = () =>
    parse([
      ...history,
      { role: "assistant", content: [{ type: "text", text: marker }] },
      { role: "user", content: [{ type: "text", text: "Go on" }] },
    ]);

  const kept = next();
  cleanupRecallStore(kept, store);
  expect(store.size).toBe(1);

  const expanded = next();
  expandRecallMarkers(expanded, store);
  expect(JSON.stringify(expanded.messages)).toContain("## Recall Results");

  // That release left the follow-up's thinking out on replay. Adding it now
  // would send a block that no longer matches what came before it.
  const withThinking = parse([
    ...history,
    {
      role: "assistant",
      content: [
        { type: "text", text: marker },
        { type: "thinking", thinking: "So.", signature: "sig-2" },
        { type: "text", text: "Found it." },
      ],
    },
    { role: "user", content: [{ type: "text", text: "Go on" }] },
  ]);
  const exactRecallIds = new Set<string>();
  expandRecallMarkers(withThinking, store, { exactRecallIds });
  expect(JSON.stringify(withThinking.messages)).toContain("Found it.");
  expect(JSON.stringify(withThinking.messages)).not.toContain("sig-2");
  expect(exactRecallIds.size).toBe(0);

  // Changed history still invalidates it.
  history[0].content[0].text = "Something else";
  const edited = next();
  expandRecallMarkers(edited, store);
  expect(JSON.stringify(edited.messages)).not.toContain("## Recall Results");
});
