/**
 * Core domain types and errors for `@counter/project`.
 * @module @counter/project/types
 */

/** Project task lifecycle state (develop.md Section 3.3). */
export type TaskStatus =
  | 'planned'
  | 'ready'
  | 'running'
  | 'pending_review'
  | 'done'
  | 'blocked'
  | 'cancelled'

/** Execution attempt lifecycle state (develop.md Section 3.3). */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

/** Asset version lifecycle state (develop.md Section 3.3). */
export type AssetState = 'draft' | 'confirmed' | 'superseded' | 'archived'

/** Persisted Counter project record. */
export interface ProjectRecord {
  readonly id: string
  readonly root: string
  readonly description: string
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Closed Timeline 4.0 asset kinds used to classify project information and presentation. */
export type TimelineAssetKind =
  | 'rule'
  | 'design-language'
  | 'architecture'
  | 'spec'
  | 'decision'
  | 'reference'
  | 'design'

/** Closed Timeline 4.0 subject categories used by the asset drawer and AI digest. */
export type TimelineAssetCategory =
  | 'product-rules'
  | 'architecture'
  | 'data-model'
  | 'flow'
  | 'context-pack'
  | 'timeline'
  | 'atlas'
  | 'ui-design'
  | 'model-hub'
  | 'commands'
  | 'design-system'
  | 'acceptance'
  | 'engineering'
  | 'upstream'
  | 'general'

/** Closed Timeline 4.0 placement determining whether an asset is global, targeted, library, or design. */
export type TimelineAssetPlacement = 'global' | 'targeted' | 'library' | 'design'

/** Structured heading block stored in an asset body. */
export interface TimelineHeadingBlock {
  readonly kind: 'heading'
  readonly level: 2 | 3 | 4
  readonly text: string
}

/** Structured paragraph block stored in an asset body. */
export interface TimelineParagraphBlock {
  readonly kind: 'paragraph'
  readonly text: string
}

/** Structured list block stored in an asset body. */
export interface TimelineListBlock {
  readonly kind: 'list'
  readonly ordered: boolean
  readonly items: readonly string[]
}

/** Structured table block stored in an asset body. */
export interface TimelineTableBlock {
  readonly kind: 'table'
  readonly headers: readonly string[]
  readonly rows: readonly (readonly string[])[]
}

/** Structured fenced-code block stored in an asset body. */
export interface TimelineCodeBlock {
  readonly kind: 'code'
  readonly language: string
  readonly text: string
}

/** One structured content block rendered inside the Timeline asset drawer. */
export type TimelineContentBlock =
  | TimelineHeadingBlock
  | TimelineParagraphBlock
  | TimelineListBlock
  | TimelineTableBlock
  | TimelineCodeBlock

/** Persisted versioned asset record with Timeline 4.0 classification and structured body. */
export interface AssetVersionRecord {
  /** Other rule IDs declared incompatible by this version, absent when empty. */
  readonly conflictsWith?: readonly string[]
  readonly id: string
  readonly projectId: string
  readonly type: TimelineAssetKind
  readonly version: number
  readonly contentRef: string
  readonly hash: string
  readonly source: string
  readonly scope: string
  readonly state: AssetState
  readonly summary: string
  readonly title: string
  readonly category: TimelineAssetCategory
  readonly placement: TimelineAssetPlacement
  readonly body: readonly TimelineContentBlock[]
  readonly createdAt: string
}

/** Error thrown when Timeline asset/event classification input violates the closed domain schema. */
export class TimelineValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimelineValidationError'
  }
}

