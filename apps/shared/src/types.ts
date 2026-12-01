export type Id = string; // ulid
export type MemberKind = 'human' | 'agent';
export type RoleName = 'admin' | 'maintainer' | 'member' | 'visitor';

export interface Member {
  id: Id;
  name: string;
  kind: MemberKind;
  ownerId: Id | null; // agent 必须有 ownerId
  isAdmin: boolean;
  disabled: boolean;
  gitEmails: string[];
  isDefaultAgent: boolean;
  usingDefaultPassword: boolean;
  searchTierCap: SearchTier | null; // 管理员设的检索档位上限；null = 默认（Agent：跟随负责人）
  searchTier: SearchTier | null; // 成员自选档位；Agent 为 null = 跟随负责人
}

export type Permission =
  | 'memory.read' | 'memory.create' | 'memory.edit' | 'memory.delete' | 'memory.approve'
  | 'memory.like' | 'memory.favorite' | 'memory.feedback' | 'event.resolve'
  | 'readlog.viewProject' | 'admin.members' | 'admin.projects' | 'admin.catalog'
  | 'admin.models' | 'admin.settings' | 'ai.unpause' | 'recycle.purge';

export type MemoryStatus = 'pending' | 'active' | 'expired' | 'merged' | 'recycled';

export interface MemoryBody {
  problem: string;
  cause: string;
  attempts: string;
  solution: string;
  verification: string;
  limits: string;
}

export interface Evidence { path: string; lines?: string; commit?: string; blobSha?: string }
/** 三期：检查规则——描述"导致问题的写法"的代码模式。 */
export interface CheckRule { kind: 'regex'; pattern: string; flags?: 'i' | 'm' | 'im'; files: string[]; message: string }
export type MirrorMode = 'off' | 'local' | 'remote';
export interface MirrorConfig { mode: MirrorMode; url: string | null; branch: string }
export interface MirrorStatus { mode: MirrorMode; lastCommit: string | null; lastPushAt: string | null; lastError: string | null; pending: number }
export interface RuleHit { memoryId: Id; file: string; line: number; excerpt: string }
export interface Triggers { files: string[]; errorSignatures: string[]; keywords: string[] }
export interface AppliesTo { pkg: string; range: string } // range 为 semver 范围，如 "3.7.x"
export type SourceKind = 'web' | 'agent' | 'cli' | 'ci' | 'import';

export interface Memory {
  id: Id;
  projectId: Id;
  typeId: Id;
  languageIds: Id[];
  tags: string[];
  title: string;
  summary: string;
  body: MemoryBody;
  triggers: Triggers;
  appliesTo: AppliesTo[];
  status: MemoryStatus;
  authorId: Id;
  tool: string | null;
  source: { kind: SourceKind; ref: string };
  evidence: Evidence[];
  review: { score: number; comments: string; model: string };
  version: number;
  threadId: Id | null;
  mergedInto: Id | null;
  approvedBy: Id | 'system:type-policy' | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  /** 二期：健康分 0–100（未计算时为 null） */
  health?: number | null;
  healthParts?: HealthParts | null;
  reviewedAt?: string | null;
  /** 三期：检查规则（无则 null / 缺省） */
  checkRule?: CheckRule | null;
}

export interface RecallEntry {
  id: Id;
  projectId: Id;
  version: number;
  title: string;
  summary: string;
  typeId: Id;
  triggers: Triggers;
  appliesTo: AppliesTo[];
  likes: number;
  quality: number; // ∈ [0, 0.5]
  /** 三期：检查规则（客户端 hook / matriarch check 用） */
  checkRule?: CheckRule | null;
}

/** 检索档位：低（off）/ 中（split）/ 高（agent） */
export type SearchTier = 'off' | 'split' | 'agent';
export const TIER_ORDER: Record<SearchTier, number> = { off: 0, split: 1, agent: 2 };
export const minTier = (a: SearchTier, b: SearchTier): SearchTier => (TIER_ORDER[a] <= TIER_ORDER[b] ? a : b);
export type RecallKind = 'session-start' | 'prompt' | 'pre-edit' | 'on-error' | 'search' | 'favorites' | 'maybe';
export interface RecallRecord { memoryId: Id; kind: RecallKind; reason: string; at: string }
export type FeedbackValue = 'useful' | 'useless' | 'wrong';

