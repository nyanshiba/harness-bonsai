import { describe, expect, test } from "bun:test"
import plugin, {
  buildPassageState,
  buildSearchState,
  createRuntime,
  filterPassages,
  filterSearchResults,
  makeJudge,
  mergeConfig,
  passageQuestions,
  readFetchOutput,
  readSearchOutput,
  renderExcerpt,
  renderSearchResults,
  searchQuestions,
  splitMarkdown,
  type SearchResult,
  type ToolEvent,
} from "../index.ts"

function result(title: string, url: string, content = "snippet"): SearchResult {
  return { title, url, content }
}

function predicateAnswers(questions: Record<string, string>, decide: (key: string) => number) {
  const answers: Record<string, unknown> = {}
  for (const key of Object.keys(questions)) answers[key] = { type: "predicate", name: key, probability: decide(key) }
  return answers
}

const fakeJudge = async ({ questions }: { questions: Record<string, string> }) => ({
  answers: predicateAnswers(questions, (key) => {
    if (/^[rs][12]$/.test(key)) return 0.9
    if (["p1", "p3", "p5"].includes(key)) return 0.9
    return 0.1
  }),
  model: "stub",
  latencyMs: 3,
  usage: { opencode: { billing_source: "free" } },
})

const log = () => {}

describe("config", () => {
  test("defaults and nested options", () => {
    const config = mergeConfig({ mode: "shadow", websearch: { maxKeep: 4 }, agents: ["a", "b"] }, {})
    expect(config.mode).toBe("shadow")
    expect(config.provider).toBe("opencode")
    expect(config.model).toBe("jev-1.13-free")
    expect(config.webfetch.maxKeep).toBe(8)
    expect(config.websearch.maxKeep).toBe(4)
    expect(config.websearch.minRelevant).toBe(0.5)
    expect(config.agents).toEqual(["a", "b"])
    expect(mergeConfig({ mode: "typo" }, {}).mode).toBe("shadow")
    expect(mergeConfig({ logPath: "" }, {}).logPath).toBe("")
  })

  test("environment overrides options", () => {
    const config = mergeConfig(
      { mode: "active", provider: "option-provider", model: "option-model", agents: ["option-agent"] },
      { JEV_MODE: "shadow", JEV_PROVIDER: "env-provider", JEV_MODEL: "env-model", JEV_AGENTS: "x, y" },
    )
    expect(config.mode).toBe("shadow")
    expect(config.provider).toBe("env-provider")
    expect(config.model).toBe("env-model")
    expect(config.agents).toEqual(["x", "y"])
  })
})

describe("native judge", () => {
  test("maps questions and normalizes answers", async () => {
    const calls: Array<Record<string, any>> = []
    const generate = {
      decisions: async (input: Record<string, any>, options: Record<string, any>) => {
        calls.push({ input, options })
        return {
          answers: [
            { type: "predicate", name: "a", probability: 0.7 },
            { type: "predicate", name: "b", probability: 0.2 },
          ],
          native: { opencode: { model: "jev-1.13-free", usage: { opencode: { billing_source: "free" } } } },
        }
      },
    }
    const judge = makeJudge(generate, mergeConfig({}, {}))
    const result = await judge({
      state: "S",
      questions: { a: "A?", b: "B?" },
    })

    expect(calls[0].input).toEqual({
      model: { providerID: "opencode", id: "jev-1.13-free" },
      input: [{ type: "text", text: "S" }],
      questions: [
        { type: "predicate", name: "a", instructions: "A?" },
        { type: "predicate", name: "b", instructions: "B?" },
      ],
    })
    expect(result.answers.a).toEqual({ type: "predicate", name: "a", probability: 0.7 })
    expect(result.model).toBe("jev-1.13-free")
    expect(result.usage).toEqual({ opencode: { billing_source: "free" } })
  })

  test("propagates a failure without retrying", async () => {
    let attempts = 0
    const generate = {
      decisions: async () => {
        attempts += 1
        throw new Error("temporary")
      },
    }
    const judge = makeJudge(generate, mergeConfig({}, {}))
    await expect(judge({ state: "S", questions: { a: "A?" } })).rejects.toThrow("temporary")
    expect(attempts).toBe(1)
  })

  test("reports a missing generate.decisions", async () => {
    const judge = makeJudge(undefined, mergeConfig({}, {}))
    await expect(judge({ state: "S", questions: { a: "A?" } })).rejects.toThrow("2.2.0")
  })
})

