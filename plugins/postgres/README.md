# @lo1/plugin-postgres

Runs Postgres for a [lo1](../../README.md) workspace. It isn't released yet.

```yaml
plugins:
  postgres: "@lo1/plugin-postgres"

services:
  db:
    type: postgres
    path: .
  api:
    type: service
    path: ./api
    command: npm run dev
    dependsOn: [db]
```

`api` starts once Postgres accepts connections, with `DATABASE_URL` set to a database named after the workspace.

## Settings

Under `plugin`, all optional:

| Setting      | Default                        | Description                                                                                                      |
| ------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `version`    | `18`                           | The version of the official image                                                                                |
| `image`      |                                | An image to use instead of `version`, such as `pgvector/pgvector:pg18`. It has to be based on the official one   |
| `persist`    | `true`                         | Keep data until `lo1 down --clean`. With `false`, it's kept in memory, and lost when Postgres stops              |
| `user`       | `postgres`                     | The user that services connect as, which is a superuser                                                          |
| `password`   | `postgres`                     | That user's password                                                                                             |
| `databases`  | One, named after the workspace | Databases to create if they're missing                                                                           |
| `extensions` |                                | Extensions to create in each database if they're missing, with any that they need. The image has to include them |
| `parameters` |                                | Postgres's own settings, as in `postgresql.conf`                                                                 |

```yaml
db:
  type: postgres
  path: .
  plugin:
    version: 17
    user: shop
    password: local-only
    databases: [shop, audit]
    extensions: [pg_trgm]
    parameters:
      max_connections: 200
      log_statement: all
```

Taking a database or an extension off the list doesn't delete it.

With one database, services that depend on this one get `DATABASE_URL`. With several, it isn't set, and each service says which one it uses. lo1 prints a message for a service that doesn't set its own `DATABASE_URL`.

```yaml
api:
  dependsOn: [db]
  env:
    DATABASE_URL: ${{ db.urls.shop }}
```

Postgres only uses `user` and `password` when it first sets up its data. If you change one later, it won't start until you change it back or delete the data. `parameters` can change at any time, except a few that the plugin relies on, such as `port` and `data_directory`, which are refused.

Postgres listens on port 5432 of your machine. Set the service's `hostPort` to change that.

Use these settings rather than `POSTGRES_USER`, `POSTGRES_PASSWORD` or `PGDATA` in the service's `env`: the plugin can't see them, so `DATABASE_URL` and the outputs would be wrong, or the data wouldn't be kept.

## Outputs

- `host`, `port`, `user` and `password`
- `url` and `database`, if there's only one database
- `urls.<database>` for each database

Use them in references such as `${{ db.url }}`. In the URLs, special characters in the user and the password are escaped.
