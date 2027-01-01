# Plugins

NewStack's own lo1 plugins live here, one package per plugin. None has been released yet.

- **[Postgres](postgres):** runs a Postgres server. Migrations and seed data are planned.
- **AWS (planned):** emulates AWS services on your machine.

A plugin doesn't have to live in this repository. Build one on [`@lo1/sdk`](../packages/sdk) and
register it in `lo1.yaml` by package name or path. See [plugins](https://lo1.dev/docs/plugins).
