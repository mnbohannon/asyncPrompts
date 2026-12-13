// OMP supplies these APIs at load time. The hub and MCP client do not need an OMP installation.
export interface Entry {
  type: string;
  customType?: string;
  data?: unknown;
  details?: unknown;
  message?: { role: string; stopReason?: string };
}

export interface Context {
  mode: string;
  hasUI: boolean;
  agent: { kind: string };
  cwd: string;
  sessionManager: {
    getSessionId(): string;
    getBranch(): Entry[];
  };
  isIdle(): boolean;
  ui: {
    notify(text: string, level: 'info' | 'warning' | 'error'): void;
    select(title: string, options: string[]): Promise<string | undefined>;
    input(title: string): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
  };
}

type Lifecycle =
  | 'session_start'
  | 'session_switch'
  | 'session_branch'
  | 'session_tree'
  | 'session_clear'
  | 'session_shutdown'
  | 'message_end'
  | 'turn_end'
  | 'agent_end';

export interface Host {
  arktype(schema: object): unknown;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    approval: 'write';
    loadMode: 'essential';
    parameters: unknown;
    execute(
      callId: string,
      input: unknown,
      signal: AbortSignal | undefined,
      update: unknown,
      ctx: Context,
    ): Promise<{
      content: { type: 'text'; text: string }[];
      details: { id: string; revision?: string; blockedWork?: string };
    }>;
  }): void;
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: Context): Promise<void>;
    },
  ): void;
  on(event: Lifecycle, handler: (event: { type: Lifecycle }, ctx: Context) => void): void;
  on(
    event: 'before_agent_start',
    handler: (
      event: { systemPrompt: string[] },
      ctx: Context,
    ) => { systemPrompt: string[] } | undefined,
  ): void;
  appendEntry(type: string, data: unknown): void;
  sendMessage(
    payload: {
      customType: string;
      display: true;
      attribution: 'user';
      content: string;
      details: object;
    },
    options: { deliverAs: 'aside' } | { triggerTurn: boolean },
  ): void;
}
