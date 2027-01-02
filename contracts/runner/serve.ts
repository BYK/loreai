/**
 * Puts the stand-in runner on a local port, with the addresses that the real
 * one will have.
 *
 *   pnpm exec tsx contracts/runner/serve.ts [--port 3299] [--pace 3] [--drop 20]
 *
 * --pace 3    three times slower than recorded, which is easier to watch
 * --drop 20   cuts every connection after 20 seconds, to try reconnecting
 */
import fs from "node:fs";
import http from "node:http";
import { parseArgs } from "node:util";
import type { AppCommand, RunnerEvent } from "./messages";
import { parseRecording, StandInRunner } from "./stand-in";

const EVENTS = "/api/v1/runner/events";
const COMMANDS = "/api/v1/runner/commands";
const MAX_BODY = 1_000_000;

export interface ServeOptions {
  port?: number;
  pace?: number;
  /** Seconds after which every connection is cut. */
  drop?: number;
}

export async function serve(
  options: ServeOptions = {},
): Promise<{ url: string; close: () => void }> {
  const runner = new StandInRunner({
    recording: parseRecording(
      fs.readFileSync(
        new URL("./recordings/login-links.jsonl", import.meta.url),
        "utf8",
      ),
    ),
    pace: options.pace,
    examples: true,
  });

  const answer = async (
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (request.method === "GET" && url.pathname === EVENTS) {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      const send = (event: RunnerEvent) =>
        void response.write(`data: ${JSON.stringify(event)}\n\n`);
      const connection = runner.connect(send);
      const ping = setInterval(() => send({ type: "ping" }), 15_000);
      const drop = options.drop
        ? setTimeout(() => response.end(), options.drop * 1_000)
        : undefined;
      response.on("close", () => {
        clearInterval(ping);
        clearTimeout(drop);
        connection.close();
      });
      return;
    }

    if (request.method === "POST" && url.pathname === COMMANDS) {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > MAX_BODY) return json(413, { error: "too large" });
      }
      let command: unknown;
      try {
        command = JSON.parse(body);
      } catch {
        return json(400, { error: "not JSON" });
      }
      if (
        typeof command !== "object" ||
        command === null ||
        !("id" in command) ||
        typeof command.id !== "string"
      )
        return json(400, { error: "a command needs an id" });
      const stream = url.searchParams.get("stream") ?? "";
      return json(200, runner.handle(stream, command as AppCommand));
    }

    json(404, { error: "the stand-in only knows the runner's addresses" });
  };
  const server = http.createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      console.error(error);
      response.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3299, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      runner.dispose();
      server.close();
      server.closeAllConnections();
    },
  };
}

if (process.argv[1]?.endsWith("serve.ts")) {
  const { values } = parseArgs({
    options: {
      port: { type: "string" },
      pace: { type: "string" },
      drop: { type: "string" },
    },
  });
  const number = (text: string | undefined) =>
    text === undefined ? undefined : Number(text);
  const { url } = await serve({
    port: number(values.port),
    pace: number(values.pace),
    drop: number(values.drop),
  });
  console.log(`Stand-in runner on ${url}`);
}
