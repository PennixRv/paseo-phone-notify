import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const testPush = defineRpc({
  name: "phone-notify.test",
  input: z.object({}),
  output: z.object({
    devices: z.number(),
    status: z.enum(["accepted", "skipped", "no-device", "failed"]),
    detail: z.string(),
  }),
});
