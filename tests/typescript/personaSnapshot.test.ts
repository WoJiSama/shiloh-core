import test from 'node:test'
import assert from 'node:assert/strict'
import {createPersonaSnapshot} from '../../apps/server/modules/conversation/infrastructure/personaSnapshot.js'

test('snapshot copies and freezes nested persona and guard values without changing live configuration', () => {
  const mood = {name:'愉快', hint:'轻快', probability:0.1}
  const persona = {name:'夜巡', tone:'简练', speechStyle:['少用语气词'], moods:[mood]}
  const guard = {enabled:true, badPatterns:['旧规则']}
  const snapshot = createPersonaSnapshot({botId:99, personaId:'night', persona, personaGuard:guard, systemContent:'custom {personaName}'})
  persona.speechStyle.push('后来添加的规则')
  mood.hint = '后来修改的心情'
  guard.badPatterns.push('后来添加的guard')
  assert.ok(Array.isArray(snapshot.persona.speechStyle))
  assert.ok(Array.isArray(snapshot.persona.moods))
  const capturedStyle: unknown[] = snapshot.persona.speechStyle
  const capturedMood: unknown = snapshot.persona.moods[0]
  const capturedPatterns = snapshot.personaGuard?.badPatterns
  assert.ok(capturedMood && typeof capturedMood === 'object' && 'hint' in capturedMood)
  assert.ok(capturedPatterns)
  assert.deepEqual(capturedStyle, ['少用语气词'])
  assert.equal(capturedMood.hint, '轻快')
  assert.deepEqual(capturedPatterns, ['旧规则'])
  assert.throws(() => { capturedMood.hint = 'mutation' }, TypeError)
  assert.throws(() => capturedStyle.push('mutation'), TypeError)
  assert.throws(() => capturedPatterns.push('mutation'), TypeError)
  assert.throws(() => Object.assign(snapshot, { personaName: 'mutation' }), TypeError)
})

test('revision is stable for equivalent configuration and changes for every captured persona rule', () => {
  const input = {botId:99,personaId:'a',persona:{name:'同名',tone:'简练',notes:'备注',boundaries:['边界']},systemContent:'原自定义',personaGuard:{enabled:true,badPatterns:['a']}}
  const first = createPersonaSnapshot(input)
  assert.equal(createPersonaSnapshot({...input,persona:{boundaries:['边界'],notes:'备注',tone:'简练',name:'同名'}}).personaVersion, first.personaVersion)
  for (const changed of [
    {...input,persona:{...input.persona,tone:'热情'}},
    {...input,persona:{...input.persona,notes:'新备注'}},
    {...input,persona:{...input.persona,boundaries:['新边界']}},
    {...input,systemContent:'新自定义'},
    {...input,personaGuard:{enabled:false,badPatterns:['a']}}
  ]) assert.notEqual(createPersonaSnapshot(changed).personaVersion, first.personaVersion)
  assert.notEqual(createPersonaSnapshot({...input,personaId:'b'}).personaId, first.personaId)
  assert.notEqual(createPersonaSnapshot({...input,botId:303}).botId, first.botId)
})
