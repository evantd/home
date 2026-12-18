import type { Plugin } from "@opencode-ai/plugin"

/**
 * Inject a timestamp into each new user message.
 *
 * Uses the chat.message hook, which fires when a user message is created,
 * BEFORE its parts are persisted. Parts pushed here are saved to the session,
 * so the stamp is:
 * - visible in the TUI (a normal, non-synthetic text part), and
 * - frozen at send time, so it never invalidates the KV-cache prefix later.
 *
 * Why the user message, not the system prompt: the system prompt is the
 * KV-cache prefix. A per-minute value there changes the prefix and busts the
 * ENTIRE cache every turn (system + full history recomputed). A stamp frozen
 * into each user message keeps `system + prior history` byte-stable, so the
 * cache is preserved and only the new message is recomputed.
 *
 * Why not experimental.chat.messages.transform: that hook only shapes the
 * outgoing LLM request — it runs on a snapshot of the store, and parts pushed
 * there are ephemeral. The model sees them, but they are never persisted, so
 * the TUI (which renders the stored session) never shows them.
 *
 * Idempotent: one part per message (id derived from messageID).
 */
export const TimestampPlugin: Plugin = async () => {
  return {
    "chat.message": async (_input, output) => {
      const msg = output.message
      // Part IDs must start with "prt" (opencode validates this in Session.updatePart).
      // Derived from the message ID so it stays deterministic + idempotent.
      const partId = `prt_timestamp_${msg.id}`
      if (output.parts.some((p) => p.id === partId)) return

      const now = new Date().toLocaleString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })

      output.parts.push({
        id: partId,
        sessionID: msg.sessionID,
        messageID: msg.id,
        type: "text",
        text: `\n\nCurrent date/time: ${now}.`,
        time: { start: Date.now(), end: Date.now() },
      })
    },
  }
}
