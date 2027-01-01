import type { PluginFactory } from "@lo1/sdk";
import { createDatabases } from "./databases";
import { planPostgres } from "./plan";
import { settingsSchema, type Settings } from "./settings";

const createPlugin: PluginFactory<Settings> = () => ({
  api: 1,
  config: settingsSchema,
  plan: planPostgres,
  prepare: createDatabases,
});

export default createPlugin;
