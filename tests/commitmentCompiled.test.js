import {commitmentRedis} from './helpers/commitmentRedis.js'
// 承诺账本 compiled 集成测试:fake redis(仿 reminderCompiled)+ 注入时钟。
// 覆盖文字提醒权限、固定文案直发、顺延、重试和到期归档。
import test from 'node:test'
import assert from 'node:assert/strict'
import {importBilibiliHost as load} from './helpers/bilibiliQualitySource.mjs'
const {createCommitmentRuntime}=await load('modules/commitments/infrastructure/commitmentTool.js')

const prefix='shiloh:commitment:'
function setup() {
  const clock={value:Date.parse('2026-11-09T20:00:00+08:00')}
  const data=new Map(),botCalls=[],logs=[]
  const redis=commitmentRedis(data)
  const bot={uin:'200',sendApi:async(...args)=>{botCalls.push(args);return {retcode:0,data:{message_id:'m1'}}}}
  const runtime=createCommitmentRuntime({
    redis,logger:{info:m=>logs.push(String(m)),warn(){},error:(m,e)=>logs.push(`${m} ${e instanceof Error?e.message:String(e)}`)},
    getBot:id=>!id||id==='200'?bot:undefined,
    loadConfig:()=>({}),
    now:()=>clock.value
  })
  return {clock,data,botCalls,logs,bot,redis,...runtime,tool:new runtime.CommitmentTool()}
}
const ev={group_id:20,user_id:10001,isMaster:false,sender:{nickname:'星野'}}

test('create/list/cancel 全链路 + 权限',async()=>{
  const r=setup()
  const created=await r.tool.execute({action:'create',intent:'每天中午12点提醒大家签到',schedule_kind:'daily',schedule_time:'12:00',static_message:'记得签到'},ev)
  assert.match(created,/已记下/)
  const listed=await r.tool.execute({action:'list'},ev)
  assert.match(listed,/每天 12:00.*提醒大家签到.*星野/s)
  const [entry]=JSON.parse(r.data.get(prefix+'pending:list'))
  assert.match(await r.tool.execute({action:'cancel',commitment_id:entry.id.slice(4,14)},{...ev,user_id:999}),/只能取消自己创建的/)
  assert.match(await r.tool.execute({action:'cancel',commitment_id:entry.id.slice(4,14)},{...ev,isMaster:true}),/已取消/)
  assert.equal(JSON.parse(r.data.get(prefix+'pending:list')).length,0)
})

test('接受固定文字，拒绝创建主动任务和缺少会话的请求',async()=>{
  const r=setup()
  const input={action:'create',intent:'每天中午12点提醒大家签到',schedule_kind:'daily',schedule_time:'12:00'}
  assert.match(await r.tool.execute({...input,deliver:'agent',static_message:'签到'},ev),/参数 deliver.*static/)
  assert.match(await r.tool.execute({...input,static_message:'[CQ:at,qq=all]'},ev),/无法原样发送/)
  assert.match(await r.tool.execute({...input,static_message:{text:'签到'}},ev),/static_message/)
  assert.deepEqual(await r.store.listActiveCommitments(),[])
  assert.match(await r.tool.execute({action:'create',intent:'明天中午提醒我喝水',schedule_kind:'once',schedule_time:'2026-11-10T12:00:00+08:00',deliver:'static',static_message:'该喝水啦'},ev),/已记下/)
  assert.match(await r.tool.execute({action:'create',intent:'x',schedule_kind:'daily',schedule_time:'12:00'},{...ev,group_id:undefined}),/只能在群里创建/)
})

test('时间/参数错误诚实拒绝',async()=>{
  const r=setup()
  assert.match(await r.tool.execute({action:'create',intent:'每天发个东西',schedule_kind:'daily',schedule_time:'25:00',static_message:'记得签到'},ev),/HH:mm/)
  assert.match(await r.tool.execute({action:'create',intent:'x',schedule_kind:'once',schedule_time:'2020-01-01T00:00:00+08:00',static_message:'记得签到'},ev),/过去/)
  assert.match(await r.tool.execute({action:'create',intent:'x',schedule_kind:'daily',schedule_time:'12:00',deliver:'static'},ev),/static_message/)
  assert.match(await r.tool.execute({action:'create',schedule_kind:'daily',schedule_time:'12:00'},ev),/原话/)
})

test('一次提醒完结，每日固定文字顺延，重复触发不会重复发送',async()=>{
  const r=setup()
  await r.tool.execute({action:'create',intent:'中午提醒',schedule_kind:'once',schedule_time:'2026-11-10T12:00:00+08:00',deliver:'static',static_message:'该喝水啦'},ev)
  await r.tool.execute({action:'create',intent:'每天中午12点提醒大家签到',schedule_kind:'daily',schedule_time:'12:00',static_message:'记得签到',mention_creator:false},ev)
  r.clock.value=Date.parse('2026-11-10T12:00:05+08:00')
  await r.commitmentTick()
  assert.equal(r.botCalls.length,2)
  assert.equal(r.botCalls[0][0],'send_group_msg')
  assert.deepEqual(r.botCalls[0][1].message,[{type:'at',data:{qq:'10001'}},{type:'text',data:{text:' 该喝水啦'}}])
  assert.deepEqual(r.botCalls[1][1].message,[{type:'text',data:{text:'记得签到'}}])
  const pending=JSON.parse(r.data.get(prefix+'pending:list'))
  assert.equal(pending.length,1,'once 完结出列,daily 仍在')
  const daily=JSON.parse(r.data.get(prefix+'detail:'+pending[0].id))
  assert.equal(daily.schedule.kind,'daily')
  assert.equal(daily.next_run_at,Date.parse('2026-11-11T12:00:00+08:00'),'daily 顺延到明天')
  assert.equal(daily.last_result,'sent')
  // 重复 tick 不双发(已顺延到明天)
  await r.commitmentTick()
  assert.equal(r.botCalls.length,2)
})

