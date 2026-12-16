declare class WebSocketPair {
  0: WebSocket;
  1: WebSocket;
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string);
}

interface ResponseInit {
  webSocket?: WebSocket;
}

declare module "cloudflare:workers" {
  export class DurableObject<Env = unknown> {
    protected ctx: {
      acceptWebSocket(ws: WebSocket, tags?: string[]): void;
      getWebSockets(tag?: string): WebSocket[];
      setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void;
    };
    protected env: Env;
    constructor(ctx: never, env: Env);
  }
}
