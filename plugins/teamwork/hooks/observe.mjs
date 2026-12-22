// src/hook.ts
import { connect } from "node:net";

// src/hook-path.ts
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
var maxHookLength = 1024 * 1024;
function hookPath(thread) {
  const key = createHash("sha256").update(thread).digest("hex").slice(0, 20);
  return join(homedir(), ".teamwork", "h-" + key);
}

// src/hook.ts
async function forward() {
  if (process.env.TEAMWORK_OBSERVATION === "off") return;
  let raw = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    raw += chunk;
    if (raw.length > maxHookLength) return;
  }
  const { session_id, agent_id, hook_event_name, prompt, tool_name, tool_input } = JSON.parse(raw);
  if (!session_id || typeof session_id !== "string" || agent_id) return;
  let signal;
  if (hook_event_name === "UserPromptSubmit") {
    signal = typeof prompt === "string" && process.env.TEAMWORK_OBSERVATION !== "metadata" ? "input " + prompt : "input";
  } else if (hook_event_name === "PostToolUse" && typeof tool_name === "string") {
    const name = tool_name.replace(/^(?:collaboration|multi_agent_v1)[._]*/, "");
    const target = tool_input?.target ?? tool_input?.id;
    if (typeof target !== "string" || !/^(?:\/root\/)?[a-zA-Z0-9_-]{1,128}$/.test(target)) return;
    let action;
    switch (name) {
      case "send_message":
        action = "message";
        break;
      case "followup_task":
        action = "followup";
        break;
      case "interrupt_agent":
        action = "interrupt";
        break;
      case "send_input":
        action = tool_input.interrupt === true ? "interrupt" : "message";
        break;
      default:
        return;
    }
    signal = action + " " + target.replace(/^\/root\//, "");
  } else return;
  const socket = connect(hookPath(session_id));
  socket.on("error", () => socket.destroy());
  socket.setTimeout(250, () => socket.destroy());
  socket.once("connect", () => socket.end(signal));
}
try {
  await forward();
} catch {
}
console.log("{}");
