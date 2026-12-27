// /mode — switch the primary agent and all subagents between model presets.
//
// Usage:
//   /mode              interactive picker (shows current mode and mapping)
//   /mode <name>       switch primary + subagents; becomes the startup mode
//   /mode off          reset to the default mode (a mode is always active)
//
//   ("keep" is still accepted as a suffix but is a no-op: every switch
//    persists, because the last-used mode is always the startup mode)
//
// Custom mode (manually picked mapping):
//   /mode custom [keep]         opens the table editor (below). Selecting
//                               custom from the /mode picker does the same.
//                               The editor opens pre-filled with the last
//                               saved values with the cursor on "save &
//                               continue", so re-applying an unchanged
//                               mapping is just enter, enter.
//   ("edit" is still accepted: /mode custom edit == /mode custom)
//
//     → save & continue
//       main      <model>              <thinking>
//       fast      <model>              <thinking>
//       standard  <model>              <thinking>
//       oracle    <model>              <thinking>
//       vision    <model> or none      <thinking>
//
//     ↑/↓ moves between rows, ←/→ between the model/thinking cells, enter
//     edits the focused cell (model cells use pi's built-in model picker),
//     x on an agent-row model cell disables that agent for the mode and
//         toggles back (saved as null; enter afterwards re-picks a model),
//     esc closes without saving. "save & continue" writes the mapping and
//     applies it.
//
//     Saved to ~/.pi/agent/modes-custom.json (machine-local, unmanaged) and
//     re-read fresh on every use, so it can also be edited by hand:
//       { "primary": { "model": "provider/id", "thinking": "high" },
//         "agents": { "fast": { "model": "provider/id", "thinking": "low" },
//                     "standard": null, "oracle": null, "vision": null } }
//
// How it works:
// - Primary: pi.setModel() + pi.setThinkingLevel() — instant, this session.
// - Subagents: every `subagent` tool call gets the mode's model/thinking injected
//   as a per-run override, which outranks agent frontmatter. Explicit model in a
//   tool call always wins. No config files are modified, so git stays clean.
//   The thinking level is carried as a `provider/id:level` model suffix, because
//   pi-subagents' child schema accepts only `model` (a bare `thinking` field is
//   ignored, which would let the agent frontmatter level win).
// - Agent slots set to none (x in the editor, null in the mapping) are disabled
//   for that mode: new launches are blocked and the slot is omitted from the
//   parent's mode note. Missing keys are unpinned (agent defaults still apply).
//   Name any configured agent in this map to pin or disable it for the mode.
// - The image line in the parent's mode note follows the model that is actually
//   running (ctx.model.input): a model that accepts images reads them itself;
//   only a text-only parent is pointed at a non-disabled vision slot.
//   Modes therefore never teach a vision-capable primary to delegate images.
// - A mode is always active. The active mode is persisted to
//   ~/.pi/agent/modes-state.json (machine-local, unmanaged) and restored at
//   startup. With no saved state the preset whose primary matches the
//   session's (config-default) model is activated — first preset as
//   fallback — and /mode off resets to that default. Switching without
//   credentials falls back through the other presets so a mode stays
//   active whenever any model is usable.
// - workflowScript calls receive a plain-JavaScript runs facade that routes
//   actual launch objects (including helpers, spreads and computed agents).
//   Explicit child/top-level model choices win; disabled agents fail before
//   spawn. Discovery output labels disabled agents as non-executable.
//
// Edit MODES below to tune models or add presets.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, getPackageDir } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Container, getKeybindings, Spacer, Text } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { canonicalAgentName, filterAgentList, routeWorkflow } from "./mode-routing/workflow.ts";

interface Pick {
  model: string;
  thinking?: string;
}

interface Mode {
  description: string;
  primary: Pick;
  // null = agent disabled for this mode; missing = unpinned (frontmatter defaults).
  agents: Record<string, Pick | null>;
}

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR
  ? resolve(process.env.PI_CODING_AGENT_DIR)
  : join(homedir(), ".pi", "agent");
const STATE_FILE = join(AGENT_DIR, "modes-state.json");
const CUSTOM_FILE = join(AGENT_DIR, "modes-custom.json");

