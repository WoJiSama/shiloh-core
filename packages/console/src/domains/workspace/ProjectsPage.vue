<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { CircleCheck, FolderGit2, GitBranch, Plus, RefreshCw } from 'lucide-vue-next'
import { authState } from '../../lib/api'
import { confirmAction } from '../../lib/confirmDialog'
import { RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import { projectPath, projectTag, type ProjectInventory, type SlotRecovery } from './projects'
import '../domain.css'

const { locale, t } = useUiPreferences()
const identity = computed(() => authState.value?.identity)
const canManageWorkspace = computed(() => !identity.value || identity.value.role === 'owner' || identity.value.capabilities.includes('host.workspace'))
const canScan = computed(() => canManageWorkspace.value && (!identity.value || identity.value.role === 'owner' || identity.value.capabilities.includes('host.workspace_scan')))
const canSeeLocalPaths = computed(() => canScan.value && (!identity.value || identity.value.role === 'owner'))
const say = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
type Inventory = Omit<ProjectInventory, 'repositories'> & {
  repositories: (ProjectInventory['repositories'][number] & { status?: string })[]
}
const { data, error, loading, refresh } = useDomainResource<Inventory>(projectPath, projectTag)
const selected = ref('')
const workspace = computed(() => data.value?.workspaces.find(item => item.projectId === selected.value) ?? data.value?.workspaces[0])
const workspaceSlots = computed(() => data.value?.slots.filter(slot => slot.projectId === workspace.value?.projectId) ?? [])
type ProjectTab = 'worktrees' | 'repositories' | 'knowledge'
const selectedTab = ref<ProjectTab>('worktrees')
const activeTab = computed(() => workspace.value ? selectedTab.value : 'repositories')
const tabs = computed(() => [
  { key: 'worktrees', label: say('运行工作树', 'Run worktrees'), count: workspaceSlots.value.length },
  { key: 'repositories', label: say('代码仓库', 'Repositories'), count: data.value?.repositories.length ?? 0 },
  { key: 'knowledge', label: say('项目知识与提案', 'Knowledge and proposals'), count: review.value?.proposals.length },
] as const)
function changeTab(event: KeyboardEvent) {
  const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
  if (!direction || !workspace.value) return
  event.preventDefault()
  const current = tabs.value.findIndex(tab => tab.key === activeTab.value)
  const index = (current + direction + tabs.value.length) % tabs.value.length
  selectedTab.value = tabs.value[index]!.key
  const nav = event.currentTarget as HTMLElement
  nav.querySelectorAll<HTMLButtonElement>('[role=tab]')[index]?.focus()
}
const busy = ref(false)
const actionError = shallowRef<unknown>()
const dialog = ref<HTMLDialogElement>()
const dialogOpen = ref(false)
const form = reactive({ kind: 'workspace', projectId: '', assetRepositoryId:'', repositoryIds: [] as string[], repositoryId: '', remote: '', basis: '', baseline:'', location: '', confirmed: false })
const candidates = ref<string[]>([])
const canClone = ref(false)
const initSlotId = ref('')
const context = reactive({ rules:'', architecture:'', toolMemory:'', taskContext:'' })
type Proposal = { proposalId: string } & (
  { kind: 'facts'; architecture: string } |
  { kind: 'lesson'; summary: string; criteria: { repositoryId: string; path: string; keywords: string[] } }
)
interface WorkspaceReview { facts?: { architecture: string }; factsRevision: number; proposals: Proposal[] }
const review = shallowRef<WorkspaceReview>()
const reviewError = shallowRef<unknown>()
const reviewLoading = ref(false)
const proposal = reactive({ projectId:'', architecture:'', repositoryId:'', summary:'', path:'', keywords:'' })
const resultNotice = ref('')
let reviewGeneration = 0
async function refreshReview(projectId = workspace.value?.projectId) {
  const current = ++reviewGeneration
  reviewLoading.value = Boolean(projectId)
  reviewError.value = undefined
  if (!projectId || !canManageWorkspace.value) {
    reviewLoading.value = false
    review.value = undefined
    return
  }
  try {
    const result = await post<WorkspaceReview>(projectPath, { action:'listProposals', projectId })
    if (current === reviewGeneration) review.value = result
  } catch (cause) {
    if (current === reviewGeneration) reviewError.value = cause
  } finally {
    if (current === reviewGeneration) reviewLoading.value = false
  }
}
const initialized = ref(false)
watch(() => workspace.value?.projectId, (projectId) => {
  selectedTab.value = 'worktrees'
  initialized.value = false
  review.value = undefined
  resultNotice.value = ''
  void refreshReview(projectId)
}, { immediate:true })
function openProposal(kind: 'facts' | 'lesson') {
  if (!workspace.value) return
  Object.assign(proposal, {
    projectId:workspace.value.projectId, architecture:kind === 'facts' ? review.value?.facts?.architecture ?? '' : '',
    repositoryId:workspace.value.repositoryIds[0] ?? '', summary:'', path:'', keywords:'',
  })
  form.kind = kind
  actionError.value = undefined
  cleanup.value = undefined
  dialogOpen.value = true
  dialog.value?.showModal()
}
async function decideProposal(item: Proposal, decision: 'approve' | 'reject') {
  const confirmed = await confirmAction({
    title: decision === 'approve' ? t('common.approve') : t('common.reject'),
    message: decision === 'approve' ? say('批准此提案？','Approve this proposal?') : say('拒绝此提案？','Reject this proposal?'),
    confirmText: decision === 'approve' ? t('common.approve') : t('common.reject'),
    cancelText: t('common.cancel'),
    danger: decision === 'reject',
  })
  if (!confirmed) return
  return perform(async () => {
    try {
      await post(projectPath, { action:'decideWorkspaceProposal', proposalId:item.proposalId, decision, confirmed:true }, ['experience'])
      resultNotice.value = decision === 'reject' ? say('提案已拒绝。','Proposal rejected.')
        : item.kind === 'facts' ? say('项目事实已更新。','Project facts updated.')
        : say('经验提案已送至经验审核。','The lesson is ready for experience review.')
    } finally { await refreshReview() }
  })
}
async function expireSlots() {
  const confirmed = await confirmAction({
    title: say('清理工作树','Expire worktrees'),
    message: say('按设置的保留期限清理所有项目中符合条件的干净工作树？','Expire eligible clean worktrees across all projects using the configured retention period?'),
    confirmText: t('common.confirm'),
    cancelText: t('common.cancel'),
    danger: true,
  })
  if (!confirmed) return
  return perform(async () => {
    const { expired } = await post<{ expired: string[] }>(projectPath, { action:'expireCleanSlots' }, [projectTag])
    resultNotice.value = expired.length
      ? say(`已清理 ${expired.length} 个工作树。`, `Expired ${expired.length} worktrees.`)
      : say('没有符合清理条件的工作树。','No worktrees were eligible for expiration.')
  })
}
const lines = (text:string) => text.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean).slice(0,12)
function initialize(slotId:string) {
  form.kind = 'initialize'
  initSlotId.value = slotId
  actionError.value = undefined
  initialized.value = false
  Object.assign(context, {rules:'',architecture:'',toolMemory:'',taskContext:''})
  cleanup.value = undefined
  dialogOpen.value = true
  dialog.value?.showModal()
}
interface CleanupPreview {
  slotId: string
  token: string
  files: string[]
  dirty: boolean
  repositories: { repositoryId: string; head: string; changes: string[]; unpushed: boolean }[]
}
const cleanup = shallowRef<CleanupPreview>()
const recovery = shallowRef<SlotRecovery>()
const recoveryDecision = ref<'reconcile' | 'archive'>()
const recoveryConfirmed = ref(false)
const recoverable = (status: string) => [
  'unknown', 'creating', 'quarantined', 'active', 'initializing', 'merging', 'reviewing', 'reassigning', 'expiring', 'cleaning',
].includes(status)

