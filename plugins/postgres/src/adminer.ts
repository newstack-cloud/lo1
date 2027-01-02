import type {
  ContainerDef,
  ContainerPort,
  PluginService,
  PrepareContext,
  Viewpoint,
} from "@lo1/sdk";
import type { Settings } from "./settings";

const PORT = 8080;

type ExtraContainers = {
  containers?: Record<string, ContainerDef>;
  ports?: Record<string, ContainerPort>;
};

/** A web page for browsing the databases, in a container beside Postgres. */
export function planAdminer({ adminer }: Settings): ExtraContainers {
  if (!adminer) return {};
  return {
    containers: {
      adminer: { image: "adminer:5", depends_on: { main: { condition: "service_healthy" } } },
    },
    ports: { adminer: { container: "adminer", port: PORT, hostPort: adminer.hostPort } },
  };
}

/** A link that opens Adminer with everything but the password filled in. */
export function buildAdminerUrl(
  { name, config }: PluginService<Settings>,
  from: Viewpoint,
  database: string | undefined,
): string {
  const { host, port } = from.address("adminer");
  // Adminer connects from its own container, where Postgres has the service's name.
  const login = new URLSearchParams({ pgsql: name, username: config.user });
  if (database) login.set("db", database);
  return `http://${host}:${port}/?${login}`;
}

export function showAdminerUrl({ name, outputs, logger }: PrepareContext<Settings>): void {
  if (outputs.adminerUrl) logger.info(`Browse ${name} with Adminer: ${outputs.adminerUrl}`);
}