const MODES: Record<string, Mode> = {
  openai: {
    description: "All OpenAI GPT-6 via Codex subscription",
    primary: { model: "openai-codex/gpt-6.1-sol", thinking: "high" },
    agents: {
      fast: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      standard: { model: "openai-codex/gpt-6.1-sol", thinking: "medium" },
      oracle: { model: "openai-codex/gpt-6-astra", thinking: "high" },
      vision: null, // gpt-6.1 sees images natively; no vision sidecar wanted
    },
  },
  // Same shape as "openai" but on the newest 6.2 generation: GPT-6.2 Sol
  // (500k context) carries the primary at high and the standard slot at
  // medium; GPT-6.2 Astra, the 6.2 frontier, keeps the oracle. GPT-6 Luna
  // stays the cheap mechanical fast slot — there is no 6.2 Luna. GPT-6.2
  // sees images natively, so no vision sidecar is wanted.
  "openai6.2": {
    description: "All OpenAI GPT-6.2 via Codex subscription — Sol primary+standard, Astra oracle, Luna fast",
    primary: { model: "openai-codex/gpt-6.2-sol", thinking: "high" },
    agents: {
      fast: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      standard: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
      oracle: { model: "openai-codex/gpt-6.2-astra", thinking: "high" },
      vision: null, // GPT-6.2 sees images natively; no vision sidecar wanted
    },
  },
  // Astra owns hard tasks end to end and handles images natively. Keep only
  // Luna for bounded chores instead of adding another heavy round of work.
  astra: {
    description: "GPT-6.3 Astra max via Codex — only Luna fast for delegation",
    primary: { model: "openai-codex/gpt-6.3-astra", thinking: "max" },
    agents: {
      fast: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      standard: null,
      oracle: null,
      vision: null,
    },
  },
  // Everything on OpenRouter's DeepSeek V4.1 Flash; thinking level is the
  // only difference between the slots. It sees images natively, so no vision
  // sidecar is wanted.
  openrouter: {
    description: "All DeepSeek V4.1 Flash via OpenRouter",
    primary: { model: "openrouter/deepseek/deepseek-v4.1-flash", thinking: "high" },
    agents: {
      fast: { model: "openrouter/deepseek/deepseek-v4.1-flash", thinking: "low" },
      standard: { model: "openrouter/deepseek/deepseek-v4.1-flash", thinking: "high" },
      oracle: { model: "openrouter/deepseek/deepseek-v4.1-flash", thinking: "max" },
      vision: null,
    },
  },
  // Everything on the OpenCode Go subscription (one API key, dollar-based
  // limits), leaning on GLM-5.3: it has the strongest agentic-coding results on
  // Go, so it carries both heavy slots — standard at high and oracle at max
  // (the oracle deliberately stays on GLM rather than pricier Kimi K3).
  // DeepSeek V4.1 Flash keeps only the mechanical fast slot at low (~26k req/5h
  // at Flash pricing). GLM-5.3 is text-only, so the vision slot uses GLM-5.3
  // Flash, which does accept images.
  opencode: {
    description: "OpenCode Go, GLM-5.3 leaning — GLM-5.3 primary+standard+oracle, DeepSeek Flash fast",
    primary: { model: "opencode-go/glm-5.3", thinking: "high" },
    agents: {
      fast: { model: "opencode-go/deepseek-v4.1-flash", thinking: "low" },
      standard: { model: "opencode-go/glm-5.3", thinking: "high" },
      oracle: { model: "opencode-go/glm-5.3", thinking: "max" },
      vision: { model: "opencode-go/glm-5.3-flash", thinking: "low" },
    },
  },
  // Claude Pro/Max plan quota through Claude Code itself: the pi-claude-bridge
  // extension runs the authenticated `claude` CLI via the Claude Agent SDK, so
  // requests bill against the subscription, never Anthropic API/extra usage.
  claude: {
    description: "Claude Code plan quota via claude-bridge — Sonnet 5.5 primary, Opus 5.5 oracle",
    primary: { model: "claude-bridge/claude-sonnet-5-5", thinking: "high" },
    agents: {
      fast: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" },
      standard: { model: "claude-bridge/claude-sonnet-5-5", thinking: "high" },
      oracle: { model: "claude-bridge/claude-opus-5-5", thinking: "high" },
      vision: null, // Sonnet 5.5 sees images natively; no vision sidecar wanted
    },
  },
  // Spend-freely Claude preset for when plan quota is plentiful: Opus 5.5 at
  // xhigh is the primary, the mechanical fast slot steps up from Haiku to
  // Sonnet, and the oracle slot gets Fable 5.1 (the most expensive model) at
  // max effort. Opus 5.5 and Fable 5.1 both accept xhigh/max in pi-ai's
  // catalog; the bridge maps those straight to Claude Code's effort levels.
  "claude-xl": {
    description: "Claude plan quota, no frugality — Opus 5.5 xhigh primary, Fable 5.1 max oracle",
    primary: { model: "claude-bridge/claude-opus-5-5", thinking: "xhigh" },
    agents: {
      fast: { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
      standard: { model: "claude-bridge/claude-opus-5-5", thinking: "high" },
      oracle: { model: "claude-bridge/claude-fable-5-1", thinking: "max" },
      vision: null, // Opus 5.5 sees images natively; no vision sidecar wanted
    },
  },
  // Mixed combo: OpenCode Go carries the bulk on GLM-5.3 — primary (high)
  // and standard tier (high) — with DeepSeek V4.1 Flash as the cheap
  // mechanical fast slot (low), while the oracle runs on the OpenAI Codex
  // subscription: GPT-6.2 Sol at max effort (GitHub's early testing found it
  // surfacing ~2x more real code-review issues than GPT-6.1 Sol at retained
  // accuracy; Astra stays the frontier but burns plan quota much faster).
  // GLM-5.3 is text-only and the Go sidecar (glm-5.3-flash) would leave the
  // preset split across three subscriptions anyway, so the vision slot uses
  // GPT-6 Luna on Codex (cheap, image-capable).
  "opencode-gpt-combo": {
    description: "OpenCode Go GLM primary+standard, DS Flash fast; Codex GPT-6.2 Sol oracle, GPT-6 Luna vision",
    primary: { model: "opencode-go/glm-5.3", thinking: "high" },
    agents: {
      fast: { model: "opencode-go/deepseek-v4.1-flash", thinking: "low" },
      standard: { model: "opencode-go/glm-5.3", thinking: "high" },
      oracle: { model: "openai-codex/gpt-6.2-sol", thinking: "max" },
      vision: { model: "openai-codex/gpt-6-luna", thinking: "low" },
    },
  },
};

const CUSTOM_MODE_NAME = "custom";

const AGENT_GUIDANCE: Record<string, string> = {
  fast: "Well-bounded exploration, research, mechanical edits, and validation.",
  standard: "Substantial analysis, design judgment, coherent multi-file work, and moderately ambiguous tasks.",
  oracle: "Narrow, independent second opinions on consequential or genuinely difficult decisions; not routine work.",
  vision: "Image and screenshot inspection for a text-only parent. Give exact paths and a specific question; batch with per-image or comparison instructions when useful.",
};
const AGENT_SLOTS = ["main", ...Object.keys(AGENT_GUIDANCE)];

const THINKING_CHOICES = ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

// Agent name aliases (mirror agent frontmatter) so injections also match
// launches made through an alias such as `agent: "medium"`.
const AGENT_ALIASES: Record<string, string> = {
  fast: "fast",
  cheap: "fast",
  low: "fast",
  small: "fast",
  standard: "standard",
  medium: "standard",
  oracle: "oracle",
  expert: "oracle",
  expensive: "oracle",
  high: "oracle",
  big: "oracle",
  vision: "vision",
  eyes: "vision",
  look: "vision",
  main: "main",
};

let activeMode: string | null = null;

// ---------------------------------------------------------------------------
// Mode lookup (static presets + custom mode read fresh from disk)
// ---------------------------------------------------------------------------

function isValidPick(pick: unknown): pick is Pick {
  return (
    typeof pick === "object" &&
    pick !== null &&
    typeof (pick as Pick).model === "string" &&
    (pick as Pick).model.includes("/")
  );
}

async function getMode(name: string): Promise<Mode | undefined> {
  if (name !== CUSTOM_MODE_NAME) return MODES[name];
  try {
    const parsed = JSON.parse(await readFile(CUSTOM_FILE, "utf8")) as Mode;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !isValidPick(parsed.primary) ||
      typeof parsed.agents !== "object" ||
      parsed.agents === null ||
      !Object.values(parsed.agents).every((pick) => pick === null || isValidPick(pick))
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined; // no custom mode saved (or unreadable/invalid)
  }
}

function pickFor(mode: Mode, agentName: string | undefined): Pick | null | undefined {
  const canonical = canonicalAgentName(agentName ?? "main", AGENT_ALIASES);
  if (canonical === "main") return mode.primary;
  return Object.hasOwn(mode.agents, canonical) ? mode.agents[canonical] : undefined;
}

function formatPick(pick: Pick): string {
  return pick.thinking ? `${pick.model}:${pick.thinking}` : pick.model;
}

function injectWorkflow(mode: Mode, input: Record<string, unknown> & { workflowScript: string }): void {
  input.workflowScript = routeWorkflow(input.workflowScript, mode, AGENT_ALIASES, activeMode!, input.model);
}

function modeSummary(name: string, mode: Mode): string {
  const agents = Object.entries(mode.agents)
    .filter((entry): entry is [string, Pick] => entry[1] !== null)
    .map(([agent, pick]) => `${agent}→${formatPick(pick)}`)
    .join("  ");
  return `mode: ${name} · primary ${formatPick(mode.primary)}${agents ? ` · ${agents}` : ""}`;
}

function modePrompt(name: string, mode: Mode, seesImages: boolean, hasSubagent: boolean): string {
  const lines = [`Active model mode: ${name} (primary ${formatPick(mode.primary)}).`];
  if (hasSubagent) {
    const tiers: string[] = [];
    for (const agent of new Set([...Object.keys(AGENT_GUIDANCE), ...Object.keys(mode.agents)])) {
      if (agent === "main" || (agent === "vision" && seesImages)) continue;
      const pick = pickFor(mode, agent);
      if (pick === null) continue;
      const guidance = Object.hasOwn(AGENT_GUIDANCE, agent) ? ` — ${AGENT_GUIDANCE[agent]}` : "";
      tiers.push(`- \`${agent}\` (${pick ? formatPick(pick) : "agent default"})${guidance}`);
    }
    if (tiers.length) {
      lines.push("Managed tiers for this mode (pinned models apply automatically, including in workflowScript; pass an explicit model only to override):", ...tiers);
    } else {
      lines.push("No managed tiers are recommended for this primary.");
    }
    lines.push('Do the work directly unless delegation adds value. If delegating, use `subagent` with `action: "list"` to confirm which agents are executable, including project agents, and choose the lowest suitable tier.');
  }
  lines.push(seesImages
    ? "You can see images yourself: use `read` on image paths instead of delegating image inspection."
    : "This model cannot see images directly; reading image files does not provide visual content to you.");
  return lines.join("\n");
}

async function updateStatus(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) return;
  const mode = activeMode ? await getMode(activeMode) : undefined;
  ctx.ui.setStatus("mode", mode ? modeSummary(activeMode!, mode) : undefined);
}

