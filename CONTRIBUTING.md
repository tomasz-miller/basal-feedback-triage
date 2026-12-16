# Contributing

This is a demo project, so the scope is small. Issues and pull requests are welcome.

## Before you open a pull request

Use Node.js 24 or newer, then run the same checks as CI:

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

The end-to-end test (`npm run test:e2e`) needs the Docker Compose stack; see `README.md`.
CI does not run it, so mention in the pull request whether you ran it.

## Guidelines

- Keep one change per pull request, with tests for new behaviour.
- Do not add personal data to `data/` or `fixtures/`: the dataset is synthetic.
- Report security problems privately, as described in `SECURITY.md`.
