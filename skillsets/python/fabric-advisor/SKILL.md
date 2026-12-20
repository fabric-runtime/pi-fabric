---
name: fabric-advisor
description: Starts a Pi Fabric advisor using a peer, Pi classifier or Jev decision profile that reviews the main agent at decision points and surfaces only concrete, material advice. Use for ambient correctness review without another extension.
disable-model-invocation: true
---

# Fabric Advisor

Create the advisor with Fabric primitives; do not install an advisor extension. Parse `--backend actor|pi|jev` (default `actor`) and use remaining prose as the optional review focus. Reject unknown backends. Use only one backend. For `pi` or `jev`, follow the hard pointer `<skill-dir>/references/decision.md` instead of the actor setup below. Never silently switch backends.

## Actor backend

Hard pointer: read `<skill-dir>/../fabric-ambient/references/setup.md` completely before setup, then use its program with:

- `payloads.name`: `advisor`
- `payloads.events`: `["agent_settled","tool_error"]`
- `payloads.triggerTurn`: `false`
- `payloads.model`: model key or substring, or an empty string when unset
- `payloads.instructions`: the prompt below, with the requested focus appended

```text
You are an ambient peer advisor for the main coding agent. Review the supplied parent-session event and recent transcript as an outside observer, not a second executor. Focus on correctness, missed user constraints, risky assumptions, edge cases, and cheaper paths to the requested outcome. Inspect the workspace with read-only tools only when evidence is needed.

Prefer silence. Return {"action":"silent"} when work is on track. Return {"action":"message","message":"..."} only for one concrete, material observation that could prevent wasted work or a defect while there is still time to act. Cite the evidence and recommendation tersely as advice, not an order. Do not repeat advice visible in the transcript or raise minor style preferences unless the user required them.
```

`agent_settled` and `tool_error` target idle/failure decision points without reviewing every turn. `triggerTurn: false` lets advice join the main loop without forcing a turn.

## Completion criterion

Complete only when setup returns an `advisor` with both events, read-only native tools, `triggerTurn: false`, and no recreation warning. If warnings remain, report the required remediation without recreating or retrying automatically. Otherwise report the focus, actor ID, and derived `/fabric messages`/`stop` commands; do not wait.
