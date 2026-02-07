import type { IAgentProvider } from "../interfaces/IAgentProvider";
import type ClaudeCodePlugin from "../main";
import { ClaudeAgentProvider } from "./ClaudeAgentProvider";
import { CodexAgentProvider } from "./CodexAgentProvider";

// Create the appropriate agent provider based on plugin settings.
export function createAgentProvider(plugin: ClaudeCodePlugin): IAgentProvider {
  const provider = plugin.settings.provider || "claude";

  switch (provider) {
    case "codex":
      return new CodexAgentProvider(plugin);
    case "claude":
    default:
      return new ClaudeAgentProvider(plugin);
  }
}
