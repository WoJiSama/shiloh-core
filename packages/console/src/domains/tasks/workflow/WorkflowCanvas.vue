<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowPort, WorkflowRun, WorkflowVerdict } from '../../../../../core/contracts/workflows.js'
import type { TaskWorkflowProgress } from '../../../../../core/contracts/businessTasks.js'
import { anchor, curve, firstLaneY, inside, laneWidth, laneX, layoutGraph, nearestPort, returnCurve, sides, size, snapDistance, snapGrid } from './canvasGeometry'
import type { Point } from './canvasGeometry'

const props = defineProps<{ graph: WorkflowGraph; selected: string; running: boolean; run?: WorkflowRun | undefined;
  taskProgress?: TaskWorkflowProgress | null; en: boolean; dark: boolean }>()
const emit = defineEmits<{ change: [graph: WorkflowGraph]; select: [id: string]; watch: [nodeId: string]; lane: [id: string]; reorderLane: [id:string, index:number] }>()
type Attachment = { nodeId: string; port: WorkflowPort }
type Snap = Attachment & { point: Point }
type Wire = { kind: 'wire'; anchor: Attachment; when?: WorkflowVerdict; edge?: WorkflowEdge; endpoint?: 'from' | 'to' }
type Gesture = Wire | { kind: 'pan' | 'move'; nodeId?: string; initial: Point }

const stage = ref<HTMLElement>()
const transform = ref({ x: 32, y: 32, zoom: 1 })
const moving = shallowRef<{ nodeId: string; point: Point }>()
const draft = shallowRef<{ wire: Wire; point: Point; snap?: Snap }>()
const grabbed = ref(false)
const draggedLane = ref('')
let active: { pointer: number; start: Point; gesture: Gesture; moved: boolean } | undefined
let frame = 0
let latest: PointerEvent | undefined
let suppress = false
let resize: ResizeObserver | undefined

const tr = (zh: string, en: string) => props.en ? en : zh
const lanes = computed(() => props.graph.version === 2 ? props.graph.lanes ?? [] : [])
const laneIndexes = computed(() => new Map(lanes.value.map((lane, index) => [lane.id, index])))
const cards = computed(() => props.graph.nodes.map((node, index) => ({
  node, box: {
    ...(moving.value?.nodeId === node.id ? moving.value.point : { x: lanes.value.length ? laneX(laneIndexes.value.get(node.laneId ?? '') ?? 0, node.kind) : node.x ?? 48 + index * 256,
      y: lanes.value.length ? Math.max(firstLaneY, node.y ?? firstLaneY + index * 125) : node.y ?? 64 }),
    ...size(node.kind),
  },
})))
const laneHeight = computed(() => Math.max(470, ...cards.value.map(({ box }) => box.y + box.height + 35)))
const boxes = computed(() => new Map(cards.value.map(({ node, box }) => [node.id, box])))
const nodes = computed(() => new Map(props.graph.nodes.map(node => [node.id, node])))
const steps = computed(() => new Map((props.run?.steps ?? []).filter(step=>!step.childId && !step.resolution).map(step => [step.nodeId, step])))
const taskActive = computed(() => new Map(props.taskProgress?.lanes.flatMap(lane => lane.active.map(node => [node.nodeId, node.state]))))
const taskCompleted = computed(() => new Set(props.taskProgress?.lanes.flatMap(lane => lane.completedNodeIds)))
const taskTraversed = computed(() => new Set(props.taskProgress?.traversedEdgeIds))
const frozenNode = (id: string) => taskActive.value.has(id) || taskCompleted.value.has(id)
const port = (side: WorkflowPort['side']): WorkflowPort => ({ side, offset: 0.5 })

