import { z } from "zod";

// CHATBOT_AI_CONFIG: one JSON object. base_url is required; model and api_key only when the
// endpoint needs them. No provider selector and no default endpoint.
const aiConfigSchema = z
  .object({
    base_url: z.url(),
    model: z.string().min(1).optional(),
    api_key: z.string().min(1).optional(),
  })
  .strict();

export type AiConfig = z.infer<typeof aiConfigSchema>;

export function parseAiConfig(raw: string | undefined): AiConfig {
  if (!raw) throw new Error("CHATBOT_AI_CONFIG is required");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // Never echo the value: it may contain the API key.
    throw new Error("CHATBOT_AI_CONFIG is not valid JSON");
  }
  const parsed = aiConfigSchema.safeParse(json);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((issue) => issue.path.join(".") || "(root)");
    throw new Error(`CHATBOT_AI_CONFIG is invalid at: ${paths.join(", ")}`);
  }
  return parsed.data;
}