async function applyMode(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
  notifyResult: boolean,
): Promise<boolean> {
  const mode = await getMode(name);
  if (!mode) {
    if (notifyResult && ctx.hasUI) {
      const hint =
        name === CUSTOM_MODE_NAME ? " — none saved yet, run /mode custom" : "";
      ctx.ui.notify(`/mode: unknown mode "${name}"${hint}`, "error");
    }
    return false;
  }

  const slash = mode.primary.model.indexOf("/");
  const model = ctx.modelRegistry.find(
    mode.primary.model.slice(0, slash),
    mode.primary.model.slice(slash + 1),
  );
  if (!model) {
    if (notifyResult && ctx.hasUI) {
      ctx.ui.notify(`/mode: model ${mode.primary.model} not in registry`, "error");
    }
    return false;
  }

  const ok = await pi.setModel(model);
  if (!ok) {
    if (notifyResult && ctx.hasUI) {
      ctx.ui.notify(`/mode: no credentials for ${mode.primary.model}`, "error");
    }
    return false;
  }
  if (mode.primary.thinking) {
    pi.setThinkingLevel(mode.primary.thinking as never);
  }

  activeMode = name;
  await updateStatus(ctx);
  if (notifyResult && ctx.hasUI) {
    ctx.ui.notify(modeSummary(name, mode), "info");
  }
  return true;
}

