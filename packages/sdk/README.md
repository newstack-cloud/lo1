# @lo1/sdk

Plugin SDK for [lo1](../../README.md) — types, configuration schemas, and utilities for plugin authors.

## Installation

```bash
bun add @lo1/sdk
```

## Usage

### Plugin authoring

A plugin provides a service type. This one runs a Redis container for each of its services, and fills it with data once it's healthy:

```typescript
import type { PluginFactory } from "@lo1/sdk";

type Settings = { keys?: Record<string, string> };

const createPlugin: PluginFactory<Settings> = () => ({
  api: 1,

  plan: (service) => ({
    run: {
      kind: "containers",
      containers: {
        main: {
          image: "redis:8-alpine",
          healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: "1s", retries: 20 },
          mounts: [{ volume: "data", target: "/data" }],
        },
      },
      ports: { main: { port: 6379, hostPort: service.hostPort } },
    },
    outputs: (from) => {
      const { host, port } = from.address();
      return { url: `redis://${host}:${port}` };
    },
  }),

  async prepare({ config, step, exec, resolve }) {
    for (const [key, value] of Object.entries(config.keys ?? {})) {
      await step(`set ${key}`, async () => {
        await exec("main", ["redis-cli", "set", key, resolve(value, "main")]);
      });
    }
  },
});

export default createPlugin;
```

The key a plugin is declared under in `lo1.yaml` is the `type` its services use. A plugin only imports types from this package, so a local one needs nothing installed to run.

Settings can hold references to other services, such as `${{ api.url }}`. They reach the plugin as text, and `resolve` fills them in with addresses that work from the place you name: here, inside the `main` container.

| Member    | Description                                                                              |
| --------- | ---------------------------------------------------------------------------------------- |
| `api`     | The plugin API version, `1`                                                              |
| `config`  | Validates a service's `plugin` settings, with Zod or any other [Standard Schema](https://standardschema.dev) library |
| `plan`    | Describes what to run, and the values other services can refer to                        |
| `beforeStart` | Does work on the host before the service starts, such as writing a file it mounts |
| `prepare` | Makes a healthy service usable, such as by running migrations. Services that depend on it wait |
| `actions` | Commands for `lo1 run <service> <action>`                                                |
| `watch`   | Yields a signal whenever a service should restart or be prepared again                   |

lo1 refuses a plugin with any other member, so an older lo1 can't silently ignore a feature it doesn't have. Keep a plugin's own state in its factory function.

### Configuration validation

```typescript
import { workspaceSchema } from "@lo1/sdk";

const result = workspaceSchema.safeParse(rawConfig);
if (!result.success) {
  console.error(result.error.issues);
}
```

### JSON Schema

A generated JSON Schema is available for IDE autocompletion:

```json
{
  "$schema": "https://lo1.dev/schemas/lo1.v1.schema.json"
}
```

Or reference the published schema file:

```typescript
import "@lo1/sdk/schemas/lo1.v1.schema.json";
```

## Exports

- **Plugin types** — `Plugin`, `PluginFactory`, `PluginContext`, `PluginService`, `PluginAction`, `Logger`
- **Plan types** — `ServicePlan`, `Viewpoint`, `ContainerRun`, `ContainerDef`, `ContainerBuild`, `ContainerPort`, `Mount`, `ProcessRun`
- **Runtime types** — `BeforeStartContext`, `PrepareContext`, `StepResult`, `ExecOptions`, `ExecResult`, `TaskSpec`, `WatchContext`, `WatchSignal`
- **Schema types** — `StandardSchemaV1`, `StandardSchemaResult`, `StandardSchemaIssue`
- **Config schemas** (Zod) — `workspaceSchema`, `serviceConfigSchema`, `proxyConfigSchema`, `tlsConfigSchema`, `serviceHooksSchema`, `workspaceHooksSchema`
- **Config types** — `WorkspaceConfig`, `ServiceConfig`, `ProxyConfig`, `TlsConfig`, `ServiceHooks`, `WorkspaceHooks`
