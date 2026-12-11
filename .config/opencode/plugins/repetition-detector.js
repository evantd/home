// ~/.config/opencode/plugins/repetition-detector.js
//
// Detects model repetition loops and injects corrective messages.
// (Migrated to OpenCode V2.)
// Catches five patterns:
//   1) Consecutive text similarity (same point restated verbatim)
//   2) Tool call cycle detection (same sequence of tools repeated across turns)
//   3) Repeated tool calls within a single message
//   4) Cross-turn single-tool repetition (same tool called N+ times consecutively)
//   5) Repeated shell commands (same command run consecutively)
//
// Conservative defaults to avoid false positives. Tune via env vars.
//
// Usage: Drop in ~/.config/opencode/plugins/ and restart OpenCode.
// Optional env vars:
//   REPETITION_THRESHOLD=0.7      — n-gram overlap threshold (default 0.7 = 70%)
//   REPETITION_MIN_LENGTH=200     — skip short responses for text check (default 200 chars)
//   REPETITION_TOOL_CYCLE=3       — min tools in a cycle to detect (default 3)
//   REPETITION_SINGLE_TOOL=3      — same single tool repeated across turns (default 3)
//   REPETITION_COOLDOWN=60        — seconds between corrections (default 60)
//   REPETITION_LOG_FILE=~/.config/opencode/repetition.log  — log file path
//
// V1 → V2 notes (verified against opencode v2.4.3):
//   - V1's `event` hook + "message.updated" is gone. V2 exposes a typed event
//     stream: we subscribe to "session.step.ended", which fires when an
//     assistant message finishes model work. Event shape:
//     { id, created, type, data: { sessionID, assistantMessageID, finish, ... } }
//   - The event does NOT carry content; the message is fetched via
//     ctx.session.context({ sessionID }) and matched on id. V2 assistant
//     messages carry `content` (not `parts`): TextPart { type: "text", text },
//     ToolPart { type: "tool", name: <tool>, state: { status, input, ... } }.
//     (V1 used `part.tool`; V2 uses `part.name`.)
//   - The shell tool is registered as "shell" in V2 (was "bash" in V1);
//     legacy "bash" names are still accepted for old sessions.
//   - Corrections are injected with ctx.session.prompt({ sessionID, text });
//     V2 returns once the message is queued (fire-and-forget is fine here).
//   - History window is now keyed per session (V1 mixed concurrent sessions
//     into one window, which could cause cross-session false positives).

import { Plugin } from "@opencode/plugin";
import { appendFileSync, mkdirSync, openSync, closeSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const THRESHOLD = parseFloat(process.env.REPETITION_THRESHOLD) || 0.7;
const MIN_LENGTH = parseInt(process.env.REPETITION_MIN_LENGTH) || 200;
const TOOL_CYCLE_MIN = parseInt(process.env.REPETITION_TOOL_CYCLE) || 3;
const SINGLE_TOOL_REPETITION = parseInt(process.env.REPETITION_SINGLE_TOOL) || 3;
const COOLDOWN = parseInt(process.env.REPETITION_COOLDOWN) || 60;
const LOG_FILE = process.env.REPETITION_LOG_FILE || "~/.config/opencode/repetition.log";

// Resolve ~ in path
const logPath = LOG_FILE.startsWith("~")
  ? join(homedir(), LOG_FILE.slice(1))
  : LOG_FILE;

let lastCorrectionTime = 0;

function log(...args) {
  const line = `[${new Date().toISOString()}] [repetition-detector] ${args.join(" ")}\n`;
  try {
    appendFileSync(logPath, line);
  } catch {
    // Logging must never take the plugin down.
  }
}

// ---------- helpers ----------

function getNgrams(text, n = 3) {
  const words = text.toLowerCase().split(/\s+/).filter(w => w.length > 0);
  const ngrams = new Set();
  for (let i = 0; i <= Math.max(0, words.length - n); i++) {
    ngrams.add(words.slice(i, i + n).join(" "));
  }
  return ngrams;
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  const inter = new Set([...a].filter(x => b.has(x)));
  const union = new Set([...a, ...b]);
  return inter.size / union.size;
}

// opencode V2 ToolPart: { type: "tool", name: <tool>, state: { status, input, ... } }
function extractToolFingerprint(content) {
  const toolCalls = [];
  for (const part of content || []) {
    if (part.type === "tool") {
      // Capture both name and arguments for more precise matching
      toolCalls.push({
        name: part.name,
        input: JSON.stringify(part.state?.input || {})
      });
    }
  }
  return toolCalls;
}

// ---------- state ----------

// Cross-process dedupe: multiple OpenCode server processes (the shared
// service plus any editor-spawned ones) and per-location plugin instances
// all see the same durable event stream, so without this every message is
// processed N times (and corrections injected N times — cooldown state is
// per-instance). An atomic O_EXCL claim file makes exactly one instance
// process each message.
const CLAIM_DIR =
  process.env.REPETITION_CLAIM_DIR || join(homedir(), ".cache/opencode/repetition-detector-claims");

function claimMessage(messageID) {
  try {
    mkdirSync(CLAIM_DIR, { recursive: true });
    const file = join(CLAIM_DIR, messageID.replace(/[^A-Za-z0-9_.-]/g, "_"));
    try {
      closeSync(openSync(file, "wx"));
    } catch (err) {
      if (err && err.code === "EEXIST") return false; // another instance got it
      throw err;
    }
    // Opportunistically prune claims older than a day.
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const name of readdirSync(CLAIM_DIR)) {
      try {
        if (statSync(join(CLAIM_DIR, name)).mtimeMs < cutoff) unlinkSync(join(CLAIM_DIR, name));
      } catch {}
    }
    return true;
  } catch {
    return true; // fail open: a duplicate is better than a missed detection
  }
}

