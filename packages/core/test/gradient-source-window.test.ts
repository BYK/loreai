import { beforeEach, expect, it } from "vitest";
import { db, ensureProject, loadForceMinLayer } from "../src/db";
import {
  transform,
  estimateMessages,
  setModelLimits,
  setMaxLayer0Tokens,
  evictSession,
  FullSourceRequired,
  inspectSessionState,
  setForceMinLayer,
  needsUrgentDistillation,
  calibrate,
  resetCalibration,
  onIdleResume,
  setLastTurnAtForTest,
} from "../src/gradient";
import type { LoreMessageWithParts } from "../src/types";

const projectPath = "/test/gradient-source-window";
const sid = "gradient-source-window";
const messages: LoreMessageWithParts[] = Array.from(
  { length: 600 },
  (_, i) => ({
    info: {
      id: `source-${i}`,
      sessionID: sid,
      role: i % 2 ? "assistant" : "user",
      time: { created: i },
    },
    parts: [
      {
        type: "text",
        id: `part-${i}`,
        sessionID: sid,
        messageID: `source-${i}`,
        text: `message ${i}: ` + "useful context ".repeat(25),
      },
    ],
  }),
) as LoreMessageWithParts[];
beforeEach(() => {
  ensureProject(projectPath);
  resetCalibration(sid);
  // The default first-turn overhead exceeds this deliberately small model.
  // Seed measured zero overhead so pin/plain-stage tests actually reach them.
  calibrate(0, sid);
  setModelLimits({ context: 16_000, output: 2_000 });
  setMaxLayer0Tokens(8_000);
});
const metadata = (offset: number) => ({
  offset,
  omittedTokens: estimateMessages(messages.slice(0, offset)),
  prefixTokens: Array.from({ length: offset + 1 }, (_, n) =>
    estimateMessages(messages.slice(0, n)),
  ),
  previousWindowIDs: [] as string[],
});
it("selects exactly the full path's window using omitted source aggregates", () => {
  const expected = transform({
    messages: structuredClone(messages),
    sessionID: sid,
    projectPath,
  });
  evictSession(sid);
  const actual = transform({
    messages: structuredClone(messages.slice(300)),
    sessionID: sid,
    projectPath,
    sourceWindow: metadata(300),
  });
  expect(actual).toEqual(expected);
});
it("requires full source on budget expansion without consuming gradient state", () => {
  const seeded = transform({
    messages: structuredClone(messages),
    sessionID: sid,
    projectPath,
  });
  expect(seeded.layer).toBe(1);
  expect(seeded.usable).toBeGreaterThan(0);
  const before = inspectSessionState(sid);
  expect(before?.hasRawWindowCache).toBe(true);
  expect(() =>
    transform({
      messages: structuredClone(messages.slice(-3)),
      sessionID: sid,
      projectPath,
      sourceWindow: {
        ...metadata(597),
        previousWindowIDs: messages.map((m) => m.info.id),
      },
    }),
  ).toThrow("Full source required: window_exhausted");
  expect(inspectSessionState(sid)).toEqual(before);
});

it("keeps checkpoint rewind evidence after an unpublished edit", () => {
  const initial = transform({ messages, sessionID: sid, projectPath });
  expect(initial.layer).toBe(1);
  expect(initial.distilledTokens).toBe(0);
  const offset = 300;
  const edited = messages.slice();
  edited[2] = {
    ...edited[2],
    info: { ...edited[2].info, id: "source-unpublished-edit" },
  };
  expect(
    transform({ messages: edited, sessionID: sid, projectPath })
      .distilledTokens,
  ).toBe(0);
  const appended = {
    ...messages[0],
    info: { ...messages[0].info, id: "source-append" },
  };
  const result = transform({
    messages: [...messages.slice(offset), appended],
    sessionID: sid,
    projectPath,
    sourceWindow: {
      ...metadata(offset),
      omittedMessageIDs: messages.slice(0, offset).map((m) => m.info.id),
      previousWindowIDs: initial.messages.map((m) => m.info.id),
    },
  });
  expect(result.layer).toBe(1);
  expect(result.distilledTokens).toBe(0);

  const pid = ensureProject(projectPath);
  db()
    .query(`INSERT INTO distillations (id, project_id, session_id, narrative,
      facts, observations, source_ids, generation, token_count, archived, created_at)
      VALUES ('source-rewind-summary', ?, ?, '', '[]', 'Older work', '[]', 0, 30, 0, 1)`)
    .run(pid, sid);
  try {
    setLastTurnAtForTest(sid, Date.now() - 10 * 60_000);
    expect(onIdleResume(sid, 5 * 60_000).triggered).toBe(true);
    const replay = messages.slice(0, 3);
    const rewound = transform({
      messages: replay,
      sessionID: sid,
      projectPath,
    });
    expect(rewound.distilledTokens).toBe(0);
    expect(rewound.messages.map((m) => m.info.id)).toEqual(
      replay.map((m) => m.info.id),
    );
  } finally {
    db()
      .query("DELETE FROM distillations WHERE id = 'source-rewind-summary'")
      .run();
  }
});

it.each([2, 4] as const)(
  "retries an exhausted layer %s scan without consuming one-shot escalation",
  (layer) => {
    const seeded = transform({
      messages: structuredClone(messages),
      sessionID: sid,
      projectPath,
    });
    expect(seeded.layer).toBe(1);
    expect(seeded.usable).toBeGreaterThan(0);
    needsUrgentDistillation(sid);
    setForceMinLayer(layer, sid);
    const before = inspectSessionState(sid);
    expect(() =>
      transform({
        messages: structuredClone(messages.slice(-3)),
        sessionID: sid,
        projectPath,
        sourceWindow: {
          ...metadata(597),
          previousWindowIDs: messages.map((m) => m.info.id),
        },
      }),
    ).toThrow("Full source required: window_exhausted");
    expect(loadForceMinLayer(sid)).toBe(layer);
    expect(inspectSessionState(sid)).toEqual(before);
    expect(needsUrgentDistillation(sid)).toBe(false);
  },
);

it("requires the full source for an uninterrupted tool chain", () => {
  const partial = structuredClone(messages.slice(-2));
  expect(() =>
    transform({
      messages: partial,
      sessionID: sid,
      projectPath,
      sourceWindow: metadata(598),
    }),
  ).toThrow(FullSourceRequired);
});

it.each([2, 4] as const)(
  "consumes forced layer %s durably when the source offset is zero",
  (layer) => {
    setForceMinLayer(layer, sid);
    expect(loadForceMinLayer(sid)).toBe(layer);
    const result = transform({
      messages: structuredClone(messages),
      sessionID: sid,
      projectPath,
      sourceWindow: metadata(0),
    });
    expect(result.layer).toBeGreaterThanOrEqual(layer);
    expect(loadForceMinLayer(sid)).toBe(0);
    evictSession(sid);
    expect(loadForceMinLayer(sid)).toBe(0);
  },
);
