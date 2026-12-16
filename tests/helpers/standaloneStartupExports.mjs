export function replaceStartupFunctions(result, names, replacements) {
  let source = typeof result.source === 'string' ? result.source : Buffer.from(result.source ?? '').toString()
  for (const name of names) {
    const declaration = new RegExp(`^export (async )?function ${name}\\(`, 'mu')
    if (!declaration.test(source)) throw new Error(`Cannot replace startup fixture export ${name}`)
    source = source.replace(declaration, (_match, prefix = '') => `${prefix}function original_${name}(`)
  }
  return { ...result, source: source + '\n' + replacements }
}
