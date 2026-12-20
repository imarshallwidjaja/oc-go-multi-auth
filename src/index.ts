import type { Plugin } from "@opencode/plugin"
import { log } from "./logger.js"
import { setupV2 } from "./v2.js"

let warned = false
async function server() {
  if (!warned) log("warn", "oc-go-multi-auth 2.x requires OpenCode 2; pin oc-go-multi-auth@1 for OpenCode 1")
  warned = true
  return {}
}

const plugin = { id: "oc-go-multi-auth", setup: setupV2 } satisfies Plugin.Plugin
export default { ...plugin, server }
