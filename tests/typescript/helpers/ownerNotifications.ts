import type { createStandaloneJarvisRuntime } from '../../../apps/server/bootstrap/standaloneJarvisRuntime.js'

export async function enableOwnerAlerts(runtime:ReturnType<typeof createStandaloneJarvisRuntime>) {
  const settings=runtime.notifications.settings()
  const change=runtime.notifications.services.find(service=>service.operation==='notifications.change')
  if (!change?.handle) throw new Error('Notification settings are unavailable')
  return change.handle({method:'POST',pathname:'/api/notifications',query:{},params:{},body:{
    alerts:true,morningBrief:settings.morningBrief,morningTime:settings.morningTime,
    accountSwitch:settings.accountSwitch,revision:settings.revision,
  }},{
    principal:{id:'owner',via:'token',username:'owner'},
    signal:new AbortController().signal,isCurrent:()=>true,ensureCurrent(){},
  })
}
