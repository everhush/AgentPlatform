import { createServer } from "node:http";

const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    messages: unknown[];
    stream?: boolean;
  };
  if (!JSON.stringify(body.messages).includes("CI web message")) {
    response.writeHead(400, { "content-type": "application/json" }).end(
      JSON.stringify({
        error: { message: "Missing fixture message", type: "invalid_request_error" },
      }),
    );
    return;
  }
  const base = { id: "ci-completion", created: 1, model: "ci-model" };
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null) =>
      "data: " +
      JSON.stringify({
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      "\n\n";
    response.write(chunk({ role: "assistant", content: "CI EVE response verified" }, null));
    response.write(chunk({}, "stop"));
    response.end("data: [DONE]\n\n");
  } else {
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "CI EVE response verified" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  }
});
server.listen(18080, "127.0.0.1");
