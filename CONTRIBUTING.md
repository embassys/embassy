# Contributing

Thank you for your interest in Embassy.

## Issues are welcome; pull requests are not taken

Open an issue for a bug, a question or an idea: what you ran (the version from `package.json`, where it is deployed), what you expected and what happened. Report security problems privately instead, as [SECURITY.md](SECURITY.md) describes.

Pull requests from outside the maintainers are not accepted, and the repository does not take them. Embassy is developed in a private repository, and each change reaches this one as a published copy; describe the change you would like in an issue and a maintainer will pick it up.

The rest of this page is how the maintainers work, and how to build and check a copy of your own. How the code is organized is in [docs/architecture.md](docs/architecture.md); everything else starts at [docs/index.md](docs/index.md).

## Set up

You need Node 22.18 or later (the repository uses 24, see `.nvmrc`) and pnpm; the pnpm version in `package.json` (`devEngines`) is downloaded when needed.

```sh
pnpm install
pnpm dev:init     # .dev.vars with a generated deploy secret, and the local D1 database
pnpm dev          # the Cloudflare Worker on http://localhost:5173
```

Open `http://localhost:5173/app/setup` and paste `EMBASSY_SECRET` from `.dev.vars`. Run tools through pnpm: `pnpm exec vp check --fix` formats, lints and type-checks, and `pnpm exec vp test <path>` runs the tests of one package or file ([docs/tooling.md](docs/tooling.md)).

## Check a change

Before you push, run every check from a clean checkout and fix every failure:

```sh
bash scripts/check.sh
```

It installs from the lockfile, checks formatting, lint, types and whitespace, runs every test (no network, Docker or cloud account needed), and builds each deploy target. The first run installs Chromium for the card and web app tests. What each layer proves is in [docs/testing.md](docs/testing.md).

## How changes are checked

Every change goes in through a pull request from its own branch, in the maintainers' private repository. GitHub Actions runs the full secret-free check suite on every pull request and push to `main` (`.github/workflows/check.yml`: `check`, `builds`, and `e2e`, running on `ubuntu-latest` in the public repository or on the self-hosted runner named by `vars.CHECK_RUNNER` in the private repository). A pull request is merged only when all workflow jobs are green on its latest commit.

Keep personal details out: take people in tests and examples from `@embassys/people`, name no one in docs, and commit with an address you are happy to publish (not your machine's host name). `scripts/privacy-check.sh`, part of both checks, refuses agent session links and attribution trailers in commit messages and commit authors at a machine's host name. Maintainers also keep a private list of words (real names, addresses) in a `.privacy-words` file that is never published; the check then refuses those too.

## Releasing

Prepare a release in a pull request. Set the root version, update the changelog and run the checks. With Node 24 and the pinned pnpm version, build one archive and prepare the standalone templates.

```sh
bash scripts/pack.sh
node scripts/template-locks.mjs
archive="packed/embassys-server-$(node -p 'require("./package.json").version').tgz"
node scripts/pack-check.ts --archive "$archive"
VERIFY_RELEASE=true bash scripts/test-templates.sh "$archive"
```

Commit the updated template manifests and lockfiles. A maintainer tags the checked main commit with a stable `vX.Y.Z` matching the root version. The public release workflow verifies the archive against the locks, publishes `@embassys/server` with npm trusted publishing and creates the GitHub release. Never reuse a version for different contents.

## Documentation

`docs/` is a maintained wiki: when a change affects documented behavior, the pages it touches and their "Last reviewed" date change with it, and a new architectural choice gets an entry in [docs/decisions.md](docs/decisions.md).

## Secrets

Never commit a secret, token, password, personal email address or real account data, and never paste one into an issue or pull request. Tests use stubbed providers and made-up accounts. The end-to-end run reads its settings only from the environment: `.env.live.example` lists the names, and maintainers keep their own copy with password-manager references as `.env.live.1password`, which git ignores ([docs/live-testing.md](docs/live-testing.md)). `.dev.vars` is ignored too.

Report security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE), the project's license.
