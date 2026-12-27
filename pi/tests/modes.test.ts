import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { jiti } from "./helpers.ts";
import { routeWorkflow, filterAgentList } from "../agent/extensions/mode-routing/workflow.ts";

const mode = { primary: { model: "test/main" }, agents: {
	fast: { model: "test/fast", thinking: "low" }, standard: { model: "test/standard", thinking: "medium" },
	oracle: { model: "test/oracle", thinking: "high" }, vision: null,
} };
const aliases = { cheap: "fast", medium: "standard", eyes: "vision" };
// Test the installed script validator, VM and promise-observation tracker;
// launch is fake, so these checks never make a model/network request.
const { runWorkflowScript } = await jiti.import(join(homedir(), ".pi/agent/npm/node_modules/pi-subagents/src/workflows/scripted-workflow.ts"));
async function run(script: string, explicitModel?: string, failKeys: string[] = []) {
	const calls: any[] = [];
	const result = await runWorkflowScript({ script: routeWorkflow(script, mode, aliases, "test", explicitModel), timeoutMs: 3000,
		launch: async (key: string, params: any) => { calls.push({ key, ...params }); return { key, ok: !failKeys.includes(key), output: "synthetic output", artifactPaths: [] }; },
		status: async () => { throw new Error("unexpected status call"); },
	});
	return { calls, result };
}

test("runtime routes helpers, computed/spread specs and aliases; mixed explicit models stay explicit", async () => {
	const { calls } = await run(`
const agent = 'cheap';
const T = (key, a) => ({ key, ...{ agent: a }, task: 'prose: {agent: "vision", model: "unrelated"}' });
const results = await runs.all([T('a', agent), { ...T('b', 'oracle'), model: 'explicit/child' }, T('c', 'standard'), T('d', 'project-agent')]);
return results.map(r => r.ok);`);
	assert.equal(calls[0].model, "test/fast:low");
	assert.equal(calls[1].model, "explicit/child");
	assert.equal(calls[2].model, "test/standard:medium");
	assert.equal(calls[3].model, undefined);
});

test("explicit top-level model wins without overriding a child's explicit model", async () => {
	const { calls } = await run(`return await runs.all([{key:'a',agent:'fast',task:'x'}, {key:'b',agent:'oracle',model:'explicit/child',task:'x'}]);`, "explicit/top");
	assert.equal(calls[0].model, undefined, "host inherits explicit top-level default");
	assert.equal(calls[1].model, "explicit/child");
});

test("dynamic disabled aliases fail before any child starts in a batch", async () => {
	await assert.rejects(run(`const a = 'eyes'; return await runs.all([{key:'a',agent:'fast',task:'x'},{key:'b',agent:a,task:'x'}]);`), /vision.*disabled/);
	await assert.rejects(run(`const a = 'vision'; return await runs.run('a', {agent:a,task:'x',model:'explicit/vision'});`), /vision.*disabled/);
});

test("resume objects, strings/comments and single-child returned promises retain semantics", async () => {
	const { calls, result } = await run(`// {agent:'vision', model:'not a launch'}
const task = "{agent:'vision'}";
await runs.run('a', {resume:'retained-id',task});
return runs.run('b', {agent:'fast',task});`);
	assert.equal(calls[0].resume, "retained-id");
	assert.equal(calls[0].model, undefined);
	assert.equal(calls[1].model, "test/fast:low");
	assert.equal(result.value.key, "b");
});

test("replayed routing is idempotent and can apply a newly selected mode", async () => {
	const script = "return runs.run('a', {agent:'fast',task:'x'});";
	const once = routeWorkflow(script, mode, aliases, "test");
	assert.equal(routeWorkflow(once, mode, aliases, "test"), once);
	const changed = { ...mode, agents: { ...mode.agents, fast: { model: "new/fast" } } };
	assert.equal(routeWorkflow(once, changed, aliases, "changed"), routeWorkflow(script, changed, aliases, "changed"));
	assert.equal((await run(once)).calls[0].model, "test/fast:low");
});

test("disabled agents move out of executable discovery without restricting project agents", () => {
	const text = "Executable agents:\n- fast (user): cheap\n- vision (user): eyes\n- project-agent (project): custom";
	const filtered = filterAgentList(text, mode, aliases, "test");
	assert.doesNotMatch(filtered.split("Disabled in mode")[0], /- vision/);
	assert.match(filtered, /Disabled in mode test \(not executable\):\n- vision/);
	assert.match(filtered.split("Disabled in mode")[0], /project-agent/);
	assert.equal(filterAgentList("ordinary output", mode, aliases, "test"), "ordinary output");
});

test("discovery keeps restricted diagnostics separate and drops suggestions for disabled agents", () => {
	const text = [
		"Executable agents:", "- vision (user): eyes", "",
		"Restricted agents (not executable in this session):", "- vision (project): restricted", "",
		"Proactive skill subagent suggestions:", "- browser-qa via eyes (reason)", "- tests via fast (reason)",
	].join("\n");
	const filtered = filterAgentList(text, mode, aliases, "test");
	assert.match(filtered, /^Executable agents:\n- \(none\)/);
	assert.match(filtered, /Disabled in mode test \(not executable\):\n- vision \(user\): eyes/);
	assert.match(filtered, /Restricted agents \(not executable in this session\):\n- vision \(project\): restricted/);
	assert.doesNotMatch(filtered, /browser-qa via eyes/);
	assert.match(filtered, /Proactive skill subagent suggestions:\n- tests via fast/);
});

