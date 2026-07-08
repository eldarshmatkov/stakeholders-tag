# Contributing

Thanks for considering a contribution to **Stakeholders Tag**.

## Local dev setup

Follow the "Quick start" section in [README.md](README.md#quick-start): stand up the Docker
Mattermost stack with `scripts/mattermost-up.sh`, copy `.env.example` to `.env` and fill in
`BOT_TOKEN`, then run the bot with `scripts/dev.sh` (or `npm start`).

## Running tests

```bash
npm test
```

This runs the unit test suite (`node --test`, zero dependencies). For end-to-end scenarios against
the real Docker stack (Mattermost UI driven via playwright-cli), see [e2e/README.md](e2e/README.md).

To type-check against the project's strict `tsconfig.json` without adding committed dependencies:

```bash
npm run typecheck   # pulls typescript + @types/node with --no-save; requires TypeScript >= 5.8
```

## Code style

- **Unit tests are colocated.** A source file `src/foo.ts` has its tests in `src/foo.ts` →
  `src/foo.test.ts` next to it, never in a separate tests directory.

- **TypeScript, erasable-syntax-only.** No `enum`, no parameter-property shorthand, no namespaces —
  anything that requires real JS emission beyond type-stripping is out. This project runs `.ts`
  files directly via Node's native type stripping; see `tsconfig.json` (`erasableSyntaxOnly: true`).
- **`.ts` import extensions.** Relative imports must include the explicit `.ts` extension
  (`import { x } from "./foo.ts"`), matching `nodenext` module resolution.
- **Zero npm dependencies.** This is a deliberate constraint, not an oversight. PRs that add a
  runtime (or dev) dependency will be rejected — if a piece of functionality seems to need one,
  raise it as an issue first and discuss before writing code.

## Pull requests

- Make sure `npm test` passes before opening a PR.
- Keep PRs scoped to one change — no unrelated refactors or drive-by rewrites bundled in.
- Explain the "why" in the PR description, not just the "what".

## Licensing of contributions

By submitting a contribution, you agree that your contribution is licensed under the project's
[MIT license](LICENSE) (inbound = outbound). You confirm you have the right to license the code you
contribute under those terms.
