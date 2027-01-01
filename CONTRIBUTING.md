# Contributing

## Prerequisites

- Bun >= 1.4 (`bunfig.toml` needs it)
- Node.js >= 24, to run the built CLI

## Getting Started

```bash
# Clone the repository
git clone git@github.com:newstack-cloud/lo1.git
cd lo1

# Install dependencies
bun install

# Set up git hooks for conventional commits
git config core.hooksPath .githooks

# Build all packages
bun run build

# Run tests
bun test
```

## Development

```bash
# Type checking across all packages
bun run typecheck

# Lint
bun run lint

# After fixing a case listed in eslint-suppressions.json, take it off the list
bun run lint --prune-suppressions

# Format
bun run format

# Format check (CI)
bun run format:check

# Clean build artifacts
bun run clean
```

## Managing Dependencies

Use `--filter` to target a specific package:

```bash
# Add a runtime dependency to a package
bun --filter @lo1/sdk add some-package

# Add a dev dependency to a package
bun --filter @lo1/sdk add -D some-package

# Add a workspace dependency (reference another package in the monorepo)
bun --filter @lo1/cli add @lo1/sdk@workspace:*

# Run a script in a specific package
bun run --filter @lo1/sdk build
```

### Dependency updates

[Renovate](https://docs.renovatebot.com) keeps dependencies up to date, configured by
`renovate.json` on top of NewStack's
[shared preset](https://github.com/newstack-cloud/renovate-config), and run by
`.github/workflows/renovate.yml`.

| Update | What happens |
|---|---|
| npm minor and patch, at least 3 days old | One grouped pull request a week, merged by Renovate once every check passes |
| GitHub Actions, including majors (despite their `major-update` label) | Grouped, and merged the same way |
| Actions in `release-please.yml` and `renovate.yml` | Grouped, for a maintainer to review and merge, since no pull request runs those workflows |
| npm security fix for a package in a `package.json`, `overrides` included | Its own pull request on Renovate's next run, whatever the day or the release's age, and merged the same way unless it's a major version |
| npm major | Its own pull request, labelled `major-update`, for a maintainer to review and merge |
| The supported Node version, and `examples/` | Updated by hand |

Renovate finds vulnerable versions through [OSV](https://osv.dev), since Dependabot doesn't make
security fixes for Bun. Nothing opens them for packages that are only in `bun.lock`. `bun audit`
fails CI on a high or critical advisory, which also stops Renovate merging anything that doesn't
fix it. For a package that's only in `bun.lock`, add a fixed version to `overrides` in the root
`package.json`.

## Testing

```bash
# Run all tests
bun test

# Run tests with aggregate coverage thresholds (same as CI)
bun run test:coverage

# Run tests with per-file coverage table (no threshold check)
bun test --coverage

# Run tests for a specific package
bun --filter @lo1/sdk test

# Build, then run the plugins with real containers (needs Docker)
bun run test:containers
```

`bun test` never uses Docker. `test:containers` runs the built `lo1` in throwaway workspaces with
the proxy off, and removes their containers and volumes afterwards.

Coverage thresholds are enforced at the **aggregate** level (not per-file) via
`scripts/check-coverage.ts`. Edit the `THRESHOLDS` constant to adjust.

## Schema

This project uses Zod to define the primary schema that is made available through the SDK. You can regenerate the accompanying JSON Schema by running:

```bash
bun run --filter @lo1/sdk build:schema
```

_It also runs automatically on `bun run build`. Commit the result: CI fails if it's out of date._

## Conventional Commits

This project uses [conventional commits](https://www.conventionalcommits.org/) enforced by commitlint.

Format: `type(scope): description`

**Types**: `feat`, `fix`, `build`, `revert`, `wip`, `chore`, `ci`, `docs`, `style`, `refactor`, `perf`, `test`, `instr`, `deps`

**Scopes**: `cli`, `sdk`, `postgres`, `ci`, `repo`, `deps`

Examples:

```
feat(cli): add service status dashboard
fix(sdk): correct proxy config schema validation
deps(cli): update commander to v13
chore: update TypeScript to 5.8
```
