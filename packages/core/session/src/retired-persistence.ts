/**
 * Retired persistence vocabulary kept read-compatible after their producers were removed.
 * These types carry no runtime behavior and exist so previously released Session logs still
 * validate and reconstruct; new code must not emit them.
 * @module @deepseek-ai/dsh-session/retired-persistence
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContextFormed, MessageId } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId, SessionSeq } from './types.ts'

/** Retired feedback category vocabulary preserved for reading released Session logs. */
export type RetiredFeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other'

/** Retired Session-level feedback payload preserved for released Session logs. */
export interface RetiredFeedbackRecord {
  /** Free-text remark with surrounding whitespace removed; never empty when present. */
  readonly text?: string
  /** Category the human filed the remark under. */
  readonly category?: RetiredFeedbackCategory
}

/** Retired compare-and-set token for one message feedback revision. */
export type RetiredMessageFeedbackVersion = Branded<'MessageFeedbackVersion'>

/** Retired per-message feedback judgement preserved for released Session logs. */
export type RetiredMessageFeedbackRating = 'positive' | 'negative'

/** Retired per-message feedback value preserved for released Session logs. */
export interface RetiredMessageFeedbackItem {
  /** Stable identity of the assistant message inside the owning Session. */
  readonly messageId: MessageId
  /** Overall positive or negative judgment. */
  readonly rating: RetiredMessageFeedbackRating
  /** Optional explanation, preserved verbatim after validation. */
  readonly note?: string
  /** Category the human filed the judgment under. */
  readonly category?: RetiredFeedbackCategory
  /** Equality-only token replaced by every material create or update. */
  readonly version: RetiredMessageFeedbackVersion
  /** Host-assigned creation time in Unix epoch milliseconds. */
  readonly createdAt: number
  /** Host-assigned time of the most recent material update. */
  readonly updatedAt: number
}

/** Retired message feedback creation or edit payload preserved for released Session logs. */
export interface RetiredMessageFeedbackPut {
  /** Owning Session; inherited feedback in a fork belongs to its parent. */
  readonly sessionId: SessionId
  /** Value after this mutation, including the original creation time. */
  readonly item: RetiredMessageFeedbackItem
}

/** Retired message feedback deletion payload preserved for released Session logs. */
export interface RetiredMessageFeedbackDelete {
  /** Session that owns the deleted feedback. */
  readonly sessionId: SessionId
  /** Message whose feedback was removed. */
  readonly messageId: MessageId
}

/** Retired secret-free auxiliary search request preserved for released Session logs. */
export interface RetiredSearchLlmRequest {
  /** Fully resolved Messages endpoint. */
  readonly endpoint: string
  /** `anthropic-version` header value. */
  readonly apiVersion: string
  /** Exact JSON body sent to the provider. */
  readonly body: {
    readonly model: string
    readonly max_tokens: number
    readonly messages: readonly [{
      readonly role: 'user'
      readonly content: readonly [{
        readonly type: 'text'
        readonly text: string
      }]
    }]
    readonly tools: readonly [{
      readonly type: 'web_search_20250305'
      readonly name: 'web_search'
      readonly max_uses: number
    }]
    /**
     * Thinking mode for the auxiliary turn. The provider always sends
     * `disabled`: it discards the generated text, so reasoning tokens have no
     * consumer. Absent means the request omitted the field and the provider
     * applied its default.
     */
    readonly thinking?: { readonly type: 'disabled' }
  }
}

/** Retired kind-defined action-card JSON fields preserved for released Session logs. */
export type RetiredActionCardFields = Readonly<Record<string, JsonValue>>

/** Retired action-card id preserved for released Session logs. */
export type RetiredActionCardId = Branded<'ActionCardId'>

/** Retired recorded action-card decision preserved for released Session logs. */
export interface RetiredActionCardDecision {
  readonly cardId: RetiredActionCardId
  readonly action: string
  readonly phase: string
  /** Kind-defined fields such as a chosen location or a created package. */
  readonly data?: RetiredActionCardFields | undefined
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Retired SDK prompt with its canonical user time zone, when one was reported or sampled. */
    'sdk-user': { kind: 'user'; clientTimeZone?: string }
    /** Retired card status notice; other readers preserve the recorded text without this plugin.
     * The producer uses through only to acknowledge delivered decisions.
     * @persistenceAttribution
     */
    'action-cards': { kind: 'action-cards'; through: SessionSeq } & ContextFormed
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One recorded human remark about this session. Log-only and independent
     * of its trigger; it never enters model context or derived history.
     */
    'feedback/record': RetiredFeedbackRecord
    /** Log-only human feedback; never enters model history. */
    'feedback/message-put': RetiredMessageFeedbackPut
    /** Log-only deletion; earlier ratings and notes remain in the log. */
    'feedback/message-delete': RetiredMessageFeedbackDelete
    /** Records that the configured endpoint accepted one delivery through `throughSeq`. */
    'session-log-deepseek/delivery-accepted': {
      /** Session identity the accepted delivery carried; inherited fork markers retain the parent's id. */
      sessionId: SessionId
      /** Accepted Session format generation; absence identifies version 0. */
      sessionFormatVersion?: number
      /** Last canonical event included in the accepted request. */
      throughSeq: SessionSeq
    }
    /** Secret-free auxiliary search request recorded before dispatch. */
    'web/deepseek-search-llm-request': RetiredSearchLlmRequest
    /** A card was dismissed or its kind recorded progress; the latest event for one card replaces earlier ones. */
    'action-cards/decision': RetiredActionCardDecision
  }
}