/** The configured default model (settings.json), e.g. "zai/glm-5.3". */
async function configDefaultModelRef(): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(AGENT_DIR, "settings.json"), "utf8")) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
    };
    if (typeof raw.defaultProvider === "string" && typeof raw.defaultModel === "string") {
      return `${raw.defaultProvider}/${raw.defaultModel}`;
    }
  } catch {
    // Unreadable/missing settings — fall back to the first preset.
  }
  return undefined;
}

/** The mode to use when no persisted state exists: the preset whose primary
 *  matches the configured default model, else the first preset. */
async function defaultModeName(): Promise<string> {
  const ref = await configDefaultModelRef();
  if (ref) {
    for (const [name, mode] of Object.entries(MODES)) {
      if (mode.primary.model === ref) return name;
    }
  }
  return Object.keys(MODES)[0]!;
}

async function persistMode(name: string): Promise<void> {
  await writeFile(STATE_FILE, `${JSON.stringify({ mode: name }, null, 2)}\n`, "utf8");
}

function resolveModeName(input: string): string | undefined {
  const lower = input.toLowerCase();
  const names = Object.keys(MODES).concat(CUSTOM_MODE_NAME);
  if (names.includes(lower)) return lower;
  const matches = names.filter((k) => k.startsWith(lower));
  return matches.length === 1 ? matches[0] : undefined;
}

// ---------------------------------------------------------------------------
// pi's built-in model selector, deep-imported from the running install
// ---------------------------------------------------------------------------

type CoreSelectorComponent = Container & {
  focused: boolean;
  handleInput(data: string): void;
  dispose?(): void;
};

// ModelRuntime surface backed by the extension registry; refresh is a no-op
// so the component just lists the current snapshot.
interface CoreModelRuntime {
  getAvailableSnapshot(): Model<any>[];
  getModel(provider: string, id: string): Model<any> | undefined;
  getError(): string | undefined;
  refresh(): Promise<{ errors: Map<string, unknown> }>;
}

// pi <= 0.84.x: settingsManager sits between currentModel and modelRuntime.
type LegacyModelSelector = new (
  tui: { requestRender(): void },
  currentModel: Model<any> | undefined,
  settings: { setDefaultModelAndProvider(provider: string, id: string): void },
  modelRuntime: CoreModelRuntime,
  scopedModels: ReadonlyArray<{ model: Model<any>; thinkingLevel?: string }>,
  onSelect: (model: Model<any>) => void,
  onCancel: () => void,
  initialSearchInput?: string,
) => CoreSelectorComponent;

// pi >= 0.85: settingsManager was removed; "save as default" became the
// optional onSelectAsDefault callback (left unset so picks are never persisted).
type ModernModelSelector = new (
  tui: { requestRender(): void },
  currentModel: Model<any> | undefined,
  modelRuntime: CoreModelRuntime,
  scopedModels: ReadonlyArray<{ model: Model<any>; thinkingLevel?: string }>,
  onSelect: (model: Model<any>) => void,
  onCancel: () => void,
  initialSearchInput?: string,
  onSelectAsDefault?: (model: Model<any>) => void,
  defaultModel?: { provider: string; id: string },
) => CoreSelectorComponent;

interface CoreModelSelector {
  ctor: LegacyModelSelector | ModernModelSelector;
  // pi 0.85 dropped the settingsManager constructor parameter; pick the
  // argument layout from the installed package version.
  legacy: boolean;
}

let coreSelector: CoreModelSelector | undefined;

