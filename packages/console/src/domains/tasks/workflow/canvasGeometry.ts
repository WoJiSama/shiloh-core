import type { WorkflowGraph, WorkflowNode, WorkflowPort } from '../../../../../core/contracts/workflows.js'

export type Point = { x: number; y: number }
export type Box = Point & { width: number; height: number }
export const grid = 8
export const snapDistance = 36
export const sides = ['top', 'right', 'bottom', 'left'] as const

export function size(kind: WorkflowNode['kind']) {
  if (kind === 'trigger') return { width: 144, height: 48 }
  if (kind === 'if') return { width: 132, height: 54 }
  if (kind === 'action' || kind === 'coordinator' || kind === 'notify') return { width: 204, height: 94 }
  if (kind === 'cli' || kind === 'agent') return { width: 224, height: 116 }
  return { width: 168, height: 70 }
}

export function snapGrid(value: number) { return Math.round(value / grid) * grid }

export function anchor(box: Box, port: WorkflowPort): Point {
  const { x, y, width, height } = box
  const offset = port.offset
  if (port.side === 'top') return { x: x + width * offset, y }
  if (port.side === 'right') return { x: x + width, y: y + height * offset }
  if (port.side === 'bottom') return { x: x + width * offset, y: y + height }
  return { x, y: y + height * offset }
}

export function nearestPort(box: Box, point: Point) {
  const clamp = (n: number) => Math.min(1, Math.max(0, n))
  const candidates = sides.map(side => {
    const offset = side === 'top' || side === 'bottom'
      ? clamp((point.x - box.x) / box.width) : clamp((point.y - box.y) / box.height)
    const port = { side, offset }
    const target = anchor(box, port)
    return { port, point: target, distance: Math.hypot(target.x - point.x, target.y - point.y) }
  })
  return candidates.reduce((best, candidate) => candidate.distance < best.distance ? candidate : best)
}

export function inside(box: Box, point: Point) {
  return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height
}

const normal: Record<WorkflowPort['side'], Point> = {
  top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 },
}
const pointOn = (point: Point, side: WorkflowPort['side'], length: number) =>
  ({ x: point.x + normal[side].x * length, y: point.y + normal[side].y * length })
const svgPoint = (point: Point) => point.x + ' ' + point.y

export function curve(from: Point, to: Point, fromSide: WorkflowPort['side'], toSide: WorkflowPort['side'], self?: Box) {
  if (self) {
    const lead = 30
    const a = pointOn(from, fromSide, lead)
    const b = pointOn(to, toSide, lead)
    const rect = { x: self.x - lead, y: self.y - lead, width: self.width + 2 * lead, height: self.height + 2 * lead }
    const length = 2 * (rect.width + rect.height)
    function around(point: Point, side: WorkflowPort['side']) {
      if (side === 'top') return point.x - rect.x
      if (side === 'right') return rect.width + point.y - rect.y
      if (side === 'bottom') return rect.width + rect.height + rect.x + rect.width - point.x
      return length - point.y + rect.y
    }
    const corners = [
      { at: 0, point: { x: rect.x, y: rect.y } },
      { at: rect.width, point: { x: rect.x + rect.width, y: rect.y } },
      { at: rect.width + rect.height, point: { x: rect.x + rect.width, y: rect.y + rect.height } },
      { at: 2 * rect.width + rect.height, point: { x: rect.x, y: rect.y + rect.height } },
    ]
    const start = around(a, fromSide)
    const end = around(b, toSide)
    const clockwise = (end - start + length) % length
    const forward = clockwise <= length / 2 && clockwise !== 0
    const travel = clockwise === 0 ? length : forward ? clockwise : length - clockwise
    const waypoints = corners.map(corner => ({
      ...corner, distance: ((forward ? corner.at - start : start - corner.at) + length) % length,
    })).filter(corner => corner.distance > 0 && corner.distance < travel)
      .sort((x, y) => x.distance - y.distance).map(corner => corner.point)
    const points = [from, a, ...waypoints, b, to]
    const midpoint = points[Math.floor(points.length / 2)]!
    const path = ['M ' + svgPoint(from)]
    for (let i = 1; i < points.length - 1; i++) {
      const before = points[i - 1]!, at = points[i]!, after = points[i + 1]!
      const trim = (neighbor: Point) => {
        const distance = Math.hypot(neighbor.x - at.x, neighbor.y - at.y)
        const fraction = distance ? Math.min(8, distance / 2) / distance : 0
        return { x: at.x + (neighbor.x - at.x) * fraction, y: at.y + (neighbor.y - at.y) * fraction }
      }
      path.push('L ' + svgPoint(trim(before)), 'Q ' + svgPoint(at) + ' ' + svgPoint(trim(after)))
    }
    path.push('L ' + svgPoint(to))
    return { path: path.join(' '), midpoint }
  }
  const separation = Math.hypot(to.x - from.x, to.y - from.y)
  const length = Math.min(170, Math.max(30, separation * 0.45))
  const a = pointOn(from, fromSide, length)
  const b = pointOn(to, toSide, length)
  return { path: 'M ' + svgPoint(from) + ' C ' + [a, b, to].map(svgPoint).join(', '),
    midpoint: { x: (from.x + 3 * a.x + 3 * b.x + to.x) / 8, y: (from.y + 3 * a.y + 3 * b.y + to.y) / 8 } }
}

