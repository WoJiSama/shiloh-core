import { Activity, Boxes, BrainCircuit, FolderGit2, House, ListTodo, MessageSquare, MessagesSquare, Monitor, Puzzle, Radio, Settings } from 'lucide-vue-next'
import type { MessageArguments, MessageKey } from '../shared-ui/i18n'

type LabelKey = { [Key in MessageKey]: MessageArguments<Key> extends [] ? Key : never }[MessageKey]

export interface NavLink {
  to: string
  label: LabelKey
  icon?: typeof House
  badge?: 'approvals' | 'sessions'
  children?: NavLink[]
}

export const navigationSections: { label: LabelKey; links: NavLink[] }[] = [
  {
    label: 'workbench.core',
    links: [
      { to: '/overview', label: 'workbench.summary', icon: House },
      { to: '/workspace', label: 'nav.workspace', icon: MessageSquare },
      { to: '/tasks', label: 'workbench.tasks', icon: ListTodo, badge: 'approvals', children: [
        { to: '/tasks', label: 'tasks.all' },
        { to: '/tasks?view=approvals', label: 'workbench.approvals', badge: 'approvals' },
        { to: '/tasks?view=workflows', label: 'tasks.workflows' },
        { to: '/tasks?view=rules', label: 'tasks.rules' }
      ] },
      { to: '/sessions', label: 'nav.sessions', icon: Radio, badge: 'sessions' },
    ]
  },
  {
    label: 'workbench.resources',
    links: [
      { to: '/devices', label: 'nav.devices', icon: Monitor },
      { to: '/channels', label: 'workbench.channels', icon: MessagesSquare },
      { to: '/projects', label: 'workbench.projects', icon: FolderGit2 },
      { to: '/models', label: 'workbench.pool', icon: Boxes, children: [
        { to: '/models', label: 'workbench.accounts' },
        { to: '/tokens', label: 'workbench.usage' }
      ] },
      { to: '/personas', label: 'workbench.mind', icon: BrainCircuit, children: [
        { to: '/personas', label: 'workbench.roles' },
        { to: '/memory', label: 'workbench.memory' }
      ] }
    ]
  },
  { label: 'workbench.plugins', links: [
    { to: '/plugins', label: 'workbench.management', icon: Puzzle },
    { to: '/observe', label: 'nav.observe', icon: Activity },
  ] }
]

export const settingsLink: NavLink = { to: '/settings', label: 'nav.settings', icon: Settings }

export interface PluginPage {
  id: string
  pluginId: string
  title: Record<'zh-CN' | 'en-US', string>
  pinned: boolean
  enabled: boolean
}
