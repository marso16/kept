import type { ServerEvent } from "./types";

interface Handlers {
  /**
   * A fresh single-use ticket for each connection attempt. The session token
   * never goes in the WebSocket URL, because servers and proxies log URLs.
   */
  ticket: () => Promise<string>;
  onEvent: (event: ServerEvent) => void;
  onStatus: (online: boolean) => void;
  /** Called on every successful reconnect (not the first connect), to catch up. */
  onReconnect: () => void;
  /** Asked before each reconnect; false stops retrying (e.g. the session was revoked). */
  shouldReconnect: () => Promise<boolean>;
}

/** Keeps one live connection open, reconnecting with backoff. Returns a close function. */
export function openSocket(handlers: Handlers) {
  let ws: WebSocket | null = null;
  let retry = 0;
  let connectedBefore = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const retryLater = () => {
    const delay = Math.min(10_000, 500 * 2 ** retry++);
    timer = setTimeout(async () => {
      if (!closed && (await handlers.shouldReconnect()) && !closed) void connect();
    }, delay);
  };

  const connect = async () => {
    let ticket: string;
    try {
      ticket = await handlers.ticket();
    } catch {
      if (!closed) retryLater();
      return;
    }
    if (closed) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${proto}://${location.host}/ws?ticket=${encodeURIComponent(ticket)}`);
    ws = socket;
    socket.onmessage = (e) => {
      let event: ServerEvent;
      try {
        event = JSON.parse(e.data);
      } catch {
        return;
      }
      if (event.type === "ready") {
        retry = 0;
        handlers.onStatus(true);
        if (connectedBefore) handlers.onReconnect();
        connectedBefore = true;
      }
      handlers.onEvent(event);
    };
    socket.onclose = () => {
      if (closed || ws !== socket) return;
      handlers.onStatus(false);
      retryLater();
    };
  };

  void connect();

  return {
    send(data: unknown): boolean {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(data));
      return true;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
