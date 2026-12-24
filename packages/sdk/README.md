# @lo1/sdk

Plugin SDK for [lo1](../../README.md) — types, configuration schemas, and utilities for plugin authors.

## Installation

```bash
bun add @lo1/sdk
```

## Usage

### Plugin authoring

This plugin runs each of its services in a Node.js container, with the service's directory mounted:

```typescript
import type { PluginFactory } from "@lo1/sdk";

const createPlugin: PluginFactory = () => ({
  name: "worker",

  async configureContainer(input) {
    return {
      image: "node:24-alpine",
      cmd: ["node", "server.js"],
      envVars: {},
      binds: [`${input.servicePath}:/app`],
      workingDir: "/app",
    };
  },
});

export default createPlugin;
```

`name` must match the plugin's key under `plugins` in `lo1.yaml`, and the `type` of the services it runs. `configureContainer` is what lets lo1 run those services: without it, a service only starts in `container` mode, with its own `containerImage` or `compose` file.

The other methods are optional:

| Method              | Description                                                                |
| ------------------- | -------------------------------------------------------------------------- |
| `contributeCompose` | Returns Compose services for the infrastructure the plugin's services need |
| `provisionInfra`    | Creates resources, such as tables and buckets, once infrastructure is healthy |
| `seedData`          | Loads seed data, after provisioning                                        |
| `watchForChanges`   | Yields a signal whenever a service should restart                          |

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

- **Plugin types** — `Plugin`, `PluginFactory`, `PluginContext`, `Logger`
- **Lifecycle types** — `ComposeInput`, `ComposeContribution`, `ProvisionInput`, `ProvisionResult`, `SeedInput`, `SeedResult`, `ContainerInput`, `ContainerConfig`, `WatchInput`, `RestartSignal`
- **Config schemas** (Zod) — `workspaceSchema`, `serviceConfigSchema`, `proxyConfigSchema`, `tlsConfigSchema`, `serviceHooksSchema`, `workspaceHooksSchema`
- **Config types** — `WorkspaceConfig`, `ServiceConfig`, `ProxyConfig`, `TlsConfig`, `ServiceHooks`, `WorkspaceHooks`
