import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveSessionBroker } from '../../apps/server/bootstrap/liveSessionBroker.js'

test('the browser watch suppresses every part of a protected value split across small frames', async () => {
  const secret = 'private-figure-5263187'
  const guard = Object.assign((value: string) => !value.includes(secret),{maxSecretLength:secret.length})
  const broker = new LiveSessionBroker(Date.now,guard)
  const executionId = 'run-1'
  assert.equal(broker.open(executionId,Date.now()+300_000,()=>true),true)
  const signal = AbortSignal.timeout(2000)
  const stream = broker.watch(executionId,undefined,signal,async()=>true)
  assert.ok(stream)
  const cursor = await stream.next()
  assert.equal(cursor.value?.event,'watch')
  const fragments = ['public start','private','-figure','-526','3187','normal completion']
  for (const [seq,text] of fragments.entries()) {
    assert.equal(broker.push(executionId,{type:'cli_live',executionId,leaseGeneration:1,kind:'output',seq,text}),true)
  }
  broker.finish(executionId)
  const events=[]
  for await (const event of stream) events.push(event)
  assert.deepEqual(events.map(event=>event.event),['live_gap','live','live_end'])
  const gap = events[0]?.data
  assert.deepEqual(gap && 'from' in gap && 'to' in gap && [gap.from,gap.to],[0,4])
  assert.equal(events[1]?.data && 'text' in events[1].data && events[1].data.text,'normal completion')
})

test('a small live question appears before its receipt and a later credential suffix stays hidden', async () => {
  const secret = 'guarded-value-a1b2c3'
  const guard = Object.assign((value:string)=>!value.includes(secret),{maxSecretLength:secret.length})
  let now = 0
  const broker = new LiveSessionBroker(()=>now,guard)
  const executionId = 'run-2'
  assert.equal(broker.open(executionId,300_000,()=>true),true)
  const stream = broker.watch(executionId,undefined,AbortSignal.timeout(2000),async()=>true)
  assert.ok(stream)
  await stream.next()
  const push = (seq:number,text:string,kind:'question'|'output'='output') =>
    broker.push(executionId,{type:'cli_live',executionId,leaseGeneration:1,kind,seq,text})
  push(0,'Continue?','question')
  now = 200
  const question = await stream.next()
  assert.equal(question.value?.event,'live')
  push(1,'guarded-')
  push(2,'value-')
  now = 400
  assert.equal((await stream.next()).value?.event,'live')
  assert.equal((await stream.next()).value?.event,'live')
  push(3,'a1')
  push(4,'b2c3')
  now = 600
  const gap = await stream.next()
  assert.equal(gap.value?.event,'live_gap')
  const range = gap.value?.data
  assert.deepEqual(range && 'from' in range && 'to' in range && [range.from,range.to],[3,4])
  await stream.return(undefined)
})
