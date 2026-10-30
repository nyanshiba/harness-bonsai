import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

type JsonRecord = Record<string, unknown>

const DEFAULTS = {
  mode: "shadow" as "active" | "shadow",
  provider: "opencode",
  model: "jev-1.13-free",
  agents: ["websearch-researcher"],
  logPath: "/tmp/opencode/jev-lens/decisions.jsonl",
  timeoutMs: 12_000,
  websearch: {
    minResults: 5,
    maxKeep: 6,
    minKeep: 2,
    minRelevant: 0.5,
    minSubstantive: 0.35,
  },
  webfetch: {
    minChars: 4_000,
    maxKeep: 8,
    minKeep: 3,
    minProb: 0.55,
    floorProb: 0.4,
    maxPassages: 120,
  },
}

type Config = typeof DEFAULTS & {
  debug: boolean
}

type SearchResult = {
  title: string
  url: string
  content: string
  published?: string
}

type Passage = {
  id: string
  heading: string
  headingTrail: Array<{ level: number; title: string }>
  text: string
  kind: "prose" | "code" | "table"
  order: number
}

type JevResult = {
  answers: JsonRecord
  usage?: unknown
  model: string
  latencyMs: number
}

type Decision = JevResult & { calls: number }

type Judge = (input: { state: string; questions: Record<string, string> }) => Promise<JevResult>

type Generate = {
  decisions: (
    input: {
      model: { providerID: string; id: string }
      input: Array<{ type: "text"; text: string }>
      questions: Array<{ type: "predicate"; name: string; instructions: string }>
    },
    options?: { signal?: AbortSignal },
  ) => Promise<{ answers?: unknown; native?: unknown }>
}

type LogEntry = Record<string, unknown>

type Deps = {
  judge: Judge
  log?: (entry: LogEntry) => void
}

type SessionState = {
  urls: Map<string, { query: string; at: number }>
  seen: Set<string>
  at: number
}

type ToolEvent = {
  tool?: string
  sessionID?: string
  agent?: string
  status?: string
  input?: unknown
  result?: {
    output?: unknown
    content?: unknown
    metadata?: JsonRecord
  }
}

const MAX_SESSIONS = 100
const SESSION_TTL_MS = 2 * 60 * 60 * 1000
const MAX_URLS_PER_SESSION = 200
const SEARCH_BATCH_SIZE = 16
const MAX_PASSAGES_PER_CALL = 32
const MAX_STATE_CHARS = 40_000
const MAX_TRUNCATED_PASSAGE = 1_800
const NO_RESULTS = "No search results found"

function asRecord(value: unknown): JsonRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as JsonRecord
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function truncate(value: string, limit: number): string {
  const text = value.trim()
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  const parts: string[] = []
  for (const part of value) {
    if (typeof part === "string") parts.push(part)
    else {
      const item = asRecord(part)
      if (typeof item?.text === "string") parts.push(item.text)
    }
  }
  return parts.join("\n")
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  const text = value.trim()
  if (!text.startsWith("{") && !text.startsWith("[")) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function normalizeUrl(value: string): string {
  try {
    const url = new URL(value)
    url.hash = ""
    return url.href
  } catch {
    return value
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function shortSession(value: string | undefined): string {
  let hash = 2166136261
  const text = value ?? "unknown"
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

function percentile(values: readonly number[], point: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * point)))
  return sorted[index]
}

function probability(answer: unknown): number {
  const item = asRecord(answer)
  if (!item) return 0
  return typeof item.probability === "number" ? item.probability : 0
}

function billingSource(usage: unknown): string | undefined {
  const root = asRecord(usage)
  const opencode = asRecord(root?.opencode)
  return asString(opencode?.billing_source)
}

function answerRecord(value: unknown): JsonRecord {
  const answers: JsonRecord = {}
  if (!Array.isArray(value)) return answers
  for (const item of value) {
    const answer = asRecord(item)
    const name = asString(answer?.name)
    if (name) answers[name] = answer
  }
  return answers
}

function makeJudge(generate: Generate | undefined, config: Config): Judge {
  return async ({ state, questions }) => {
    const decisions = generate?.decisions
    if (!decisions) {
      throw new Error("generate.decisions is unavailable; jev-lens requires OpenCode 2.2.0 or later")
    }
    const started = Date.now()
    const input = {
      model: { providerID: config.provider, id: config.model },
      input: [{ type: "text" as const, text: state }],
      questions: Object.entries(questions).map(([name, instructions]) => ({
        type: "predicate" as const,
        name,
        instructions,
      })),
    }
    const result = await decisions(input, { signal: AbortSignal.timeout(config.timeoutMs) })
    const answers = answerRecord(result?.answers)
    if (Object.keys(answers).length === 0) throw new Error("Jev response has no answers")
    const opencode = asRecord(asRecord(result?.native)?.opencode)
    return {
      answers,
      usage: opencode?.usage,
      model: asString(opencode?.model) ?? config.model,
      latencyMs: Date.now() - started,
    }
  }
}

function makeLogger(config: Config): (entry: LogEntry) => void {
  return (entry) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry })
    if (config.debug) console.error(`[jev-lens] ${line}`)
    if (!config.logPath) return
    try {
      mkdirSync(dirname(config.logPath), { recursive: true })
      appendFileSync(config.logPath, `${line}\n`)
    } catch {}
  }
}

