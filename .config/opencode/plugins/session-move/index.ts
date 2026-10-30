import { Plugin } from "@opencode/plugin"

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

export default Plugin.define({
  id: "session-move",
  async setup(ctx) {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "move",
        description: "Move session to another directory",
        execute: async ({ sessionID, prompt }) => {
          let directory = prompt.text.replace(/^\/move\s*/, "").trim()
          if (
            (directory.startsWith('"') && directory.endsWith('"')) ||
            (directory.startsWith("'") && directory.endsWith("'"))
          ) {
            directory = directory.slice(1, -1).trim()
          }
          if (!directory) throw new Error("Usage: /move <directory>")

          const previous = (await ctx.session.get({ sessionID })).location.directory
          await ctx.session.move({ sessionID, directory })
          await ctx.session.synthetic({ sessionID, text: `Moved to ${directory}` })

          for (let i = 0; i < 8; i++) {
            await sleep(250)
            const current = await ctx.session.get({ sessionID })
            if (current.location.directory !== previous) break
          }
          await ctx.session.interrupt({ sessionID, resume: false })
        },
      })
    })
  },
})
