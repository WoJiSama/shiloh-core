import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createEmotionManagerClass} from '../../apps/server/modules/memory/application/emotionManager.js'

test('emotion persistence isolates bots and rejects malformed stored state', async () => {
 const data=new Map<string, string>(), errors: string[] = []
 const Emotion=createEmotionManagerClass({store:{get:async key=>data.get(key)||null,set:async(key,value)=>data.set(key,value)},logger:{error:message=>errors.push(message),debug:()=>{}}})
 const manager=new Emotion()
 await manager.saveEmotion('group',{mood:0.9,energy:0.4,lastUpdate:Date.now(),recentEvents:[]},'bot-a')
 assert.equal((await manager.getEmotion('group','bot-a')).mood,0.9)
 assert.equal((await manager.getEmotion('group','bot-b')).mood,0.6)
 data.set(manager.getRedisKey('group','bot-b'),'{"mood":"bad","energy":0.2}')
 assert.equal((await manager.getEmotion('group','bot-b')).mood,0.6)
 assert.equal(errors.length,1)
})
