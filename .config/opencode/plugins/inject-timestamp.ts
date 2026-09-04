import type { Plugin } from "@opencode-ai/plugin"

/**
 * Inject a fresh timestamp into the LATEST user message — NOT the system prompt.
 *
 * Why not the system prompt: it is the KV-cache prefix. A per-minute value there
 * changes the prefix from token 0, so the ENTIRE cache busts every turn (system +
 * full history recomputed). Appending to the newest user message keeps
 * `system + prior history` byte-stable, so the cache is preserved and only the new
 * message is recomputed. Each message's stamp is frozen at send time, so it never
 * invalidates the cache later.
 *
 * Idempotent: one injected text part per user message (id derived from messageID),
 * so the transform re-running within a turn doesn't stack duplicate stamps.
 *
 * Not marked synthetic: the stamp is intentionally visible in the TUI.
 */
export const TimestampPlugin: Plugin = async () => {
  return {
    "experimental.chat.messages.transform": async (_input, output) => {
      let lastUser: (typeof output.messages)[number] | undefined
      for (const m of output.messages) {
        if (m.info.role === "user") lastUser = m
      }
      if (!lastUser) return

      const partId = `part_timestamp_${lastUser.info.id}`
      if (lastUser.parts.some((p) => p.id === partId)) return

      const now = new Date().toLocaleString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })

      lastUser.parts.push({
        id: partId,
        sessionID: lastUser.info.sessionID,
        messageID: lastUser.info.id,
        type: "text",
        text: `\n\nCurrent date/time: ${now}.`,
      })
    },
  }
}