function attachments(edge: WorkflowEdge) {
  const from = boxes.value.get(edge.from), to = boxes.value.get(edge.to)
  if (!from || !to) return
  const sameColumn = Math.abs(from.x - to.x) < 100
  const down = to.y > from.y
  const vertical = edge.from !== edge.to && sameColumn && Math.abs(from.y - to.y) > 120
  const columnReturn = edge.when === 'FAIL' && lanes.value.length > 0 && sameColumn && !down && edge.from !== edge.to
  const rowReturn = edge.when === 'FAIL' && (lanes.value.length ? to.y <= from.y && !sameColumn : to.x < from.x && Math.abs(to.y - from.y) < 100)
  return {
    from: { nodeId: edge.from, port: edge.fromPort ?? port(columnReturn ? 'right' : rowReturn ? 'top' : vertical ? down ? 'bottom' : 'top' : from.x <= to.x ? 'right' : 'left') },
    to: { nodeId: edge.to, port: edge.toPort ?? port(columnReturn ? 'right' : edge.from === edge.to || rowReturn ? 'top' : vertical ? down ? 'top' : 'bottom' : from.x <= to.x ? 'left' : 'right') },
  }
}

function draw(from: Attachment, to: Attachment, returnEdge = false) {
  const a = boxes.value.get(from.nodeId), b = boxes.value.get(to.nodeId)
  if (!a || !b) return
  const start = anchor(a, from.port), end = anchor(b, to.port)
  if (returnEdge && lanes.value.length && from.nodeId !== to.nodeId && from.port.side === 'right' && to.port.side === 'right') {
    const outside = Math.max(start.x, end.x) + 34
    const x = (start.x + end.x + 6 * outside) / 8
    const y = (start.y + end.y) / 2
    return { start, end, midpoint:{ x, y }, path:`M ${start.x} ${start.y} C ${outside} ${start.y}, ${outside} ${end.y}, ${end.x} ${end.y}` }
  }
  if (returnEdge && from.nodeId !== to.nodeId && from.port.side === 'top' && to.port.side === 'top') {
    const relevant = cards.value.map(item => item.box).filter(box => box.x < Math.max(start.x, end.x) &&
      box.x + box.width > Math.min(start.x, end.x) && Math.abs(box.y - a.y) < 120)
    return { start, end, ...returnCurve(start, end, Math.min(start.y, end.y, ...relevant.map(box => box.y)) - 52) }
  }
  return { start, end, ...curve(start, end, from.port.side, to.port.side, from.nodeId === to.nodeId ? a : undefined) }
}

const edges = computed(() => props.graph.edges.flatMap(edge => {
  const points = attachments(edge)
  const line = points && draw(points.from, points.to, edge.when === 'FAIL')
  return line ? [{ edge, ...line }] : []
}))
function taken(edge: WorkflowEdge) {
  if (props.taskProgress) return taskTraversed.value.has(edge.id)
  if (!props.running) return false
  const step = steps.value.get(edge.from)
  if (step?.state !== 'SUCCEEDED') return false
  if (edge.when) return edge.when === step.verdict
  if (edge.from === edge.to) return !!props.run?.loopCounts[edge.id]
  return true
}
const selectedEdge = computed(() => edges.value.find(item => item.edge.id === props.selected))
const draftLine = computed(() => {
  const drag = draft.value
  if (!drag) return
  const { wire, point, snap } = drag
  if (snap) return wire.endpoint === 'from' ? draw(snap, wire.anchor) : draw(wire.anchor, snap)
  const box = boxes.value.get(wire.anchor.nodeId)
  if (!box) return
  const start = anchor(box, wire.anchor.port)
  const side = point.x >= start.x ? 'left' : 'right'
  return wire.endpoint === 'from' ? curve(point, start, side, wire.anchor.port.side) : curve(start, point, wire.anchor.port.side, side)
})

function ports(node: WorkflowNode) {
  const result: { name: string; port: WorkflowPort; when?: WorkflowVerdict }[] =
    sides.map(side => ({ name: side, port: port(side), when: node.kind === 'if' ? 'PASS' : undefined }))
  if (node.kind === 'if') {
    result.push({ name: 'fail', port: { side: 'right', offset: 0.78 }, when: 'FAIL' })
    result.push({ name: 'inconclusive', port: { side: 'bottom', offset: 0.75 }, when: 'INCONCLUSIVE' })
  }
  return result
}

function screen(event: MouseEvent): Point {
  const bounds = stage.value!.getBoundingClientRect()
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }
}