test('tick 失败重试 3 次后置 failed',async()=>{
  const r=setup()
  let notification
  r.bot.sendApi=async(_action,{message})=>{
    if(message[1]?.data.text.includes('没办成')){
      notification=message
      return {retcode:0,data:{message_id:'notice'}}
    }
    return {status:'failed',retcode:100}
  }
  await r.tool.execute({action:'create',intent:'提醒',schedule_kind:'once',schedule_time:'2026-11-10T12:00:00+08:00',deliver:'static',static_message:'x'},ev)
  let at=Date.parse('2026-11-10T12:00:05+08:00')
  for(let i=0;i<6;i++){
    r.clock.value=at
    await r.commitmentTick()
    at+=20000
  }
  assert.equal(JSON.parse(r.data.get(prefix+'pending:list')).length,0,'重试超限后出列')
  assert.ok(r.logs.some(l=>/兑现.*失败/.test(l)))
  assert.equal(notification[0].data.qq,'10001')
  assert.match(notification[1].data.text,/没办成.+发送被明确拒绝/)
  const [failure]=await r.store.readFailLog()
  assert.match(failure.reason,/发送被明确拒绝/)
})

test('过期提醒直接归档',async()=>{
  const r=setup()
  await r.tool.execute({action:'create',intent:'每天签到',schedule_kind:'daily',schedule_time:'12:00',static_message:'签到'},ev)
  r.clock.value=Date.parse('2026-12-25T12:00:05+08:00')
  await r.commitmentTick()
  assert.equal(r.botCalls.length,0)
  assert.equal(JSON.parse(r.data.get(prefix+'pending:list')).length,0)
})

test('renew 续期:权限 + 顺延一个默认周期 + 重置问询标记',async()=>{
  const r=setup()
  await r.tool.execute({action:'create',intent:'每天中午12点提醒大家签到',schedule_kind:'daily',schedule_time:'12:00',static_message:'记得签到'},ev)
  const [entry]=JSON.parse(r.data.get(prefix+'pending:list'))
  const shortId=entry.id.slice(4,14)
  assert.match(await r.tool.execute({action:'renew',commitment_id:shortId},{...ev,user_id:999}),/只能续自己创建的/)
  assert.match(await r.tool.execute({action:'renew',commitment_id:'deadbeef12'}),/没找到/)
  const before=JSON.parse(r.data.get(prefix+'detail:'+entry.id))
  r.clock.value+=86400_000
  const renewed=await r.tool.execute({action:'renew',commitment_id:shortId},ev)
  assert.match(renewed,/已续期/)
  const after=JSON.parse(r.data.get(prefix+'detail:'+entry.id))
  assert.ok(after.expiry_at>r.clock.value+29*86400_000,'到期时间顺延约 30 天')
  assert.equal(after.renewal_asked_at,0,'问询标记重置')
  assert.equal(after.status,'active')
  assert.equal(JSON.parse(r.data.get(prefix+'pending:list')).length,1,'仍在活跃清单')
  assert.equal(before.expiry_at,after.expiry_at-86400_000,'恰好差一天的顺延')
})

test('续约问询到期前 3 天发送一次',async()=>{
  const r=setup()
  await r.tool.execute({action:'create',intent:'每天9点说早安',schedule_kind:'daily',schedule_time:'09:00',deliver:'static',static_message:'早安'},ev)
  const [entry]=JSON.parse(r.data.get(prefix+'pending:list'))
  // 跳到到期前 2 天(进入 3 天问询窗;daily 也已到期会正常执行)
  r.clock.value=Date.parse('2026-12-07T09:00:05+08:00')
  await r.commitmentTick()
  const asks=r.botCalls.filter(call=>String(call[1]?.message?.[1]?.data?.text||'').includes('天到期'))
  assert.equal(asks.length,1,'问询恰好一次')
  assert.match(asks[0][1].message[1].data.text,/跟我说一声/)
  const detail=JSON.parse(r.data.get(prefix+'detail:'+entry.id))
  assert.ok(detail.renewal_asked_at>0,'问询时间已持久化')
  // 10 分钟后再 tick:不重复问
  r.clock.value+=11*60_000
  await r.commitmentTick()
  assert.equal(r.botCalls.filter(call=>String(call[1]?.message?.[1]?.data?.text||'').includes('天到期')).length,1,'问过不再追问')
  assert.match(r.botCalls[r.botCalls.length-1][1].message[1].data.text,/早安/,'日常 static 兑现不受影响')
})
