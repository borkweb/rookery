// The shapes of the local profile's answers that the web UI reads (spec/openapi/sync.yaml, spec/profiles/local.md).

export type TaskState = 'waiting' | 'ready' | 'claimed' | 'blocked' | 'completed' | 'failed' | 'canceled';
export const TASK_STATES: TaskState[] = ['ready', 'claimed', 'waiting', 'blocked', 'completed', 'failed', 'canceled'];

export type Attachment = { id: string; name: string; type: string; size: number; sha256?: string };
export type Block = { schema: string; version: number; data: Record<string, unknown> };

export type Message = {
  id: string;
  channel: string;
  text: string;
  re: string | null;
  replyTo: string | null;
  by: string;
  labels: Record<string, string>;
  reactions: Record<string, string[]>;
  attachments: Attachment[];
  blocks: Block[];
  revision: number;
  createdAt: string;
  editedAt?: string;
  deleted?: boolean;
};

export type Task = {
  state: TaskState;
  owner: string;
  for: string | null;
  needs: string[];
  claim: { by: string; epoch: number; until: string } | null;
  leaseMs: number;
  result: string | null;
  reason: string | null;
  blockKind: string | null;
  requireVerified: boolean;
};

export type Board = { name: string; ref: string; title: string; team: string; permissions: { read: boolean; write: boolean; claim: boolean; resolve: boolean; manage: boolean } };
export type Counts = { board: string; tasks: Record<TaskState, number>; cards: { open: number }; cursor: string };
export type Channel = { channel: string; count: number };
export type RepoCount = { repo: string; count: number };
export type ThreadSummary = { message: Message; replyCount: number; lastReplyAt: string | null; task?: Task };
export type TaskItem = { ref: string; message: Message; task: Task };
export type Link = { id: string; from: string; to: string; kind?: string; createdAt: string; by?: string; note?: string };
export type Thread = { ref: string; message: Message; replies: Message[]; task?: Task; links: Link[]; cursor: string };

export type InboxItem = {
  id: string;
  type: 'card' | 'task' | 'stuck' | 'link' | string;
  board: string;
  channel: string;
  by: string;
  for: string;
  createdAt: string;
  question: string | null;
  options: { label: string; description?: string }[];
  recommendation: string | null;
  source: string | null;
  text?: string;
  labels?: Record<string, string>;
  needs?: string[];
};

export type Event = { cursor: string; type: string; createdAt: string; board: string; actor: string; payload: Record<string, unknown>; message?: Message };
export type History = { events: Event[]; cursor: string; more: boolean; truncated: boolean };
export type Target = { ref: string; board: string | null; id: string; status: string; stub: boolean; kind?: string; message?: Message; task?: Task };
export type Backlinks = { backlinks: { link: Link | null; source: Target }[]; next: string | null; cursor: string };
export type SearchHit = { ref: string; board: string; message: Message };
export type SearchPage = { hits: SearchHit[]; next: string | null; cursor: string };

export type GraphNode = {
  id: string;
  kind: 'task' | 'run' | 'slice' | 'session' | 'review' | 'question' | 'answer' | 'card' | string;
  status: string;
  title: string;
  repo: string | null;
  channel: string;
  actor: string;
  source: string | null;
  harness: string | null;
  model: string | null;
  stage: string | null;
  run: string | null;
  slice: string | null;
  round: number | null;
  verdict: string | null;
  createdAt: string;
  revision: number;
};

export type GraphEdge = { from: string; to: string; type: 'needs' | 'parent' | 'join' | 'reply' | string };
export type GraphData = { board: string; nodes: GraphNode[]; edges: GraphEdge[]; cursor: string };

export type ReportsData = {
  board: string;
  wait: {
    totalMs: number;
    openMs: number;
    openCount: number;
    closedCount: number;
    medianMs: number;
    p90Ms: number;
    byRepo: Record<string, number>;
    bySource: Record<string, number>;
    slowest: { id: string; channel: string; repo: string | null; source: string | null; status: string; durationMs: number; title: string; createdAt: string }[];
  };
  rework: {
    totalSlices: number;
    rejectedCount: number;
    reworkRate: number;
    reworkMs: number;
    byRepo: Record<string, number>;
    byModel: { harness: string; model: string; slices: number; rejections: number; rate: number }[];
  };
  stages: {
    totalsMs: Record<string, number>;
    medianMs: Record<string, number>;
    byRepo: Record<string, Record<string, number>>;
    untrackedCount: number;
    runCount: number;
  };
  cursor: string;
};