function zoomTo(next: number, point?: Point) {
  if (!stage.value || active) return
  const zoom = Math.min(2.5, Math.max(0.12, next))
  const p = point ?? { x: stage.value.clientWidth / 2, y: stage.value.clientHeight / 2 }
  const old = transform.value
  transform.value = { zoom, x: p.x - (p.x - old.x) * zoom / old.zoom, y: p.y - (p.y - old.y) * zoom / old.zoom }
}

function wheel(event: WheelEvent) {
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
  zoomTo(transform.value.zoom * Math.exp(-event.deltaY * multiplier * 0.0016), screen(event))
}

function fit() {
  const rects = cards.value.map(item => item.box)
  if (lanes.value.length) rects.push({ x: 0, y: 0, width: laneWidth * lanes.value.length, height: laneHeight.value })
  if (!stage.value || !rects.length) return
  const left = Math.min(...rects.map(rect => rect.x)) - 42
  const top = Math.min(...rects.map(rect => rect.y)) - 42
  const right = Math.max(...rects.map(rect => rect.x + rect.width)) + 42
  const bottom = Math.max(...rects.map(rect => rect.y + rect.height)) + 42
  const { clientWidth: width, clientHeight: height } = stage.value
  if (!width || !height) return
  const zoom = Math.min(1, width / (right - left), height / (bottom - top))
  transform.value = { zoom, x: (width - zoom * (left + right)) / 2, y: (height - zoom * (top + bottom)) / 2 }
}

async function layout() {
  if (props.running || props.taskProgress) return
  emit('change', layoutGraph(props.graph))
  await nextTick()
  fit()
}
const zoomIn = () => zoomTo(transform.value.zoom * 1.18)
const zoomOut = () => zoomTo(transform.value.zoom / 1.18)
defineExpose({ fit, layout, zoomIn, zoomOut, cancel })

function begin(event: PointerEvent, gesture: Gesture) {
  if (active || event.button !== 0 || (props.running && gesture.kind !== 'pan')) return
  if (gesture.kind === 'move' && gesture.nodeId && frozenNode(gesture.nodeId)) return
  if (gesture.kind === 'wire' && gesture.edge && taskTraversed.value.has(gesture.edge.id)) return
  active = { pointer: event.pointerId, start: screen(event), gesture, moved: false }
  if (gesture.kind === 'pan') grabbed.value = true
}

function beginPan(event: PointerEvent) {
  if ((event.target as Element).closest('[data-node-id],[data-edge-id],[data-handle]')) return
  begin(event, { kind: 'pan', initial: transform.value })
}

function beginHandle(event: PointerEvent, edge: WorkflowEdge, endpoint: 'from' | 'to') {
  const points = attachments(edge)
  if (points) begin(event, { kind: 'wire', edge, endpoint, anchor: points[endpoint === 'from' ? 'to' : 'from'] })
}

function magnetic(wire: Wire, point: Point): Snap | undefined {
  let best: (Snap & { distance: number; over: boolean }) | undefined
  for (const { node, box } of cards.value) {
    const candidate = nearestPort(box, point)
    const over = inside(box, point)
    if (!over && candidate.distance * transform.value.zoom > snapDistance) continue
    if (!wire.edge && wire.anchor.nodeId === node.id && candidate.port.side === wire.anchor.port.side) continue
    if (!best || (over && !best.over) || (over === best.over && candidate.distance < best.distance)) {
      best = { ...candidate, over, nodeId: node.id }
    }
  }
  return best
}

function update(event: PointerEvent) {
  if (!active || event.pointerId !== active.pointer) return
  const point = screen(event)
  const dx = point.x - active.start.x, dy = point.y - active.start.y
  if (!active.moved && Math.hypot(dx, dy) < 4) return
  active.moved = true
  const { gesture } = active
  const { x, y, zoom } = transform.value
  if (gesture.kind === 'wire') {
    const world = { x: (point.x - x) / zoom, y: (point.y - y) / zoom }
    draft.value = { wire: gesture, point: world, snap: magnetic(gesture, world) }
  } else if (gesture.kind === 'move' && gesture.nodeId) {
    moving.value = { nodeId: gesture.nodeId, point: { x: gesture.initial.x + dx / zoom, y: gesture.initial.y + dy / zoom } }
  } else transform.value = { zoom, x: gesture.initial.x + dx, y: gesture.initial.y + dy }
}

