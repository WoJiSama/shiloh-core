export async function bounded(operation, label, timeout = 2000) {
  let timer
  try {
    return await Promise.race([
      operation,
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`hung: ${label}`)), timeout) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function waitForGate(reached, operation, label, timeout) {
  const prematureCompletion = operation.then(
    () => { throw new Error(`${label}: operation finished before reaching the gate`) },
    error => { throw new Error(`${label}: operation rejected before reaching the gate`, { cause: error }) },
  )
  return bounded(Promise.race([reached, prematureCompletion]), `${label}: waiting for the gate`, timeout)
}