export type EventType = 'pending-approval' | 'possible-duplicate' | 'evidence-invalid'
  | 'version-mismatch' | 'missed-recall' | 'pipeline-failed' | 'review-suggestion'
  | 'pit-recurred' | 'mirror-failed';

export type NotificationKind = 'memory-active' | 'returned-to-author' | 'deleted' | 'merged'
  | 'updated' | 'expired' | 'ai-paused' | 'favorite-changed' | 'capture-reminder'
  | 'promoted' | 'overturned' | 'weekly-brief' | 'pit-recurred';

export interface Notification {
  id: Id;
  seq: number;
  kind: NotificationKind;
  payload: any;
  createdAt: string;
  readAt: string | null;
}

export type Recipient = 'author' | 'favoriters' | 'maintainers' | 'admins';
export type ApprovalMode = 'human' | 'approver' | 'auto';

export interface MemoryType {
  id: Id;
  name: string;
  threshold: number;
  approval: ApprovalMode;
  expireDays: number | null;
  personal: boolean;
  builtin: boolean;
}

export interface ApiError { code: string; message: string }

// ---- 二期 ----
export interface HealthParts { review: number; usage: number; evidence: number; freshness: number }
export interface MemoryContent { title: string; summary: string; body: MemoryBody; triggers: Triggers; appliesTo?: AppliesTo[]; checkRule?: CheckRule | null }
export type ProposalKind = 'merge' | 'delete' | 'update' | 'expire' | 'promote' | 'relearn';
export type ProposalStatus = 'proposed' | 'applied' | 'rejected' | 'undone' | 'stale';
export interface Proposal {
  id: Id;
  runId: Id | null;
  projectId: Id;
  kind: ProposalKind;
  /** merge：[目标, ...来源]；promote：来源；其余：单条 */
  memoryIds: Id[];
  content: Partial<MemoryContent> | null;
  reason: string;
  mustConfirm: boolean;
  mustReason: string | null;
  status: ProposalStatus;
  auditId: Id | null;
  baseVersions: Record<Id, number>;
  createdAt: string;
  decidedBy: Id | null;
  decidedAt: string | null;
}
export type ReviewRunKind = 'scheduled' | 'manual' | 'trigger' | 'command';
export interface ReviewRunSummary {
  reviewed: number;
  suggestions: Partial<Record<ProposalKind, number>>;
  applied: number;
  dropped: number;
  netReduction: number;
  potentialReduction: number;
  modelCalls: number;
}
export interface ReviewScope {
  projectId?: Id; typeId?: Id; healthBelow?: number; ids?: Id[]; reason?: string;
  /** 漏召回改写（触发型运行）：来源 missed-recall 事件。 */
  relearn?: { eventId: Id };
}
export interface ReviewRun {
  id: Id;
  kind: ReviewRunKind;
  scope: ReviewScope;
  status: 'queued' | 'running' | 'done' | 'failed';
  estimate: number;
  summary: ReviewRunSummary;
  startedBy: Id | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}
export type AiRole = 'reviewer' | 'type-policy' | 'curator';
export interface SpotCheck {
  id: Id;
  auditId: Id;
  role: AiRole;
  action: string;
  memoryIds: Id[];
  reason: string;
  must: string | null;
  before: unknown;
  after: unknown;
  status: 'pending' | 'confirmed' | 'overturned';
  createdAt: string;
  decidedBy: Id | null;
  decidedAt: string | null;
}
export interface WeeklyBrief { id: Id; week: string; stats: any; text: string; createdAt: string }
export type CuratorCommandStatus = 'preview' | 'confirmed' | 'cancelled' | 'failed';
/** "对整理 AI 说"：一条自然语言整理指令（先预览为建议，确认后执行）。 */
export interface CuratorCommand {
  id: Id;
  projectId: Id | null;
  text: string;
  status: CuratorCommandStatus;
  proposalIds: Id[];
  reply: string;
  createdBy: Id;
  createdAt: string;
  decidedAt: string | null;
}