function move(event: PointerEvent) {
  if (!active || active.pointer !== event.pointerId) return
  latest = event
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    if (latest) update(latest)
  })
}

function commitWire(wire: Wire, snap: Snap) {
  const from = wire.endpoint === 'from' ? snap : wire.anchor
  const to = wire.endpoint === 'from' ? wire.anchor : snap
  const source = nodes.value.get(from.nodeId), target = nodes.value.get(to.nodeId)
  if (!source || !target || source.kind === 'finish' || target.kind === 'trigger') return
  const when = source.kind === 'if' ? wire.edge?.when ?? (source.id === target.id ? 'FAIL' : wire.when ?? 'PASS') : undefined
  const edge: WorkflowEdge = { id: wire.edge?.id ?? (globalThis.crypto?.randomUUID?.() ?? 'edge-' + Date.now() + '-' + Math.random().toString(36).slice(2)),
    from: from.nodeId, to: to.nodeId, fromPort: from.port, toPort: to.port, ...(when ? { when } : {}) }
  if (props.graph.edges.some(item => item.id !== edge.id && item.from === edge.from && item.to === edge.to && item.when === edge.when)) return
  const graphNodes = source.id === target.id && (source.kind === 'cli' || source.kind === 'action' || source.kind === 'if') && source.loopLimit === undefined
    ? props.graph.nodes.map(node => node.id === source.id ? { ...node, loopLimit: 1 } : node) : props.graph.nodes
  emit('change', { ...props.graph, nodes: graphNodes,
    edges: wire.edge ? props.graph.edges.map(item => item.id === edge.id ? edge : item) : [...props.graph.edges, edge] })
  emit('select', edge.id)
}

function end(event: PointerEvent) {
  if (!active || active.pointer !== event.pointerId) return
  update(event)
  const { gesture, moved } = active
  if (moved) {
    suppress = true
    window.setTimeout(() => { suppress = false }, 0)
    if (!props.running && gesture.kind === 'wire' && draft.value?.snap) commitWire(gesture, draft.value.snap)
    if (!props.running && gesture.kind === 'move' && moving.value) {
      const { nodeId, point } = moving.value
      const node = nodes.value.get(nodeId)
      if (node) {
        const index = Math.max(0, Math.min(lanes.value.length - 1, Math.floor((point.x + size(node.kind).width / 2) / laneWidth)))
        const lane = lanes.value[index]
        const rejected = lane && (node.kind === 'action' && ['human','system'].includes(lane.binding.kind)
          || node.kind === 'coordinator' && (lane.binding.kind === 'human' || node.coordinator?.laneIds.includes(lane.id)))
        if (rejected) { cancel(); return }
        const movedNode = lane
          ? { ...node, laneId: lane.id, x: laneX(index, node.kind), y: Math.max(firstLaneY, snapGrid(point.y)) }
          : { ...node, x: snapGrid(point.x), y: snapGrid(point.y) }
        const next = { ...props.graph, nodes: props.graph.nodes.map(item => item.id === nodeId ? movedNode : item) }
        emit('change', next)
      }
      emit('select', nodeId)
    }
  }
  cancel()
}

function cancel() {
  active = undefined
  latest = undefined
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  moving.value = undefined
  draft.value = undefined
  grabbed.value = false
}

function dropLane(event:DragEvent,index:number){
  if(props.running||!draggedLane.value)return
  event.preventDefault()
  emit('reorderLane',draggedLane.value,index)
  draggedLane.value=''
}
function choose(id: string) { if (!suppress) emit('select', id) }
function chooseNode(node: WorkflowNode) {
  if (suppress) return
  emit('select', node.id)
  if (props.running && (node.kind === 'cli' || node.kind === 'action' && lanes.value.find(lane => lane.id === node.laneId)?.binding.kind === 'cli')) emit('watch', node.id)
}
function keydown(event: KeyboardEvent) { if (event.key === 'Escape') cancel() }

