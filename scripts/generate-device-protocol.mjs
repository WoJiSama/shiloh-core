import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const schema = JSON.parse(readFileSync(new URL('protocol/v2/schema.json', root), 'utf8'))
const defs = schema.$defs
const refName = field => field.$ref.slice('#/$defs/'.length)
const frameNames = schema.oneOf.map(refName)
const samples = JSON.parse(readFileSync(new URL('protocol/v2/samples.json', root), 'utf8'))
const types = new Set()
for (const name of frameNames) {
  const frame = defs[name]
  const type = frame.properties.type.const
  if (!type || types.has(type) || frame.additionalProperties !== false || !frame.required.includes('type') ||
      !samples.valid.some(item => item.type === type)) throw new Error('Missing or ambiguous strict frame: ' + name)
  types.add(type)
}
const maxFrameBytes = schema['x-max-frame-bytes']
const header = '// Generated from protocol/v2/schema.json. Run node scripts/generate-device-protocol.mjs.\n'
const literals = field => (field.enum ?? [field.const]).map(value => JSON.stringify(value)).join(' | ')

function tsType(field) {
  if (field.$ref) return refName(field)
  if (field.enum || Object.hasOwn(field, 'const')) return literals(field)
  if (field.type === 'array') return 'readonly ' + tsType(field.items) + '[]'
  if (field.type === 'integer') return 'number'
  if (field.type === 'boolean') return 'boolean'
  if (field.type === 'string') return 'string'
  throw new TypeError('Unsupported schema field')
}

const tsDefinitions = Object.entries(defs).map(([name, field]) => {
  if (field.type !== 'object') return 'export type ' + name + ' = ' + tsType(field)
  const fields = Object.entries(field.properties).map(([key, spec]) =>
    '  readonly ' + key + (field.required.includes(key) ? '' : '?') + ': ' + tsType(spec))
  return ['export interface ' + name + ' {', ...fields, '}'].join('\n')
})
const ts = header + tsDefinitions.join('\n\n') + '\n\nexport type DeviceProtocolV2Frame = ' +
  frameNames.join(' | ') + '\n\nexport const DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES = ' + maxFrameBytes +
  '\n\nexport const deviceProtocolV2Schema = ' + JSON.stringify(schema, null, 2) + ' as const\n'

function rustName(name) {
  return name.split(/[_.-]/).map(part => part[0].toUpperCase() + part.slice(1).toLowerCase()).join('')
}

function rustFieldName(name) {
  return name.replace(/[A-Z]/g, part => '_' + part.toLowerCase())
}

function rustType(field) {
  if (field.$ref) return refName(field)
  if (field.type === 'array') return 'Vec<' + rustType(field.items) + '>'
  if (field.type === 'integer' || typeof field.const === 'number') return 'u64'
  if (field.type === 'boolean') return 'bool'
  if (field.type === 'string') return 'String'
  throw new TypeError('Unsupported schema field')
}

function rustFields(field, omitTag = false) {
  return Object.entries(field.properties).filter(([key]) => !(omitTag && key === 'type')).flatMap(([key, spec]) => {
    const required = field.required.includes(key)
    const name = rustFieldName(key)
    const type = rustType(spec)
    return [
      ...(name !== key ? ['    #[serde(rename = "' + key + '")]'] : []),
      ...(!required ? ['    #[serde(skip_serializing_if = "Option::is_none")]'] : []),
      '    ' + (omitTag ? '' : 'pub ') + name + ': ' + (required ? type : 'Option<' + type + '>') + ',',
    ]
  })
}

const derive = '#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]\n'
const rustDefinitions = Object.entries(defs).filter(([name]) => !frameNames.includes(name)).map(([name, field]) => {
  if (field.enum) return derive + 'pub enum ' + name + ' {\n' + field.enum.map(value =>
    '    #[serde(rename = "' + value + '")]\n    ' + rustName(value) + ',').join('\n') + '\n}'
  if (field.type !== 'object') return 'pub type ' + name + ' = ' + rustType(field) + ';'
  return derive + '#[serde(deny_unknown_fields)]\n' + ['pub struct ' + name + ' {', ...rustFields(field), '}'].join('\n')
})
const rustFrames = derive + '#[serde(tag = "type", deny_unknown_fields)]\n' + 'pub enum DeviceProtocolV2Frame {\n' +
  frameNames.map(name => '    #[serde(rename = "' + defs[name].properties.type.const + '")]\n    ' + name + ' {\n' +
    rustFields(defs[name], true).map(line => '    ' + line).join('\n') + '\n    },').join('\n') + '\n}'

const rustStringPatterns = new Map([
  [defs.Identifier.pattern, 'text.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && text.len() <= 128 && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))'],
  [defs.Hello.properties.token.pattern, 'text.bytes().all(|byte| (b\'!\'..=b\'~\').contains(&byte))'],
  [defs.Receipt.properties.evidenceSha256.pattern, 'text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_digit() || (b\'a\'..=b\'f\').contains(&byte))'],
])

