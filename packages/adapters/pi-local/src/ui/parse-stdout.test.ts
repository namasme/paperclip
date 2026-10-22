import { describe, expect, it } from "vitest";
import { parsePiStdoutLine, resetParserState } from "./parse-stdout.js";

const TS = "2026-09-08T12:00:00.000Z";

function line(event: Record<string, unknown>): string {
  return JSON.stringify(event);
}

describe("parsePiStdoutLine", () => {
  it("emits assistant entries for assistant-role message_end", () => {
    const entries = parsePiStdoutLine(line({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "All done" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "All done" },
    ]);
  });

  it("emits thinking and assistant entries from message_end content", () => {
    const entries = parsePiStdoutLine(line({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "Answer" },
        ],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "thinking", ts: TS, text: "hmm" },
      { kind: "assistant", ts: TS, text: "Answer" },
    ]);
  });

  it("regression: attributes user-role message_end text to the user, not the assistant", () => {
    const entries = parsePiStdoutLine(line({
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "tool results fed back" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "user", ts: TS, text: "tool results fed back" },
    ]);
  });

  it("keeps the historical assistant assumption when message_end has no role", () => {
    const entries = parsePiStdoutLine(line({
      type: "message_end",
      message: {
        content: [{ type: "text", text: "legacy event" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "legacy event" },
    ]);
  });

  it("emits assistant entries for assistant-role turn_end", () => {
    const entries = parsePiStdoutLine(line({
      type: "turn_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Turn complete" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "Turn complete" },
    ]);
  });

  it("regression: attributes user-role turn_end text to the user, not the assistant", () => {
    const entries = parsePiStdoutLine(line({
      type: "turn_end",
      message: {
        role: "user",
        content: [{ type: "text", text: "user-side content" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "user", ts: TS, text: "user-side content" },
    ]);
  });

  it("keeps the historical assistant assumption when turn_end has no role", () => {
    const entries = parsePiStdoutLine(line({
      type: "turn_end",
      message: {
        content: [{ type: "text", text: "legacy turn" }],
      },
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "legacy turn" },
    ]);
  });

  it("matches turn_end tool results with pending tool calls", () => {
    resetParserState();
    parsePiStdoutLine(line({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "/tmp/a.txt" },
    }), TS);

    const entries = parsePiStdoutLine(line({
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      toolResults: [
        { toolCallId: "tool-1", toolName: "read", content: "file contents", isError: false },
      ],
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "done" },
      {
        kind: "tool_result",
        ts: TS,
        toolUseId: "tool-1",
        toolName: "read",
        content: "file contents",
        isError: false,
      },
    ]);
  });

  it("extracts the final assistant message and usage from agent_end", () => {
    const entries = parsePiStdoutLine(line({
      type: "agent_end",
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Final answer" }],
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            cacheRead: 10,
            cost: { total: 0.002 },
          },
        },
      ],
    }), TS);

    expect(entries).toEqual([
      { kind: "assistant", ts: TS, text: "Final answer" },
      {
        kind: "result",
        ts: TS,
        text: "Run completed",
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 10,
        costUsd: 0.002,
        subtype: "end",
        isError: false,
        errors: [],
      },
    ]);
  });

  it("emits tool_call and tool_result entries for tool execution", () => {
    resetParserState();
    const started = parsePiStdoutLine(line({
      type: "tool_execution_start",
      toolCallId: "tool-2",
      toolName: "bash",
      args: { command: "echo hi" },
    }), TS);
    const ended = parsePiStdoutLine(line({
      type: "tool_execution_end",
      toolCallId: "tool-2",
      toolName: "bash",
      result: "hi",
      isError: false,
    }), TS);

    expect(started).toEqual([
      { kind: "tool_call", ts: TS, name: "bash", input: { command: "echo hi" }, toolUseId: "tool-2" },
    ]);
    expect(ended).toEqual([
      { kind: "tool_result", ts: TS, toolUseId: "tool-2", toolName: "bash", content: "hi", isError: false },
    ]);
  });

  it("passes streaming text and thinking deltas through", () => {
    const textDelta = parsePiStdoutLine(line({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "par" },
    }), TS);
    const thinkingDelta = parsePiStdoutLine(line({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "plan" },
    }), TS);

    expect(textDelta).toEqual([{ kind: "assistant", ts: TS, text: "par", delta: true }]);
    expect(thinkingDelta).toEqual([{ kind: "thinking", ts: TS, text: "plan", delta: true }]);
  });

  it("filters RPC protocol messages", () => {
    expect(parsePiStdoutLine(line({ type: "response", id: "r1" }), TS)).toEqual([]);
    expect(parsePiStdoutLine(line({ type: "extension_ui_request" }), TS)).toEqual([]);
    expect(parsePiStdoutLine(line({ type: "extension_ui_response" }), TS)).toEqual([]);
    expect(parsePiStdoutLine(line({ type: "extension_error" }), TS)).toEqual([]);
  });

  it("treats non-JSON lines as raw stdout", () => {
    expect(parsePiStdoutLine("not json at all", TS)).toEqual([
      { kind: "stdout", ts: TS, text: "not json at all" },
    ]);
  });

  it("falls back to stdout for unknown event types", () => {
    const raw = line({ type: "mystery_event", payload: 1 });
    expect(parsePiStdoutLine(raw, TS)).toEqual([
      { kind: "stdout", ts: TS, text: raw },
    ]);
  });
});