function branch(when: WorkflowVerdict, from: string) {
  if (when === 'PASS') return tr('通过', 'Pass')
  if (when === 'INCONCLUSIVE') return tr('无法判断', 'Inconclusive')
  const limit = nodes.value.get(from)?.loopLimit
  return limit ? tr('未通过 · ≤' + limit + ' 轮', 'Fail · ≤' + limit + ' rounds') : tr('未通过', 'Fail')
}
function mode(node: WorkflowNode) {
  if (node.triggerMode === 'schedule') return node.schedule ?? tr('定时', 'Scheduled')
  if (node.triggerMode === 'idle-quota') return tr('空闲额度', 'Idle quota')
  if (node.triggerMode === 'github') return 'GitHub'
  return tr('手动触发', 'Manual')
}
function state(node: WorkflowNode) {
  if (props.taskProgress) {
    const active = taskActive.value.get(node.id)
    if (active) return active === 'running' ? 'live' : 'wait'
    if (taskCompleted.value.has(node.id)) return 'done'
  }
  if (!props.running) return
  const status = steps.value.get(node.id)?.state
  if (status === 'SUCCEEDED') return 'done'
  if (status === 'RUNNING') return 'live'
  if (status === 'WAITING_APPROVAL' || status === 'FAILED' || status === 'UNKNOWN') return 'wait'
}

