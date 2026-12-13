import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Handler = (req: RecordedRequest, res: ServerResponse) => void;

/**
 * Minimal stand-in for www.strava.com: routes are "METHOD /path" → handler.
 * Unknown routes answer 599 so a test fails loudly instead of hanging.
 */
export class FakeStrava {
  readonly requests: RecordedRequest[] = [];
  readonly routes = new Map<string, Handler>();
  #server: Server | undefined;
  url = "";

  on(route: string, handler: Handler): this {
    this.routes.set(route, handler);
    return this;
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url!, "http://x");
        const recorded = { method: req.method!, path: u.pathname, query: u.searchParams, headers: req.headers, body: Buffer.concat(chunks) };
        this.requests.push(recorded);
        const handler = this.routes.get(`${req.method} ${u.pathname}`);
        if (!handler) {
          res.writeHead(599).end(`no fake route for ${req.method} ${u.pathname}`);
          return;
        }
        handler(recorded, res);
      });
    });
    await new Promise<void>((r) => this.#server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.#server!.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((r) => this.#server?.close(r));
  }
}

export const json = (body: unknown, status = 200) => (_req: RecordedRequest, res: ServerResponse) =>
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));

export const html = (body: string, status = 200) => (_req: RecordedRequest, res: ServerResponse) =>
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body);

export const redirect = (location: string, status = 302) => (_req: RecordedRequest, res: ServerResponse) =>
  res.writeHead(status, { location }).end();

/** Shape of one /athlete/training_activities model, as observed on strava.com (2026). */
export function trainingActivity(over: Record<string, unknown> = {}) {
  return {
    id: 16012345678,
    id_str: "16012345678",
    name: "Zwift - Volcano Circuit in Watopia",
    sport_type: "VirtualRide",
    display_type: "Virtual Ride",
    activity_type_display_name: "Virtual Ride",
    start_time: "2026-12-13T07:00:00+0000",
    start_date: "Sun, 12/13/2026",
    start_date_local_raw: Date.UTC(2026, 11, 13, 8, 0, 0) / 1000,
    elapsed_time: "1:00:00",
    elapsed_time_raw: 3600,
    moving_time_raw: 3550,
    distance: "30.1",
    distance_raw: 30100.5,
    trainer: true,
    commute: false,
    private: false,
    description: null,
    ...over,
  };
}

export const RAILS_PAGE = (token = "tok123") =>
  `<!DOCTYPE html><html><head><meta name="csrf-param" content="authenticity_token" />
<meta name="csrf-token" content="${token}" /></head><body></body></html>`;