/** Persisted timeline phase metadata preserving roadmap prerequisites and exit criteria. */
export interface TimelinePhaseRecord {
  readonly projectId: string
  readonly key: string
  readonly title: string
  readonly summary: string
  readonly prerequisite: string
  readonly exitCriteria: string
  readonly sortOrder: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Immutable task revision, run ID and asset references attached only to verified task acceptance events. */
export interface TaskReviewEvidence {
  readonly key: string
  readonly revision: number
  readonly runId: string | null
  readonly assetRefs: readonly string[]
}

/** Persisted explicit history or acceptance event shown in the chronological implementation timeline. */
export interface TimelineEventRecord {
  readonly review?: TaskReviewEvidence
  readonly id: string
  readonly projectId: string
  readonly kind: 'history' | 'acceptance'
  readonly title: string
  readonly summary: string
  readonly occurredAt: string
  readonly phase: string
  readonly taskId: string | null
  readonly assetId: string | null
  readonly roleId: string | null
  readonly gitRev: string | null
  readonly status: string | null
  readonly createdAt: string
}

/** Event kind shown in the chronological implementation timeline. */
export type TimelineEventKind = 'history' | 'execution' | 'acceptance'

/** Projection event in the chronological implementation timeline (oldest first). */
export interface TimelineImplementationEvent {
  readonly review?: TaskReviewEvidence
  readonly id: string
  readonly kind: TimelineEventKind
  readonly title: string
  readonly summary: string
  readonly occurredAt: string
  readonly phase: string
  readonly taskId: string | null
  readonly assetId: string | null
  readonly roleId: string | null
  readonly gitRev: string | null
  readonly status: string | null
}

/** Persisted project task record. */
export interface TaskRecord {
  readonly id: string
  readonly projectId: string
  readonly parentId: string | null
  readonly dependsOn: readonly string[]
  readonly title: string
  readonly goal: string
  readonly acceptance: readonly string[]
  readonly writeScope: readonly string[]
  readonly status: TaskStatus
  readonly needsReview: boolean
  readonly phase: string
  readonly sortOrder: number
  readonly gitCheckpoint: string | null
  readonly ephemeral?: boolean
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Explicit binding between a task and an asset version. */
export interface TaskAssetBinding {
  readonly taskId: string
  readonly projectId: string
  readonly assetId: string
  readonly assetVersion: number
  readonly relation: string
}

/** Immutable Context Pack snapshot (L0 / L1 / L2). */
export interface ContextPackRecord {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly taskRevision: number
  readonly assigneeRoleId: string
  readonly l0Title: string
  readonly l1: {
    readonly taskId: string
    readonly revision: number
    readonly title: string
    readonly objective: string
    readonly acceptance: readonly string[]
    readonly constraints: readonly string[]
    /** Leading entries supplied by Timeline, absent on legacy snapshots. */
    readonly resolvedConstraintCount?: number
    /** Branch ref or detached commit at capture. Null outside Git, absent on older packs. */
    readonly checkout?: string | null
    /** Primary path fingerprint after a workspace move, independent of branch name. */
    readonly workspaceKey?: string
    /** Timeline phase captured for the role prompt, absent in earlier snapshots. */
    readonly phase?: string
    readonly writeScope: readonly string[]
  }
  readonly l2Refs: readonly string[]
  readonly budgetTokens: number
  readonly hash: string
  readonly createdAt: string
}

/** Persisted execution attempt record. */
export interface RunAttemptRecord {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly taskRevision: number
  readonly roleId: string
  readonly packId: string
  readonly attempt: number
  readonly status: RunStatus
  readonly summary: string
  readonly resultJson: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** Sequential audit / catch-up change log entry. */
export interface ChangeRecord {
  readonly seq: number
  readonly projectId: string
  readonly requestId: string
  readonly actor: string
  readonly sourceRef: string
  readonly entityId: string
  readonly entityType: string
  readonly revision: number
  readonly summary: string
  readonly payloadJson: string
  readonly createdAt: string
}

/** Error thrown when an expected optimistic-lock revision does not match stored state. */
export class RevisionConflictError extends Error {
  /** Revision supplied by the caller. */
  readonly expectedRevision: number
  /** Stored revision observed when checking the write. */
  readonly actualRevision: number

