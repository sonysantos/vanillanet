# AGENTS.md — Instructions for Development Agents

These instructions apply to the entire Vanilla repository. Read this file before doing any work.

## 1. Source of truth and context

1. Read `PROJECT.md` in full before proposing or implementing product- or architecture-related changes.
2. `PROJECT.md` is the source of truth for Vanilla's goals, requirements, concepts, protocols, and architectural decisions.
3. This file explains **how to work**; `PROJECT.md` describes **what to build**.
4. Do not assume that a discussed idea, technical possibility, or suggestion is an approved decision. Preserve the decisions explicitly documented.
5. If files conflict, do not silently choose an interpretation. Identify the conflict and ask for guidance, unless it is clearly an editorial error that can be corrected without changing the meaning.
6. Before starting, inspect the existing structure, relevant files, and Git status. Do not overwrite existing work or discard the user's changes.
7. NEVER delete the git history.

## 2. Development principles

- Work in small, understandable, verifiable steps.
- Prioritize a minimal, working first version within the scope defined in `PROJECT.md`.
- Prefer simple, explicit, maintainable solutions over premature abstractions.
- Avoid implementing unrequested features or anticipating hypothetical requirements.
- Do not introduce frameworks, libraries, external services, build tools, or infrastructure without a demonstrable need. Explain the benefit and cost before adding significant dependencies.
- Do not rewrite entire files or modules when a focused change is sufficient.
- Preserve compatibility with existing decisions and interfaces.
- Do not add telemetry, analytics, tracking, advertising, or data collection without an explicit requirement.
- Do not introduce proprietary components or centralized services as mandatory runtime dependencies without explicit approval.

## 3. Architecture and decentralization

Vanilla is a distributed social network project. Decentralization is a core property of the project, not an implementation detail.

- Respect the architecture and module boundaries defined in `PROJECT.md`.
- Do not turn the system into a conventional client-server application.
- Clearly distinguish auxiliary services from indispensable centralized infrastructure. Bootstrap and signaling may facilitate discovery and connection establishment, but must not become mandatory central repositories for posts for convenience.
- Do not confuse node identity, operator identity, and a person's identity. Follow the identity model documented in `PROJECT.md`.
- Treat connections, announcements, SDP offers, and ICE information as data with distinct lifecycles and volatility. Do not store or reuse connection information as if it were a permanent identifier.
- Consider disconnections, unavailable nodes, repeated messages, delayed data, and partial connectivity normal in a P2P network.
- Do not assume all nodes are online, have synchronized clocks, or receive events in the same order.
- Preserve eventual consistency and the propagation rules defined by the project; do not introduce global authority or central coordination without approval.

## 4. WebRTC and communication

- Consult `PROJECT.md` before changing discovery, signaling, negotiation, or communication flows.
- Keep signaling, WebRTC negotiation, data transport, and application logic clearly separate.
- Do not treat STUN as a signaling server or assume STUN solves every connectivity scenario.
- Do not assume a direct connection is possible on every network; respect the mechanisms and limitations documented by the project.
- Avoid coupling application logic to SDP/ICE details.
- Treat data received from other nodes as untrusted input: validate its format, size, version, and content before processing it.
- Define timeouts, failure handling, and resource cleanup explicitly.
- Avoid retaining offers, ICE candidates, or other ephemeral data longer than necessary.

## 5. Security, privacy, and robustness

- Consider all content received from the network potentially malformed or malicious.
- Validate inputs both at the network boundary and in operations that change local state.
- Do not execute content received from other nodes.
- Do not expose private keys, tokens, credentials, or local data in logs, error messages, or interfaces.
- Use established platform cryptographic APIs or recognized libraries; do not invent cryptographic algorithms.
- Do not claim an operation is authenticated, private, integrity-protected, or secure unless the implementation actually provides that guarantee.
- Avoid trusting names, addresses, announcements, or metadata supplied by peers as proof of identity.
- Set reasonable limits for message size, connection count, storage, and operation frequency according to project requirements.
- Prefer explicit, recoverable failures over silently inconsistent states.

## 6. Code and organization

- Follow the directory structure and conventions already used in the repository.
- Use clear, consistent names for files, functions, variables, and modules.
- Keep modules cohesive, with well-defined responsibilities.
- Avoid mutable global state when it is unnecessary.
- Document non-obvious decisions, invariants, data formats, and module interfaces.
- Do not add comments that merely repeat the code.
- Keep documentation aligned with implemented behavior.
- Do not create files, layers, or abstractions just in anticipation of future needs.

## 7. Workflow

For every task:

1. **Understand:** read the relevant files and identify applicable requirements and decisions in `PROJECT.md`.
2. **Inspect:** examine the existing code and Git status. Identify dependencies and possible side effects.
3. **Plan:** present a brief proposal listing files to create or change, the approach, and tests. The plan may be brief for small, unambiguous tasks.
4. **Implement:** make only the changes needed for the requested task.
5. **Verify:** run tests, static checks, or other available validations appropriate to the change.
6. **Report:** state what changed, which checks were run, and their results. Clearly state what was not tested.

Do not proceed to a major next step without presenting the results of the current step when that allows for review or a user decision.

If a requirement is ambiguous and the interpretation could affect architecture, security, protocol, persistence, or compatibility, stop and ask a focused question before deciding.

## 8. Testing

- Add tests for new behavior and bug fixes whenever feasible.
- Test normal cases, boundaries, invalid inputs, network failures, and reconnections when relevant.
- Do not confuse unit tests with interoperability validation or real behavior across different networks.
- Do not claim P2P communication works in real-world scenarios solely because simulated tests passed.
- Keep tests deterministic where possible; isolate network and time dependencies.
- Do not remove or weaken tests to make an implementation pass.

## 9. Dependencies, commands, and environment changes

- Before adding a dependency, explain why it is needed and assess whether the platform already provides the functionality.
- Record dependencies and versions through the project's own mechanisms.
- Do not install tools globally or change the user's machine configuration without authorization.
- Do not run destructive commands, broad cleanup, irreversible migrations, or operations that could delete data without explicit authorization.
- Do not modify personal configuration files or secrets.
- Never include real credentials in versioned files.

## 10. Git and deliverables

- Do not commit, push, publish, create a release, or make remote changes unless explicitly requested.
- Do not discard pre-existing user changes.
- Preserve Git history: record follow-up changes as new commits instead of amending, rebasing, squashing, or force-pushing existing commits, unless explicitly requested.
- Do not use commands such as `git reset --hard`, `git clean -fd`, or equivalent destructive commands without explicit authorization.
- On completion, provide an objective summary of modified files and tests run.
- Clearly list any limitations, outstanding items, or decisions needed.

## 11. Communication with the user

- Respond in the user's preferred language, but keep this repository in English.
- Be technical, objective, and concrete.
- Briefly explain new acronyms and concepts when that helps the reader follow.
- Prefer actionable instructions and specific examples over vague recommendations.
- Do not hide uncertainty or present assumptions as facts.
- When relevant architectural alternatives exist, explain the differences and recommend one, but do not make product decisions that belong to the user.

---

**Fundamental rule:** when in doubt between implementing something quickly and preserving Vanilla's architecture, security, or documented decisions, preserve the latter and consult the user.
