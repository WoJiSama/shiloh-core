import { randomInt, randomUUID } from 'node:crypto'
import type {
  GroupGovernanceAuditEvent,
  GroupGovernanceOutcome,
  GroupGovernanceRule,
  GroupGovernanceSettings,
  GroupGovernanceTrigger,
  QqGroupGovernanceEnginePort,
  QqGroupJoinEventInput,
  QqGroupMessageGovernanceInput,
} from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { JarvisEventBus } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { PersonaVoiceRenderer } from '../../packages/plugin-sdk/contracts/voiceRender.js'
import {
  evaluateGroupMessageGovernance,
  findEnabledGovernanceRule,
  indexGovernanceRules,
  type GroupMessageGovernanceDecision,
} from './modules/qqChannel/domain/qqGroupGovernancePolicy.js'

const MAX_PENDING_CHALLENGES = 500
const MAX_BURST_USERS = 256
const MAX_WARNING_COOLDOWNS = 4096
const AUDIT_LIMIT = 100
const WARN_COOLDOWN_MS = 30_000

const ignoredJoin = Promise.resolve(Object.freeze({ handled: false }))
const ignoredMessage = Promise.resolve(Object.freeze({ handled: false, shortCircuitLlm: false }))
const pendingMessage = Promise.resolve(Object.freeze({ handled: true, shortCircuitLlm: true }))
const dryRunPendingMessage = Promise.resolve(Object.freeze({ handled: true, shortCircuitLlm: false }))
const noTimestamps: readonly number[] = Object.freeze([])

type AuditSubject = Pick<GroupGovernanceAuditEvent, 'groupId' | 'userId' | 'userName' | 'occurredAt'>
type Violation = Extract<GroupMessageGovernanceDecision, { kind: 'violation' }>

interface PendingChallenge extends AuditSubject {
  readonly code: string
  readonly dryRun: boolean
  expiresAt: number
  timer?: ReturnType<typeof setTimeout>
}

export interface QqGroupGovernanceEngineOptions {
  readonly agentId: string
  readonly ownerUserId: string
  readonly eventBus: Pick<JarvisEventBus, 'publish'>
  readonly getSettings: () => GroupGovernanceSettings
  readonly now?: () => number
  readonly generateCode?: () => string | number
  readonly onTimeout?: (event: GroupGovernanceAuditEvent) => void | Promise<void>
  readonly voiceRenderer?: PersonaVoiceRenderer
}