async function loadCoreModelSelector(): Promise<CoreModelSelector> {
  if (!coreSelector) {
    // Deep-import pi's own ModelSelectorComponent. Absolute path bypasses the
    // package "exports" map; the module's theme is a globalThis singleton, so
    // it follows the active theme.
    const url = pathToFileURL(
      join(getPackageDir(), "dist", "modes", "interactive", "components", "model-selector.js"),
    ).href;
    const ctor = (await import(url)).ModelSelectorComponent as LegacyModelSelector | ModernModelSelector;
    const pkg = JSON.parse(await readFile(join(getPackageDir(), "package.json"), "utf8")) as {
      version?: string;
    };
    const [major = 0, minor = 0] = (pkg.version ?? "").split(".").map(Number);
    coreSelector = { ctor, legacy: major === 0 && minor < 85 };
  }
  return coreSelector;
}

// ---------------------------------------------------------------------------
// Custom mode table editor
// ---------------------------------------------------------------------------

interface EditorRow {
  key: string;
  model: string; // "provider/id" or "" when unset
  thinking?: string;
  none?: boolean; // explicitly disabled for the mode (saved as null)
}

interface EditorDeps {
  tui: { requestRender(): void };
  theme: { fg(name: string, text: string): string };
  rows: EditorRow[];
  registry: {
    find(provider: string, id: string): Model<any> | undefined;
    getAvailable(): Model<any>[];
  };
  scopedModels: ReadonlyArray<{ model: Model<any>; thinkingLevel?: string }>;
  coreSelector: CoreModelSelector | null;
  done(result: { saved: boolean; mode: Mode } | undefined): void;
}

// Small selectable list used for thinking levels (and as the model-picker
// fallback when pi's selector cannot be loaded).
export class MiniList extends Container {
  private index = 0;
  private focused_ = false;

  get focused(): boolean {
    return this.focused_;
  }

  set focused(value: boolean) {
    this.focused_ = value;
  }

  constructor(
    private readonly theme: { fg(name: string, text: string): string },
    private readonly title: string,
    private readonly items: string[],
    private readonly onSelect: (value: string) => void,
    private readonly onCancel: () => void,
  ) {
    super();
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    this.addChild(new Text(this.theme.fg("accent", this.title), 0, 0));
    this.addChild(new Spacer(1));
    this.items.forEach((item, i) => {
      const selected = i === this.index;
      const prefix = selected ? this.theme.fg("accent", "→ ") : "  ";
      const label = selected ? this.theme.fg("accent", item) : item;
      this.addChild(new Text(`${prefix}${label}`, 0, 0));
    });
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (kb.matches(data, "tui.select.up")) {
      this.index = this.index === 0 ? this.items.length - 1 : this.index - 1;
      this.rebuild();
    } else if (kb.matches(data, "tui.select.down")) {
      this.index = this.index === this.items.length - 1 ? 0 : this.index + 1;
      this.rebuild();
    } else if (kb.matches(data, "tui.select.confirm")) {
      this.onSelect(this.items[this.index]!);
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.onCancel();
    }
  }
}

export class CustomModeEditor extends Container {
  // cursor 0 = "save & continue" row; 1..4 = agent rows. col: 0 = model, 1 = thinking.
  private cursor = 0;
  private col = 0;
  private flash = "";
  private editing: CoreSelectorComponent | null = null;
  private editingLabel = "";
  private focused_ = false;

  constructor(private readonly deps: EditorDeps) {
    super();
    this.rebuild();
  }

  get focused(): boolean {
    return this.focused_;
  }

  set focused(value: boolean) {
    this.focused_ = value;
    if (this.editing) this.editing.focused = value;
  }

  handleInput(data: string): void {
    if (this.editing) {
      this.editing.handleInput(data);
      return;
    }
    const kb = getKeybindings();
    const rowCount = this.deps.rows.length + 1;
    if (kb.matches(data, "tui.select.up")) {
      this.cursor = this.cursor === 0 ? rowCount - 1 : this.cursor - 1;
      this.flash = "";
      this.rebuild();
    } else if (kb.matches(data, "tui.select.down")) {
      this.cursor = this.cursor === rowCount - 1 ? 0 : this.cursor + 1;
      this.flash = "";
      this.rebuild();
    } else if (kb.matches(data, "tui.editor.cursorLeft")) {
      this.col = Math.max(0, this.col - 1);
      this.rebuild();
    } else if (kb.matches(data, "tui.editor.cursorRight")) {
      this.col = Math.min(1, this.col + 1);
      this.rebuild();
    } else if (kb.matches(data, "tui.select.confirm")) {
      if (this.cursor === 0) this.save();
      else this.startEdit();
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.deps.done(undefined);
    } else if ((data === "x" || data === "X") && this.cursor > 0 && this.col === 0) {
      // Toggle the focused agent row between disabled (null) and unset.
      const row = this.deps.rows[this.cursor - 1]!;
      if (row.key === "main") {
        this.flash = "main cannot be disabled";
      } else {
        row.none = !row.none;
        if (row.none) row.model = "";
        this.flash = row.none ? `${row.key} disabled — enter to pick a model again` : "";
      }
      this.rebuild();
    }
  }

  dispose(): void {
    this.editing?.dispose?.();
    this.editing = null;
  }

