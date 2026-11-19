import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const preferences = defineSettings({
  id: "notify",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    onCompleted: z.boolean().default(true),
    onFailed: z.boolean().default(true),
    onPermission: z.boolean().default(true),
    onCanceled: z.boolean().default(false),
    includeSubagents: z.boolean().default(false),
  }),
});

export type NotifyPreferences = z.output<typeof preferences.schema>;
