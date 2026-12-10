/** What a socket tells its opener. */
export interface WebSocketEvents {
  readonly onOpen: () => void;
  /** A message's data as the platform delivers it: a string for a text frame. */
  readonly onMessage: (data: unknown) => void;
  /** Once per socket, whether it ended or never opened: 1006 where no close frame came. */
  readonly onClose: (code: number, reason: string) => void;
}

export interface WebSocketHandle {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** The platform's WebSocket, narrowed to what the SDK sends and reads (ARCHITECTURE.md 5.2: a constructor input, never a global). */
export type WebSocketFactory = (url: string, events: WebSocketEvents) => WebSocketHandle;
