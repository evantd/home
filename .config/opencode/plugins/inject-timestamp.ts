// ~/.config/opencode/plugins/inject-timestamp.ts
//
// Inject a timestamp into each new user message. (Migrated to OpenCode V2.)
//
// Uses the session "prompt" hook, which runs when a user prompt is admitted,
// BEFORE the message is persisted. The edit becomes the canonical persisted
// user input, so the stamp is:
// - visible in the TUI (part of the stored user message), and
// - frozen at send time, so it never invalidates the KV-cache prefix later.
//
// Why the user message, not the system prompt: the system prompt is the
// KV-cache prefix. A per-minute value there changes the prefix and busts the
// ENTIRE cache every turn (system + full history recomputed). A stamp frozen
// into each user message keeps `system + prior history` byte-stable, so the
// cache is preserved and only the new message is recomputed.
//
// V1 → V2 note: this used the chat.message hook to push a SEPARATE text part.
// V2's prompt hook only exposes the mutable prompt draft (text/files/agents/
// skills), so the stamp is appended to the message text instead. Appending at
// the end keeps any @-mention offsets in the original text valid. The TUI
// renders metadata.displayText rather than the canonical text, so the stamp
// is applied to displayText too when the client set one.
//
// Idempotent: the hook runs once per admission, so exactly one stamp per prompt.

import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "inject-timestamp",
  async setup(ctx) {
    await ctx.session.hook("prompt", (event) => {
      const now = new Date().toLocaleString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })
      const stamp = `\n\nCurrent date/time: ${now}.`
      event.prompt.text = `${event.prompt.text}${stamp}`
      // The TUI renders metadata.displayText (the client's copy of what the
      // user typed) instead of the canonical text, so stamp that too —
      // otherwise the stamp is model-visible but invisible in the UI.
      // If displayText is absent, the TUI falls back to text (already
      // stamped), so only touch it when present.
      const meta = event.metadata as Record<string, unknown> | undefined
      if (meta && typeof meta.displayText === "string") {
        meta.displayText = `${meta.displayText}${stamp}`
      }
    })
  },
})