function rustChecks(field, input = 'value') {
  if (field.type === 'boolean') return input + '.is_boolean()'
  if (field.$ref) return 'valid_' + rustFieldName(refName(field)).replace(/^_/, '') + '(' + input + ')'
  if (typeof field.const === 'number') return input + '.as_u64() == Some(' + field.const + ')'
  if (typeof field.const === 'string') return input + '.as_str() == Some(' + JSON.stringify(field.const) + ')'
  if (field.enum) return 'matches!(' + input + '.as_str(), Some(' + field.enum.map(JSON.stringify).join(' | ') + '))'
  if (field.type === 'string') {
    const checks = []
    if (field.minLength !== undefined) checks.push('text.chars().count() >= ' + field.minLength)
    if (field.maxLength !== undefined) checks.push('text.chars().count() <= ' + field.maxLength)
    if (field.pattern) {
      const pattern = rustStringPatterns.get(field.pattern)
      if (!pattern) throw new TypeError('Unsupported Rust string pattern')
      checks.push(pattern)
    }
    return input + '.as_str().is_some_and(|text| ' + checks.join(' && ') + ')'
  }
  if (field.type === 'integer') return input + '.as_u64().is_some_and(|number| (' +
    field.minimum + '..=' + field.maximum + ').contains(&number))'
  if (field.type === 'array') {
    const checks = []
    if (field.minItems !== undefined) checks.push('items.len() >= ' + field.minItems)
    if (field.maxItems !== undefined) checks.push('items.len() <= ' + field.maxItems)
    if (field.uniqueItems) checks.push('items.iter().enumerate().all(|(index, item)| !items[..index].contains(item))')
    checks.push('items.iter().all(|item| ' + rustChecks(field.items, 'item') + ')')
    return input + '.as_array().is_some_and(|items| ' + checks.join(' && ') + ')'
  }
  throw new TypeError('Unsupported Rust validation field')
}

function rustValidation(name, field) {
  const prefix = 'fn valid_' + rustFieldName(name).replace(/^_/, '') + '(value: &serde_json::Value) -> bool {\n'
  if (field.type !== 'object') return prefix + '    ' + rustChecks(field) + '\n}'
  const checks = Object.entries(field.properties).map(([key, spec]) => {
    const method = field.required.includes(key) ? 'is_some_and' : 'map_or'
    return 'value.get("' + key + '").' + method + '(' +
      (method === 'map_or' ? 'true, ' : '') + '|field| ' + rustChecks(spec, 'field') + ')'
  })
  if (field.if) {
    const [key, spec] = Object.entries(field.if.properties)[0]
    const required = field.then.required.map(k => 'value.get("' + k + '").is_some()')
    const absent = (field.else.not ? [field.else.not] : field.else.allOf.map(item => item.not))
      .map(item => 'value.get("' + item.required[0] + '").is_none()')
    for (const [k, prop] of Object.entries(field.else.properties ?? {})) {
      if (prop.const !== false) throw new Error('Unsupported conditional boolean')
      absent.push('value.get("' + k + '").map_or(true, |v| v.as_bool() == Some(false))')
    }
    checks.push('(if ' + rustChecks(spec, 'value["' + key + '"]') + ' { ' + required.join(' && ') +
      ' } else { ' + absent.join(' && ') + ' })')
  }
  return prefix + '    ' + checks.join('\n        && ') + '\n}'
}

const rustValidator = 'pub const DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES: usize = ' + maxFrameBytes + ';\n\n' +
  Object.entries(defs).map(([name, field]) => rustValidation(name, field)).join('\n\n') + '\n\n' +
  'impl DeviceProtocolV2Frame {\n' +
  '    pub fn decode(raw: &str) -> serde_json::Result<Self> {\n' +
  '        let invalid = || <serde_json::Error as serde::de::Error>::custom("invalid device protocol v2 frame");\n' +
  '        if raw.len() > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES { return Err(invalid()); }\n' +
  '        let value: serde_json::Value = serde_json::from_str(raw)?;\n' +
  '        let valid = match value.get("type").and_then(serde_json::Value::as_str) {\n' +
  frameNames.map(name => '            Some("' + defs[name].properties.type.const + '") => valid_' +
    rustFieldName(name).replace(/^_/, '') + '(&value),').join('\n') + '\n' +
  '            _ => false,\n        };\n' +
  '        if !valid { return Err(invalid()); }\n' +
  '        serde_json::from_str(raw)\n    }\n}'

const rustTests = String.raw`
#[cfg(test)]
mod tests {
    use super::DeviceProtocolV2Frame;
    use serde_json::Value;

    #[test]
    fn shared_samples_roundtrip() {
        let samples: Value = serde_json::from_str(include_str!("../samples.json")).unwrap();
        for sample in samples["valid"].as_array().unwrap() {
            let frame: DeviceProtocolV2Frame = DeviceProtocolV2Frame::decode(&sample.to_string()).unwrap();
            assert_eq!(serde_json::to_value(&frame).unwrap(), *sample);
        }
    }

    #[test]
    fn rejects_invalid_frames() {
        let samples: Value = serde_json::from_str(include_str!("../samples.json")).unwrap();
        for sample in samples["invalidShape"].as_array().unwrap().iter().chain(samples["invalidValues"].as_array().unwrap()) {
            assert!(DeviceProtocolV2Frame::decode(&sample.to_string()).is_err());
        }
    }
}
`
const rust = header + rustDefinitions.join('\n\n') + '\n\n' + rustFrames + '\n\n' + rustValidator + '\n' + rustTests

for (const [path, content] of [
  ['packages/core/contracts/deviceProtocolV2.ts', ts],
  ['protocol/v2/generated/device_protocol.rs', rust],
]) {
  const target = new URL(path, root)
  if (process.argv.includes('--check')) {
    let current
    try { current = readFileSync(target, 'utf8').replaceAll('\r\n', '\n') } catch { /* Report as stale below. */ }
    if (current !== content) {
      console.error(path + ' is stale. Run node scripts/generate-device-protocol.mjs.')
      process.exitCode = 1
    }
  } else {
    mkdirSync(fileURLToPath(new URL('.', target)), { recursive: true })
    writeFileSync(target, content)
  }
}
