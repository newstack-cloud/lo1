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

| Setting      | Default    | Description                                                                                                    |
| ------------ | ---------- | -------------------------------------------------------------------------------------------------------------- |
| `version`    | `18`       | The version of the official image                                                                              |
| `image`      |            | An image to use instead of `version`, such as `pgvector/pgvector:pg18`. It has to be based on the official one |
| `persist`    | `true`     | Keep data until `lo1 down --clean`. With `false`, it's kept in memory, and lost when Postgres stops            |
| `user`       | `postgres` | The user that services connect as, which is a superuser                                                        |
| `password`   | `postgres` | That user's password                                                                                           |
| `parameters` |            | Postgres's own settings, as in `postgresql.conf`                                                               |

```yaml
db:
  type: postgres
  path: .
  plugin:
    version: 17
    user: shop
    password: local-only
    parameters:
      max_connections: 200
      log_statement: all
```

Postgres only uses `user` and `password` when it first sets up its data. If you change one later, it won't start until you change it back or delete the data. `parameters` can change at any time, except a few that the plugin relies on, such as `port` and `data_directory`, which are refused.

Postgres listens on port 5432 of your machine. Set the service's `hostPort` to change that.

Use these settings rather than `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` or `PGDATA` in the service's `env`: the plugin can't see them, so `DATABASE_URL` and the outputs would be wrong, or the data wouldn't be kept.

## Outputs

`url`, `host`, `port`, `user`, `password` and `database`, for references such as `${{ db.url }}`. In `url`, special characters in the user and the password are escaped.