describe("tool output readers", () => {
  test("reads structured websearch output", () => {
    const parsed = readSearchOutput({
      output: { provider: "p", results: [{ title: "T", url: "https://e.test/a", content: "C" }] },
    })
    expect(parsed?.provider).toBe("p")
    expect(parsed?.results).toEqual([result("T", "https://e.test/a", "C")])
  })

  test("reads websearch output serialized as a string", () => {
    const parsed = readSearchOutput({
      output: JSON.stringify({ results: [{ title: "T", url: "https://e.test/a", snippet: "S" }] }),
    })
    expect(parsed?.results[0].content).toBe("S")
  })

  test("reads rendered websearch content as a fallback", () => {
    const parsed = readSearchOutput({
      content: "## [A](https://e.test/a)\nPublished: 2026-01-01\n\nAlpha body\n\n## [B](https://e.test/b)\n\nBeta body",
    })
    expect(parsed?.results).toHaveLength(2)
    expect(parsed?.results[0]).toEqual({
      title: "A",
      url: "https://e.test/a",
      published: "2026-01-01",
      content: "Alpha body",
    })
    expect(parsed?.results[1].content).toBe("Beta body")
  })

  test("returns undefined for no results", () => {
    expect(readSearchOutput({ content: "No search results found" })).toEqual({ results: [] })
    expect(readSearchOutput({ content: "## No results found" })).toBeUndefined()
  })

  test("reads webfetch output in its supported shapes", () => {
    expect(readFetchOutput({ output: { output: "object" } })).toBe("object")
    expect(readFetchOutput({ output: "string" })).toBe("string")
    expect(readFetchOutput({ content: [{ type: "text", text: "part" }] })).toBe("part")
  })
})

describe("websearch decision", () => {
  test("builds a compact state and two questions per result", () => {
    const state = buildSearchState("q", [result("Title", "https://e.test", "x".repeat(900))])
    expect(state).toContain("QUERY: q")
    expect(state).toContain("[1] Title")
    expect(state.length).toBeLessThan(900)
    expect(Object.keys(searchQuestions(3))).toEqual(["r1", "s1", "r2", "s2", "r3", "s3"])
  })

  test("keeps relevant and substantive results in provider order", () => {
    const results = [
      result("A", "https://a.test"),
      result("B", "https://b.test"),
      result("C", "https://c.test"),
    ]
    const filtered = filterSearchResults(
      results,
      {
        r1: { probability: 0.9 },
        s1: { probability: 0.8 },
        r2: { probability: 0.2 },
        s2: { probability: 0.9 },
        r3: { probability: 0.8 },
        s3: { probability: 0.8 },
      },
      { maxKeep: 6, minKeep: 2, minRelevant: 0.5, minSubstantive: 0.35 },
    )
    expect(filtered.kept.map((item) => item.title)).toEqual(["A", "C"])
    expect(filtered.dropped.map((item) => item.title)).toEqual(["B"])
    expect(filtered.lowConfidence).toBe(false)
  })

  test("caps the kept set and preserves order", () => {
    const results = Array.from({ length: 5 }, (_, index) => result(String(index), `https://${index}.test`))
    const answers: Record<string, unknown> = {}
    for (let index = 1; index <= 5; index++) {
      answers[`r${index}`] = { probability: 0.9 - index * 0.01 }
      answers[`s${index}`] = { probability: 0.9 }
    }
    const filtered = filterSearchResults(results, answers, {
      maxKeep: 3,
      minKeep: 2,
      minRelevant: 0.5,
      minSubstantive: 0.35,
    })
    expect(filtered.kept.map((item) => item.title)).toEqual(["0", "1", "2"])
  })

  test("falls back to one result when nothing crosses the threshold", () => {
    const results = [result("A", "https://a.test"), result("B", "https://b.test")]
    const filtered = filterSearchResults(
      results,
      { r1: { probability: 0.2 }, s1: { probability: 0.2 }, r2: { probability: 0.3 }, s2: { probability: 0.2 } },
      { maxKeep: 6, minKeep: 2, minRelevant: 0.5, minSubstantive: 0.35 },
    )
    expect(filtered.kept.map((item) => item.title)).toEqual(["B"])
    expect(filtered.lowConfidence).toBe(true)
  })

  test("renders the filtered content with a visible header", () => {
    const text = renderSearchResults([result("A", "https://a.test", "Alpha")], 3, false)
    expect(text).toBe("[jev] kept 1/3 results.\n\n## [A](https://a.test)\n\nAlpha")
  })
})