  private save(): void {
    const main = this.deps.rows[0]!;
    if (!main.model) {
      this.flash = "pick a model for main first";
      this.rebuild();
      return;
    }
    const empty = this.deps.rows.find((row) => row.key !== "main" && !row.none && !row.model);
    if (empty) {
      this.flash = `pick a model for ${empty.key} or press x to disable it`;
      this.rebuild();
      return;
    }
    const pickOf = (row: EditorRow): Pick | null => {
      if (row.none) return null;
      const pick: Pick = { model: row.model };
      if (row.thinking) pick.thinking = row.thinking;
      return pick;
    };
    const [mainRow, ...rest] = this.deps.rows;
    const mode: Mode = {
      description: `custom picks · saved ${new Date().toISOString().slice(0, 10)}`,
      primary: pickOf(mainRow!) as Pick,
      agents: Object.fromEntries(rest.map((row) => [row.key, pickOf(row)])),
    };
    this.deps.done({ saved: true, mode });
  }

  private startEdit(): void {
    const row = this.deps.rows[this.cursor - 1]!;
    this.flash = "";
    if (this.col === 0) {
      this.editingLabel = `model for ${row.key}`;
      const finish = (id?: string): void => {
        if (id) {
          row.model = id;
          row.none = false;
        }
        this.backToTable();
      };
      if (this.deps.coreSelector) {
        const slash = row.model.indexOf("/");
        const current =
          row.model && slash > 0
            ? this.deps.registry.find(row.model.slice(0, slash), row.model.slice(slash + 1))
            : undefined;
        const runtime: CoreModelRuntime = {
          getAvailableSnapshot: () => this.deps.registry.getAvailable(),
          getModel: (provider: string, id: string) => this.deps.registry.find(provider, id),
          getError: () => undefined,
          refresh: async () => ({ errors: new Map() }),
        };
        const select = (model: Model<any>): void => finish(`${model.provider}/${model.id}`);
        const cancel = (): void => finish();
        const { ctor, legacy } = this.deps.coreSelector;
        // Shim: never persist the picked model as the default model. On
        // <= 0.84.x that means a no-op settingsManager; on >= 0.85 it means
        // leaving onSelectAsDefault unset.
        const picker = legacy
          ? new (ctor as LegacyModelSelector)(
              this.deps.tui,
              current,
              { setDefaultModelAndProvider: () => {} },
              runtime,
              this.deps.scopedModels,
              select,
              cancel,
            )
          : new (ctor as ModernModelSelector)(
              this.deps.tui,
              current,
              runtime,
              this.deps.scopedModels,
              select,
              cancel,
            );
        this.attach(picker);
      } else {
        const items = this.deps.registry
          .getAvailable()
          .map((model) => `${model.provider}/${model.id}`)
          .sort();
        this.attach(
          new MiniList(this.deps.theme, this.editingLabel, items, finish, () => finish()),
        );
      }
    } else {
      this.editingLabel = `thinking for ${row.key}`;
      this.attach(
        new MiniList(
          this.deps.theme,
          this.editingLabel,
          [...THINKING_CHOICES],
          (value) => {
            row.thinking = value === "default" ? undefined : value;
            this.backToTable();
          },
          () => this.backToTable(),
        ),
      );
    }
  }

  private attach(child: CoreSelectorComponent): void {
    this.editing = child;
    child.focused = this.focused_;
    this.rebuild();
  }

  private backToTable(): void {
    // The core picker disposes itself before invoking callbacks; drop the ref.
    this.editing = null;
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    this.addChild(new DynamicBorder());
    this.addChild(new Text(this.titleText(), 0, 0));
    this.addChild(new Spacer(1));
    if (this.editing) {
      this.addChild(this.editing);
    } else {
      this.renderTable();
    }
    this.addChild(new DynamicBorder());
    this.deps.tui.requestRender();
  }

  private titleText(): string {
    if (this.editing) {
      return `${this.deps.theme.fg("accent", "custom mode")}${this.deps.theme.fg("muted", ` — editing ${this.editingLabel} · enter select · esc back`)}`;
    }
    if (this.flash) {
      return this.deps.theme.fg("warning", this.flash);
    }
    return (
      this.deps.theme.fg("accent", "custom mode") +
      this.deps.theme.fg("muted", " — enter edit · ↑↓ row · ←→ cell · x disable · esc close")
    );
  }