  constructor(entity: string, expectedRevision: number, actualRevision: number) {
    super(`Revision conflict on ${entity}: expected ${String(expectedRevision)}, actual ${String(actualRevision)}`)
    this.name = 'RevisionConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

/** Error thrown when a task dependency or parent edge would introduce a cycle. */
export class CycleDetectedError extends Error {
  constructor(kind: 'parent' | 'dependsOn', taskId: string) {
    super(`Cycle detected in task ${kind} graph involving ${taskId}`)
    this.name = 'CycleDetectedError'
  }
}

/** Flow role classification: singleton Main, removable specialist, or permanent base tool Atlas. */
export type FlowRoleKind = 'main' | 'specialist' | 'atlas'

/** Persisted role definition belonging to one immutable {@link FlowVersionRecord}. */
export interface FlowRoleRecord {
  readonly projectId: string
  readonly flowVersion: number
  readonly roleId: string
  readonly kind: FlowRoleKind
  readonly name: string
  readonly responsibility: string
  readonly tools: readonly string[]
  readonly sortOrder: number
}

/** Immutable metadata header for one Flow structure version. */
export interface FlowVersionRecord {
  readonly projectId: string
  readonly version: number
  readonly summary: string
  readonly actor: string
  readonly sourceRef: string
  readonly createdAt: string
}

/** Explicit context window preference: token cap, explicit `'max'`, or `null` (unset). */
export type ContextWindowSetting = number | 'max' | null

/** User-editable AI model binding decoupled from Flow structure versions (develop.md §3.2). */
export interface AIBindingRecord {
  readonly projectId: string
  readonly targetId: string
  readonly provider: string | null
  readonly model: string | null
  readonly contextWindow: ContextWindowSetting
  readonly thresholdRatio: number
  readonly reasoningEffort: string | null
  readonly revision: number
  readonly updatedAt: string
}

/** Complete read snapshot of a project's current Flow structure, recent versions, and AI bindings. */
export interface FlowStateSnapshot {
  readonly project: ProjectRecord
  readonly currentVersion: number
  readonly versions: readonly FlowVersionRecord[]
  readonly roles: readonly FlowRoleRecord[]
  readonly bindings: Readonly<Record<string, AIBindingRecord>>
}

/** Error thrown when a Flow mutation violates product invariants (R02 whitelist, R03 Main/Atlas). */
export class FlowPolicyViolationError extends Error {
  /** Flow policy rule that rejected the operation. */
  readonly code: 'FORBIDDEN_FIELD' | 'IMMUTABLE_MAIN' | 'IMMUTABLE_ATLAS' | 'INVALID_VALUE'

  constructor(code: 'FORBIDDEN_FIELD' | 'IMMUTABLE_MAIN' | 'IMMUTABLE_ATLAS' | 'INVALID_VALUE', message: string) {
    super(message)
    this.name = 'FlowPolicyViolationError'
    this.code = code
  }
}

/** UI Design prototype mode (develop.md §7.1). */
export type DesignMode = 'style' | 'page' | 'motion'

/** Sandbox compilation status for one UI Design version. */
export type DesignBuildStatus = 'ready' | 'error'

/** Annotation lifecycle supporting multi-pin draft -> batch submit -> resolved (Figure 1 + §7.2). */
export type DesignAnnotationStatus = 'draft' | 'submitted' | 'resolved' | 'retarget_needed'

/** Persisted UI Design subject record (groups iterative versions under one design ID). */
export interface DesignDraftRecord {
  readonly projectId: string
  readonly id: string
  readonly title: string
  readonly mode: DesignMode
  readonly ownerRoleId: string
  readonly ownerSessionId: string | null
  readonly latestVersion: number
  readonly confirmedVersion: number | null
  readonly confirmedAssetId: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** Persisted immutable UI Design version snapshot (source, demo data, states, sandbox artifact, hash). */
export interface DesignVersionRecord {
  readonly projectId: string
  readonly designId: string
  readonly version: number
  readonly summary: string
  readonly code: string
  readonly demoDataJson: string
  readonly states: readonly string[]
  readonly constraints: readonly string[]
  readonly dependencies: readonly string[]
  readonly buildStatus: DesignBuildStatus
  readonly buildError: string | null
  readonly compiledJs: string | null
  readonly compiledCss: string | null
  readonly hash: string
  readonly authorRoleId: string
  readonly parentVersion: number | null
  readonly createdAt: string
}

/** Lightweight version summary returned in listings without shipping full compiled payloads. */
export interface DesignVersionSummary {
  readonly version: number
  readonly summary: string
  readonly states: readonly string[]
  readonly constraints: readonly string[]
  readonly buildStatus: DesignBuildStatus
  readonly buildError: string | null
  readonly hash: string
  readonly authorRoleId: string
  readonly parentVersion: number | null
  readonly taskReferenced: boolean
  readonly confirmed: boolean
  readonly createdAt: string
}

/** Persisted element-anchored design annotation pin (1, 2, 3...) supporting batch revision. */
export interface DesignAnnotationRecord {
  readonly id: string
  readonly projectId: string
  readonly designId: string
  readonly targetVersion: number
  readonly pinNumber: number
  readonly stableId: string
  readonly elementLabel: string
  readonly domPath: string
  readonly relX: number
  readonly relY: number
  readonly relW: number
  readonly relH: number
  readonly cropDataUrl: string | null
  readonly comment: string
  readonly status: DesignAnnotationStatus
  readonly batchId: string | null
  readonly taskId: string | null
  readonly resolvedInVersion: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** Summary entry returned by `listDesignDrafts`. */
export interface DesignDraftListItem {
  readonly draft: DesignDraftRecord
  readonly latestReadyVersion: number | null
  readonly latestSummary: string
  readonly latestBuildStatus: DesignBuildStatus | null
  readonly draftAnnotationCount: number
  readonly openAnnotationCount: number
}

/** Complete detail view for one UI Design draft (recent 5 + confirmed/task-referenced versions per R05). */
export interface DesignDetailSnapshot {
  readonly draft: DesignDraftRecord
  readonly latestReadyVersion: number | null
  readonly versions: readonly DesignVersionSummary[]
  readonly annotations: readonly DesignAnnotationRecord[]
}

/** Result of confirming a UI Design version into an immutable `asset_versions` record (P5.3 + R10). */
export interface DesignConfirmResult {
  readonly draft: DesignDraftRecord
  readonly asset: AssetVersionRecord
  readonly impactedTaskIds: readonly string[]
}

/** Validity state of a persisted code anchor (develop.md §6.4 & R14). */
export type AnchorValidity = 'valid' | 'relocated' | 'pending_relocation'

/** Verified code anchor linking a Counter task to concrete code lines/symbols. */
export interface CodeAnchorRecord {
  readonly id: string
  readonly projectId: string
  readonly taskId: string
  readonly path: string
  readonly symbol: string | null
  readonly startLine: number
  readonly endLine: number
  readonly snippetHash: string
  readonly fileHash: string
  readonly gitRev: string | null
  readonly validity: AnchorValidity
  readonly candidateNote: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** Task disposition produced by §6.2 constraint impact propagation. */
export type ConstraintImpactDisposition =
  | 'updated_binding'
  | 'input_stale'
  | 'review_invalidated'
  | 'marked_needs_review'
  | 'excluded'

/** One task's concrete impact record when a confirmed constraint/asset changes (§6.2). */
export interface ConstraintImpactItem {
  readonly taskId: string
  readonly taskTitle: string
  readonly taskStatus: TaskStatus
  /** Null when this rule starts applying to an existing task. */
  readonly previousVersion: number | null
  readonly newVersion: number
  readonly disposition: ConstraintImpactDisposition
  readonly reason: string
}

/** Result of publishing or updating a confirmed constraint/decision asset (§6.2). */
export interface ApplyConstraintChangeResult {
  readonly asset: AssetVersionRecord
  readonly supersededVersion: number | null
  readonly impacts: readonly ConstraintImpactItem[]
  readonly activeScopeAssets: readonly AssetVersionRecord[]
}

/** Grouped read-only classified asset node rendered on Counter Timeline 4.0. */
export interface TimelineAssetNode {
  readonly id: string
  readonly title: string
  readonly type: TimelineAssetKind
  readonly category: TimelineAssetCategory
  readonly placement: TimelineAssetPlacement
  readonly latestVersion: number
  readonly state: AssetState
  readonly scope: string
  readonly summary: string
  readonly body: readonly TimelineContentBlock[]
  readonly previousSummary: string | null
  readonly source: string
  readonly contentRef: string
  readonly createdAt: string
  readonly versions: readonly AssetVersionRecord[]
  readonly linkedTaskIds: readonly string[]
  readonly arrowTaskIds: readonly string[]
  readonly designId?: string
  readonly designMode?: DesignMode
  readonly annotationCount?: number
}

/** Enriched read-only task node rendered on Counter Timeline (§6.1). */
export interface TimelineTaskNode {
  /** Resolved version and binding source, including rules inherited through parents or scope. */
  readonly links?: readonly {
    readonly assetId: string
    readonly version: number
    readonly origin: 'direct' | 'inherited' | 'scope' | 'pinned'
    readonly source: string
    readonly conflicts: readonly string[]
  }[]
  readonly task: TaskRecord
  readonly bindings: readonly TaskAssetBinding[]
  readonly anchors: readonly CodeAnchorRecord[]
  readonly latestRun?: RunAttemptRecord
  readonly runCount: number
}

/** Chronological Phase/Milestone chapter uniting targeted assets with tasks & code anchors. */
export interface TimelinePhaseGroup {
  readonly key: string
  readonly index: number
  readonly label: string
  readonly summary: string
  readonly prerequisite: string
  readonly exitCriteria: string
  readonly status: 'completed' | 'active' | 'needs_review' | 'planned'
  readonly doneCount: number
  readonly totalCount: number
  readonly assets: readonly TimelineAssetNode[]
  readonly tasks: readonly TimelineTaskNode[]
}

/** Classified Timeline asset columns for global constraints, targeted constraints, library, and designs. */
export interface TimelineAssetSections {
  readonly globalConstraints: readonly TimelineAssetNode[]
  readonly targetedConstraints: readonly TimelineAssetNode[]
  readonly library: readonly TimelineAssetNode[]
  readonly designs: readonly TimelineAssetNode[]
}

/** Module-level summary of Atlas code anchors for the collapsible bottom project map. */
export interface TimelineModuleNode {
  readonly module: string
  readonly anchorCount: number
  readonly validCount: number
  readonly pendingCount: number
  readonly anchors: readonly CodeAnchorRecord[]
}

/** Persistent project-scoped Flow role session binding (survives across Main sessions & restarts). */
export interface RoleSessionRecord {
  readonly projectId: string
  readonly roleId: string
  readonly sessionId: string
  readonly lastRuleSeq: number
  readonly lastFeatureSeq: number
  readonly compactionCount: number
  readonly updatedAt: string
}

/** Durable active Flow role bound to one main session so restarts never revert to `main`. */
export interface SessionActiveRoleRecord {
  readonly sessionId: string
  readonly projectId: string
  readonly roleId: string
  readonly updatedAt: string
}

/** Persistent stage-handoff record anchored at a conversation seam for the Counter handoff card. */
export interface RoleHandoffRecord {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  readonly fromRoleId: string
  readonly toRoleId: string
  readonly fromRoleName: string
  readonly toRoleName: string
  readonly fromModel: string | null
  readonly toModel: string | null
  readonly fromEffort: string | null
  readonly toEffort: string | null
  readonly compacted: boolean
  readonly summarySeq: number | null
  readonly beforeTokens: number | null
  readonly afterTokens: number | null
  readonly summaryPreview: string
  readonly createdAt: string
}

/** Input payload for persisting one {@link RoleHandoffRecord}. */
export interface RecordRoleHandoffInput {
  readonly id?: string
  readonly projectId: string
  readonly sessionId: string
  readonly fromRoleId: string
  readonly toRoleId: string
  readonly fromRoleName: string
  readonly toRoleName: string
  readonly fromModel?: string | null
  readonly toModel?: string | null
  readonly fromEffort?: string | null
  readonly toEffort?: string | null
  readonly compacted: boolean
  readonly summarySeq?: number | null
  readonly beforeTokens?: number | null
  readonly afterTokens?: number | null
  readonly summaryPreview?: string
}

/** Zero-LLM deterministic project-level handoff snapshot (`<= 1,500 tokens`). */
export interface ProjectHandoffRecord {
  readonly projectId: string
  readonly digestMarkdown: string
  readonly tokenEstimate: number
  readonly updatedAt: string
}

/** One entry-point file belonging to a {@link FeatureImplementationRecord}. */
export interface FeatureEntryPoint {
  readonly file: string
  readonly symbols: readonly string[]
  readonly layer: 'domain' | 'http' | 'store' | 'ui' | 'test' | 'entry' | 'other'
  readonly lineCount?: number
}

/** Full L2 feature implementation detail stored deterministically in SQLite for Atlas expansion. */
export interface FeatureImplementationRecord {
  readonly projectId: string
  readonly featureId: string
  readonly domain: string
  readonly title: string
  readonly summary: string
  readonly entryPoints: readonly FeatureEntryPoint[]
  readonly callChain: string
  readonly ruleRefs: readonly string[]
  readonly testFiles: readonly string[]
  readonly lastCommit: string | null
  readonly seq: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Compact L1 root index row pinned in Atlas's persistent session (append-only by `seq ASC`). */
export interface FeatureIndexEntry {
  readonly featureId: string
  readonly domain: string
  readonly title: string
  readonly summary: string
  readonly seq: number
}

/** Input payload for upserting a {@link FeatureImplementationRecord}. */
export interface UpsertFeatureImplementationInput {
  readonly featureId: string
  readonly domain: string
  readonly title: string
  readonly summary: string
  readonly entryPoints: readonly FeatureEntryPoint[]
  readonly callChain?: string
  readonly ruleRefs?: readonly string[]
  readonly testFiles?: readonly string[]
  readonly lastCommit?: string | null
}

/** Complete read-only projection for the Counter Timeline 4.0 blueprint (R01). */
export interface TimelineSnapshot {
  /** Optional local checkout evidence included by the desktop workspace endpoint. */
  readonly manifests?: readonly {
    readonly name?: string
    readonly path: string
    readonly description: string
    readonly entries: readonly string[]
    readonly dependencies: readonly string[]
    readonly interfaces: readonly string[]
  }[]
  readonly commits?: readonly { readonly hash: string; readonly at: string; readonly subject: string }[]
  /** Deterministic L1 workspace code index attached by the workspace timeline endpoint. */
  readonly codeIndex?: {
    readonly indexedAt: string
    readonly fileCount: number
    readonly moduleCount: number
    readonly edgeCount: number
    readonly modules: readonly {
      readonly module: string
      readonly fileCount: number
      readonly lineCount: number
      readonly files: readonly string[]
      readonly exports: readonly string[]
      readonly dependencies: readonly string[]
    }[]
    readonly edges: readonly { readonly from: string; readonly to: string; readonly count: number }[]
  }
  /** Live running or queued delegations merged by the Timeline HTTP endpoint. */
  readonly activeRuns?: readonly {
    readonly runId: string
    readonly taskId: string
    readonly roleId: string
    readonly roleName: string
    readonly title: string
    readonly status: RunStatus
    readonly startedAt: number
    readonly ephemeral?: boolean
  }[]
  /** Public change metadata only. Excludes command payloads and request identifiers. */
  readonly revisions?: readonly Pick<ChangeRecord, 'seq' | 'actor' | 'entityId' | 'entityType' | 'revision' | 'summary' | 'createdAt'>[]
  readonly project: ProjectRecord
  readonly currentPhase: string
  readonly planSummary: string
  readonly stats: {
    readonly totalAssets: number
    readonly confirmedAssets: number
    readonly totalTasks: number
    readonly doneTasks: number
    readonly runningTasks: number
    readonly needsReviewTasks: number
    readonly validAnchors: number
    readonly pendingAnchors: number
    readonly globalConstraintCount: number
    readonly targetedConstraintCount: number
    readonly libraryAssetCount: number
    readonly designAssetCount: number
  }
  readonly assets: readonly TimelineAssetNode[]
  readonly assetSections: TimelineAssetSections
  readonly tasks: readonly TimelineTaskNode[]
  readonly phases: readonly TimelinePhaseGroup[]
  readonly implementationTimeline: readonly TimelineImplementationEvent[]
  readonly modules: readonly TimelineModuleNode[]
  readonly recentChanges: readonly ChangeRecord[]
  /** Two-level feature implementation index records (`seq ASC`) for Timeline Architecture & Atlas v2. */
  readonly features?: readonly FeatureImplementationRecord[]
  /** Persistent project-scoped Flow role sessions (warm/cold memory & compaction count). */
  readonly roleSessions?: readonly RoleSessionRecord[]
}