function mergeConfig(options?: unknown, env: Record<string, string | undefined> = process.env): Config {
  const root = asRecord(options) ?? {}
  const websearch = asRecord(root.websearch) ?? {}
  const webfetch = asRecord(root.webfetch) ?? {}

  const number = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback
  const string = (value: unknown, fallback: string) =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback
  const boolean = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback)

  const agentList = env.JEV_AGENTS
    ? env.JEV_AGENTS.split(",").map((item) => item.trim()).filter(Boolean)
    : Array.isArray(root.agents)
      ? root.agents.filter((item): item is string => typeof item === "string")
      : DEFAULTS.agents

  const requestedMode = env.JEV_MODE ?? string(root.mode, DEFAULTS.mode)
  const mode = requestedMode === "active" ? "active" : "shadow"

  return {
    mode,
    provider: env.JEV_PROVIDER ?? string(root.provider, DEFAULTS.provider),
    model: env.JEV_MODEL ?? string(root.model, DEFAULTS.model),
    agents: agentList,
    logPath: env.JEV_LOG_PATH ?? (typeof root.logPath === "string" ? root.logPath : DEFAULTS.logPath),
    timeoutMs: number(root.timeoutMs, DEFAULTS.timeoutMs),
    debug: env.JEV_DEBUG === "1" || boolean(root.debug, false),
    websearch: {
      minResults: number(websearch.minResults, DEFAULTS.websearch.minResults),
      maxKeep: number(websearch.maxKeep, DEFAULTS.websearch.maxKeep),
      minKeep: number(websearch.minKeep, DEFAULTS.websearch.minKeep),
      minRelevant: number(websearch.minRelevant, DEFAULTS.websearch.minRelevant),
      minSubstantive: number(websearch.minSubstantive, DEFAULTS.websearch.minSubstantive),
    },
    webfetch: {
      minChars: number(webfetch.minChars, DEFAULTS.webfetch.minChars),
      maxKeep: number(webfetch.maxKeep, DEFAULTS.webfetch.maxKeep),
      minKeep: number(webfetch.minKeep, DEFAULTS.webfetch.minKeep),
      minProb: number(webfetch.minProb, DEFAULTS.webfetch.minProb),
      floorProb: number(webfetch.floorProb, DEFAULTS.webfetch.floorProb),
      maxPassages: number(webfetch.maxPassages, DEFAULTS.webfetch.maxPassages),
    },
  }
}

function normalizeSearchResult(value: unknown): SearchResult | undefined {
  const item = asRecord(value)
  if (!item) return undefined
  const url = asString(item.url)
  if (!url) return undefined
  const time = asRecord(item.time)
  return {
    title: asString(item.title) ?? url,
    url,
    content: asString(item.content) ?? asString(item.snippet) ?? "",
    published: asString(time?.published) ?? asString(item.published),
  }
}

