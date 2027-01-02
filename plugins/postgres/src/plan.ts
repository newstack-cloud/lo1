import type { ContainerDef, Mount, PluginService, ServicePlan, Viewpoint } from "@lo1/sdk";
import { buildAdminerUrl, planAdminer } from "./adminer";
import { DEFAULT_DATABASE, findDatabases, psqlCommand } from "./databases";
import type { Settings } from "./settings";
import { START_SCRIPT } from "./start-script";

const PORT = 5432;

/**
 * Images up to Postgres 17 declare a volume at the second path, and later ones at the first.
 * Mounting both stops Docker from adding a volume of its own.
 */
const DATA_PATHS = ["/var/lib/postgresql", "/var/lib/postgresql/data"];
const PGDATA = "/var/lib/postgresql/data/pgdata";

export function planPostgres(service: PluginService<Settings>): ServicePlan {
  const { port, hostPort, config } = service;
  if (port !== undefined && port !== PORT) {
    throw new Error(`port can only be ${PORT}. Set hostPort to change the port on your machine`);
  }

  const { user, password } = config;
  const databases = findDatabases(service);
  // With several, a service has to say which one it means.
  const database = databases.length === 1 ? databases[0] : undefined;
  const login = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  const urlOf = (from: Viewpoint, name: string) => {
    const address = from.address();
    return `postgresql://${login}@${address.host}:${address.port}/${name}`;
  };
  const url = (from: Viewpoint) => database && urlOf(from, database);

  const adminer = planAdminer(config);

  return {
    run: {
      kind: "containers",
      containers: { main: planContainer(service), ...adminer.containers },
      ports: { main: { port: PORT, hostPort }, ...adminer.ports },
    },
    scheme: "postgresql",
    outputs: (from) => ({
      url: url(from),
      host: from.address().host,
      port: String(from.address().port),
      user,
      password,
      database,
      ...Object.fromEntries(databases.map((name) => [`urls.${name}`, urlOf(from, name)])),
      ...(config.adminer && { adminerUrl: buildAdminerUrl(service, from, database) }),
    }),
    dependentEnv: (from) => ({ DATABASE_URL: url(from) }),
  };
}

function planContainer({ name, config }: PluginService<Settings>): ContainerDef {
  return {
    image: config.image,
    entrypoint: ["sh", "-c", START_SCRIPT, "sh", name],
    // Setting an entrypoint drops the image's own command.
    command: ["postgres", ...toArguments(config.parameters)],
    environment: {
      POSTGRES_USER: config.user,
      POSTGRES_PASSWORD: config.password,
      // The plugin creates the others, as the image only does so when it first sets up the data.
      POSTGRES_DB: DEFAULT_DATABASE,
      PGDATA,
    },
    healthcheck: {
      // While it sets up a new database, Postgres only listens on a socket, not on an address.
      // `pg_isready` would pass even if the user doesn't exist.
      test: ["CMD", ...psqlCommand(config.user, DEFAULT_DATABASE), "-c", "SELECT 1"],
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
