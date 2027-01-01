import type { ContainerDef, Mount, PluginService, ServicePlan, Viewpoint } from "@lo1/sdk";
import type { Settings } from "./settings";
import { START_SCRIPT } from "./start-script";

const PORT = 5432;
const MAX_NAME_LENGTH = 63;

/**
 * Images up to Postgres 17 declare a volume at the second path, and later ones at the first.
 * Mounting both stops Docker from adding a volume of its own.
 */
const DATA_PATHS = ["/var/lib/postgresql", "/var/lib/postgresql/data"];
const PGDATA = "/var/lib/postgresql/data/pgdata";

export function planPostgres(service: PluginService<Settings>): ServicePlan {
  const { port, hostPort, workspace, config } = service;
  if (port !== undefined && port !== PORT) {
    throw new Error(`port can only be ${PORT}. Set hostPort to change the port on your machine`);
  }

  const { user, password } = config;
  const database = toDatabaseName(workspace.name);
  const login = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  const url = (from: Viewpoint) => {
    const address = from.address();
    return `postgresql://${login}@${address.host}:${address.port}/${database}`;
  };

  return {
    run: {
      kind: "containers",
      containers: { main: planContainer(service, database) },
      ports: { main: { port: PORT, hostPort } },
    },
    scheme: "postgresql",
    outputs: (from) => ({
      url: url(from),
      host: from.address().host,
      port: String(from.address().port),
      user,
      password,
      database,
    }),
    dependentEnv: (from) => ({ DATABASE_URL: url(from) }),
  };
}

function planContainer({ name, config }: PluginService<Settings>, database: string): ContainerDef {
  return {
    image: config.image,
    entrypoint: ["sh", "-c", START_SCRIPT, "sh", name],
    // Setting an entrypoint drops the image's own command.
    command: ["postgres", ...toArguments(config.parameters)],
    environment: {
      POSTGRES_USER: config.user,
      POSTGRES_PASSWORD: config.password,
      POSTGRES_DB: database,
      PGDATA,
    },
    healthcheck: {
      // While it sets up a new database, Postgres only listens on a socket, not on an address.
      // `pg_isready` would pass even without the database.
      test: ["CMD", "psql", "-h", "127.0.0.1", "-U", config.user, "-d", database, "-c", "SELECT 1"],
      // With a `start_period`, Docker would only check every 5 seconds while Postgres starts.
      interval: "1s",
      timeout: "5s",
      retries: 60,
    },
    mounts: DATA_PATHS.map((target) => toMount(target, config)),
  };
}

function toArguments(parameters: Settings["parameters"]): string[] {
  return Object.entries(parameters).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
}

function toMount(target: string, { persist }: Settings): Mount {
  return persist ? { volume: "data", target } : { inMemory: true, target };
}

/** Keeps a name safe in a URL, and within the length that Postgres would cut it to. */
function toDatabaseName(workspaceName: string): string {
  return workspaceName.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_NAME_LENGTH);
}
