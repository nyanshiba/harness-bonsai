import { Plugin } from "@opencode/plugin"

// Scoped failure guidance for the webfetch tool.
//
// Origin: moved out of ~/.config/opencode/AGENTS.md. A global instruction
// line costs tokens on every model call even though it is only relevant when
// a WebFetch call actually fails, so it belongs on the failure event itself.
// Flat cost otherwise: zero.
//
// Delivery: `execute.after` fires on the failure, but the text the model
// receives is rendered from the nested cause, not from `event.error.message`
// (verified in-env: rewriting the wrapper message "Unable to fetch <url>" left
// the model-facing text unchanged). The hook therefore only records the URL;
// the next model call's `context` hook pushes a reminder once, in the same
// request that carries the failing result.
//
// The reminder must be an order, not advice. A soft "notify the user" was read
// as permission to retry, so it asks for a question tool call with explicit
// options. The exact question payload is deliberately not embedded: the tool
// input schema differs across builds (`question` vs `questions`), and the model
// already has the schema in its prompt. A plugin cannot call the question tool
// itself, so `permission.evaluate` denies further webfetch/websearch until the
// question tool runs. The denial reason is model-facing (BlockedError), which
// keeps the instruction attached to the blocked call.
//
// Subagent sessions have no user to answer a question, so they only get the
// advisory text. They are detected by `Session.Info.parentID`; the agent's
// `mode` is a second gate for agents configured explicitly as subagents.
const FAILURE_PATTERN =
  /Transport error|TransportError|Request timed out|timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed/i

// Auxiliary requests reuse the session hook identity; they must not consume
// the pending reminder before the agent loop reads it.
const EXCLUDED_AGENTS = new Set(["compaction", "summary", "title"])
const MAX_SESSIONS = 200

const unresolved = new Map<string, { url: string; hinted: boolean }>()
const canAsk = new Map<string, boolean>()
const modes = new Map<string, string>()
const subagentSessions = new Map<string, boolean>()

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_SESSIONS) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(key, value)
}

// The wrapper message ("Unable to fetch <url>") is the same for every WebFetch
// failure, so the transport/timeout class has to come from the nested cause.
// Effect's HttpClientError.message delegates to its reason, which renders as
// "Transport error (GET <url>)" (or "Transport: <description> (GET <url>)",
// hence the extra patterns); the reason tag stays readable in the JSON form.
function failureText(error: unknown): string {
  const e = error as { message?: unknown; error?: unknown } | undefined
  const cause = e?.error as { message?: unknown } | undefined
  const parts: string[] = []
  for (const value of [e?.message, cause?.message]) {
    if (typeof value === "string") parts.push(value)
  }
  if (cause !== undefined) {
    parts.push(String(cause))
    try {
      parts.push(JSON.stringify(cause))
    } catch {}
  }
  return parts.join("\n")
}

function hintText(url: string): string {
  return `<system-reminder>
The WebFetch call to ${url} failed with a transport error or timeout. Do not retry it and do not switch to websearch yet.
Call the question tool now, asking "WebFetch failed (transport error). How should I proceed?" with options "Retry" (fetch the same URL again), "Websearch" (search for the same information), and "Cancel" (stop and report the failure).
</system-reminder>`
}

function advisoryText(url: string): string {
  return `<system-reminder>
The WebFetch call to ${url} failed with a transport error or timeout. Report the failure to the user and recommend "1. Retry" and "2. Websearch" as options. Do not retry silently.
</system-reminder>`
}

const BLOCK_MESSAGE =
  'WebFetch failed with a transport error. Retry is blocked until you ask the user: call the question tool now with options "Retry", "Websearch", and "Cancel".'

export default Plugin.define({
  id: "tool-hints",
  async setup(ctx) {
    const isSubagent = async (sessionID: string): Promise<boolean> => {
      const cached = subagentSessions.get(sessionID)
      if (cached !== undefined) return cached
      try {
        const info = await ctx.session.get({ sessionID })
        const value = info?.parentID !== undefined && info?.parentID !== null
        remember(subagentSessions, sessionID, value)
        return value
      } catch {
        return false
      }
    }

    const askable = (sessionID: string, agentID: string | undefined): boolean => {
      if (agentID !== undefined && modes.get(agentID) === "subagent") return false
      if (subagentSessions.get(sessionID) !== false) return false
      return canAsk.get(sessionID) === true
    }

    await ctx.agent.transform((editor) => {
      try {
        modes.clear()
        for (const agent of editor.list()) modes.set(agent.id, agent.mode)
      } catch {}
    })

    await ctx.tool.hook("execute.before", (event) => {
      try {
        if (event.tool === "question") unresolved.delete(event.sessionID)
      } catch {}
    })

    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.tool !== "webfetch") return
        if (event.status !== "error") return
        if (!FAILURE_PATTERN.test(failureText(event.error))) return
        const input = event.input as { url?: unknown } | undefined
        const url = typeof input?.url === "string" ? input.url : "(unknown URL)"
        remember(unresolved, event.sessionID, { url, hinted: false })
      } catch {
        // Best-effort only: never break tool execution from a hint hook.
      }
    })

    await ctx.session.hook("context", async (event) => {
      try {
        remember(canAsk, event.sessionID, "question" in (event.tools ?? {}))
        await isSubagent(event.sessionID)
        if (EXCLUDED_AGENTS.has(event.agent)) return
        const item = unresolved.get(event.sessionID)
        if (!item || item.hinted) return
        item.hinted = true
        const text = askable(event.sessionID, event.agent) ? hintText(item.url) : advisoryText(item.url)
        event.system.push({ type: "text", text })
      } catch {
        // Best-effort only: never break a model call from a hint hook.
      }
    })

    await ctx.permission.hook("evaluate", (event) => {
      try {
        if (event.action !== "webfetch" && event.action !== "websearch") return
        if (!unresolved.has(event.sessionID)) return
        if (!askable(event.sessionID, event.agent)) return
        event.effect = "deny"
        event.message = BLOCK_MESSAGE
      } catch {
        // Best-effort only: never break permission evaluation.
      }
    })
  },
})