// Per-session sliding window of recent assistant messages.
const sessionHistory = new Map(); // sessionID -> entry[]
// session.step.ended fires once per finished assistant message; dedupe by id.
const processedMessages = new Set();

export default Plugin.define({
  id: "repetition-detector",
  setup(ctx) {
    log(`initialized pid=${process.pid} loc=${ctx.location?.directory ?? "?"} (threshold: ${THRESHOLD}, min_length: ${MIN_LENGTH}, cooldown: ${COOLDOWN}s, single_tool_repetition: ${SINGLE_TOOL_REPETITION})`);

    const controller = new AbortController();

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.step.ended"],
          signal: controller.signal,
        })) {
          try {
            await handleMessage(ctx, event);
          } catch (err) {
            log(`hook error: ${err?.message ?? String(err)}`);
          }
        }
      } catch (err) {
        // Stream ended by abort (plugin unload) or transport error.
        if (!controller.signal.aborted) log(`event stream error: ${err?.message ?? String(err)}`);
      }
    })();

    return () => controller.abort();
  },
});

async function handleMessage(ctx, event) {
  const data = event.data || {};
  const sessionID = data.sessionID;
  const messageID = data.assistantMessageID;
  if (!sessionID || !messageID) return;

  if (processedMessages.has(messageID)) return;
  if (!claimMessage(messageID)) return; // another server process/instance owns it
  processedMessages.add(messageID);
  if (processedMessages.size > 200) {
    processedMessages.clear();
    processedMessages.add(messageID);
  }

  // The event only carries message info; fetch the finalized content.
  // context() returns messages after the last compaction; a message may be
  // absent right after a compaction — skip in that case.
  const messages = await ctx.session.context({ sessionID });
  const message = (messages || []).find((m) => m.id === messageID);
  // Only assistant messages; compaction summaries and control messages have
  // other types and are generated, not model output.
  if (!message || message.type !== "assistant") return;

  const content = message.content || [];
  const textParts = content.filter(p => p.type === "text");
  const text = textParts.map(p => p.text).join("\n").trim();
  const toolCalls = extractToolFingerprint(content);

  log(`msg ${messageID}: text_len=${text.length}, tool_calls=${toolCalls.length}, parts=${content.length}`);
  if (toolCalls.length > 0) {
    toolCalls.forEach(tc => log(`  tool: ${tc.name} input=${tc.input.substring(0,100)}`));
  }

  // Check cooldown before anything else (but still track for detection)
  const now = Date.now();
  const inCooldown = now - lastCorrectionTime < COOLDOWN * 1000;

  const entry = { sessionID, text, toolCalls, timestamp: now };
  let history = sessionHistory.get(sessionID) || [];
  history.push(entry);
  // Keep last 6 messages (wider window for cross-turn detection)
  while (history.length > 6) history.shift();
  sessionHistory.set(sessionID, history);

  if (history.length < 2) return;

  const current = history[history.length - 1];
  const prev = history[history.length - 2];
  let reason = null;

  // --- Check 1: Consecutive text similarity ---
  // Only applies when both messages meet MIN_LENGTH threshold
  if (text.length >= MIN_LENGTH && prev.text.length >= MIN_LENGTH) {
    const curNgrams = getNgrams(current.text);
    const prevNgrams = getNgrams(prev.text);
    const sim = jaccard(curNgrams, prevNgrams);

    if (sim >= THRESHOLD) {
      reason = `text overlap ${(sim * 100).toFixed(0)}%`;
      log(`text similarity: ${sim.toFixed(2)}`);
    }
  }

  // --- Check 2: Tool call cycle (same sequence of tools repeated across turns) ---
  if (!reason && toolCalls.length >= TOOL_CYCLE_MIN) {
    const recentTools = history
      .map(e => e.toolCalls.map(t => t.name + "\u0000" + JSON.stringify(t.input)).join(","))
      .filter(Boolean);

    if (recentTools.length >= 2) {
      const lastCycle = recentTools[recentTools.length - 1];
      for (let i = 0; i < recentTools.length - 1; i++) {
        if (recentTools[i] === lastCycle && i < recentTools.length - 2) {
          reason = `tool cycle: ${lastCycle} repeated`;
          log(`tool cycle detected: ${lastCycle}`);
          break;
        }
      }
    }
  }

  // --- Check 3: Repeated tool calls within a single message ---
  if (!reason && toolCalls.length >= 2) {
    const uniqueTools = new Set(toolCalls.map(t => t.name + "\u0000" + JSON.stringify(t.input)));
    if (uniqueTools.size < toolCalls.length * 0.6) {
      reason = `repeated tool calls in one response`;
      log(`within-message repetition: ${toolCalls.length} calls, ${uniqueTools.size} unique`);
    }
  }

  // --- Check 4: Cross-turn single-tool repetition ---
  // Detects when the same tool with similar arguments is called consecutively
  if (!reason && toolCalls.length >= 1) {
    const currentTool = toolCalls[0];
    let consecutiveCount = 1;

    // Count backwards through history for consecutive same-tool calls
    for (let i = history.length - 2; i >= 0; i--) {
      const histEntry = history[i];
      if (histEntry.toolCalls.length >= 1) {
        const histTool = histEntry.toolCalls[0];
        // Match by name and similar arguments (80%+ overlap)
        if (histTool.name === currentTool.name) {
          const argSim = jaccard(
            getNgrams(histTool.input, 2),
            getNgrams(currentTool.input, 2)
          );
          if (argSim >= 0.8 || histTool.input === currentTool.input) {
            consecutiveCount++;
          } else {
            break; // Different arguments, stop counting
          }
        } else {
          break; // Different tool, stop counting
        }
      } else {
        break; // No tools in history entry, stop counting
      }
    }

    if (consecutiveCount >= SINGLE_TOOL_REPETITION) {
      reason = `same tool repeated ${consecutiveCount} times: ${currentTool.name}`;
      log(`cross-turn repetition: ${consecutiveCount} consecutive calls to ${currentTool.name}`);
    }
  }

  // --- Check 5: Repeated shell commands ---
  // Detects when the same shell command is run multiple times consecutively.
  // The shell tool is "shell" in V2 ("bash" in V1; both accepted).
  if (!reason) {
    const shellPattern = /^(shell|bash)$/i;
    const currentShell = toolCalls.find(tc => shellPattern.test(tc.name));
    if (currentShell) {
      let consecutiveShell = 1;
      for (let i = history.length - 2; i >= 0; i--) {
        const histEntry = history[i];
        const histShell = histEntry.toolCalls.find(tc => shellPattern.test(tc.name));
        if (histShell && histShell.input === currentShell.input) {
          consecutiveShell++;
        } else {
          break;
        }
      }
      if (consecutiveShell >= 2) {
        reason = `same shell command repeated ${consecutiveShell} times`;
        log(`shell repetition: ${consecutiveShell} consecutive identical shell commands`);
      }
    }
  }

  // --- Act ---
  if (reason) {
    log(`REPETITION DETECTED: ${reason}`);
    if (inCooldown) {
      log(`in cooldown (${COOLDOWN}s) — skipping correction injection`);
      return;
    }
    lastCorrectionTime = now;

    const correctionText = `[System] Repetition detected: ${reason}. Stop repeating yourself. Either the previous attempt failed for a reason you need to address, or you need to take a different approach entirely.`;

    try {
      // The correction is a nudge the model should see and react to, so a
      // model turn follows it (V2 prompt returns once queued; that's fine).
      await ctx.session.prompt({ sessionID, text: correctionText });
      log("correction injected");
    } catch (err) {
      log(`Failed to inject correction: ${err.message}`);
    }
  } else if (history.length >= 2) {
    // Fresh turn — clear window if similarity is very low
    const curNgrams = getNgrams(current.text);
    const prevNgrams = getNgrams(prev.text);
    const sim = jaccard(curNgrams, prevNgrams);
    if (sim < 0.15) {
      log("fresh turn — clearing history window");
      history.length = 1;
    }
  }
}