describe("markdown splitting", () => {
  test("keeps code fences and heading paths together", () => {
    const passages = splitMarkdown(
      "# Page\n\n## Section\n\nIntro paragraph that is long enough to be kept in the output.\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nClosing paragraph that is long enough to be kept in the output.",
    )
    expect(passages).toHaveLength(3)
    expect(passages[0].heading).toBe("Page > Section")
    expect(passages[1].kind).toBe("code")
    expect(passages[1].text).toContain("const b = 2")
    expect(passages[2].kind).toBe("prose")
  })

  test("keeps tables as one passage", () => {
    const passages = splitMarkdown("# T\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table with enough text to survive deduplication.")
    expect(passages.some((passage) => passage.kind === "table" && passage.text.includes("| 1 | 2 |"))).toBe(true)
    expect(passages.some((passage) => passage.text.includes("After the table"))).toBe(true)
  })

  test("drops duplicate and tiny blocks", () => {
    const passages = splitMarkdown(
      "# T\n\nA paragraph with enough characters to be retained.\n\nA paragraph with enough characters to be retained.\n\nx\n\nAnother paragraph with enough characters to be retained.",
    )
    expect(passages).toHaveLength(2)
  })

  test("splits long paragraphs and tracks order", () => {
    const passages = splitMarkdown(Array.from({ length: 3000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join(""))
    expect(passages.length).toBe(3)
    expect(passages.map((passage) => passage.order)).toEqual([1, 2, 3])
    expect(passages.every((passage) => passage.text.length <= 1200)).toBe(true)
  })

  test("deduplicates identical chunks of repetitive text", () => {
    const passages = splitMarkdown("x".repeat(3000))
    expect(passages).toHaveLength(2)
  })

  test("builds passage questions and state with unique ids", () => {
    const passages = splitMarkdown("# A\n\nFirst paragraph with enough characters.\n\nSecond paragraph with enough characters.")
    const questions = passageQuestions(passages)
    expect(Object.keys(questions)).toEqual(passages.map((passage) => passage.id))
    const state = buildPassageState("q", "https://e.test", passages)
    expect(state).toContain("PAGE: https://e.test")
    expect(state).toContain("[p1] A")
  })
})

describe("webfetch decision", () => {
  test("keeps passages over the threshold in document order", () => {
    const passages = splitMarkdown(
      Array.from({ length: 5 }, (_, index) => `## S${index}\n\nParagraph ${index} with enough characters to be retained in the excerpt.`).join("\n\n"),
    )
    const filtered = filterPassages(
      passages,
      { p1: { probability: 0.9 }, p2: { probability: 0.1 }, p3: { probability: 0.7 }, p4: { probability: 0.2 }, p5: { probability: 0.6 } },
      { maxKeep: 8, minKeep: 2, minProb: 0.55, floorProb: 0.4 },
    )
    expect(filtered.kept.map((passage) => passage.id)).toEqual(["p1", "p3", "p5"])
    expect(filtered.dropped).toHaveLength(2)
  })

  test("uses the floor threshold before taking the top-k", () => {
    const passages = splitMarkdown(
      Array.from({ length: 4 }, (_, index) => `## S${index}\n\nParagraph ${index} with enough characters to be retained.`).join("\n\n"),
    )
    const filtered = filterPassages(
      passages,
      { p1: { probability: 0.3 }, p2: { probability: 0.45 }, p3: { probability: 0.41 }, p4: { probability: 0.1 } },
      { maxKeep: 8, minKeep: 3, minProb: 0.55, floorProb: 0.4 },
    )
    expect(filtered.kept.map((passage) => passage.id)).toEqual(["p1", "p2", "p3"])
    expect(filtered.lowConfidence).toBe(true)
  })

  test("pins the lede and caps the result", () => {
    const passages = splitMarkdown(
      Array.from({ length: 4 }, (_, index) => `## S${index}\n\nParagraph ${index} with enough characters to be retained.`).join("\n\n"),
    )
    const filtered = filterPassages(
      passages,
      { p1: { probability: 0.1 }, p2: { probability: 0.9 }, p3: { probability: 0.8 }, p4: { probability: 0.7 } },
      { maxKeep: 2, minKeep: 2, minProb: 0.55, floorProb: 0.4 },
      "p1",
    )
    expect(filtered.kept.map((passage) => passage.id)).toEqual(["p1", "p2"])
  })

  test("renders headings and a repeat-fetch hint", () => {
    const passages = splitMarkdown("# Page\n\n## A\n\nFirst kept paragraph with enough characters.\n\n## B\n\nSecond kept paragraph with enough characters.")
    const text = renderExcerpt("query", passages, 9, false)
    expect(text).toContain('[jev] kept 2/9 paragraphs for "query".')
    expect(text).toContain("# Page")
    expect(text).toContain("## A")
    expect(text).toContain("## B")
    expect(text).toContain("Repeat the same webfetch")
  })
})

describe("runtime hooks", () => {
  const searchResults = [
    result("A", "https://example.test/page", "Alpha"),
    result("B", "https://b.test", "Beta"),
    result("C", "https://c.test", "Gamma"),
    result("D", "https://d.test", "Delta"),
    result("E", "https://e.test", "Epsilon"),
  ]

  const searchEvent = (): ToolEvent => ({
    tool: "websearch",
    sessionID: "s1",
    agent: "websearch-researcher",
    status: "completed",
    input: { query: "query" },
    result: { output: { provider: "stub", results: searchResults }, content: "original" },
  })

  test("actively rewrites websearch output", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), { judge: fakeJudge, log })
    const event = searchEvent()
    await runtime.onAfter(event)
    expect(String(event.result?.content)).toStartWith("[jev] kept 2/5 results.")
    expect((event.result?.output as { results: unknown[] }).results).toHaveLength(2)
    expect((event.result?.metadata as { jev: unknown }).jev).toBeTruthy()
  })

  test("preserves original result fields when rewriting output", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), { judge: fakeJudge, log })
    const event = searchEvent()
    event.result = {
      output: {
        provider: "stub",
        results: [
          ...searchResults.map((item, index) => ({ ...item, time: { published: `2026-01-0${index + 1}` } })),
          { ...searchResults[0], time: { published: "2026-01-06" } },
        ],
      },
      content: "original",
    }
    await runtime.onAfter(event)
    const output = event.result?.output as { results: Array<{ time?: { published?: string } }> }
    expect(output.results).toHaveLength(2)
    expect(output.results[0].time?.published).toBe("2026-01-01")
  })

  test("shadow mode logs but does not rewrite", async () => {
    const entries: unknown[] = []
    const runtime = createRuntime(mergeConfig({ mode: "shadow" }, {}), {
      judge: fakeJudge,
      log: (entry) => entries.push(entry),
    })
    const event = searchEvent()
    await runtime.onAfter(event)
    expect(event.result?.content).toBe("original")
    expect(entries).toHaveLength(1)
    expect((entries[0] as { kept: number }).kept).toBe(2)
    const items = (entries[0] as { items: Array<{ kept: boolean }> }).items
    expect(items).toHaveLength(5)
    expect(items.filter((item) => item.kept)).toHaveLength(2)
  })

  test("ignores agents outside the allowlist", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), { judge: fakeJudge, log })
    const event = searchEvent()
    event.agent = "build"
    await runtime.onAfter(event)
    expect(event.result?.content).toBe("original")
  })

  test("rejects incomplete answers", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), {
      judge: async () => ({ answers: {}, model: "stub", latencyMs: 1 }),
      log,
    })
    await expect(runtime.onAfter(searchEvent())).rejects.toThrow("incomplete Jev answers")
  })

  test("rejects a failed Jev call", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), {
      judge: async () => {
        throw new Error("model unavailable")
      },
      log,
    })
    await expect(runtime.onAfter(searchEvent())).rejects.toThrow("model unavailable")
  })

  test("filters a search-derived webfetch once and passes repeats through", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), { judge: fakeJudge, log })
    const search = searchEvent()
    await runtime.onAfter(search)

    const paragraphs = Array.from(
      { length: 12 },
      (_, index) => `## Section ${index}\n\nParagraph ${index} ${"body text ".repeat(80)}`,
    ).join("\n\n")
    const fetchEvent = (): ToolEvent => ({
      tool: "webfetch",
      sessionID: "s1",
      agent: "websearch-researcher",
      status: "completed",
      input: { url: "https://example.test/page" },
      result: { output: { url: "https://example.test/page", output: paragraphs }, content: paragraphs },
    })

    const first = fetchEvent()
    await runtime.onAfter(first)
    expect(String(first.result?.content)).toStartWith("[jev] kept 3/12 paragraphs")
    expect(String(first.result?.content)).toContain("Paragraph 0")
    expect(String(first.result?.content)).toContain("Paragraph 2")
    expect(String(first.result?.content)).not.toContain("Paragraph 1 body")
    expect((first.result?.output as { output: string }).output).toStartWith("[jev] kept 3/12")

    const second = fetchEvent()
    await runtime.onAfter(second)
    expect(second.result?.content).toBe(paragraphs)
  })

  test("does not filter direct webfetch calls", async () => {
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), { judge: fakeJudge, log })
    const event: ToolEvent = {
      tool: "webfetch",
      sessionID: "s2",
      agent: "websearch-researcher",
      status: "completed",
      input: { url: "https://direct.test" },
      result: { content: "direct content ".repeat(500) },
    }
    await runtime.onAfter(event)
    expect(event.result?.content).toBe("direct content ".repeat(500))
  })

  test("batches websearch decisions to at most 32 questions", async () => {
    const counts: number[] = []
    const many = Array.from({ length: 20 }, (_, index) => result(String(index), `https://${index}.test`))
    const runtime = createRuntime(mergeConfig({ mode: "active", websearch: { maxKeep: 10 } }, {}), {
      judge: async ({ questions }) => {
        counts.push(Object.keys(questions).length)
        return {
          answers: predicateAnswers(questions, () => 0.9),
          model: "stub",
          latencyMs: 1,
        }
      },
      log,
    })
    const event: ToolEvent = {
      tool: "websearch",
      sessionID: "batch-search",
      agent: "websearch-researcher",
      status: "completed",
      input: { query: "query" },
      result: { output: { results: many }, content: "original" },
    }
    await runtime.onAfter(event)
    expect(counts).toEqual([32, 8])
    expect(String(event.result?.content)).toStartWith("[jev] kept 10/20 results.")
  })

  test("batches webfetch decisions by question count and state size", async () => {
    const counts: number[] = []
    const states: number[] = []
    const runtime = createRuntime(mergeConfig({ mode: "active" }, {}), {
      judge: async ({ state, questions }) => {
        counts.push(Object.keys(questions).length)
        states.push(state.length)
        return {
          answers: predicateAnswers(questions, () => 0.9),
          model: "stub",
          latencyMs: 1,
        }
      },
      log,
    })
    const search: ToolEvent = {
      tool: "websearch",
      sessionID: "batch-fetch",
      agent: "websearch-researcher",
      status: "completed",
      input: { query: "query" },
      result: {
        output: {
          results: Array.from({ length: 5 }, (_, index) =>
            result(String(index), index === 0 ? "https://batch.test/page" : `https://${index}.test`),
          ),
        },
        content: "original",
      },
    }
    await runtime.onAfter(search)

    const paragraphs = Array.from(
      { length: 30 },
      (_, index) => `## Section ${index}\n\n${String(index).repeat(400)} ${"body ".repeat(200)}`,
    ).join("\n\n")
    const fetch: ToolEvent = {
      tool: "webfetch",
      sessionID: "batch-fetch",
      agent: "websearch-researcher",
      status: "completed",
      input: { url: "https://batch.test/page" },
      result: { content: paragraphs },
    }
    await runtime.onAfter(fetch)
    expect(counts.length).toBeGreaterThan(1)
    expect(counts.every((count) => count <= 32)).toBe(true)
    expect(states.every((size) => size <= 40_000)).toBe(true)
    expect(String(fetch.result?.content)).toStartWith("[jev] kept 8/")
  })
})

describe("plugin setup", () => {
  test("wraps built-in tools and propagates Jev failures", async () => {
    const tools = new Map<string, any>([
      [
        "websearch",
        {
          name: "websearch",
          execute: async () => ({
            content: "original",
            output: {
              results: Array.from({ length: 5 }, (_, index) =>
                result(String(index), `https://${index}.test`, "snippet"),
              ),
            },
          }),
        },
      ],
      ["webfetch", { name: "webfetch", execute: async () => ({ content: "original" }) }],
    ])
    const editor = {
      get: (id: string) => tools.get(id),
      update: (id: string, update: (tool: any) => void) => {
        const tool = tools.get(id)
        if (tool) update(tool)
      },
    }
    const ctx = {
      options: { mode: "active" },
      experimental: {
        generate: {
          decisions: async () => {
            throw new Error("model unavailable")
          },
        },
      },
      tool: { transform: async (callback: (editor: unknown) => void) => callback(editor) },
    }

    await plugin.setup(ctx)
    await expect(
      tools.get("websearch").execute({ query: "query" }, { sessionID: "s1", agent: "websearch-researcher" }),
    ).rejects.toThrow("model unavailable")
  })
})
