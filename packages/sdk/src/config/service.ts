import { z } from "zod";
import { serviceHooksSchema } from "./hooks";

export const serviceProxySchema = z.object({
  domain: z.union([z.string(), z.array(z.string())]).optional(),
  pathPrefix: z.string().optional(),
});

export type ServiceProxy = z.infer<typeof serviceProxySchema>;

export const serviceConfigSchema = z.object({
  type: z.string(),
  path: z.string().default("."),
  port: z.number().optional(),
  hostPort: z.number().optional(),
  /**
   * Whether other machines on the network can reach the ports that lo1 publishes for the service's
   * containers. By default, only this one can. It doesn't change a service that runs as a process,
   * which decides for itself, or the ports in a service's own Compose file.
   */
  exposeToNetwork: z.boolean().optional(),
  /**
   * What the service's own URL starts with, such as `redis`. `http` by default. Leave it as
   * `http` for a service that only gets HTTPS from the proxy. The proxy leaves out a service whose
   * scheme isn't `http`, `https`, `ws` or `wss`.
   */
  scheme: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9+.-]*$/, 'Expected only the scheme, such as "redis"')
    .optional(),
  mode: z.enum(["dev", "container", "skip"]).default("dev"),
  command: z.string().optional(),
  containerImage: z.string().optional(),
  /** The settings, or the path from the workspace of a module that exports them. */
  plugin: z
    .union([z.record(z.string(), z.unknown()), z.string()], {
      error: "Expected the plugin's settings, or the path of a module that exports them",
    })
    .optional(),
  compose: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  proxy: serviceProxySchema.optional(),
  hooks: serviceHooksSchema.optional(),
  dependsOn: z.array(z.string()).default([]),
  initTask: z.boolean().default(false),
  readinessProbe: z.string().url().optional(),
});

export type ServiceConfig = z.infer<typeof serviceConfigSchema>;