test("mode switches update the parent prompt, discovery, and launch routing together", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-mode-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const originalDir = process.env.PI_CODING_AGENT_DIR;
	const originalChild = process.env.PI_SUBAGENT_CHILD;
	t.after(() => {
		if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalDir;
		if (originalChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = originalChild;
	});
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.PI_SUBAGENT_CHILD;
	await writeFile(join(dir, "modes-state.json"), JSON.stringify({ mode: "custom" }));
	await writeFile(join(dir, "modes-custom.json"), JSON.stringify({
		primary: { model: "test/custom" }, agents: { specialist: { model: "test/specialist" }, oracle: null, vision: null },
	}));
	const hooks = new Map<string, Function>();
	let switchMode!: Function;
	const fakePi = {
		on: (name: string, hook: Function) => hooks.set(name, hook),
		registerCommand: (_: string, command: { handler: Function }) => { switchMode = command.handler; },
		setModel: async (model: any) => { ctx.model = model; return true; },
		setThinkingLevel: () => {},
	};
	const ctx = {
		hasUI: false,
		model: { input: ["text"] },
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id, input: id.includes("astra") ? ["text", "image"] : ["text"] }) },
	};
	const extension = await jiti.import("../agent/extensions/modes.ts", { default: true }) as (pi: typeof fakePi) => void;
	extension(fakePi);
	const before = async (selectedTools = ["subagent"]) => {
		const options = { sections: { preserved: "other prompt guidance", model_mode: "old mode" }, selectedTools };
		await hooks.get("before_agent_start")!({ systemPromptOptions: options }, ctx);
		assert.equal(options.sections.preserved, "other prompt guidance");
		return options.sections.model_mode;
	};
	const launch = (input: object) => hooks.get("tool_call")!({ toolName: "subagent", input }, ctx);

	await hooks.get("session_start")!({}, ctx);
	assert.match(await before(), /`specialist` \(test\/specialist\)/);
	assert.match(await before(), /`standard` \(agent default\)/);
	assert.doesNotMatch(await before(), /`oracle`|`vision`/);
	const specialist: { agent: string; model?: string } = { agent: "specialist" };
	await launch(specialist);
	assert.equal(specialist.model, "test/specialist");

	await switchMode("astra", ctx);
	const astra = await before();
	assert.match(astra, /astra .*gpt-6\.3-astra:max/);
	assert.match(astra, /`fast` \(openai-codex\/gpt-6-luna:low\)/);
	assert.match(astra, /see images yourself/);
	assert.doesNotMatch(astra, /`standard`|`oracle`|`vision`|`specialist`/);
	assert.doesNotMatch(await before([]), /Managed tiers|`fast`/);
	assert.match((await launch({ agent: " MEDIUM ", model: "test/override" })).reason, /standard.*disabled/);
	assert.match((await launch({ agent: "expert" })).reason, /oracle.*disabled/);
	assert.match((await launch({ agent: "eyes" })).reason, /vision.*disabled.*read the image/);
	const project = { agent: "project-agent" };
	await launch(project);
	assert.deepEqual(project, { agent: "project-agent" });
	const discovery = await hooks.get("tool_result")!({ toolName: "subagent", input: { action: "list" }, content: [{ type: "text", text:
		"Executable agents:\n- fast (user): cheap\n- oracle (user): advisor\n- project-agent (project): custom" }] });
	assert.doesNotMatch(discovery.content[0].text.split("Disabled in mode")[0], /oracle/);
	assert.match(discovery.content[0].text, /Disabled in mode astra[^\n]*\n- oracle/);
	const workflow = { workflowScript: `return runs.run('x', { agent: ' EXPERT ', task: 'synthetic' });` };
	await launch(workflow);
	await assert.rejects(runWorkflowScript({ script: workflow.workflowScript, timeoutMs: 3000,
		launch: async () => { throw new Error("must not launch"); }, status: async () => { throw new Error("unexpected status call"); },
	}), /oracle.*disabled/);

	await switchMode("opencode", ctx);
	const opencode = await before();
	for (const tier of ["fast", "standard", "oracle", "vision"]) assert.ok(opencode.includes(`\`${tier}\``));
	assert.match(opencode, /Give exact paths/);
	const standard: { agent: string; model?: string } = { agent: "medium" };
	await launch(standard);
	assert.equal(standard.model, "opencode-go/glm-5.3:high");
	// A manual model switch changes image guidance, not whether a tier is enabled.
	ctx.model = { input: ["text", "image"] };
	assert.doesNotMatch(await before(), /`vision`/);
	const vision: { agent: string; model?: string } = { agent: "eyes" };
	await launch(vision);
	assert.equal(vision.model, "opencode-go/glm-5.3-flash:low");
});

test("all-failed fanout rejects before dependent stages; mixed results and explicit recovery work", async () => {
 const script = `const results = await runs.all([{key:'a',agent:'fast',task:'x'},{key:'b',agent:'standard',task:'x'}]); return results.map(r => r.ok);`;
 await assert.rejects(run(script, undefined, ['a', 'b']), /All workflow children failed: a, b/);
 const mixed = await run(script, undefined, ['a']);
 assert.deepEqual(mixed.result.value, [false, true]);
 const recovered = await run(`try { await runs.all([{key:'a',agent:'fast',task:'x'}]); } catch(error) { return 'intentional recovery'; }`, undefined, ['a']);
 assert.equal(recovered.result.value, 'intentional recovery');
});
