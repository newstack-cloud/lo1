import { isAbsolute } from "node:path";
import {
  serviceConfigSchema,
  type ContainerBuild,
  type ContainerDef,
  type ContainerPort,
  type ContainerRun,
  type Mount,
  type ProcessRun,
  type ServicePlan,
} from "@lo1/sdk";
import { z } from "zod";

/** Makes it a type error to leave out one of the contract's fields. */
type Shape<T> = Record<T extends unknown ? keyof T : never, z.ZodType>;

const absolutePath = z.string().refine(isAbsolute, "Expected an absolute path");
const portNumber = z.number().int().min(1).max(65535);
const planFunction = z.custom((value) => typeof value === "function", "Expected a function");

const NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const NAME_RULE = 'can only have letters, digits, "-" and "_"';

const buildSchema = z.strictObject({
  context: absolutePath,
  dockerfile: z.string().optional(),
  args: z.record(z.string(), z.string()).optional(),
  target: z.string().optional(),
} satisfies Shape<ContainerBuild>);

function countSources({ volume, path, inMemory }: Record<string, unknown>): number {
  return [volume, path, inMemory].filter((source) => source !== undefined).length;
}

const mountSchema = z
  .strictObject({
    volume: z.string().regex(NAME_PATTERN, `A volume's name ${NAME_RULE}`).optional(),
    path: absolutePath.optional(),
    inMemory: z.literal(true).optional(),
    target: z.string(),
    readOnly: z.boolean().optional(),
  } satisfies Shape<Mount>)
  .refine((mount) => countSources(mount) === 1, {
    error: "Expected one of volume, path or inMemory",
  })
  .refine(({ path, readOnly }) => path !== undefined || readOnly === undefined, {
    error: "Only a mount with a path can be readOnly",
  });

const healthcheckSchema = z.strictObject({
  test: z.array(z.string()),
  interval: z.string().optional(),
  timeout: z.string().optional(),
  retries: z.number().optional(),
  start_period: z.string().optional(),
} satisfies Shape<NonNullable<ContainerDef["healthcheck"]>>);

const dependencySchema = z.strictObject({
  condition: z.enum(["service_started", "service_healthy", "service_completed_successfully"]),
});

const containerSchema = z
  .strictObject({
    image: z.string().optional(),
    build: buildSchema.optional(),
    command: z.array(z.string()).optional(),
    entrypoint: z.array(z.string()).optional(),
    environment: z.record(z.string(), z.string()).optional(),
    working_dir: z.string().optional(),
    user: z.string().optional(),
    healthcheck: healthcheckSchema.optional(),
    depends_on: z.record(z.string(), dependencySchema).optional(),
    mounts: z.array(mountSchema).optional(),
  } satisfies Shape<ContainerDef>)
  .refine(({ image, build }) => image || build, "Expected an image or a build");

const portSchema = z.strictObject({
  container: z.string().optional(),
  port: portNumber,
  hostPort: portNumber.optional(),
} satisfies Shape<ContainerPort>);

const containersSchema = z
  .strictObject({
    kind: z.literal("containers"),
    containers: z.record(z.string(), containerSchema),
    ports: z.record(z.string(), portSchema).optional(),
  } satisfies Shape<ContainerRun>)
  .superRefine(({ containers, ports = {} }, ctx) => {
    const report = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const isPlanned = (key: string) => Object.hasOwn(containers, key);

    if (!isPlanned("main")) report(["containers"], 'Expected a container called "main"');
    for (const [key, { depends_on: dependencies = {} }] of Object.entries(containers)) {
      if (!NAME_PATTERN.test(key)) report(["containers", key], `A container's name ${NAME_RULE}`);
      for (const dependency of Object.keys(dependencies).filter((name) => !isPlanned(name))) {
        report(["containers", key, "depends_on"], `"${dependency}" isn't a container in the plan`);
      }
    }
    for (const [key, { container = "main" }] of Object.entries(ports)) {
      if (!isPlanned(container)) {
        report(["ports", key], `"${container}" isn't a container in the plan`);
      }
    }
  });

const processSchema = z.strictObject({
  kind: z.literal("process"),
  command: z.string().min(1, "Expected a command"),
  env: z.record(z.string(), z.string()).optional(),
} satisfies Shape<ProcessRun>);

/**
 * Plugins can be JavaScript, or written for a newer lo1, so plans are checked when
 * they're made. A field that isn't in the contract is refused, since ignoring it
 * would hide a missing feature.
 */
const planSchema = z.strictObject({
  run: z.discriminatedUnion("kind", [containersSchema, processSchema], {
    error: ({ input }) =>
      `This version of lo1 can't run ${describeKind(input)}, only "containers" or "process"`,
  }),
  scheme: serviceConfigSchema.shape.scheme,
  outputs: planFunction.optional(),
  dependentEnv: planFunction.optional(),
} satisfies Shape<ServicePlan>);

function describeKind(run: unknown): string {
  const kind = typeof run === "object" && run !== null && "kind" in run ? run.kind : undefined;
  return kind === undefined ? "a plan with no kind of run" : `"${String(kind)}"`;
}

/** A plan that's safe to use, or what's wrong with it, each with the field it's about. */
export type CheckedPlan = { plan: ServicePlan } | { problems: string[] };

/**
 * Checks what a plugin planned. What it runs is returned as a plain copy, so that lo1
 * uses the values it checked, whether the plugin wrote them as fields or as getters.
 */
export function checkPlan(plan: ServicePlan): CheckedPlan {
  const result = planSchema.safeParse(plan);
  if (!result.success) {
    const problems = result.error.issues.map(({ code, path, message }) => {
      const hint = code === "unrecognized_keys" ? ". Update lo1, or check the spelling" : "";
      return `${["plan", ...path].map(String).join(".")}: ${message}${hint}`;
    });
    return { problems };
  }

  return {
    plan: {
      run: result.data.run as ServicePlan["run"],
      ...(result.data.scheme && { scheme: result.data.scheme }),
      // Still called on the plugin's own plan, which can be a class that uses `this`.
      ...(plan.outputs && { outputs: plan.outputs.bind(plan) }),
      ...(plan.dependentEnv && { dependentEnv: plan.dependentEnv.bind(plan) }),
    },
  };
}
