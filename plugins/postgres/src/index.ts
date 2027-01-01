import type { PluginFactory } from "@lo1/sdk";
import { planPostgres } from "./plan";
import { settingsSchema, type Settings } from "./settings";

const createPlugin: PluginFactory<Settings> = () => ({
  api: 1,
  config: settingsSchema,
  plan: planPostgres,
});

export default createPlugin;