  private renderTable(): void {
    const theme = this.deps.theme;
    const agentPad = Math.max(...this.deps.rows.map((row) => row.key.length));
    const placeholder = "— pick a model —";
    const modelPad = Math.max(
      24,
      ...this.deps.rows.map((row) => (row.model || placeholder).length),
    );

    // Row 0: save & continue (cursor starts here so re-opening and hitting
    // enter immediately re-applies the saved mapping).
    const saveSelected = this.cursor === 0;
    const saveLabel = "save & continue";
    this.addChild(
      new Text(
        `${saveSelected ? theme.fg("accent", "→ ") : "  "}${theme.fg(
          saveSelected ? "accent" : "muted",
          saveLabel,
        )}`,
        0,
        0,
      ),
    );

    this.deps.rows.forEach((row, i) => {
      const selected = this.cursor === i + 1;
      const prefix = selected ? theme.fg("accent", "→ ") : "  ";
      const agent = (row.key || "").padEnd(agentPad);
      const agentText = theme.fg(selected ? "accent" : "muted", agent);
      const modelDisplay = (row.none ? "none" : row.model || placeholder).padEnd(modelPad);
      const modelText = selected
        ? this.col === 0
          ? theme.fg("accent", modelDisplay)
          : theme.fg("muted", modelDisplay)
        : row.model
          ? modelDisplay
          : theme.fg("dim", modelDisplay);
      const thinkingDisplay = row.thinking ?? "default";
      const thinkingText = selected
        ? this.col === 1
          ? theme.fg("accent", thinkingDisplay)
          : theme.fg("muted", thinkingDisplay)
        : row.thinking
          ? thinkingDisplay
          : theme.fg("dim", thinkingDisplay);
      this.addChild(new Text(`${prefix}${agentText}  ${modelText}  ${thinkingText}`, 0, 0));
    });
  }
}