onMounted(() => {
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', end)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('keydown', keydown)
  window.addEventListener('blur', cancel)
  nextTick(fit)
  if (stage.value && typeof ResizeObserver !== 'undefined') {
    resize = new ResizeObserver(entries => {
      if (!entries[0]?.contentRect.width) return
      fit()
      resize?.disconnect()
    })
    resize.observe(stage.value)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('pointermove', move)
  window.removeEventListener('pointerup', end)
  window.removeEventListener('pointercancel', cancel)
  window.removeEventListener('keydown', keydown)
  window.removeEventListener('blur', cancel)
  resize?.disconnect()
  cancel()
})
watch(() => props.graph.id, async () => { cancel(); await nextTick(); fit() })
watch(() => props.running, cancel)
watch(() => props.taskProgress, cancel)
</script>

<template>
  <div ref="stage" class="workflow-canvas" :class="{ dark, grabbed, running }" data-workflow-canvas
    :aria-label="tr('工作流画布', 'Workflow canvas')" @wheel.prevent="wheel" @pointerdown="beginPan" @click.self="choose('')"
    :style="{ backgroundPosition: transform.x + 'px ' + transform.y + 'px', backgroundSize: (20 * transform.zoom) + 'px ' + (20 * transform.zoom) + 'px' }">
    <div class="world" :style="{ transform: 'translate(' + transform.x + 'px,' + transform.y + 'px) scale(' + transform.zoom + ')' }">
      <div v-for="(lane, index) in lanes" :key="lane.id" class="lane-column" :data-lane-id="lane.id" :data-lane-kind="lane.binding.kind"
        :style="{ left: index * laneWidth + 'px', width: laneWidth - 8 + 'px', height: laneHeight + 'px' }">
        <button type="button" class="lane-header" :data-testid="'workflow-lane-' + lane.id"
          :draggable="!running" @dragstart="draggedLane=lane.id; $event.dataTransfer?.setData('text/plain',lane.label)"
          @dragend="draggedLane=''" @dragover.prevent @drop.stop="dropLane($event,index)"
          @pointerdown.stop @click.stop="emit('lane', lane.id)">
          <strong>{{ lane.label }}</strong>
          <small>{{ lane.binding.kind === 'cli' ? lane.binding.target.deviceId + ' · ' + ({codex:'Codex',agy:'Antigravity',deepseekHarness:'DeepSeek'}[lane.binding.target.tool])
            : lane.binding.kind === 'model' ? lane.binding.model : lane.binding.kind === 'role' ? lane.binding.personaId
            : lane.binding.kind === 'human' ? tr('人工确认', 'Human review') : tr('系统步骤', 'System step') }}</small>
        </button>
      </div>
      <svg class="wires" aria-hidden="true">
        <g v-for="item in edges" :key="item.edge.id" :class="[item.edge.when?.toLowerCase(), { selected: selected === item.edge.id, lit: taken(item.edge) }]">
          <path class="edge-hit" :d="item.path" :data-edge-id="item.edge.id" @click.stop="choose(item.edge.id)" />
          <path class="edge-path" :d="item.path" />
          <circle class="edge-tip" :cx="item.end.x" :cy="item.end.y" r="3" />
        </g>
      </svg>
      <article v-for="{ node, box } in cards" :key="node.id" class="node"
        :class="[node.kind, state(node), { selected: selected === node.id, 'snap-target': draft?.snap?.nodeId === node.id }]"
        :data-node-id="node.id" :data-node-lane="node.laneId" :style="{ left: box.x + 'px', top: box.y + 'px', width: box.width + 'px', height: box.height + 'px' }"
        tabindex="0" role="button" :aria-label="node.label" :aria-pressed="selected === node.id"
        @pointerdown.stop="begin($event, { kind: 'move', nodeId: node.id, initial: box })" @click.stop="chooseNode(node)"
        @keydown.enter.self.prevent="chooseNode(node)" @keydown.space.self.prevent="chooseNode(node)">
        <template v-if="node.kind === 'trigger'">
          <small>{{ tr('触发起点', 'Trigger') }}</small><strong>{{ mode(node) }}</strong>
        </template>
        <template v-else-if="node.kind === 'if'">
          <div class="if-heading"><i aria-hidden="true"><span>IF</span></i><strong>{{ node.label }}</strong></div>
          <small>{{ node.loopLimit ? tr('≤' + node.loopLimit + ' 轮', '≤' + node.loopLimit + ' rounds') : tr('条件判断', 'Condition') }}</small>
        </template>
        <template v-else-if="node.kind === 'cli' || node.kind === 'agent' || node.kind === 'action' || node.kind === 'coordinator' || node.kind === 'notify'">
          <div class="heading"><small>{{ node.kind === 'cli' ? tr('电脑 CLI', 'Computer CLI') : node.kind === 'coordinator' ? tr('协调任务', 'Coordinator') : node.kind === 'notify' ? tr('通知', 'Notification') : node.kind === 'action' ? tr('操作', 'Action') : tr('智能体', 'Agent') }}</small>
            <span v-if="node.target" class="badge">{{ { agy: 'Antigravity', deepseekHarness: 'DeepSeek', codex: 'Codex' }[node.target.tool] }}</span></div>
          <strong>{{ node.label }}</strong><p v-if="node.goal">{{ node.goal }}</p>
          <small v-if="node.target" class="permission">{{ node.target.permission === 'read-only' ? tr('只读', 'Read-only') : tr('独立工作树', 'Isolated worktree') }}</small>
        </template>
        <template v-else>
          <small>{{ node.kind === 'approval' ? tr('人工确认', 'Approval') : tr('汇总完成', 'Summary') }}</small><strong>{{ node.label }}</strong>
        </template>
        <button v-for="item in (running ? [] : ports(node))" :key="item.name" type="button" class="port"
          :class="item.when?.toLowerCase()" :data-port="item.name" :aria-label="item.when ? branch(item.when, node.id) : tr('连线端口', 'Connection port')"
          :style="{ left: (anchor({ ...box, x: 0, y: 0 }, item.port).x - (node.kind === 'trigger' || node.kind === 'if' ? 2 : node.kind === 'approval' || node.kind === 'finish' ? 4 : 1)) + 'px',
            top: (anchor({ ...box, x: 0, y: 0 }, item.port).y - (node.kind === 'cli' || node.kind === 'agent' ? 4 : node.kind === 'trigger' || node.kind === 'if' ? 2 : 1)) + 'px' }"
          @pointerdown.stop="begin($event, { kind: 'wire', anchor: { nodeId: node.id, port: item.port }, when: item.when })" @click.stop />
      </article>
      <div class="pills">
        <button v-for="item in edges.filter(item => item.edge.when || item.edge.from === item.edge.to)" :key="item.edge.id" type="button" class="pill"
          :class="[(item.edge.when ?? 'FAIL').toLowerCase(), { selected: selected === item.edge.id }]" :data-edge-id="item.edge.id"
          :style="{ left: item.midpoint.x + 'px', top: item.midpoint.y + 'px' }" @click.stop="choose(item.edge.id)">
          {{ branch(item.edge.when ?? 'FAIL', item.edge.from) }}
        </button>
      </div>
      <svg class="overlay" aria-hidden="true">
        <path v-if="draftLine" class="draft" :d="draftLine.path" />
        <circle v-if="draft?.snap" class="snap-ring" :cx="draft.snap.point.x" :cy="draft.snap.point.y" r="12" />
        <g v-if="selectedEdge && !running && !draft && !taskTraversed.has(selectedEdge.edge.id)">
          <circle v-for="endpoint in (['from', 'to'] as const)" :key="endpoint" class="handle" :data-handle="endpoint"
            :cx="(endpoint === 'from' ? selectedEdge.start : selectedEdge.end).x"
            :cy="(endpoint === 'from' ? selectedEdge.start : selectedEdge.end).y" r="8"
            @pointerdown.stop="beginHandle($event, selectedEdge.edge, endpoint)" />
        </g>
      </svg>
    </div>
  </div>