function inspectRecovery(slotId: string) {
  return perform(async () => {
    const result = await post<SlotRecovery>(projectPath, { action: 'inspectSlotRecovery', slotId })
    recovery.value = result
    recoveryDecision.value = undefined
    recoveryConfirmed.value = false
    form.kind = 'recovery'
    dialogOpen.value = true
    if (!dialog.value?.open) dialog.value?.showModal()
  })
}

function closeDialog() {
  if (dialog.value?.open) dialog.value.close()
  dialogOpen.value = false
  actionError.value = undefined
}

function onDialogClose() {
  dialogOpen.value = false
  actionError.value = undefined
}

function open(kind: 'workspace' | 'repository' | 'binding', repositoryId = '', location = '') {
  Object.assign(form, { kind, projectId: '', assetRepositoryId:'', repositoryIds: [], repositoryId, remote: '', basis: '', baseline:'', location, confirmed: false })
  actionError.value = undefined
  candidates.value = []
  canClone.value = false
  initialized.value = false
  cleanup.value = undefined
  dialogOpen.value = true
  dialog.value?.showModal()
}

async function perform(action: () => Promise<void>) {
  if (!canManageWorkspace.value || busy.value) return
  busy.value = true
  actionError.value = undefined
  try { await action() } catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function submit() {
  return perform(async () => {
    if (form.kind === 'workspace') {
      await post(projectPath, { action: 'registerWorkspace', projectId: form.projectId, repositoryIds: form.repositoryIds, ...(form.assetRepositoryId && !form.repositoryIds.includes(form.assetRepositoryId)?{assetRepositoryId:form.assetRepositoryId}:{}) }, [projectTag])
      selected.value = form.projectId
    } else if (form.kind === 'repository') {
      const { repositoryId, remote, basis } = form
      await post(projectPath, { action: 'registerRepository', repositoryId, remote, basis,...(form.baseline?{baseline:form.baseline}:{}) }, [projectTag])
    } else if (form.kind === 'binding') {
      if (!canScan.value) return
      const { repositoryId, location, confirmed } = form
      await post(projectPath, { action: 'bindRepository', repositoryId, location, confirmed }, [projectTag])
    } else if (form.kind === 'facts' || form.kind === 'lesson') {
      const { projectId, architecture, repositoryId, summary, path, keywords } = proposal
      const words = [...new Set(keywords.split(/[,，]/u).map(word => word.trim()).filter(Boolean))]
      if (form.kind === 'lesson' && (!words.length || words.length > 16)) throw { code:'invalid_request' }
      await post(projectPath, form.kind === 'facts'
        ? { action:'proposeProjectFacts', projectId, architecture:architecture.trim() }
        : { action:'proposeRepositoryLesson', projectId, repositoryId, summary:summary.trim(), path:path.trim(), keywords:words })
      if (workspace.value?.projectId === projectId) await refreshReview(projectId)
    } else if (form.kind === 'initialize') {
      const hasContext = Object.values(context).some(value=>value.trim())
      await post(projectPath, {action:'initializeWorkspace',slotId:initSlotId.value,...(hasContext?{context:{
        ...(context.rules.trim()?{rules:context.rules.trim()}:{}),
        ...(context.architecture.trim()?{architecture:context.architecture.trim()}:{}),
        ...(context.toolMemory.trim()?{toolMemory:lines(context.toolMemory)}:{}),
        ...(context.taskContext.trim()?{taskContext:lines(context.taskContext)}:{}),
      }}:{})}, [projectTag])
      initialized.value = true
    } else if (form.kind === 'recovery' && recovery.value) {
      const { slotId, revision, canReconcile, canArchive } = recovery.value
      const decision = recoveryDecision.value
      if (!recoveryConfirmed.value || !decision || (decision === 'archive' ? !canArchive : !canReconcile)) return
      const result = await post<{ status: string }>(projectPath, {
        action: 'applySlotRecovery', slotId, revision, decision, confirmed: true,
      }, [projectTag])
      resultNotice.value = decision === 'archive' ? t('workspace.recoveryArchived') :
        t('workspace.recoveryRestored', { status: slotStatus(result.status) })
    } else if (cleanup.value) {
      const { slotId, token, dirty } = cleanup.value
      const result = await post<{ archive?: string; archiveCreated?: boolean }>(projectPath, {
        action: 'applyCleanup', slotId, token, archive: dirty,
      }, [projectTag])
      resultNotice.value = result.archive && canSeeLocalPaths.value ? t('workspace.cleanupArchivedAt', { path: result.archive }) :
        result.archive || result.archiveCreated ? t('workspace.cleanupArchived') : t('workspace.cleanupRemoved')
    }
    closeDialog()
  })
}

function scan() {
  if (!canScan.value) return
  form.location = ''
  form.confirmed = false
  canClone.value = false
  return perform(async () => {
    const result = await post<{ candidates: string[]; canClone?: boolean } | string[]>(projectPath, { action: 'scanRepository', repositoryId: form.repositoryId })
    candidates.value = Array.isArray(result) ? result : result.candidates
    canClone.value = !Array.isArray(result) && result.canClone === true
  })
}

async function clone(repositoryId: string) {
  if (canScan.value && !canClone.value) return
  const confirmed = await confirmAction({
    title: say('克隆远程仓库','Clone repository'),
    message: say('确认将此远程仓库克隆到托管缓存？','Clone this remote repository into the managed cache?'),
    confirmText: t('common.confirm'),
    cancelText: t('common.cancel'),
  })
  if (!confirmed) return
  return perform(async()=>{
    await post(projectPath,{action:'cloneRepository',repositoryId,confirmed:true},[projectTag])
    closeDialog()
  })
}
function preview(slotId: string) {
  return perform(async () => {
    const result = await post<CleanupPreview>(projectPath, { action: 'previewCleanup', slotId })
    cleanup.value = result
    form.kind = 'cleanup'
    dialogOpen.value = true
    dialog.value?.showModal()
  })
}

function slotStatus(status:string) {
  const labels:Record<string,string> = {
    idle:say('可用','Available'), dirty:say('包含改动','Has changes'), archived:say('已归档','Archived'),
    creating:t('workspace.recoveryCreating'), initializing:say('正在装配','Initializing'),
    unknown:t('workspace.recoveryUnknown'), quarantined:t('workspace.recoveryQuarantined'),
    active:say('运行中','Active'), merging:say('正在合并','Merging'), reviewing:say('正在审查','Reviewing'),
    reassigning:say('正在重新分配','Reassigning'), expiring:say('正在处理过期工作区','Expiring'),
    cleaning:say('正在清理','Cleaning'),
  }
  return labels[status]??say('正在处理','In progress')
}
const dialogTitle = computed(() => ({
  workspace: say('新建项目组', 'New project workspace'),
  repository: say('登记代码仓库', 'Register repository'),
  binding: say('绑定本地仓库', 'Bind local repository'),
  initialize:say('装配工作空间上下文','Initialize workspace context'),
  facts:say('提出项目事实','Propose project facts'),
  lesson:say('提出仓库经验','Propose repository lesson'),
  cleanup: say('检查工作树清理范围', 'Review worktree cleanup'),
  recovery: t('workspace.recoveryTitle'),
})[form.kind])
const dialogSubmitText = computed(() => {
  if (form.kind === 'facts' || form.kind === 'lesson') return say('提交审核', 'Submit for review')
  if (form.kind === 'recovery') return t('common.confirm')
  if (form.kind === 'cleanup') return t(cleanup.value?.dirty ? 'workspace.cleanupArchiveConfirm' : 'workspace.cleanupCleanConfirm')
  return t('common.save')
})
</script>

<template>
  <section class="domain" data-testid="project-workspaces">
    <header class="domain-header">
      <div><h1>{{ t('workbench.projects') }}</h1><p>{{ say('将多个代码仓库绑定到项目。运行时可为各仓库创建独立工作树。', 'Group repositories into a project. Runs can prepare a separate worktree for each repository.') }}</p></div>
      <div class="domain-actions">
        <button class="domain-button" type="button" @click="refresh(); refreshReview()"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <button class="domain-button" data-tone="brand" type="button" v-if="canManageWorkspace" data-testid="project-new" :disabled="!data" @click="open('workspace')"><Plus :size="15" />{{ say('新建项目组', 'New workspace') }}</button>
      </div>
    </header>
    <p v-if="error || actionError && !dialogOpen" class="domain-error" role="alert">{{ publicError(locale, error ?? actionError) }}</p>
    <p v-if="resultNotice" role="status" class="domain-muted">{{ resultNotice }}</p>
    <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
    <div class="domain-columns project-layout">
      <aside class="project-directory">
        <h2 class="wb-section-title">{{ say('项目组', 'Project workspaces') }} <span class="wb-tab-count">{{ data?.workspaces.length ?? 0 }}</span></h2>
        <p v-if="data && !data.workspaces.length" class="domain-empty">{{ t('common.empty') }}</p>
        <button v-for="item in data?.workspaces" :key="item.projectId" type="button" class="domain-list-item project-list-item"
          :aria-pressed="workspace?.projectId === item.projectId" :disabled="busy" @click="selected = item.projectId">
          <span class="domain-row domain-wrap"><FolderGit2 :size="16" />{{ item.projectId }}</span><span class="domain-badge">{{ item.repositoryIds.length }}</span>
        </button>
      </aside>
      <div class="domain-stack project-main">
        <header v-if="workspace" class="wb-status-bar" data-testid="project-details">
          <div class="wb-status-bar-main">
            <FolderGit2 :size="16" aria-hidden="true" /><strong class="domain-wrap">{{ workspace.projectId }}</strong>
            <span class="domain-wrap">{{ workspace.repositoryIds.join(' · ') }}</span>
            <span v-if="workspace.assetRepositoryId" class="domain-muted domain-wrap">{{ say('上下文仓库', 'Context repository') }} · {{ workspace.assetRepositoryId }}</span>
          </div>
          <RouterLink class="domain-button" :to="{path:'/workspace',query:{projectId:workspace.projectId}}">{{ t('nav.workspace') }}</RouterLink>
        </header>
        <p v-else-if="data" class="wb-status-bar">{{ say('先登记并绑定仓库，再创建项目组。', 'Register and bind a repository, then create a workspace.') }}</p>
        <nav class="wb-tabs" role="tablist" :aria-label="t('workbench.projects')" @keydown="changeTab">
          <button v-for="tab in tabs" :key="tab.key" :id="'project-tab-' + tab.key" type="button"
            class="wb-tab" role="tab" :aria-selected="activeTab === tab.key" aria-controls="project-content"
            :tabindex="activeTab === tab.key ? 0 : -1" :disabled="!workspace && tab.key !== 'repositories'"
            @click="selectedTab = tab.key">
            {{ tab.label }}<span v-if="tab.count !== undefined" class="wb-tab-count">{{ tab.count }}</span>
          </button>
        </nav>
        <div id="project-content" role="tabpanel" :aria-labelledby="'project-tab-' + activeTab">
          <article v-if="workspace && activeTab === 'worktrees'" class="domain-stack">
            <p v-if="initialized" role="status">{{ say('已装配工作空间上下文。','Workspace context initialized.') }}</p>
            <div class="wb-toolbar">
              <h3 class="wb-section-title">{{ say('当前项目', 'Current project') }}</h3>
              <button v-if="canManageWorkspace && data?.slots.some(slot => slot.status==='idle' && !slot.childId)" class="domain-button" type="button" :disabled="busy" @click="expireSlots">
                {{ say('清理所有项目的过期干净工作树','Expire clean worktrees across all projects') }}
              </button>
            </div>
            <p v-if="!workspaceSlots.length" class="domain-empty">{{ say('此项目暂无运行工作树。', 'This project has no run worktrees yet.') }}</p>
            <div v-else class="project-grid">
              <details v-for="slot in workspaceSlots" :key="slot.slotId" class="domain-details">
                <summary class="domain-wrap">{{ slot.childId ?? slot.runId }} <span class="domain-badge" :data-tone="recoverable(slot.status) ? 'warn' : undefined">{{ slotStatus(slot.status) }}</span></summary>
                <div class="domain-stack slot-detail">
                  <RouterLink class="domain-button" :to="{path:'/tasks',query:{view:'workflows',runId:slot.runId}}">{{ say('查看运行', 'View run') }}</RouterLink>
                  <p v-if="recoverable(slot.status)" class="domain-muted">{{ t('workspace.recoveryHint') }}</p>
                  <p v-if="slot.archivedInPlace" class="domain-muted">{{ t('workspace.recoveryArchived') }}<template v-if="canSeeLocalPaths && slot.root"> · <code class="domain-wrap">{{ slot.root }}</code></template></p>
                  <div v-for="repository in slot.repositories" :key="repository.repositoryId" class="domain-wrap">{{ repository.repositoryId }} · {{ repository.branch }}<template v-if="canSeeLocalPaths && repository.root"> · {{ repository.root }}</template></div>
                  <button v-if="canManageWorkspace && recoverable(slot.status)" class="domain-button" type="button" :disabled="busy" @click="inspectRecovery(slot.slotId)">{{ t('workspace.recoveryInspect') }}</button>
                  <button v-if="canManageWorkspace && ['idle','dirty'].includes(slot.status) && !slot.initialized" class="domain-button" type="button" :disabled="busy" @click="initialize(slot.slotId)">{{ say('装配上下文', 'Initialize context') }}</button>
                  <button v-if="canManageWorkspace && ['idle','dirty'].includes(slot.status)" class="domain-button" type="button" :disabled="busy" @click="preview(slot.slotId)">{{ say('预览清理', 'Preview cleanup') }}</button>
                </div>
              </details>
            </div>
          </article>
          <article v-else-if="workspace && activeTab === 'knowledge'" class="domain-stack" data-testid="project-proposals">
            <header class="wb-toolbar">
              <h2 class="wb-section-title">{{ say('项目知识与提案','Project knowledge and proposals') }}</h2>
              <div class="domain-actions">
                <button type="button" class="domain-button" :disabled="busy" v-if="canManageWorkspace" @click="openProposal('facts')">{{ say('提出项目事实','Propose project facts') }}</button>
                <button type="button" class="domain-button" :disabled="busy" v-if="canManageWorkspace" @click="openProposal('lesson')">{{ say('提出仓库经验','Propose repository lesson') }}</button>
              </div>
            </header>
            <details v-if="review?.facts" class="domain-details">
              <summary>{{ say('已批准的项目事实','Approved project facts') }} · {{ review.factsRevision }}</summary>
              <RawContent :text="review.facts.architecture" />
            </details>
            <p v-if="reviewError" class="domain-error" role="alert">{{ publicError(locale,reviewError) }}</p>
            <p v-else-if="reviewLoading" class="domain-muted" role="status">{{ t('common.loading') }}</p>
            <p v-else-if="!review?.proposals.length" class="domain-muted">{{ say('没有待审核提案。','No proposals await review.') }}</p>
            <div v-for="item in review?.proposals" :key="item.proposalId" class="domain-details domain-stack">
              <h3>{{ item.kind === 'facts' ? say('项目事实','Project facts') : say('仓库经验','Repository lesson') }}</h3>
              <RawContent v-if="item.kind==='facts'" :text="item.architecture" />
              <template v-else>
                <p class="domain-muted domain-wrap">{{ item.criteria.repositoryId }} · {{ item.criteria.path }} · {{ item.criteria.keywords.join(', ') }}</p>
                <RawContent :text="item.summary" />
              </template>
              <div class="domain-actions">
                <button class="domain-button" data-tone="brand" type="button" :disabled="busy" v-if="canManageWorkspace" @click="decideProposal(item,'approve')">{{ t('common.approve') }}</button>
                <button class="domain-button" type="button" :disabled="busy" v-if="canManageWorkspace" @click="decideProposal(item,'reject')">{{ t('common.reject') }}</button>
              </div>
            </div>
          </article>
          <article v-else class="domain-stack">
            <header class="wb-toolbar">
              <h2 class="wb-section-title">{{ say('全部可用仓库', 'All available repositories') }}</h2>
              <button class="domain-button" type="button" v-if="canManageWorkspace" data-testid="project-register-repository" :disabled="!data" @click="open('repository')"><Plus :size="14" />{{ say('登记仓库', 'Register repository') }}</button>
            </header>
            <p v-if="data && !data.repositories.length" class="domain-empty">{{ t('common.empty') }}</p>
            <div v-else class="project-grid">
              <div v-for="repository in data?.repositories" :key="repository.repositoryId" :data-repository-id="repository.repositoryId" class="repository-row">
                <div class="domain-stack">
                  <strong class="domain-row domain-wrap"><GitBranch :size="14" />{{ repository.repositoryId }}
                    <span v-if="workspace?.repositoryIds.includes(repository.repositoryId)" class="domain-badge" data-tone="brand">{{ say('当前项目', 'In this project') }}</span>
                  </strong>
                  <span class="domain-muted domain-wrap">{{ repository.remote }} · {{ repository.baseline??repository.basis }}</span>
                  <span v-if="canSeeLocalPaths && repository.location" class="domain-row domain-wrap"><CircleCheck :size="14" />{{ repository.location }}</span>
                </div>
                <button v-if="canScan" class="domain-button" type="button" data-testid="project-bind" @click="open('binding', repository.repositoryId, canSeeLocalPaths ? repository.location : undefined)">{{ say('绑定本地仓库', 'Bind local checkout') }}</button>
                <button v-else-if="canManageWorkspace && repository.status === 'registered'" class="domain-button" type="button" data-testid="project-clone" :disabled="busy" @click="clone(repository.repositoryId)">{{ say('克隆到托管缓存', 'Clone to managed cache') }}</button>
              </div>
            </div>
          </article>
        </div>
      </div>
    </div>
    <dialog ref="dialog" class="domain-dialog project-dialog" :aria-label="dialogTitle" @close="onDialogClose" @cancel="onDialogClose">
      <form class="domain-section" @submit.prevent="submit">
        <h2>{{ dialogTitle }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <template v-if="form.kind === 'workspace'">
          <label class="domain-field">{{ say('项目标识', 'Project ID') }}<input v-model.trim="form.projectId" data-testid="project-id" class="domain-input" required maxlength="96" /></label>
          <fieldset class="domain-stack">
            <legend>{{ say('选择代码仓库', 'Select repositories') }}</legend>
            <label v-for="item in data?.repositories" :key="item.repositoryId"><input v-model="form.repositoryIds" type="checkbox" :value="item.repositoryId" /> {{ item.repositoryId }}</label>
            <p v-if="!data?.repositories.length" class="domain-muted">{{ say('先登记一个代码仓库。', 'Register a repository first.') }}</p>
          </fieldset>
          <label class="domain-field">{{ say('上下文仓库（可选）','Context repository (optional)') }}
            <select v-model="form.assetRepositoryId" class="domain-input">
              <option value="">{{ say('无','None') }}</option>
              <option v-for="item in data?.repositories" :key="item.repositoryId" :value="item.repositoryId"
                :disabled="form.repositoryIds.includes(item.repositoryId)">{{ item.repositoryId }}</option>
            </select>
          </label>
        </template>
        <template v-else-if="form.kind === 'repository'">
          <label class="domain-field">{{ say('仓库标识', 'Repository ID') }}<input v-model.trim="form.repositoryId" data-testid="project-repo-id" class="domain-input" required maxlength="96" /></label>
          <label class="domain-field">{{ say('远程地址', 'Remote URL') }}<input v-model.trim="form.remote" data-testid="project-remote" class="domain-input" required maxlength="2048" /></label>
          <label class="domain-field">{{ say('默认基线分支', 'Default base branch') }}<input v-model.trim="form.baseline" data-testid="project-baseline" class="domain-input" :required="!form.basis" maxlength="96" /></label>
          <label class="domain-field">{{ say('固定基准提交（可选）', 'Pinned commit (optional)') }}<input v-model.trim="form.basis" data-testid="project-basis" class="domain-input" :required="!form.baseline" pattern="[a-f0-9]{40,64}" maxlength="64" /></label>
        </template>
        <template v-else-if="canScan && form.kind === 'binding'">
          <div class="domain-row domain-split"><strong>{{ form.repositoryId }}</strong><button class="domain-button" type="button" data-testid="project-scan" :disabled="busy" @click="scan">{{ say('查找本地仓库', 'Find local checkout') }}</button></div>
          <label v-if="canSeeLocalPaths" class="domain-field">{{ say('本地路径', 'Local path') }}<input v-model.trim="form.location" data-testid="project-location" class="domain-input" list="checkout-candidates" required @input="form.confirmed = false" /></label>
          <label v-else class="domain-field">{{ say('本地仓库', 'Local checkout') }}
            <select v-model="form.location" class="domain-input" required @change="form.confirmed = false">
              <option value="">{{ say('请选择扫描结果', 'Select a scan result') }}</option>
              <option v-for="(candidate, index) in candidates" :key="candidate" :value="candidate">{{ say(`候选仓库 ${index + 1}`, `Checkout ${index + 1}`) }}</option>
            </select>
          </label>
          <button v-if="canClone" class="domain-button" type="button" data-testid="project-clone" :disabled="busy" @click="clone(form.repositoryId)">{{ say('克隆到托管缓存', 'Clone to managed cache') }}</button>
          <datalist v-if="canSeeLocalPaths" id="checkout-candidates"><option v-for="location in candidates" :key="location" :value="location" /></datalist>
          <label><input v-model="form.confirmed" type="checkbox" data-testid="project-confirm-binding" required /> {{ say('确认绑定此仓库', 'Confirm binding to this checkout') }}</label>
        </template>
        <template v-else-if="form.kind==='facts'">
          <label class="domain-field">{{ say('项目架构','Project architecture') }}<textarea v-model.trim="proposal.architecture" class="domain-input" required rows="6" maxlength="5400" /></label>
        </template>
        <template v-else-if="form.kind==='lesson'">
          <label class="domain-field">{{ say('仓库','Repository') }}
            <select v-model="proposal.repositoryId" class="domain-input" required>
              <option v-for="id in workspace?.repositoryIds" :key="id" :value="id">{{ id }}</option>
            </select>
          </label>
          <label class="domain-field">{{ say('相对路径','Repository-relative path') }}<input v-model.trim="proposal.path" class="domain-input" required maxlength="400" /></label>
          <label class="domain-field">{{ say('关键词（用逗号分隔）','Keywords (comma separated)') }}<input v-model.trim="proposal.keywords" class="domain-input" required maxlength="1024" /></label>
          <label class="domain-field">{{ say('经验摘要','Lesson summary') }}<textarea v-model.trim="proposal.summary" class="domain-input" required maxlength="1200" rows="4" /></label>
        </template>
        <template v-else-if="form.kind === 'initialize'">
          <label class="domain-field">{{ say('已审阅的规则', 'Reviewed rules') }}<textarea v-model="context.rules" class="domain-input" rows="2" maxlength="2000" /></label>
          <label class="domain-field">{{ say('项目架构', 'Project architecture') }}<textarea v-model="context.architecture" class="domain-input" rows="2" maxlength="2000" /></label>
          <label class="domain-field">{{ say('工具经验（每行一条）', 'Tool observations (one per line)') }}<textarea v-model="context.toolMemory" class="domain-input" rows="2" maxlength="2000" /></label>
          <label class="domain-field">{{ say('任务背景（每行一条）', 'Task context (one per line)') }}<textarea v-model="context.taskContext" class="domain-input" rows="2" maxlength="2000" /></label>
        </template>
        <template v-else-if="form.kind === 'recovery' && recovery">
          <p>{{ t('workspace.recoveryRun', { run: recovery.runId }) }} · {{ slotStatus(recovery.status) }}</p>
          <p v-if="canSeeLocalPaths && recovery.root" class="domain-wrap"><code>{{ recovery.root }}</code></p>
          <p>{{ t(recovery.dirty === null ? 'workspace.recoveryIncomplete' : recovery.dirty ? 'workspace.recoveryDirty' : 'workspace.recoveryClean') }}</p>
          <ul v-if="recovery.issues.length" class="cleanup-files">
            <li v-for="issue in recovery.issues" :key="issue">{{ t(`workspace.recoveryIssue.${issue}`) }}</li>
          </ul>
          <div v-for="repository in recovery.repositories" :key="repository.repositoryId" class="domain-stack">
            <strong>{{ repository.repositoryId }}<template v-if="repository.head"> · <code>{{ repository.head.slice(0, 12) }}</code></template></strong>
            <p v-if="repository.issue">{{ t(`workspace.recoveryIssue.${repository.issue}`) }}</p>
            <template v-else>
              <p>{{ t('workspace.recoveryChanges', { count: repository.changeCount ?? 0 }) }}</p>
              <p v-if="repository.unpushed">{{ t('workspace.recoveryUnpushed') }}</p>
              <ul v-if="repository.changes?.length" class="cleanup-files"><li v-for="change in repository.changes" :key="change"><code>{{ change }}</code></li></ul>
            </template>
          </div>
          <p v-if="recovery.fileCount">{{ t('workspace.recoveryExtraFiles', { count: recovery.fileCount }) }}</p>
          <ul v-if="recovery.files.length" class="cleanup-files"><li v-for="file in recovery.files" :key="file"><code>{{ file }}</code></li></ul>
          <p v-if="!recovery.canReconcile && !recovery.canArchive" class="domain-muted">{{ t('workspace.recoveryBlocked') }}</p>
          <fieldset v-else class="domain-stack">
            <legend>{{ t('workspace.recoveryAction') }}</legend>
            <label v-if="recovery.canReconcile"><input v-model="recoveryDecision" type="radio" value="reconcile" @change="recoveryConfirmed = false" /> {{ t('workspace.recoveryReconcile') }}</label>
            <label v-if="recovery.canArchive"><input v-model="recoveryDecision" type="radio" value="archive" @change="recoveryConfirmed = false" /> {{ t('workspace.recoveryArchive') }}</label>
            <p v-if="recoveryDecision" class="domain-muted">{{ t(recoveryDecision === 'archive' ? 'workspace.recoveryArchiveHint' : 'workspace.recoveryReconcileHint') }}</p>
            <label v-if="recoveryDecision"><input v-model="recoveryConfirmed" type="checkbox" /> {{ t('workspace.recoveryConfirm') }}</label>
          </fieldset>
        </template>
        <template v-else-if="cleanup">
          <p>{{ t(cleanup.dirty ? 'workspace.recoveryDirty' : 'workspace.recoveryClean') }}</p>
          <div v-for="repository in cleanup.repositories" :key="repository.repositoryId" class="domain-stack">
            <strong>{{ repository.repositoryId }}</strong>
            <span v-if="repository.unpushed">{{ say('包含尚未合并的提交', 'Includes commits outside the base') }}</span>
            <ul v-if="repository.changes.length" class="cleanup-files"><li v-for="file in repository.changes" :key="file">{{ file }}</li></ul>
          </div>
          <ul v-if="cleanup.files.length" class="cleanup-files"><li v-for="file in cleanup.files" :key="file">{{ file }}</li></ul>
          <p class="domain-muted">{{ t(cleanup.dirty ? 'workspace.cleanupArchiveHint' : 'workspace.cleanupCleanHint') }}</p>
        </template>
        <div class="domain-actions">
          <button v-if="form.kind === 'recovery' && recovery" class="domain-button" type="button" :disabled="busy" @click="inspectRecovery(recovery.slotId)">{{ t('common.refresh') }}</button>
          <button class="domain-button" data-tone="brand" type="submit" data-testid="project-submit" :disabled="busy || form.kind === 'workspace' && !form.repositoryIds.length || form.kind === 'recovery' && !recoveryConfirmed">{{ dialogSubmitText }}</button>
          <button class="domain-button" type="button" @click="closeDialog">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.project-directory { display: grid; gap: 4px; min-width: 0; padding: 8px; border: 1px solid var(--sh-border); background: var(--sh-card); border-radius: var(--sh-radius); }
.project-directory h2 { padding: 4px 6px 8px; }
.project-directory .domain-empty { padding: 12px; }
.project-main > *, .project-grid > *, .project-list-item > * { min-width: 0; }
.project-main .wb-status-bar-main { flex: 1 1 240px; min-width: 0; }
.project-main .wb-tab:disabled { opacity: .6; }
.project-main .wb-tab { max-width: 100%; white-space: normal; text-align: start; }
.project-grid { display: grid; gap: 8px; align-items: start; grid-template-columns: repeat(auto-fill,minmax(min(100%,340px),1fr)); }
.project-grid .domain-row { flex-wrap: wrap; }
.project-grid .domain-button { max-width: 100%; white-space: normal; }
.project-list-item,.repository-row { display:flex; align-items:center; justify-content:space-between; gap:10px; }
.repository-row { flex-wrap:wrap; border:1px solid var(--sh-border); border-radius:var(--sh-radius-md); padding:12px; background:var(--sh-card); }
.repository-row > div { min-width:0; }
.slot-detail { padding-top:8px; }
.project-dialog { width:min(530px,calc(100% - 30px)); }
.project-dialog fieldset { min-width:0; overflow-wrap:anywhere; border:1px solid var(--sh-border); border-radius:8px; }
@media (max-width: 768px) {
  .project-directory { max-height: 190px; overflow: auto; }
  .project-main .wb-tab { padding-inline: 7px; font-size: 12px; }
}
.cleanup-files { max-height:180px; overflow:auto; overflow-wrap:anywhere; }
</style>
