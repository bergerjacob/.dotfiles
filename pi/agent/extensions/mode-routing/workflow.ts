// Plain JavaScript facade, not regex/AST rewriting: route the actual launch
// objects at runtime, including spreads, helpers and computed agent names.
export interface RoutePick { model: string; thinking?: string }
export interface RouteMode { primary: RoutePick; agents: Record<string, RoutePick | null> }

export function canonicalAgentName(name: string, aliases: Record<string, string>): string {
	const raw = name.trim().toLowerCase();
	return Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
}

export function routeWorkflow(script: string, mode: RouteMode, aliases: Record<string, string>, name: string, explicitModel?: unknown): string {
	const bodyStart = "\n// pi-mode-body-start\n";
	const bodyEnd = "\n// pi-mode-body-end\n}\n";
	// A retry/replayed hook may receive its already-mutated input. Remove only
	// our exact envelope, then route afresh (including a changed active mode).
	if (script.startsWith("// pi-mode-routing-v1\n") && script.endsWith(bodyEnd)) {
		const start = script.indexOf(bodyStart);
		if (start >= 0) script = script.slice(start + bodyStart.length, -bodyEnd.length);
	}
	const picks = Object.fromEntries(Object.entries(mode.agents).map(([agent, pick]) => [agent,
		pick === null ? null : pick.thinking ? `${pick.model}:${pick.thinking}` : pick.model]));
	picks.main = mode.primary.thinking ? `${mode.primary.model}:${mode.primary.thinking}` : mode.primary.model;
	return `// pi-mode-routing-v1\nconst __piModeNativeRuns = runs;\n{
const __piModePicks = ${JSON.stringify(picks)};
const __piModeAliases = ${JSON.stringify(aliases)};
function __piModeRoute(params) {
  if (!params || typeof params !== "object" || params.resume) return params;
  const raw = typeof params.agent === "string" ? params.agent.trim().toLowerCase() : "main";
  const canonical = Object.hasOwn(__piModeAliases, raw) ? __piModeAliases[raw] : raw;
  const pick = Object.hasOwn(__piModePicks, canonical) ? __piModePicks[canonical] : undefined;
  if (pick === null) throw new Error('agent "' + canonical + '" is disabled in mode ' + ${JSON.stringify(name)});
  if (params.model || ${JSON.stringify(Boolean(explicitModel))} || !pick) return params;
  return { ...params, model: pick };
}
const runs = {
  ...__piModeNativeRuns,
  run(key, params) { return __piModeNativeRuns.run(key, __piModeRoute(params)); },
  all(items) {
    return __piModeNativeRuns.all(Array.isArray(items) ? items.map(__piModeRoute) : items).then(function(results) {
      if (results.length > 0 && results.every(function(result) { return result.ok === false; })) {
        throw new Error('All workflow children failed: ' + results.slice(0, 12).map(function(result) { return result.key; }).join(', ') + '. Inspect child errors before starting dependent work.');
      }
      return results;
    });
  }
};
// pi-mode-body-start
${script}
// pi-mode-body-end
}\n`;
}

export function filterAgentList(text: string, mode: RouteMode, aliases: Record<string, string>, name: string): string {
	const lines = text.split("\n");
	const start = lines.indexOf("Executable agents:") + 1;
	if (start === 0) return text;
	const isDisabled = (agent: string) => mode.agents[canonicalAgentName(agent, aliases)] === null;
	let end = start;
	const executable: string[] = [];
	const disabled: string[] = [];
	for (; lines[end]?.startsWith("- "); end++) {
		const line = lines[end];
		const match = /^- ([\w.-]+) \(/.exec(line);
		(match && isDisabled(match[1]) ? disabled : executable).push(line);
	}
	if (!disabled.length) return text;
	const rest = lines.slice(end);
	const suggestions = rest.indexOf("Proactive skill subagent suggestions:");
	if (suggestions >= 0) {
		let stop = suggestions + 1;
		const kept: string[] = [];
		for (; rest[stop]?.startsWith("- "); stop++) {
			const match = /^- \S+ via ([\w.-]+) \(/.exec(rest[stop]);
			if (!match || !isDisabled(match[1])) kept.push(rest[stop]);
		}
		const heading = kept.length ? suggestions + 1 : suggestions;
		rest.splice(heading, stop - heading, ...kept);
	}
	return [...lines.slice(0, start), ...(executable.length ? executable : ["- (none)"]),
		"", `Disabled in mode ${name} (not executable):`, ...disabled, ...rest].join("\n");
}
