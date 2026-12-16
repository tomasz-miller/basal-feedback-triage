# Security policy

## Supported versions

This is a demo project. Only the latest commit on `main` gets fixes.

## Reporting a vulnerability

Do not open a public issue. Use GitHub private vulnerability reporting instead:
**Security** tab → **Report a vulnerability**
(https://github.com/tomasz-miller/basal-feedback-triage/security/advisories/new).

Include the affected file or endpoint, steps to reproduce and the impact you expect.
You should get a first answer within 7 days.

## Scope

The compose stack is meant for local use: every port is published on `127.0.0.1` only,
and the Postgres password in `.env.example` is a dev-only value. Reports that assume
the stack is exposed to the internet without changes are out of scope.