export function returnCurve(from: Point, to: Point, ceiling: number) {
  const left = { x: from.x, y: ceiling }, right = { x: to.x, y: ceiling }
  const midpoint = { x: (from.x + to.x) / 2, y: (from.y + 3 * ceiling + to.y + 3 * ceiling) / 8 }
  return { path: 'M ' + svgPoint(from) + ' C ' + [left, right, to].map(svgPoint).join(', '), midpoint }
}

export const laneWidth = 258
export const firstLaneY = 106
export function laneX(index: number, kind: WorkflowNode['kind']) {
  return index * laneWidth + (laneWidth - size(kind).width) / 2
}

export function layoutLanes(graph: WorkflowGraph): WorkflowGraph {
  const positions = new Map<string, { x: number; y: number }>()
  for (const [index, lane] of (graph.lanes ?? []).entries()) {
    const nodes = graph.nodes.filter(node => node.laneId === lane.id).sort((a, b) => (a.y ?? 0) - (b.y ?? 0))
    let y = firstLaneY
    for (const node of nodes) {
      positions.set(node.id, { x: laneX(index, node.kind), y })
      y += size(node.kind).height + 44
    }
  }
  return { ...graph, nodes: graph.nodes.map(node => ({ ...node, ...positions.get(node.id) })) }
}

export function layoutGraph(graph: WorkflowGraph): WorkflowGraph {
  if (graph.version === 2) return layoutLanes(graph)
  const depth = new Map<string, number>()
  const incoming = new Map(graph.nodes.map(node => [node.id, 0]))
  function returns(source: string, target: string) {
    const seen = new Set<string>()
    const pending = [target]
    while (pending.length) {
      const node = pending.pop()!
      if (node === source) return true
      if (seen.has(node)) continue
      seen.add(node)
      for (const edge of graph.edges) if (edge.from === node) pending.push(edge.to)
    }
    return false
  }
  const forward = graph.edges.filter(edge => edge.from !== edge.to && !(edge.when === 'FAIL' && returns(edge.from, edge.to)))
  for (const edge of forward) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  const pending = graph.nodes.filter(node => incoming.get(node.id) === 0).map(node => node.id)
  for (const id of pending) depth.set(id, 0)
  for (let index = 0; index < pending.length; index++) {
    const from = pending[index]!
    for (const edge of forward) {
      if (edge.from !== from) continue
      const remaining = (incoming.get(edge.to) ?? 1) - 1
      incoming.set(edge.to, remaining)
      depth.set(edge.to, Math.max(depth.get(edge.to) ?? 0, depth.get(from)! + 1))
      if (remaining === 0) pending.push(edge.to)
    }
  }
  const lastColumn = pending.length ? Math.max(...depth.values()) + 1 : 0
  const columns = Math.min(4, lastColumn || 1)
  const laneCounts = new Map<number, number>()
  for (const node of graph.nodes) {
    const column = depth.get(node.id) ?? lastColumn
    laneCounts.set(column, (laneCounts.get(column) ?? 0) + 1)
  }
  const bandOffsets = [64]
  const totalBands = Math.floor(Math.max(...laneCounts.keys(), 0) / columns) + 1
  for (let band = 0; band < totalBands - 1; band++) {
    const lanes = Array.from({ length: columns }, (_, column) => laneCounts.get(band * columns + column) ?? 0)
    bandOffsets.push(bandOffsets[band]! + Math.max(1, ...lanes) * 160 + 72)
  }
  const lanes = new Map<number, number>()
  return { ...graph, nodes: graph.nodes.map(node => {
    const column = depth.get(node.id) ?? lastColumn
    const band = Math.floor(column / columns)
    const within = column % columns
    const lane = lanes.get(column) ?? 0
    lanes.set(column, lane + 1)
    return { ...node, x: 48 + (band % 2 ? columns - 1 - within : within) * 288,
      y: bandOffsets[band]! + lane * 160 }
  }) }
}
