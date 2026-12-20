import type { Env } from "./types";
import { isValidRoomId, registrationPolicy } from "./crypto";
export { RemoteRoom } from "./room";

const PROTOCOL_VERSION = 1;

function corsHeaders(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  return headers;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (url.pathname === "/health") {
      const { mode } = registrationPolicy(env);
      const headers = corsHeaders(request);
      headers.set("Cache-Control", "no-store");
      return Response.json(
        {
          ok: true,
          service: "main-remote-relay",
          protocolVersion: PROTOCOL_VERSION,
          registrationMode: mode,
          inviteRequired: mode === "invite",
        },
        { headers },
      );
    }

    if (url.pathname === "/api/push/vapid-public-key" && request.method === "GET") {
      return Response.json(
        {
          publicKey: String(env.VAPID_PUBLIC_KEY || "").trim(),
        },
        { headers: corsHeaders(request) },
      );
    }

    if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
      const roomId = String(url.searchParams.get("roomId") || "").trim();
      if (!isValidRoomId(roomId)) {
        return Response.json(
          { ok: false, code: "invalid_room_id" },
          { status: 400, headers: corsHeaders(request) },
        );
      }
      const id = env.REMOTE_ROOM.idFromName(roomId);
      const stub = env.REMOTE_ROOM.get(id);
      const resp = await stub.fetch(request);
      const headers = new Headers(resp.headers);
      corsHeaders(request).forEach((v, k) => headers.set(k, v));
      return new Response(resp.body, { status: resp.status, headers });
    }

    if (url.pathname === "/ws") {
      const roomId = String(url.searchParams.get("roomId") || "").trim();
      if (!isValidRoomId(roomId)) {
        return new Response("Invalid roomId", { status: 400 });
      }
      const id = env.REMOTE_ROOM.idFromName(roomId);
      const stub = env.REMOTE_ROOM.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