export function createQqGroupGovernanceEngine(options: QqGroupGovernanceEngineOptions):
  QqGroupGovernanceEnginePort & { refreshSettings(): void } {
  const { agentId, ownerUserId, eventBus, getSettings, now = Date.now, generateCode = () => randomInt(1000, 10_000), onTimeout, voiceRenderer } = options
  const pendingChallenges = new Map<string, PendingChallenge>()
  const burstWindows = new Map<string, Map<string, number[]>>()
  const userWarnCooldowns = new Map<string, number>()
  const auditEvents: GroupGovernanceAuditEvent[] = []
  let nextAuditIndex = 0
  let closed = false
  const engineAbort = new AbortController()
  let settings = getSettings()
  indexGovernanceRules(settings)

  function cancelChallenge(key: string, challenge: PendingChallenge): void {
    if (challenge.timer !== undefined) {
      clearTimeout(challenge.timer)
      delete challenge.timer
    }
    pendingChallenges.delete(key)
  }

  function refreshSettings(): void {
    const next = getSettings()
    if (closed || next === settings) return
    indexGovernanceRules(next)
    for (const [key, challenge] of pendingChallenges) {
      const rule = findEnabledGovernanceRule(next, challenge.groupId)
      if (!rule?.joinVerificationEnabled || rule.dryRun !== challenge.dryRun) cancelChallenge(key, challenge)
    }
    for (const groupId of burstWindows.keys()) {
      const rule = findEnabledGovernanceRule(next, groupId)
      if (!rule?.burstEnabled || rule.dryRun !== findEnabledGovernanceRule(settings, groupId)?.dryRun) burstWindows.delete(groupId)
    }
    settings = next
  }

  function activeRule(groupId: string): GroupGovernanceRule | undefined {
    if (closed) return undefined
    refreshSettings()
    return findEnabledGovernanceRule(settings, groupId)
  }

  function recordAudit({ groupId, userId, userName, occurredAt }: AuditSubject, trigger: GroupGovernanceTrigger,
    outcome: GroupGovernanceOutcome, dryRun: boolean, detail: string): GroupGovernanceAuditEvent {
    const event = Object.freeze({ id: randomUUID(), groupId, userId, ...(userName === undefined ? {} : { userName }),
      trigger, outcome, dryRun, detail, occurredAt })
    if (!closed) {
      auditEvents[nextAuditIndex] = event
      nextAuditIndex = (nextAuditIndex + 1) % AUDIT_LIMIT
    }
    return event
  }

  async function publishOwnerNotice(event: GroupGovernanceAuditEvent, severity: 'warn' | 'critical'): Promise<boolean> {
    const { groupId, userId, trigger, outcome, occurredAt } = event
    try {
      await eventBus.publish({
        category: 'device_alert', source: 'qq-group-governance', severity, agentId, trustDomain: 'owner',
        title: severity === 'warn' ? 'QQ 入群验证超时' : 'QQ 群治理需要人工处理',
        summary: severity === 'warn' ? `群 ${groupId} 的成员 ${userId} 未在时限内完成入群验证。`
          : `群 ${groupId} 的成员 ${userId} 触发群治理规则，请复核处置结果。`,
        scope: { trustDomain: 'owner', agentId, scopeKind: 'private', scopeId: `qq:${ownerUserId}` },
        payload: { groupId, userId, trigger, outcome },
        dedupeKey: `qq-group-governance:${groupId}:${userId}:${trigger}`, occurredAt,
      })
      return true
    } catch {
      return false
    }
  }

  async function expireChallenge(key: string, challenge: PendingChallenge): Promise<void> {
    const rule = activeRule(challenge.groupId)
    if (pendingChallenges.get(key) !== challenge) return
    cancelChallenge(key, challenge)
    if (!rule?.joinVerificationEnabled || challenge.dryRun !== rule.dryRun) return
    const subject = { ...challenge, occurredAt: now() }
    const event = recordAudit(subject, 'join_timeout', rule.dryRun ? 'dry_run' : 'timeout_flagged', rule.dryRun,
      'Join verification expired')
    if (rule.dryRun) return
    const notice = publishOwnerNotice(event, 'warn')
    try {
      await onTimeout?.(event)
    } catch {
      recordAudit(subject, 'join_timeout', 'error', false, 'Timeout callback failed')
    }
    if (!await notice) recordAudit(subject, 'join_timeout', 'error', false, 'Owner notice could not be published')
  }

  async function sendText(send: QqGroupJoinEventInput['sendGroupText'], text: string): Promise<boolean> {
    try {
      const receipt = await send(text)
      return receipt === undefined || receipt.state === 'sent'
    } catch {
      return false
    }
  }

  async function promptMember(input: QqGroupJoinEventInput, rule: GroupGovernanceRule, key: string, challenge: PendingChallenge) {
    const { code } = challenge
    const fallbackText = `欢迎入群！请在 ${rule.joinTimeoutSeconds} 秒内回复验证码 ${code} 完成入群验证。`
    let text = fallbackText
    if (voiceRenderer) {
      try {
        const rendered = await voiceRenderer.render({
          kind: 'group_welcome',
          facts: { timeoutSeconds: rule.joinTimeoutSeconds, verificationCode: code },
          requiredTokens: [code],
          fallbackText,
          maxChars: 240,
          signal: engineAbort.signal,
        })
        if (rendered.text.trim() && rendered.text.includes(code)) text = rendered.text
      } catch {
        text = fallbackText
      }
      if (pendingChallenges.get(key) !== challenge) return { handled: true, dryRun: false }
    }
    const timeoutMs = rule.joinTimeoutSeconds * 1000
    challenge.expiresAt = now() + timeoutMs
    challenge.timer = setTimeout(() => { void expireChallenge(key, challenge) }, timeoutMs)
    challenge.timer.unref()
    const sent = await sendText(input.sendGroupText, text)
    if (!sent && pendingChallenges.get(key) === challenge) cancelChallenge(key, challenge)
    recordAudit(input, 'join_challenge', sent ? 'prompted' : 'error', false,
      sent ? 'Sent a join verification prompt' : 'Could not confirm delivery of the join verification prompt')
    return sent ? { handled: true, dryRun: false, code } : { handled: true, dryRun: false }
  }

  function trackBurst(groupId: string, senderId: string, at: number, limit: number): readonly number[] {
    let users = burstWindows.get(groupId)
    if (users === undefined) {
      users = new Map()
      burstWindows.set(groupId, users)
    }
    const timestamps = users.get(senderId) ?? []
    timestamps.push(at)
    if (timestamps.length > limit) timestamps.shift()
    // Iteration order tracks the least recently active sender.
    users.delete(senderId)
    if (users.size >= MAX_BURST_USERS) users.delete(users.keys().next().value!)
    users.set(senderId, timestamps)
    return timestamps
  }

  function reserveWarning(key: string, at: number): boolean {
    const cooldown = userWarnCooldowns.get(key)
    if (cooldown !== undefined && at < cooldown) return false
    userWarnCooldowns.delete(key)
    if (userWarnCooldowns.size >= MAX_WARNING_COOLDOWNS) {
      const oldest = userWarnCooldowns.entries().next().value
      if (oldest === undefined || at < oldest[1]) return false
      userWarnCooldowns.delete(oldest[0])
    }
    userWarnCooldowns.set(key, at + WARN_COOLDOWN_MS)
    return true
  }

  async function moderate(input: QqGroupMessageGovernanceInput, action: 'recall' | 'mute', muteSeconds?: number): Promise<boolean> {
    if (!input.moderateMessage) return false
    try {
      const receipt = action === 'recall' ? await input.moderateMessage('recall') : await input.moderateMessage('mute', muteSeconds)
      return receipt === undefined || receipt.state === 'confirmed'
    } catch {
      return false
    }
  }

  async function enforceViolation(input: QqGroupMessageGovernanceInput, subject: AuditSubject, rule: GroupGovernanceRule,
    decision: Violation, key: string, at: number) {
    const { trigger } = decision
    let { detail } = decision
    let outcome: GroupGovernanceOutcome
    const escalate = rule.actionMode === 'kick'
    if (rule.actionMode === 'warn') {
      if (reserveWarning(key, at)) {
        const fallbackText = trigger === 'burst_flood' ? '请放慢发言速度，避免刷屏。' : '请勿在群内发送广告。'
        let warningText = fallbackText
        if (voiceRenderer) {
          try {
            const rendered = await voiceRenderer.render({
              kind: 'governance_warn',
              facts: {
                groupId: input.groupId,
                trigger,
                ...(trigger === 'burst_flood' ? { burstMaxMessages: rule.burstMaxMessages, burstWindowSeconds: rule.burstWindowSeconds } : {}),
              },
              fallbackText,
              maxChars: 200,
              signal: engineAbort.signal,
            })
            if (rendered.text.trim()) warningText = rendered.text
          } catch {
            warningText = fallbackText
          }
          if (closed || activeRule(input.groupId) !== rule) {
            return { handled: false, shortCircuitLlm: false }
          }
        }
        const sent = await sendText(input.sendGroupText, warningText)
        outcome = sent ? 'warned' : 'error'
        if (!sent) detail += '. Could not confirm warning delivery'
      } else {
        outcome = 'warned'
        detail += '. Repeated warning suppressed'
      }
    } else {
      const shouldRecall = trigger === 'ad_guard' || escalate
      // OneBot rechecks the original message for each action. Mute while that source still exists.
      const muted = await moderate(input, 'mute', rule.muteDurationSeconds)
      const recalled = shouldRecall && activeRule(input.groupId) === rule && await moderate(input, 'recall')
      outcome = muted ? (recalled ? 'recalled_and_muted' : 'muted') : 'error'
      if (!muted) detail += '. Mute unconfirmed'
      if (shouldRecall && !recalled) detail += '. Recall unconfirmed'
      if (!muted && recalled) detail += '. Recall confirmed'
      if (escalate) detail += '. Kick requires Owner review'
    }
    const event = recordAudit(subject, trigger, outcome, false, detail)
    if (escalate && activeRule(input.groupId) === rule && !await publishOwnerNotice(event, 'critical')) {
      recordAudit(subject, trigger, 'error', false, 'Owner notice could not be published')
    }
    return { handled: true, shortCircuitLlm: true, trigger, outcome }
  }

  return {
    refreshSettings,
    handleMemberJoin(input) {
      const { groupId, userId, userName, occurredAt } = input
      const rule = activeRule(groupId)
      if (!rule?.joinVerificationEnabled || userId === ownerUserId) return ignoredJoin
      const key = `${groupId}:${userId}`
      const existing = pendingChallenges.get(key)
      if (existing && existing.occurredAt >= occurredAt) return ignoredJoin
      if (existing) cancelChallenge(key, existing)
      if (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
        recordAudit(input, 'join_challenge', 'error', rule.dryRun, 'Join verification capacity reached')
        return ignoredJoin
      }
      const code = String(generateCode())
      const timeoutMs = rule.joinTimeoutSeconds * 1000
      const challenge: PendingChallenge = {
        groupId, userId, ...(userName === undefined ? {} : { userName }), occurredAt,
        code, dryRun: rule.dryRun, expiresAt: Number.POSITIVE_INFINITY,
      }
      pendingChallenges.set(key, challenge)
      if (!rule.dryRun) return promptMember(input, rule, key, challenge)
      challenge.expiresAt = now() + timeoutMs
      challenge.timer = setTimeout(() => { void expireChallenge(key, challenge) }, timeoutMs)
      challenge.timer.unref()
      recordAudit(input, 'join_challenge', 'dry_run', true, 'Observed a join eligible for verification')
      return Promise.resolve({ handled: true, code, dryRun: true })
    },

    handleMemberLeave(groupId, userId, occurredAt) {
      if (!activeRule(groupId)) return false
      const key = `${groupId}:${userId}`
      const challenge = pendingChallenges.get(key)
      if (!challenge || challenge.occurredAt > occurredAt) return false
      cancelChallenge(key, challenge)
      return true
    },

    handleGroupMessage(input) {
      const { groupId, senderId, senderName, occurredAt, text } = input
      const rule = activeRule(groupId)
      if (!rule || input.isOwner || senderId === ownerUserId) return ignoredMessage
      const at = now()
      const key = `${groupId}:${senderId}`
      let challenge = pendingChallenges.get(key)
      if (challenge && at >= challenge.expiresAt) {
        void expireChallenge(key, challenge)
        challenge = undefined
      }
      const expectedCode = challenge && occurredAt >= challenge.occurredAt ? challenge.code : undefined
      const recentTimestamps = rule.burstEnabled ? trackBurst(groupId, senderId, at, rule.burstMaxMessages) : noTimestamps
      const decision = evaluateGroupMessageGovernance({ rule, senderId, text, isOwner: false, hasPendingChallenge: !!challenge,
        ...(expectedCode === undefined ? {} : { expectedCode }), recentTimestamps, now: at })
      if (decision.kind === 'allow') return ignoredMessage
      if (decision.kind === 'verify_pending') return decision.shortCircuitLlm ? pendingMessage : dryRunPendingMessage
      const subject = { groupId, userId: senderId, ...(senderName === undefined ? {} : { userName: senderName }), occurredAt }
      if (decision.kind === 'verify_passed') {
        cancelChallenge(key, challenge!)
        recordAudit(subject, 'join_verified', 'verified', rule.dryRun, 'Member completed join verification')
        const result = { handled: true, shortCircuitLlm: true, trigger: 'join_verified', outcome: 'verified' } as const
        if (rule.dryRun) return Promise.resolve(result)
        return sendText(input.sendGroupText, '入群验证通过。').then(() => result)
      }
      if (rule.dryRun) {
        recordAudit(subject, decision.trigger, 'dry_run', true, decision.detail)
        return Promise.resolve({ handled: true, shortCircuitLlm: false, trigger: decision.trigger, outcome: 'dry_run' })
      }
      return enforceViolation(input, subject, rule, decision, key, at)
    },

    getStatus() {
      refreshSettings()
      const pendingCounts = new Map<string, number>()
      for (const { groupId } of pendingChallenges.values()) pendingCounts.set(groupId, (pendingCounts.get(groupId) ?? 0) + 1)
      const recentCounts = new Map<string, number>()
      const events: GroupGovernanceAuditEvent[] = []
      for (let offset = 1; offset <= auditEvents.length; offset++) {
        const event = auditEvents[(nextAuditIndex - offset + AUDIT_LIMIT) % AUDIT_LIMIT]!
        events.push(event)
        recentCounts.set(event.groupId, (recentCounts.get(event.groupId) ?? 0) + 1)
      }
      events.sort((left, right) => right.occurredAt - left.occurredAt)
      return {
        enabled: settings.enabled,
        groups: settings.rules.map(({ groupId, enabled, dryRun, joinVerificationEnabled, burstEnabled, adGuardEnabled, actionMode }) => ({
          groupId, enabled, dryRun, joinVerificationEnabled, burstEnabled, adGuardEnabled, actionMode,
          pendingVerifications: pendingCounts.get(groupId) ?? 0, recentTriggerCount: recentCounts.get(groupId) ?? 0,
        })),
        events,
      }
    },

    close() {
      closed = true
      engineAbort.abort()
      for (const { timer } of pendingChallenges.values()) {
        if (timer !== undefined) clearTimeout(timer)
      }
      pendingChallenges.clear()
      burstWindows.clear()
      userWarnCooldowns.clear()
      auditEvents.length = 0
      nextAuditIndex = 0
    },
  }
}
