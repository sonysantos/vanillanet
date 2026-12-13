# Security policy

Vanilla is an experimental proof of concept. It has not had a security
audit, and nothing in it should be relied on to protect people at risk.

## Reporting a vulnerability

Please **do not report exploitable vulnerabilities in public issues.** A
fix protects people only after sites update and nodes reload the app, so
a public report can be used against them before then.

Use the **Report a vulnerability** button in this repository's
**Security** tab (GitHub private vulnerability reporting). The report is
visible only to the maintainer, and the conversation about it stays
private until a fix is ready and an advisory is published.

Examples of what to report privately:

- a message from a node, server, or site that crashes or takes over other
  nodes;
- a way to impersonate a node or a site, or to forge signed records;
- a way to read private keys, backups, or local data;
- a way around the limits on messages, connections, or registrations.

Public issues are fine for hardening ideas that do not describe a working
attack, such as limits that could be lower or checks that could be added.

Include what you found, how to reproduce it, and what it affects. Do not
include real credentials, private keys, or other people's data.

## What to expect

This is a volunteer project without a guaranteed response time and
without rewards. Reports are read, and confirmed problems are fixed in
the open once a fix is available. Say whether you would like to be
credited.

Sites are run independently by volunteers; the project cannot update
them. A published advisory asks operators to update.
