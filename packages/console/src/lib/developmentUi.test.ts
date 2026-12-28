import {h} from 'vue'
import {afterEach,expect,it,vi} from 'vitest'
import {enableAutoUnmount,mount,flushPromises} from '@vue/test-utils'
import { NDialogProvider } from 'naive-ui'
import DevelopmentPanel from '../components/DevelopmentPanel.vue'
enableAutoUnmount(afterEach)
afterEach(()=>vi.unstubAllGlobals())

for (const allowed of [false,true]) it('keeps comments local until selected and restricts write controls to the granted workspace '+allowed,async()=>{
 const project={workspaceId:'demo',repositoryId:'repo',deviceId:'hub',write:allowed,modelComments:allowed,trees:[],targets:[]}
 const inputs:Record<string,unknown>[]=[]
 vi.stubGlobal('fetch',vi.fn(async(_path:string,init:RequestInit)=>{
  const body=init.body?JSON.parse(String(init.body)):null
  if(!body)return Response.json([project])
  inputs.push(body)
  if(body.action==='snapshot')return Response.json({version:{head:'rev',snapshot:'version'},snapshot:{snapshotId:'snap',files:[{
   path:'sample.txt',head:{text:'<b>sample</b>',kind:'text'},patch:{removed:[],headStart:2,added:['<b>sample</b>']}}]}})
  if(body.action==='threads')return Response.json([{threadId:'id',status:'Draft',body:'quote',anchor:{path:'sample.txt',threadVersion:1},suggestions:[]}])
  return Response.json({})
 }))
 const page=mount(NDialogProvider,{slots:{default:()=>h(DevelopmentPanel)}})
 await flushPromises()
 const button=(text:string)=>page.findAll('button').find(b=>b.text()===text)
 await button('查看变更')!.trigger('click')
 await flushPromises()
 expect(page.find('.patch b').exists()).toBe(false)
 expect(page.get('.patch button').text()).toContain('<b>sample</b>')
 expect(!!button('编辑')).toBe(allowed)
 await button('本地发布（1）')!.trigger('click')
 await flushPromises()
 expect(inputs.some(i=>i.action==='publish')).toBe(true)
 expect(inputs.find(i=>i.action==='publish')?.data).toEqual({threadIds:['id'],toModel:false,sessionId:'default'})
})