function parseRenderedSearch(content: string): SearchResult[] {
  const text = content.trim()
  if (!text.startsWith("## [")) return []
  const results: SearchResult[] = []
  for (const part of text.split(/\n(?=## \[)/)) {
    const match = /^## \[(.+?)\]\((\S+?)\)(?:\nPublished: ([^\n]+))?\n*([\s\S]*)$/.exec(part.trim())
    if (!match) continue
    results.push({
      title: match[1],
      url: match[2],
      published: match[3],
      content: match[4].trim(),
    })
  }
  return results
}

export function readSearchOutput(result: ToolEvent["result"]): { provider?: string; results: SearchResult[] } | undefined {
  const parsed = parseJson(result?.output)
  const output = asRecord(parsed ?? result?.output)
  if (output && Array.isArray(output.results)) {
    const results = output.results.map(normalizeSearchResult).filter((item): item is SearchResult => item !== undefined)
    return { provider: asString(output.provider), results }
  }

  const metadata = asRecord(result?.metadata)
  if (metadata && Array.isArray(metadata.results)) {
    const results = metadata.results.map(normalizeSearchResult).filter((item): item is SearchResult => item !== undefined)
    if (results.length > 0) return { results }
  }

  const content = contentText(result?.content)
  if (content.includes(NO_RESULTS)) return { results: [] }
  const results = parseRenderedSearch(content)
  return results.length > 0 ? { results } : undefined
}

export function readFetchOutput(result: ToolEvent["result"]): string | undefined {
  if (typeof result?.output === "string") return result.output
  const output = asRecord(result?.output)
  if (typeof output?.output === "string") return output.output
  const content = contentText(result?.content)
  return content.length > 0 ? content : undefined
}

function dedupeResults(results: SearchResult[]): SearchResult[] {
  const seen = new Map<string, SearchResult>()
  for (const result of results) {
    const key = normalizeUrl(result.url)
    if (!seen.has(key)) seen.set(key, result)
  }
  return [...seen.values()]
}

export function buildSearchState(query: string, results: SearchResult[]): string {
  const candidates = results.map((result, index) => {
    const snippet = truncate(result.content.replace(/\s+/g, " "), 600)
    return `[${index + 1}] ${truncate(result.title, 200)}\nURL: ${result.url}\nSNIPPET: ${snippet || "(no snippet)"}`
  })
  return `QUERY: ${query}\n\nCANDIDATES:\n${candidates.join("\n\n")}`
}

export function searchQuestions(count: number): Record<string, string> {
  const questions: Record<string, string> = {}
  for (let index = 1; index <= count; index++) {
    questions[`r${index}`] = `Result [${index}] is likely to contain substantive information that directly helps answer the query. Matching keywords alone is not enough.`
    questions[`s${index}`] = `Result [${index}] appears to contain concrete facts, data, first-hand analysis, or a detailed explanation, rather than a landing page, product page, or thin listicle.`
  }
  return questions
}

export type SearchFilterResult = {
  kept: SearchResult[]
  dropped: SearchResult[]
  lowConfidence: boolean
  scores: Array<{ result: SearchResult; relevant: number; substantive: number }>
}

export function filterSearchResults(
  results: SearchResult[],
  answers: JsonRecord,
  limits: { maxKeep: number; minKeep: number; minRelevant: number; minSubstantive: number },
): SearchFilterResult {
  const scores = results.map((result, index) => ({
    result,
    relevant: probability(answers[`r${index + 1}`]),
    substantive: probability(answers[`s${index + 1}`]),
  }))

  let selected = scores.filter((item) => item.relevant >= limits.minRelevant && item.substantive >= limits.minSubstantive)
  let lowConfidence = false

  if (selected.length === 0) {
    selected = [...scores].sort((a, b) => b.relevant - a.relevant).slice(0, 1)
    lowConfidence = true
  }

  const maxKeep = Math.max(1, limits.maxKeep)
  const minKeep = Math.min(maxKeep, Math.max(1, limits.minKeep))

  if (selected.length > maxKeep) {
    selected = [...selected].sort((a, b) => b.relevant - a.relevant).slice(0, maxKeep)
  }

  if (!lowConfidence && selected.length < minKeep) {
    const chosen = new Set(selected.map((item) => normalizeUrl(item.result.url)))
    const extra = [...scores]
      .filter((item) => !chosen.has(normalizeUrl(item.result.url)))
      .sort((a, b) => b.relevant - a.relevant)
      .slice(0, minKeep - selected.length)
    selected = [...selected, ...extra]
  }

  const keptUrls = new Set(selected.map((item) => normalizeUrl(item.result.url)))
  const kept = results.filter((result) => keptUrls.has(normalizeUrl(result.url)))
  const dropped = results.filter((result) => !keptUrls.has(normalizeUrl(result.url)))
  return { kept, dropped, lowConfidence, scores }
}

export function renderSearchResults(kept: SearchResult[], total: number, lowConfidence: boolean): string {
  const header = `[jev] kept ${kept.length}/${total} results${lowConfidence ? " (low confidence)" : ""}.`
  const body = kept
    .map((result) => {
      const published = result.published ? `\nPublished: ${result.published}` : ""
      const content = result.content ? `\n\n${result.content}` : ""
      return `## [${result.title}](${result.url})${published}${content}`
    })
    .join("\n\n")
  return `${header}\n\n${body}`
}

function splitProse(text: string, max: number): string[] {
  if (text.length <= max) return [text]
  const parts = text.split(/(?<=[。．！？!?])|(?<=\.)\s+|\n/)
  const chunks: string[] = []
  let current = ""
  for (const part of parts) {
    if (!part) continue
    if (current.length > 0 && current.length + part.length > max) {
      chunks.push(current.trim())
      current = part
    } else {
      current += part
    }
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks.flatMap((chunk) => {
    if (chunk.length <= max) return [chunk]
    const hard: string[] = []
    for (let index = 0; index < chunk.length; index += max) hard.push(chunk.slice(index, index + max))
    return hard
  })
}

function splitCode(text: string, max: number): string[] {
  if (text.length <= max) return [text]
  const chunks: string[] = []
  let current = ""
  for (const line of text.split("\n")) {
    if (current.length > 0 && current.length + line.length + 1 > max) {
      chunks.push(current)
      current = line
    } else {
      current += `${current ? "\n" : ""}${line}`
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export function splitMarkdown(markdown: string): Passage[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const blocks: Array<{
    text: string
    heading: string
    headingTrail: Passage["headingTrail"]
    kind: Passage["kind"]
  }> = []
  let headings: Array<{ level: number; title: string }> = []
  let buffer: string[] = []
  let kind: Passage["kind"] = "prose"
  let inFence = false
  let fence = ""

  const headingPath = () => headings.map((item) => item.title).join(" > ")

  const flush = () => {
    const text = buffer.join("\n").trim()
    if (text) {
      blocks.push({
        text,
        heading: headingPath(),
        headingTrail: headings.map((item) => ({ ...item })),
        kind,
      })
    }
    buffer = []
    kind = "prose"
  }

  for (const line of lines) {
    const trimmed = line.trim()

    if (inFence) {
      buffer.push(line)
      if (trimmed.startsWith(fence)) {
        flush()
        inFence = false
        fence = ""
      }
      continue
    }

    const opening = /^(```+|~~~+)/.exec(trimmed)
    if (opening) {
      flush()
      inFence = true
      fence = opening[1].slice(0, 3)
      kind = "code"
      buffer.push(line)
      continue
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      flush()
      const level = heading[1].length
      headings = headings.filter((item) => item.level < level)
      headings.push({ level, title: heading[2].trim() })
      continue
    }

    if (trimmed === "") {
      flush()
      continue
    }

    if (trimmed.startsWith("|")) {
      if (kind !== "table") {
        flush()
        kind = "table"
      }
      buffer.push(line)
      continue
    }

    if (kind === "table") {
      flush()
      kind = "prose"
    }
    buffer.push(line)
  }
  flush()

  const unique: typeof blocks = []
  const blockKeys = new Set<string>()
  for (const block of blocks) {
    const key = block.text.toLowerCase().replace(/\s+/g, " ")
    if (key.length < 20 || blockKeys.has(key)) continue
    blockKeys.add(key)
    unique.push(block)
  }

  const merged: typeof blocks = []
  for (const block of unique) {
    const previous = merged[merged.length - 1]
    if (
      block.kind === "prose" &&
      block.text.length < 40 &&
      previous &&
      previous.kind === "prose" &&
      previous.heading === block.heading
    ) {
      previous.text += `\n\n${block.text}`
    } else {
      merged.push({ ...block })
    }
  }

  const passages: Passage[] = []
  for (const block of merged) {
    const chunks =
      block.kind === "code"
        ? splitCode(block.text, 1_500)
        : block.kind === "table"
          ? [block.text]
          : splitProse(block.text, 1_200)
    for (const text of chunks) {
      const clean = text.trim()
      if (!clean) continue
      passages.push({
        id: `p${passages.length + 1}`,
        heading: block.heading,
        headingTrail: block.headingTrail,
        text: clean,
        kind: block.kind,
        order: passages.length + 1,
      })
    }
  }

  const seen = new Set<string>()
  const deduped: Passage[] = []
  for (const passage of passages) {
    const key = passage.text.toLowerCase().replace(/\s+/g, " ")
    if (key.length < 20 || seen.has(key)) continue
    seen.add(key)
    deduped.push({ ...passage, id: `p${deduped.length + 1}`, order: deduped.length + 1 })
  }
  return deduped
}

export function buildPassageState(query: string, url: string, passages: Passage[]): string {
  const items = passages.map((passage) => {
    const heading = passage.heading ? `${passage.heading}\n` : ""
    return `[${passage.id}] ${heading}${truncate(passage.text, 1_800)}`
  })
  return `QUERY: ${query}\nPAGE: ${url}\n\nPASSAGES:\n${items.join("\n\n")}`
}

export function passageQuestions(passages: Passage[]): Record<string, string> {
  const questions: Record<string, string> = {}
  for (const passage of passages) {
    questions[passage.id] = `Passage [${passage.id}] contains information that directly helps answer the query, including definitions, data, or necessary context.`
  }
  return questions
}

export type PassageFilterResult = {
  kept: Passage[]
  dropped: Passage[]
  lowConfidence: boolean
  scores: Array<{ passage: Passage; probability: number }>
}

export function filterPassages(
  passages: Passage[],
  answers: JsonRecord,
  limits: { maxKeep: number; minKeep: number; minProb: number; floorProb: number },
  pinId?: string,
): PassageFilterResult {
  const scores = passages.map((passage) => ({
    passage,
    probability: probability(answers[passage.id]),
  }))

  let selected = scores.filter((item) => item.probability >= limits.minProb)
  let lowConfidence = false

  if (selected.length < limits.minKeep) {
    const floor = scores.filter((item) => item.probability >= limits.floorProb)
    if (floor.length > selected.length) selected = floor
  }

  if (selected.length < limits.minKeep) {
    selected = [...scores].sort((a, b) => b.probability - a.probability).slice(0, Math.max(1, limits.minKeep))
    lowConfidence = true
  }

  if (selected.length > limits.maxKeep) {
    selected = [...selected].sort((a, b) => b.probability - a.probability).slice(0, limits.maxKeep)
  }

  if (pinId && !selected.some((item) => item.passage.id === pinId)) {
    const pinned = scores.find((item) => item.passage.id === pinId)
    if (pinned) {
      selected.push(pinned)
      while (selected.length > Math.max(1, limits.maxKeep)) {
        let lowest = -1
        let score = Number.POSITIVE_INFINITY
        for (let index = 0; index < selected.length; index++) {
          if (selected[index].passage.id === pinId) continue
          if (selected[index].probability < score) {
            score = selected[index].probability
            lowest = index
          }
        }
        if (lowest < 0) break
        selected.splice(lowest, 1)
      }
    }
  }

  const selectedIds = new Set(selected.map((item) => item.passage.id))
  const kept = passages.filter((passage) => selectedIds.has(passage.id))
  const dropped = passages.filter((passage) => !selectedIds.has(passage.id))
  return { kept, dropped, lowConfidence, scores }
}

export function renderExcerpt(query: string, kept: Passage[], total: number, lowConfidence: boolean): string {
  const header = `[jev] kept ${kept.length}/${total} paragraphs for "${truncate(query, 80)}".${lowConfidence ? " Low confidence." : ""} Repeat the same webfetch to see the full page.`
  let body = ""
  let trail: Passage["headingTrail"] = []
  for (const passage of kept) {
    const next = passage.headingTrail?.length
      ? passage.headingTrail
      : passage.heading
        ? [{ level: 2, title: passage.heading }]
        : []
    let common = 0
    while (
      common < trail.length &&
      common < next.length &&
      trail[common].level === next[common].level &&
      trail[common].title === next[common].title
    ) {
      common += 1
    }
    for (let index = common; index < next.length; index++) {
      const level = Math.min(6, Math.max(1, next[index].level))
      body += `${"#".repeat(level)} ${next[index].title}\n\n`
    }
    trail = next
    body += `${passage.text.trim()}\n\n`
  }
  return `${header}\n\n${body.trim()}`
}

function rewriteFetchOutput(output: unknown, excerpt: string): unknown {
  if (typeof output === "string") return excerpt
  const item = asRecord(output)
  if (item) return { ...item, output: excerpt }
  return excerpt
}

function answersComplete(answers: JsonRecord, names: string[]): boolean {
  return names.every((name) => asRecord(answers[name]) !== undefined)
}

export function createRuntime(config: Config, deps: Deps) {
  const judge = deps.judge
  const log = deps.log ?? makeLogger(config)
  const sessions = new Map<string, SessionState>()

  const session = (id: string): SessionState => {
    const now = Date.now()
    for (const [key, value] of sessions) {
      if (now - value.at > SESSION_TTL_MS) sessions.delete(key)
    }
    let state = sessions.get(id)
    if (!state) {
      state = { urls: new Map(), seen: new Set(), at: now }
      sessions.set(id, state)
    }
    state.at = now
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next()
      if (!oldest.done && oldest.value !== id) sessions.delete(oldest.value)
    }
    return state
  }

  const rememberSearch = (id: string, query: string, results: SearchResult[]) => {
    const state = session(id)
    for (const result of results) {
      const url = normalizeUrl(result.url)
      if (state.urls.size >= MAX_URLS_PER_SESSION && !state.urls.has(url)) {
        const oldest = state.urls.keys().next()
        if (!oldest.done) state.urls.delete(oldest.value)
      }
      state.urls.set(url, { query, at: Date.now() })
    }
  }

  const decideSearch = async (query: string, results: SearchResult[]): Promise<Decision> => {
    const batches: SearchResult[][] = []
    for (let index = 0; index < results.length; index += SEARCH_BATCH_SIZE) {
      batches.push(results.slice(index, index + SEARCH_BATCH_SIZE))
    }
    const started = Date.now()
    const outputs = await Promise.all(
      batches.map(async (batch, batchIndex) => {
        const result = await judge({
          state: buildSearchState(query, batch),
          questions: searchQuestions(batch.length),
        })
        const answers: JsonRecord = {}
        for (let index = 0; index < batch.length; index++) {
          const globalIndex = batchIndex * SEARCH_BATCH_SIZE + index + 1
          answers[`r${globalIndex}`] = result.answers[`r${index + 1}`]
          answers[`s${globalIndex}`] = result.answers[`s${index + 1}`]
        }
        return { ...result, answers }
      }),
    )
    const answers: JsonRecord = {}
    for (const output of outputs) Object.assign(answers, output.answers)
    return {
      answers,
      usage: outputs[0]?.usage,
      model: outputs[0]?.model ?? config.model,
      latencyMs: Date.now() - started,
      calls: batches.length,
    }
  }

  const decidePassages = async (query: string, url: string, passages: Passage[]): Promise<Decision> => {
    const batches: Passage[][] = []
    let current: Passage[] = []
    let chars = 0
    const limit = MAX_STATE_CHARS - 1_000
    for (const passage of passages) {
      const size =
        Math.min(passage.text.length, MAX_TRUNCATED_PASSAGE) + passage.heading.length + passage.id.length + 30
      if (current.length > 0 && (current.length >= MAX_PASSAGES_PER_CALL || chars + size > limit)) {
        batches.push(current)
        current = []
        chars = 0
      }
      current.push(passage)
      chars += size
    }
    if (current.length > 0) batches.push(current)

    const started = Date.now()
    const outputs = await Promise.all(
      batches.map((batch) =>
        judge({
          state: buildPassageState(query, url, batch),
          questions: passageQuestions(batch),
        }),
      ),
    )
    const answers: JsonRecord = {}
    for (const output of outputs) Object.assign(answers, output.answers)
    return {
      answers,
      usage: outputs[0]?.usage,
      model: outputs[0]?.model ?? config.model,
      latencyMs: Date.now() - started,
      calls: batches.length,
    }
  }

  const onWebsearch = async (event: ToolEvent) => {
    const agent = event.agent ?? ""
    if (!config.agents.includes(agent)) return

    const query = asString(asRecord(event.input)?.query)
    if (!query) return

    const parsed = readSearchOutput(event.result)
    if (!parsed) return

    const results = dedupeResults(parsed.results)
    if (results.length < config.websearch.minResults) return

    rememberSearch(event.sessionID ?? "unknown", query, results)

    const names = Object.keys(searchQuestions(results.length))
    const decision = await decideSearch(query, results)
    if (!answersComplete(decision.answers, names)) {
      throw new Error("incomplete Jev answers")
    }

    const filtered = filterSearchResults(results, decision.answers, {
      maxKeep: config.websearch.maxKeep,
      minKeep: config.websearch.minKeep,
      minRelevant: config.websearch.minRelevant,
      minSubstantive: config.websearch.minSubstantive,
    })

    const keptUrls = new Set(filtered.kept.map((item) => normalizeUrl(item.url)))
    const items =
      config.mode === "shadow"
        ? filtered.scores.map((item) => ({
            title: truncate(item.result.title, 100),
            url: truncate(item.result.url, 200),
            snippet: truncate(item.result.content.replace(/\s+/g, " "), 160),
            relevant: item.relevant,
            substantive: item.substantive,
            kept: keptUrls.has(normalizeUrl(item.result.url)),
          }))
        : undefined
    log({
      mode: config.mode,
      tool: "websearch",
      agent,
      session: shortSession(event.sessionID),
      query: truncate(query, 200),
      candidates: results.length,
      kept: filtered.kept.length,
      p50: percentile(filtered.scores.map((item) => item.relevant), 0.5),
      p90: percentile(filtered.scores.map((item) => item.relevant), 0.9),
      latencyMs: decision.latencyMs,
      calls: decision.calls,
      model: decision.model,
      billing: billingSource(decision.usage),
      lowConfidence: filtered.lowConfidence,
      shadow: config.mode === "shadow",
      items,
    })

    if (config.mode === "shadow") return

    const content = renderSearchResults(filtered.kept, results.length, filtered.lowConfidence)
    const currentOutput = asRecord(parseJson(event.result?.output) ?? event.result?.output)
    const rawResults = Array.isArray(currentOutput?.results) ? currentOutput.results : undefined
    const emitted = new Set<string>()
    const outputResults = rawResults
      ? rawResults.filter((item) => {
          const url = asString(asRecord(item)?.url)
          if (!url) return false
          const key = normalizeUrl(url)
          if (!keptUrls.has(key) || emitted.has(key)) return false
          emitted.add(key)
          return true
        })
      : filtered.kept
    event.result = {
      ...(event.result ?? {}),
      output: { ...(currentOutput ?? {}), provider: parsed.provider, results: outputResults },
      content,
      metadata: {
        ...(event.result?.metadata ?? {}),
        jev: {
          mode: config.mode,
          model: decision.model,
          candidates: results.length,
          kept: filtered.kept.length,
          dropped: filtered.dropped.length,
          lowConfidence: filtered.lowConfidence,
        },
      },
    }
  }

  const onWebfetch = async (event: ToolEvent) => {
    const agent = event.agent ?? ""
    if (!config.agents.includes(agent)) return

    const input = asRecord(event.input)
    const url = asString(input?.url)
    if (!url) return

    const state = session(event.sessionID ?? "unknown")
    const key = normalizeUrl(url)
    const remembered = state.urls.get(key)
    if (!remembered) return
    if (state.seen.has(key)) return

    const content = readFetchOutput(event.result)
    if (!content || content.length < config.webfetch.minChars) return

    const passages = splitMarkdown(content).slice(0, config.webfetch.maxPassages)
    if (passages.length < 5) return

    const names = Object.keys(passageQuestions(passages))
    const decision = await decidePassages(remembered.query, url, passages)
    if (!answersComplete(decision.answers, names)) {
      throw new Error("incomplete Jev answers")
    }

    const pin = passages.find((passage) => passage.kind === "prose" && passage.text.length >= 80)?.id
    const filtered = filterPassages(
      passages,
      decision.answers,
      {
        maxKeep: config.webfetch.maxKeep,
        minKeep: config.webfetch.minKeep,
        minProb: config.webfetch.minProb,
        floorProb: config.webfetch.floorProb,
      },
      pin,
    )

    const keptIds = new Set(filtered.kept.map((item) => item.id))
    const items =
      config.mode === "shadow"
        ? filtered.scores.map((item) => ({
            id: item.passage.id,
            heading: truncate(item.passage.heading, 120),
            chars: item.passage.text.length,
            probability: item.probability,
            kept: keptIds.has(item.passage.id),
          }))
        : undefined
    log({
      mode: config.mode,
      tool: "webfetch",
      agent,
      session: shortSession(event.sessionID),
      query: truncate(remembered.query, 200),
      url: truncate(url, 300),
      candidates: passages.length,
      kept: filtered.kept.length,
      p50: percentile(filtered.scores.map((item) => item.probability), 0.5),
      p90: percentile(filtered.scores.map((item) => item.probability), 0.9),
      latencyMs: decision.latencyMs,
      calls: decision.calls,
      model: decision.model,
      billing: billingSource(decision.usage),
      lowConfidence: filtered.lowConfidence,
      shadow: config.mode === "shadow",
      items,
    })

    if (config.mode === "shadow") return

    const excerpt = renderExcerpt(remembered.query, filtered.kept, passages.length, filtered.lowConfidence)
    event.result = {
      ...(event.result ?? {}),
      output: rewriteFetchOutput(event.result?.output, excerpt),
      content: excerpt,
      metadata: {
        ...(event.result?.metadata ?? {}),
        jev: {
          mode: config.mode,
          model: decision.model,
          candidates: passages.length,
          kept: filtered.kept.length,
          dropped: filtered.dropped.length,
          lowConfidence: filtered.lowConfidence,
        },
      },
    }
    state.seen.add(key)
  }

  const onAfter = async (event: ToolEvent) => {
    if (!event || event.status !== "completed" || !event.result) return
    if (asRecord(event.result.metadata)?.jev) return
    try {
      if (event.tool === "websearch") await onWebsearch(event)
      else if (event.tool === "webfetch") await onWebfetch(event)
    } catch (error) {
      log({
        mode: config.mode,
        tool: event.tool,
        agent: event.agent,
        session: shortSession(event.sessionID),
        query: truncate(asString(asRecord(event.input)?.query) ?? "", 200) || undefined,
        url: truncate(asString(asRecord(event.input)?.url) ?? "", 300) || undefined,
        error: messageOf(error),
      })
      throw error
    }
  }

  return { config, onAfter, sessions }
}

export default {
  id: "jev-lens",
  async setup(ctx: any) {
    const config = mergeConfig(ctx?.options)
    const runtime = createRuntime(config, { judge: makeJudge(ctx?.experimental?.generate, config) })

    await ctx.tool.transform((editor: any) => {
      for (const id of ["websearch", "webfetch"] as const) {
        editor.update(id, (tool: any) => {
          const execute = tool.execute
          tool.execute = async (input: unknown, context: any) => {
            const result = await execute(input, context)
            const event: ToolEvent = {
              tool: id,
              sessionID: context.sessionID,
              agent: context.agent,
              status: "completed",
              input,
              result,
            }
            await runtime.onAfter(event)
            return event.result ?? result
          }
        })
      }
    })
  },
}

export { DEFAULTS, mergeConfig, makeJudge, makeLogger }
export type { Config, SearchResult, Passage, JevResult, Judge, ToolEvent }
