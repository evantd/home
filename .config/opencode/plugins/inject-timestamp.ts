import type { Plugin } from "@opencode-ai/plugin"

export const TimestampPlugin: Plugin = async () => {
  return {
    "experimental.chat.system.transform": async (_input, output) => {
      const now = new Date().toLocaleString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })
      // Push to preserve prompt caching on system[0]
      output.system.push(`Current date/time: ${now}.`)
    },
  }
}
