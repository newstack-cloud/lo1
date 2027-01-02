import type { PluginFactory } from "@lo1/sdk";
import { showAdminerUrl } from "./adminer";
import { createDatabases } from "./databases";
import { planPostgres } from "./plan";
import { settingsSchema, type Settings } from "./settings";

const createPlugin: PluginFactory<Settings> = () => ({
  api: 1,
  config: settingsSchema,
  plan: planPostgres,
  prepare: async (context) => {
    await createDatabases(context);
    showAdminerUrl(context);
  },
});

export default createPlugin;
