# Security

Report a vulnerability in private. Do not put details in a public issue, pull request or discussion.

## How to report

1. Open the [Security tab](https://github.com/odvcencio/gosx/security). If it has a **Report a vulnerability** button, use it. Only you and the maintainers can read the report.
2. If there is no button, open an issue that only asks a maintainer for a private channel. Include no details.

## What to include

- The GoSX version or commit (`gosx version`), Go version, operating system, and browser if one is involved.
- The smallest code, request or input that shows the problem.
- What an attacker can do with it, and what they need first (for example, an account on the site).
- A fix or workaround, if you have one.

Remove real secrets, tokens and personal data.

## Which versions get fixes

GoSX is pre-v1. Fixes go into `main` and the next release. Older releases do not get patches, so update to the latest release.

## Scope

In scope: code in this repository, such as server rendering, routing, sessions, authentication, hubs, rooms, the browser runtime, the `gosx` command and the desktop host.

A vulnerability in a dependency belongs to that project. Tell us too if GoSX code can reach it.