async function openCustomModeEditor(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<boolean> {
  if (!(ctx.hasUI && ctx.mode === "tui")) {
    ctx.ui.notify("/mode custom edit needs the interactive TUI", "error");
    return false;
  }

  const previous = await getMode(CUSTOM_MODE_NAME);
  let coreSelector: CoreModelSelector | null = null;
  try {
    coreSelector = await loadCoreModelSelector();
  } catch {
    ctx.ui.notify("model picker unavailable — using simple list", "warning");
  }

  // Keep additional entries from hand-edited custom mappings in the editor.
  const slots = [...new Set([...AGENT_SLOTS, ...Object.keys(previous?.agents ?? {})])];
  const rows: EditorRow[] = slots.map((key) => {
    const pick = key === "main" ? previous?.primary : previous?.agents[key];
    // An absent or null agent slot loads as disabled; main always needs a model.
    return {
      key,
      model: pick?.model ?? "",
      thinking: pick?.thinking,
      ...(key !== "main" && pick == null ? { none: true } : {}),
    };
  });

  const result = await ctx.ui.custom<{ saved: boolean; mode: Mode } | undefined>(
    (tui, theme, _keybindings, done) =>
      new CustomModeEditor({
        tui,
        theme,
        rows,
        registry: ctx.modelRegistry,
        scopedModels: [...ctx.scopedModels],
        coreSelector,
        done,
      }),
  );

  if (!result?.saved) return false;
  await writeFile(CUSTOM_FILE, `${JSON.stringify(result.mode, null, 2)}\n`, "utf8");
  if (ctx.hasUI) ctx.ui.notify(`custom mode saved to ${CUSTOM_FILE}`, "info");
  await applyMode(pi, ctx, CUSTOM_MODE_NAME, true);
  return true;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // A mode is always active: restore the last-used (persisted) mode at
  // startup, or the default preset when no state exists yet. Subagent
  // children skip this: they already get model/thinking via the parent's
  // per-run override, and re-applying the primary pick here would clobber
  // e.g. a `fast` child's low thinking with the primary's level.
  pi.on("session_start", async (_event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;
    let name: string | undefined;
    try {
      const state = JSON.parse(await readFile(STATE_FILE, "utf8")) as { mode?: string };
      if (state && typeof state.mode === "string") name = state.mode;
    } catch {
      // No state file yet — fall through to the default mode.
    }
    if (!name || (name !== CUSTOM_MODE_NAME && !MODES[name])) {
      name = await defaultModeName();
    }
    // Keep a mode active even when the preferred one cannot apply (e.g.
    // missing credentials): try the preferred mode, then the other presets,
    // then custom.
    const chain = [name, ...Object.keys(MODES).filter((k) => k !== name)];
    if (!chain.includes(CUSTOM_MODE_NAME)) chain.push(CUSTOM_MODE_NAME);
    for (const candidate of chain) {
      if (await applyMode(pi, ctx, candidate, false)) {
        await persistMode(candidate);
        return;
      }
    }
    if (ctx.hasUI) {
      ctx.ui.notify("mode: no mode could be applied — running on config defaults", "error");
    }
  });

  // Inject per-run overrides into every subagent launch (top precedence in
  // pi-subagents, so this outranks agent frontmatter without editing files).
  pi.on("tool_call", async (event, ctx) => {
    const mode = activeMode ? await getMode(activeMode) : undefined;
    if (!mode || event.toolName !== "subagent") return;

    const input = event.input as Record<string, unknown> | undefined;
    if (!input || typeof input !== "object") return;
    // Management actions and resumes are left alone.
    if (input.action || input.resume) return;

    // workflowScript children resolve their model from agent frontmatter, not
    // from the mode, so route them through the mode explicitly.
    if (typeof input.workflowScript === "string") {
      return injectWorkflow(mode, input as Record<string, unknown> & { workflowScript: string });
    }

    // Slots explicitly disabled in this mode (null) are blocked at launch so a
    // mode can retire an agent without deleting its definition.
    let blocked: string | undefined;
    const check = (item: unknown): void => {
      if (blocked !== undefined || !item || typeof item !== "object") return;
      const record = item as Record<string, unknown>;
      if (typeof record.agent === "string" && pickFor(mode, record.agent) === null) {
        blocked = canonicalAgentName(record.agent, AGENT_ALIASES);
      }
    };
    check(input);
    if (Array.isArray(input.tasks)) input.tasks.forEach(check);
    if (blocked !== undefined) {
      // A blocked vision hand-off is nearly always a parent that forgot it can
      // read images itself, so say that instead of only naming the mode.
      const hint =
        blocked === "vision" && ctx.model?.input?.includes("image")
          ? " — your model sees images: read the image path directly"
          : "";
      return { block: true, reason: `agent "${blocked}" is disabled in mode "${activeMode}"${hint}` };
    }

    const inject = (item: unknown): boolean => {
      if (!item || typeof item !== "object") return false;
      const record = item as Record<string, unknown>;
      if (record.model) return false; // explicit per-run choice wins
      const pick = pickFor(mode, typeof record.agent === "string" ? record.agent : undefined);
      if (!pick) return false;
      // pi-subagents' child schema has no `thinking` field: the level must ride
      // along as a `:level` suffix on the model string, or the agent's
      // frontmatter level silently wins. The separate `thinking` field is kept
      // for forward compatibility in case a future version honours it.
      record.model = pick.thinking ? `${pick.model}:${pick.thinking}` : pick.model;
      if (pick.thinking && !record.thinking) record.thinking = pick.thinking;
      return true;
    };

    inject(input);
    if (Array.isArray(input.tasks)) {
      for (const task of input.tasks) inject(task);
    }
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName !== "subagent" || event.input?.action !== "list" || !activeMode) return;
    const mode = await getMode(activeMode);
    if (!mode) return;
    const content = event.content.map((part) => part.type === "text"
      ? { ...part, text: filterAgentList(part.text, mode, AGENT_ALIASES, activeMode!) } : part);
    return { content };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const name = activeMode;
    if (!name || process.env.PI_SUBAGENT_CHILD === "1") return;
    const mode = await getMode(name);
    if (!mode) return;
    const options = event.systemPromptOptions;
    const note = modePrompt(name, mode, ctx.model?.input?.includes("image") === true,
      options.selectedTools.includes("subagent"));
    if (options.forceSystemPrompt !== undefined) {
      return { systemPrompt: `${options.forceSystemPrompt}\n\n${note}` };
    }
    options.sections.model_mode = note;
  });

  pi.registerCommand("mode", {
    description:
      `Model preset for primary + subagents: /mode <${Object.keys(MODES).join("|")}|custom>, /mode off (reset to default), or /mode for a picker (custom opens the table editor)`,
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const items: AutocompleteItem[] = [
        ...Object.entries(MODES).map(([name, mode]) => ({
          value: name,
          label: `${name} — ${mode.description}`,
        })),
        {
          value: CUSTOM_MODE_NAME,
          label: "custom — open the table editor (pre-filled; enter, enter to re-apply)",
        },
        {
          value: "custom edit",
          label: "custom edit — same as /mode custom",
        },
        { value: "off", label: "off — reset to the default mode (a mode is always active)" },
      ];
      const filtered = items.filter((item) => item.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const parts = (args ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => part.toLowerCase());
      const namePart = parts.find((part) => part !== "keep" && part !== "edit");

      // No argument: show picker in TUI, otherwise just report status.
      if (!namePart) {
        if (ctx.hasUI && ctx.mode === "tui") {
          const current = activeMode ?? "(none)";
          const choices = Object.keys(MODES).concat(CUSTOM_MODE_NAME);
          const choice = await ctx.ui.select(`Switch mode — current: ${current}`, choices);
          if (choice === undefined) return;
          if (choice === CUSTOM_MODE_NAME) {
            // custom always opens the editor; it opens pre-filled with the
            // cursor on "save & continue", so re-applying the saved mapping
            // unchanged is just enter.
            if (await openCustomModeEditor(pi, ctx)) {
              await persistMode(choice);
            }
          } else if (await applyMode(pi, ctx, choice, true)) {
            await persistMode(choice);
          }
          return;
        }
        const mode = activeMode ? await getMode(activeMode) : undefined;
        ctx.ui.notify(mode ? modeSummary(activeMode!, mode) : "mode: off (config defaults)", "info");
        return;
      }

      if (namePart === "off") {
        // A mode is always active: "off" resets to the default mode.
        const def = await defaultModeName();
        if (await applyMode(pi, ctx, def, true)) {
          await persistMode(def);
          if (ctx.hasUI) ctx.ui.notify(`mode: reset to default (${def})`, "info");
        }
        return;
      }

      const name = resolveModeName(namePart);
      if (!name) {
        ctx.ui.notify(
          `/mode: unknown mode "${namePart}" — available: ${Object.keys(MODES).join(", ")}, custom, off`,
          "error",
        );
        return;
      }

      if (name === CUSTOM_MODE_NAME) {
        // custom always opens the editor ("edit" accepted as a no-op word).
        if (await openCustomModeEditor(pi, ctx)) {
          await persistMode(name);
        }
        return;
      }

      if (await applyMode(pi, ctx, name, true)) {
        await persistMode(name);
      }
    },
  });
}
