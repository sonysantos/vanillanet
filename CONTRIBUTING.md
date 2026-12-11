# Contributing to Vanilla

Thank you for your interest in contributing to Vanilla.

Vanilla is an open experiment in decentralized, browser-based social networking. Contributions may include code, documentation, tests, usability improvements, protocol research, bug reports, and independent experiments.

The project is intentionally exploratory. Clear explanations and small, reviewable changes are especially valuable.

## Before contributing

1. Read [PHILOSOPHY.md](PHILOSOPHY.md) to understand the project's goals and principles.
2. Read [LICENSE](LICENSE) to understand the terms under which the code is distributed.
3. Check existing issues and discussions before starting substantial work, so effort is not duplicated.

If the repository does not yet have an issue tracker or discussion area, describe your proposed change to the maintainer before investing in a large implementation.

## What contributions are useful?

Examples include:

- Fixing bugs and improving reliability.
- Improving peer discovery, signaling, and WebRTC connection handling.
- Improving the distribution and replication of publications between nodes.
- Removing unnecessary central dependencies.
- Improving accessibility, usability, and browser compatibility.
- Adding automated tests and reproducible test scenarios.
- Clarifying architecture, protocol behavior, limitations, and security considerations.
- Documenting experiments and their results.

## Guidelines for code changes

- Keep changes focused. Prefer a small change that is easy to understand and review.
- Explain the problem being solved and why the proposed approach is appropriate.
- Document protocol or data-format changes.
- Consider offline nodes, intermittent connectivity, stale peer information, and partial network failure.
- Avoid introducing dependencies without a clear reason.
- Do not add tracking, analytics, or external services without documenting their purpose and implications.
- Do not claim that a feature provides anonymity, privacy, security, or persistence unless those properties have been evaluated and the limitations are documented.

## Tests

Include tests when practical. Run `npm test`, and `npm run test:browser` for changes to networking or the interface. For changes involving networking, describe the test conditions, including the browsers or environments used and any relevant limitations.

If a change cannot be tested automatically, provide clear manual test steps and report what you observed.

## Pull requests

A useful pull request should include:

- A concise description of the change.
- The motivation and relevant context.
- Any important design decisions or trade-offs.
- Tests performed and their results.
- Documentation updates, where applicable.

Keep unrelated refactoring out of a focused pull request.

## Reporting security issues

Please do not publish exploitable vulnerability details in a public issue.

Use the private security-reporting mechanism provided by the repository host, if one is configured, or contact the project maintainer through a private contact method published in the repository.

Do not include real credentials, private keys, or other secrets in issues, commits, or test data.

## Forks and independent projects

Forks are welcome. The MIT License permits reuse of the code under its terms.

Independent forks are encouraged to choose their own names, domains, visual identities, moderation policies, and development priorities. Please do not imply that an independent fork is the official Vanilla project or is endorsed by its maintainers unless that is explicitly agreed.

The MIT License applies to the software. It does not grant rights to use project names, logos, or other branding as trademarks.

## Be constructive

Assume good faith, explain disagreements clearly, and focus technical discussions on ideas and evidence. The goal is to learn, experiment, and build useful open technology together.

Thank you for helping explore a more distributed way to publish and share information.
