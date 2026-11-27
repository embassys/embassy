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

Every change goes in through a pull request from its own branch, in the maintainers' private repository. On a public repository, GitHub Actions runs `vp check` and `vp test` on every pull request (`.github/workflows/check.yml`), with no secrets. A maintainer then runs the full `scripts/check.sh`, and the end-to-end run when the change touches an integration, on their own machine with `bash scripts/pr-check.sh <number>`, which posts the `embassy/check` status. A pull request is merged when both are green on its latest commit.

Keep personal details out: take people in tests and examples from `@embassys/people`, name no one in docs, and commit with an address you are happy to publish (not your machine's host name). `scripts/privacy-check.sh`, part of both checks, refuses agent session links and attribution trailers in commit messages and commit authors at a machine's host name. Maintainers also keep a private list of words (real names, addresses) outside the repository, in `PRIVACY_WORDS` or a `.privacy-words` file that is never published; the check then refuses those too.

## Releasing

The public packages (`@embassys/server`, `@embassys/runtime-node`, `@embassys/web`, the storage, connector and core packages; the list is in [docs/tooling.md](docs/tooling.md#packages-outside-the-workspace)) share the version in the root `package.json` and are published to GitHub Packages under the `@embassys` scope (D126). A maintainer releases from their own machine:

1. In a pull request, set the new version in the root `package.json` and in every public package's `package.json` (the build refuses a package whose version differs), and add the release's section to [CHANGELOG.md](CHANGELOG.md). Merge it as any change, with `bash scripts/check.sh` green; its step "packages outside the workspace" packs every public package and installs the tarballs in a throwaway project, as an integrator would.
2. Check out the merged `main` in a clean checkout and run `NODE_AUTH_TOKEN=$(gh auth token) bash scripts/publish.sh --dry-run`. The token needs `write:packages` (`gh auth refresh -s write:packages`). The dry run builds and packs every package and lists anything a real run would refuse: changes in the working tree, a HEAD not on `origin/main`, a version that differs from the root's, a token without `write:packages`, or a version already published.
3. Run it again without `--dry-run` to publish every public package.
4. Tag the commit `vX.Y.Z` on `main`, then move the `release` branch to it: `git push origin vX.Y.Z^{commit}:refs/heads/release`, both in the private repository; the published copy gets the tag and the branch on the commit published from it, within a few minutes. Render, the Cloud Shell link and the AWS template build that branch, so it holds only releases (D179); a button's copy updates to the new tag by itself within a day.

Without a registry, `bash scripts/pack.sh [folder]` writes `embassys-<name>-<version>.tgz` for each public package into `packed/` or the folder given. An integrator can depend on them with `file:` and point every `@embassys/*` package at its tarball with pnpm's `overrides`, so the packages' own dependencies on each other resolve to the tarballs too.

## Documentation

`docs/` is a maintained wiki: when a change affects documented behavior, the pages it touches and their "Last reviewed" date change with it, and a new architectural choice gets an entry in [docs/decisions.md](docs/decisions.md).

## Secrets

Never commit a secret, token, password, personal email address or real account data, and never paste one into an issue or pull request. Tests use stubbed providers and made-up accounts. The end-to-end run reads its settings only from the environment: `.env.live.example` lists the names, and maintainers keep their own copy with password-manager references as `.env.live.1password`, which git ignores ([docs/live-testing.md](docs/live-testing.md)). `.dev.vars` is ignored too.

Report security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE), the project's license.
