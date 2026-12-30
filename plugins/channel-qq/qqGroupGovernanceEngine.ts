import { randomInt, randomUUID } from 'node:crypto'
import type {
  GroupGovernanceAuditEvent,
  GroupGovernanceBinding,
  GroupGovernanceChallenge,
  GroupGovernancePersistencePort,
  GroupGovernancePendingVerification,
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

interface PendingChallenge extends GroupGovernanceChallenge {
  readonly binding: GroupGovernanceBinding
  timer?: ReturnType<typeof setTimeout>
}

const VOICE_CAPACITY = 10
const VOICE_REFILL_MS = 60_000 / VOICE_CAPACITY

const bindingKey = (binding: GroupGovernanceBinding) =>
  JSON.stringify([binding.accountId, binding.agentId, binding.ownerUserId, binding.bindingId])
const sameBinding = (left: GroupGovernanceBinding, right: GroupGovernanceBinding) =>
  bindingKey(left) === bindingKey(right)
const challengeKey = (binding: GroupGovernanceBinding, groupId: string, userId: string) =>
  JSON.stringify([bindingKey(binding), groupId, userId])

export interface QqGroupGovernanceEngineOptions {
  readonly agentId: string
  readonly ownerUserId: string
  readonly eventBus: Pick<JarvisEventBus, 'publish'>
  readonly getSettings: () => GroupGovernanceSettings
  readonly now?: () => number
  readonly generateCode?: () => string | number
  readonly onTimeout?: (event: GroupGovernanceAuditEvent) => void | Promise<void>
  readonly voiceRenderer?: PersonaVoiceRenderer
  readonly persistence?: GroupGovernancePersistencePort
  readonly resolveBinding?: (groupId: string) => GroupGovernanceBinding | undefined
  readonly resolveBindings?: (groupId: string) => readonly GroupGovernanceBinding[]
}

export function createQqGroupGovernanceEngine(options: QqGroupGovernanceEngineOptions):
  QqGroupGovernanceEnginePort & { refreshSettings(): void } {
  const { agentId, ownerUserId, eventBus, getSettings, now = Date.now, generateCode = () => randomInt(1000, 10_000), onTimeout, voiceRenderer, persistence, resolveBinding, resolveBindings } = options
  const pendingChallenges = new Map<string, PendingChallenge>()
  const burstWindows = new Map<string, Map<string, number[]>>()
  const userWarnCooldowns = new Map<string, number>()
  const auditEvents: { event: GroupGovernanceAuditEvent; binding: GroupGovernanceBinding }[] = []
  const fallbackBinding = { agentId, ownerUserId, accountId: '', bindingId: '' }
  const loadedGroups = new Map<string, { groupId: string; binding: GroupGovernanceBinding }>()
  let nextAuditIndex = 0
  let closed = false
  let voiceTokens = VOICE_CAPACITY
  let voiceRefillAt = performance.now()
  let voiceInFlight = 0
  const engineAbort = new AbortController()
  let settings = getSettings()
  indexGovernanceRules(settings)

  async function renderVoice(renderer: PersonaVoiceRenderer, request: Parameters<PersonaVoiceRenderer['render']>[0]) {
    const at = performance.now()
    voiceTokens = Math.min(VOICE_CAPACITY, voiceTokens + (at - voiceRefillAt) / VOICE_REFILL_MS)
    voiceRefillAt = at
    if (voiceInFlight >= 2 || voiceTokens < 1) return undefined
    voiceInFlight++
    voiceTokens--
    try {
      return await renderer.render(request)
    } finally {
      voiceInFlight--
    }
  }

  function bindingsFor(groupId: string): readonly GroupGovernanceBinding[] {
    if (resolveBindings) return resolveBindings(groupId).filter(binding => binding.ownerUserId === ownerUserId)
    if (resolveBinding) {
      const binding = resolveBinding(groupId)
      return binding?.ownerUserId === ownerUserId ? [binding] : []
    }
    return persistence ? [] : [fallbackBinding]
  }

  function bindingFor(groupId: string, supplied?: GroupGovernanceBinding) {
    const bindings = bindingsFor(groupId)
    return supplied ? bindings.find(current => sameBinding(supplied, current))
      : (resolveBinding || resolveBindings ? undefined : bindings[0])
  }

  function bindingIsCurrent(groupId: string, binding: GroupGovernanceBinding) {
    return !closed && bindingsFor(groupId).some(current => sameBinding(current, binding))
  }

  function forgetChallenge(key: string, challenge: PendingChallenge): void {
    if (challenge.timer !== undefined) clearTimeout(challenge.timer)
    pendingChallenges.delete(key)
  }

  function consumeChallenge(key: string, challenge: PendingChallenge, event?: GroupGovernanceAuditEvent): boolean {
    if (pendingChallenges.get(key) !== challenge) return false
    const consumed = !persistence || persistence.consumePending(challenge.binding, challenge, event)
    forgetChallenge(key, challenge)
    if (consumed && event && !persistence) saveAudit(challenge.binding, event)
    return consumed
  }

  function scheduleChallenge(key: string, challenge: PendingChallenge) {
    pendingChallenges.set(key, challenge)
    const delay = challenge.expiresAt - now()
    if (delay <= 0) {
      void expireChallenge(key, challenge).catch(() => {})
      return
    }
    challenge.timer = setTimeout(() => { void expireChallenge(key, challenge).catch(() => {}) }, delay)
    challenge.timer.unref()
  }

  function restoreGroup(groupId: string, binding: GroupGovernanceBinding, rule: GroupGovernanceRule | undefined) {
    const key = challengeKey(binding, groupId, '')
    if (!persistence || loadedGroups.has(key)) return
    const saved = persistence.listPending(binding, groupId)
    loadedGroups.set(key, { groupId, binding })
    for (const challenge of saved) {
      if (!rule?.joinVerificationEnabled || rule.dryRun !== challenge.dryRun) {
        persistence.consumePending(binding, challenge, revokeEvent(challenge, 'Verification rule changed'))
        continue
      }
      scheduleChallenge(challengeKey(binding, groupId, challenge.userId), { ...challenge, binding })
    }
  }

  function synchronizeChallenge(binding: GroupGovernanceBinding, groupId: string, userId: string) {
    const key = challengeKey(binding, groupId, userId)
    const cached = pendingChallenges.get(key)
    if (!persistence) return cached
    const saved = persistence.getPending(binding, groupId, userId)
    if (saved?.challengeId === cached?.challengeId) return cached
    if (cached) forgetChallenge(key, cached)
    if (!saved) return undefined
    const rule = findEnabledGovernanceRule(settings, groupId)
    if (!rule?.joinVerificationEnabled || rule.dryRun !== saved.dryRun) {
      persistence.consumePending(binding, saved, revokeEvent(saved, 'Verification rule changed'))
      return undefined
    }
    const challenge = { ...saved, binding }
    scheduleChallenge(key, challenge)
    return pendingChallenges.get(key)
  }

  function refreshSettings(reconcileDetached = true): void {
    if (closed) return
    const next = getSettings()
    if (next !== settings) {
      indexGovernanceRules(next)
      burstWindows.clear()
      settings = next
    }
    for (const [key, { groupId, binding }] of loadedGroups) {
      if (!bindingIsCurrent(groupId, binding)) loadedGroups.delete(key)
    }
    for (const [key, challenge] of pendingChallenges) {
      const rule = findEnabledGovernanceRule(settings, challenge.groupId)
      if (!bindingIsCurrent(challenge.groupId, challenge.binding) || !rule?.joinVerificationEnabled || rule.dryRun !== challenge.dryRun) {
        consumeChallenge(key, challenge, revokeEvent(challenge, 'Verification binding or rule changed'))
      }
    }
    if (!persistence) return
    const active = settings.rules.flatMap(rule => bindingsFor(rule.groupId).map(binding => ({ groupId: rule.groupId, binding })))
    for (const { groupId, binding } of active) restoreGroup(groupId, binding, findEnabledGovernanceRule(settings, groupId))
    if (reconcileDetached) {
      const verifying = active.filter(({ groupId }) => findEnabledGovernanceRule(settings, groupId)?.joinVerificationEnabled)
      persistence.revokeDetached(ownerUserId, verifying, now())
    }
  }

  function activeRule(groupId: string): GroupGovernanceRule | undefined {
    if (closed) return undefined
    if (getSettings() !== settings) refreshSettings(false)
    return findEnabledGovernanceRule(settings, groupId)
  }

  function makeAudit({ groupId, userId, userName, occurredAt }: AuditSubject, trigger: GroupGovernanceTrigger,
    outcome: GroupGovernanceOutcome, dryRun: boolean, detail: string): GroupGovernanceAuditEvent {
    return Object.freeze({ id: randomUUID(), groupId, userId, ...(userName === undefined ? {} : { userName }),
      trigger, outcome, dryRun, detail, occurredAt })
  }

  function revokeEvent(challenge: GroupGovernanceChallenge, detail: string) {
    return makeAudit({ ...challenge, occurredAt: now() }, 'join_resolved', 'cancelled', challenge.dryRun, detail)
  }

  function saveAudit(binding: GroupGovernanceBinding, event: GroupGovernanceAuditEvent) {
    if (closed) return
    if (persistence) {
      persistence.recordAudit(binding, event, now())
    } else {
      auditEvents[nextAuditIndex] = { event, binding }
      nextAuditIndex = (nextAuditIndex + 1) % AUDIT_LIMIT
    }
  }

  function recordAudit(binding: GroupGovernanceBinding, subject: AuditSubject, trigger: GroupGovernanceTrigger,
    outcome: GroupGovernanceOutcome, dryRun: boolean, detail: string): GroupGovernanceAuditEvent {
    const event = makeAudit(subject, trigger, outcome, dryRun, detail)
    saveAudit(binding, event)
    return event
  }

  async function publishOwnerNotice(binding: GroupGovernanceBinding, event: GroupGovernanceAuditEvent, severity: 'warn' | 'critical'): Promise<boolean> {
    const { groupId, userId, trigger, outcome, occurredAt } = event
    try {
      await eventBus.publish({
        category: 'device_alert', source: 'qq-group-governance', severity, agentId: binding.agentId, trustDomain: 'owner',
        title: severity === 'warn' ? 'QQ 入群验证超时' : 'QQ 群治理需要人工处理',
        summary: severity === 'warn' ? `群 ${groupId} 的成员 ${userId} 未在时限内完成入群验证。`
          : `群 ${groupId} 的成员 ${userId} 触发群治理规则，请复核处置结果。`,
        scope: { trustDomain: 'owner', agentId: binding.agentId, scopeKind: 'private', scopeId: `qq:${binding.ownerUserId}` },
        payload: { groupId, userId, trigger, outcome },
        dedupeKey: `qq-group-governance:${binding.accountId}:${groupId}:${userId}:${trigger}`, occurredAt,
      })
      return true
    } catch {
      return false
    }
  }

  async function expireChallenge(key: string, challenge: PendingChallenge): Promise<void> {
    const rule = activeRule(challenge.groupId)
    if (!bindingIsCurrent(challenge.groupId, challenge.binding) || !rule?.joinVerificationEnabled || challenge.dryRun !== rule.dryRun) {
      consumeChallenge(key, challenge, revokeEvent(challenge, 'Verification binding or rule changed'))
      return
    }
    const subject = { ...challenge, occurredAt: now() }
    const event = makeAudit(subject, 'join_timeout', rule.dryRun ? 'dry_run' : 'timeout_flagged', rule.dryRun,
      'Join verification expired')
    if (!consumeChallenge(key, challenge, event)) return
    if (rule.dryRun) return
    const notice = publishOwnerNotice(challenge.binding, event, 'warn')
    try {
      await onTimeout?.(event)
    } catch {
      recordAudit(challenge.binding, subject, 'join_timeout', 'error', false, 'Timeout callback failed')
    }
    if (!await notice) recordAudit(challenge.binding, subject, 'join_timeout', 'error', false, 'Owner notice could not be published')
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
        const rendered = await renderVoice(voiceRenderer, {
          kind: 'group_welcome',
          facts: { timeoutSeconds: rule.joinTimeoutSeconds, verificationCode: code },
          requiredTokens: [code],
          fallbackText,
          maxChars: 240,
          signal: engineAbort.signal,
        })
        if (rendered?.text.trim() && rendered.text.includes(code)) text = rendered.text
      } catch {
        text = fallbackText
      }
      if (pendingChallenges.get(key) !== challenge) return { handled: true, dryRun: false }
    }
    if (!bindingIsCurrent(input.groupId, challenge.binding) || activeRule(input.groupId) !== rule ||
      pendingChallenges.get(key) !== challenge) return { handled: true, dryRun: false }
    const sent = await sendText(input.sendGroupText, text)
    const event = makeAudit(input, 'join_challenge', sent ? 'prompted' : 'error', false,
      sent ? 'Sent a join verification prompt' : 'Could not confirm delivery of the join verification prompt')
    if (sent) saveAudit(challenge.binding, event)
    else consumeChallenge(key, challenge, event)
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
    decision: Violation, key: string, at: number, binding: GroupGovernanceBinding) {
    const { trigger } = decision
    let { detail } = decision
    let outcome: GroupGovernanceOutcome
    const current = () => bindingIsCurrent(input.groupId, binding) && activeRule(input.groupId) === rule
    const escalate = rule.actionMode === 'kick'
    if (rule.actionMode === 'warn') {
      if (reserveWarning(key, at)) {
        const fallbackText = trigger === 'burst_flood' ? '请放慢发言速度，避免刷屏。' : '请勿在群内发送广告。'
        let warningText = fallbackText
        if (voiceRenderer) {
          try {
            const rendered = await renderVoice(voiceRenderer, {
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
            if (rendered?.text.trim()) warningText = rendered.text
          } catch {
            warningText = fallbackText
          }
          if (closed || !current()) {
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
      const recalled = shouldRecall && current() && await moderate(input, 'recall')
      outcome = muted ? (recalled ? 'recalled_and_muted' : 'muted') : 'error'
      if (!muted) detail += '. Mute unconfirmed'
      if (shouldRecall && !recalled) detail += '. Recall unconfirmed'
      if (!muted && recalled) detail += '. Recall confirmed'
      if (escalate) detail += '. Kick requires Owner review'
    }
    const event = recordAudit(binding, subject, trigger, outcome, false, detail)
    if (escalate && current() && !await publishOwnerNotice(binding, event, 'critical')) {
      recordAudit(binding, subject, trigger, 'error', false, 'Owner notice could not be published')
    }
    return { handled: true, shortCircuitLlm: true, trigger, outcome }
  }

  refreshSettings(false)

  return {
    refreshSettings,
    handleMemberJoin(input) {
      const { groupId, userId, userName, occurredAt } = input
      const rule = activeRule(groupId)
      const binding = bindingFor(groupId, input.binding)
      if (!binding || !rule?.joinVerificationEnabled || userId === ownerUserId) return ignoredJoin
      restoreGroup(groupId, binding, rule)
      const key = challengeKey(binding, groupId, userId)
      const existing = synchronizeChallenge(binding, groupId, userId)
      if (existing && existing.occurredAt >= occurredAt) return ignoredJoin
      if (!existing && pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
        recordAudit(binding, input, 'join_challenge', 'error', rule.dryRun, 'Join verification capacity reached')
        return ignoredJoin
      }
      const code = String(generateCode())
      const challenge: PendingChallenge = {
        challengeId: randomUUID(), binding, groupId, userId, ...(userName === undefined ? {} : { userName }),
        occurredAt, code, dryRun: rule.dryRun, expiresAt: now() + rule.joinTimeoutSeconds * 1000,
      }
      const { binding: _binding, ...record } = challenge
      if (persistence && !persistence.savePending(binding, record)) return ignoredJoin
      if (existing) forgetChallenge(key, existing)
      scheduleChallenge(key, challenge)
      if (!rule.dryRun) return promptMember(input, rule, key, challenge)
      recordAudit(binding, input, 'join_challenge', 'dry_run', true, 'Observed a join eligible for verification')
      return Promise.resolve({ handled: true, code, dryRun: true })
    },

    handleMemberLeave(groupId, userId, occurredAt, supplied) {
      const rule = activeRule(groupId)
      const binding = bindingFor(groupId, supplied)
      if (!rule || !binding) return false
      restoreGroup(groupId, binding, rule)
      const key = challengeKey(binding, groupId, userId)
      const challenge = synchronizeChallenge(binding, groupId, userId)
      if (!challenge || challenge.occurredAt > occurredAt) return false
      return consumeChallenge(key, challenge, revokeEvent(challenge, 'Member left the group'))
    },

    handleGroupMessage(input) {
      const { groupId, senderId, senderName, occurredAt, text } = input
      const rule = activeRule(groupId)
      const binding = bindingFor(groupId, input.binding)
      if (!rule || !binding || input.isOwner || senderId === ownerUserId) return ignoredMessage
      restoreGroup(groupId, binding, rule)
      const at = now()
      const key = challengeKey(binding, groupId, senderId)
      let challenge = synchronizeChallenge(binding, groupId, senderId)
      if (challenge && at >= challenge.expiresAt) {
        void expireChallenge(key, challenge).catch(() => {})
        challenge = undefined
      }
      const expectedCode = challenge && occurredAt >= challenge.occurredAt ? challenge.code : undefined
      const recentTimestamps = rule.burstEnabled && !rule.whitelistUserIds?.includes(senderId) ? trackBurst(JSON.stringify([bindingKey(binding), groupId]), senderId, at, rule.burstMaxMessages) : noTimestamps
      const decision = evaluateGroupMessageGovernance({ rule, senderId, text, isOwner: false, hasPendingChallenge: !!challenge,
        ...(expectedCode === undefined ? {} : { expectedCode }), recentTimestamps, now: at })
      if (decision.kind === 'allow') return ignoredMessage
      if (decision.kind === 'verify_pending') return decision.shortCircuitLlm ? pendingMessage : dryRunPendingMessage
      const subject = { groupId, userId: senderId, ...(senderName === undefined ? {} : { userName: senderName }), occurredAt }
      if (decision.kind === 'verify_passed') {
        const event = makeAudit({ ...subject, occurredAt: at }, 'join_verified', 'verified', rule.dryRun, 'Member completed join verification')
        if (!consumeChallenge(key, challenge!, event)) return ignoredMessage
        const result = { handled: true, shortCircuitLlm: !rule.dryRun, trigger: 'join_verified', outcome: 'verified' } as const
        if (rule.dryRun) return Promise.resolve(result)
        return sendText(input.sendGroupText, '入群验证通过。').then(() => result)
      }
      if (rule.dryRun) {
        recordAudit(binding, subject, decision.trigger, 'dry_run', true, decision.detail)
        return Promise.resolve({ handled: true, shortCircuitLlm: false, trigger: decision.trigger, outcome: 'dry_run' })
      }
      return enforceViolation(input, subject, rule, decision, key, at, binding)
    },

    resolveChallenge(input) {
      const { groupId, userId, challengeId, action } = input
      if (action !== 'allow' && action !== 'cancel') return false
      const rule = activeRule(groupId)
      if (!rule?.joinVerificationEnabled) return false
      const challenge = bindingsFor(groupId).map(binding => synchronizeChallenge(binding, groupId, userId))
        .find(candidate => candidate?.challengeId === challengeId)
      if (!challenge) return false
      const key = challengeKey(challenge.binding, groupId, userId)
      const at = now()
      if (challenge.expiresAt <= at) {
        void expireChallenge(key, challenge).catch(() => {})
        return false
      }
      const event = makeAudit({ ...challenge, occurredAt: at }, 'join_resolved', action === 'allow' ? 'allowed' : 'cancelled',
        challenge.dryRun, action === 'allow' ? 'Owner approved verification' : 'Owner cancelled verification')
      return consumeChallenge(key, challenge, event)
    },

    getStatus(groupId) {
      refreshSettings(false)
      const pendingVerifications: GroupGovernancePendingVerification[] = []
      const events: GroupGovernanceAuditEvent[] = []
      const recent = auditEvents.map((_, index) => auditEvents[(nextAuditIndex - index - 1 + AUDIT_LIMIT) % AUDIT_LIMIT]!)
        .filter(Boolean)
      const groups = settings.rules.map(rule => {
        const { groupId: id, enabled, dryRun, joinVerificationEnabled, burstEnabled, adGuardEnabled, actionMode } = rule
        const bindings = closed ? [] : bindingsFor(id)
        const pending = bindings.flatMap(binding => persistence
          ? persistence.listPending(binding, id).filter(challenge => settings.enabled && enabled &&
            joinVerificationEnabled && challenge.dryRun === dryRun && challenge.expiresAt > now())
          : [...pendingChallenges.values()].filter(challenge => challenge.groupId === id &&
            sameBinding(binding, challenge.binding) && challenge.expiresAt > now()))
        const audit = bindings.flatMap(binding => persistence ? persistence.listAudit(binding, id, now())
          : recent.filter(row => row.event.groupId === id && sameBinding(row.binding, binding)).map(row => row.event))
        if (id === groupId || groupId === undefined) {
          for (const { groupId, userId, userName, occurredAt, expiresAt, challengeId, dryRun } of pending) {
            pendingVerifications.push({ groupId, userId, ...(userName === undefined ? {} : { userName }),
              occurredAt, expiresAt, challengeId, dryRun })
          }
          events.push(...audit)
        }
        return { groupId: id, enabled, dryRun, joinVerificationEnabled, burstEnabled, adGuardEnabled, actionMode,
          pendingVerifications: pending.length, recentTriggerCount: audit.length }
      })
      if (!persistence) {
        const selected = new Set(events.map(event => event.id))
        events.splice(0, events.length, ...recent.map(row => row.event).filter(event => selected.has(event.id)))
      }
      events.sort((left, right) => right.occurredAt - left.occurredAt)
      return { enabled: settings.enabled, groups, events: events.slice(0, AUDIT_LIMIT), pendingVerifications }
    },

    close() {
      closed = true
      engineAbort.abort()
      for (const { timer } of pendingChallenges.values()) {
        if (timer !== undefined) clearTimeout(timer)
      }
      pendingChallenges.clear()
      loadedGroups.clear()
      burstWindows.clear()
      userWarnCooldowns.clear()
      auditEvents.length = 0
      nextAuditIndex = 0
    },
  }
}