</template>

<style scoped>
.workflow-canvas {
  --canvas: #f6f8fb;
  --paper: #fff;
  --ink: #172033;
  --muted: #4c5a70;
  --line: #d9e1ec;
  --dot: #d4deeb;
  --blue: #2563eb;
  --halo: #2563eb24;
  --purple: #6d28d9;
  --purple-bg: #f5f3ff;
  --green: #047857;
  --green-bg: #f0fdf4;
  --orange: #a7520b;
  --orange-bg: #fffbeb;
  --shadow: 0 2px 6px #10213d18;
  position: relative;
  height: 556px;
  overflow: hidden;
  isolation: isolate;
  color: var(--ink);
  background: var(--canvas) radial-gradient(var(--dot) 1px, transparent 1px);
  touch-action: none;
  user-select: none;
  cursor: grab;
}
.dark {
  --canvas: #0b0f17;
  --paper: #161e2e;
  --ink: #edf3fd;
  --muted: #a9b7cf;
  --line: #2c3951;
  --dot: #26364f;
  --blue: #6597ff;
  --halo: #6597ff35;
  --purple: #c3a4ff;
  --purple-bg: #251940;
  --green: #6ce2ac;
  --green-bg: #10251c;
  --orange: #ffc476;
  --orange-bg: #2b210f;
  --shadow: 0 3px 8px #0007;
}
.grabbed { cursor: grabbing; }
.world { position: absolute; inset: 0; transform-origin: 0 0; pointer-events: none; }
.wires, .overlay, .pills { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
.wires { z-index: 3; }
.pills { z-index: 14; }
.overlay { z-index: 20; }
.edge-hit { fill: none; stroke: transparent; stroke-width: 18; pointer-events: stroke; cursor: pointer; }
.edge-path { fill: none; stroke: var(--edge, #8493af); stroke-width: 2.3; }
.edge-tip { fill: var(--edge, #8493af); }
.edge-hit:hover + .edge-path, .selected .edge-path, .lit .edge-path { stroke-width: 3.5; }
.selected .edge-path, .lit .edge-path { stroke: var(--blue); }
.pass { --edge: var(--green); --pill-bg: var(--green-bg); }
.fail { --edge: var(--purple); --pill-bg: var(--purple-bg); }
.inconclusive { --edge: var(--orange); --pill-bg: var(--orange-bg); }
.pill { position: absolute; transform: translate(-50%, -50%); padding: 2px 8px; border: 1px solid var(--edge); border-radius: 999px; color: var(--edge); background: var(--pill-bg, var(--paper)); box-shadow: var(--shadow); font-size: 11px; font-weight: 680; white-space: nowrap; cursor: pointer; pointer-events: auto; }
.pill.selected { outline: 2px solid var(--blue); }
.draft { stroke: var(--blue); stroke-width: 2.5; stroke-dasharray: 6 3; fill: none; }
.snap-ring { stroke: var(--blue); stroke-width: 2.5; fill: var(--halo); }
.handle { fill: var(--paper); stroke: var(--blue); stroke-width: 3; pointer-events: all; cursor: grab; }
.handle:hover { fill: var(--blue); }
.node { box-sizing: border-box; position: absolute; z-index: 5; padding: 8px 12px; display: flex; flex-direction: column; justify-content: center; gap: 4px; border: 1px solid var(--line); border-radius: 11px; background: var(--paper); box-shadow: var(--shadow); pointer-events: auto; cursor: grab; }
.node.selected, .node.live { box-shadow: 0 0 0 3px var(--halo), var(--shadow); border-color: var(--blue); }
.node.snap-target { box-shadow: 0 0 0 3px var(--blue), var(--shadow); }
.node.done { outline: 2px solid var(--green); outline-offset: 2px; }
.node.wait { outline: 2px solid var(--orange); outline-offset: 2px; }
.running .node { cursor: pointer; }
.node > strong, .if-heading strong { font-size: 13px; font-weight: 720; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node small { font-size: 10.5px; color: var(--muted); }
.trigger { border-radius: 999px; background: #26354f; border: 2px solid #26354f; color: #fff; align-items: center; gap: 1px; padding-block: 3px; line-height: 1.2; }
.trigger > strong { max-width: 110px; flex-shrink: 0; }
.trigger small { color: #c5d3e9; }
.cli, .agent { border-top: 4px solid var(--blue); justify-content: flex-start; }
.heading { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
.badge { border-radius: 999px; border: 1px solid var(--line); padding: 1px 7px; font-size: 10px; color: var(--muted); }
.node p { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin: 0; line-height: 1.3; font-size: 11px; color: var(--muted); }
.permission { margin-top: auto; }
.if { border: 2px solid var(--purple); background: var(--purple-bg); align-items: center; padding-block: 4px; }
.if small { color: var(--purple); }
.if-heading { display: flex; align-items: center; max-width: 100%; gap: 8px; }
.if-heading i { width: 17px; height: 17px; flex: 0 0 auto; display: grid; place-items: center; transform: rotate(45deg); border-radius: 4px; background: #6d28d9; color: white; }
.if-heading i span { transform: rotate(-45deg); font: 750 9px system-ui; }
.approval { border-left: 4px solid var(--orange); background: var(--orange-bg); }
.finish { border-left: 4px solid var(--green); background: var(--green-bg); }
.port { position: absolute; box-sizing: border-box; z-index: 8; width: 12px; height: 12px; transform: translate(-50%, -50%); border: 2px solid var(--edge, var(--blue)); border-radius: 50%; padding: 0; opacity: .78; background: var(--paper); cursor: crosshair; }
.port:hover, .port:focus-visible { background: var(--edge, var(--blue)); opacity: 1; outline: 3px solid var(--halo); }
 .lane-column { position:absolute; top:0; background:color-mix(in srgb,var(--wf-bg) 88%, var(--wf-blue)); border:1px solid var(--wf-line); border-radius:10px; pointer-events:none; }
 .lane-column[data-lane-kind=cli] { background:color-mix(in srgb,var(--wf-bg) 89%, #4686eb); }
 .lane-column[data-lane-kind=role] { background:color-mix(in srgb,var(--wf-bg) 89%, #a66be5); }
 .lane-column[data-lane-kind=human] { background:color-mix(in srgb,var(--wf-bg) 89%, #c68435); }
 .lane-header { pointer-events:auto; width:100%; display:grid; gap:4px; padding:12px; text-align:left; background:var(--wf-bg); border:0; border-bottom:1px solid var(--wf-line); border-radius:9px 9px 0 0; color:var(--wf-ink); cursor:pointer; }
 .lane-header small { color:var(--wf-muted); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
 .node:is(.action,.coordinator,.notify),.card:is(.action,.coordinator,.notify) { border-radius:9px; padding:9px; }
</style>
