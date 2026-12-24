const idleBytes = 4 * 1024 * 1024
const pressureBytes = 32 * 1024 * 1024
const walHeaderBytes = 32
const frameHeaderBytes = 24

export const checkpointLimits = (pageSize: number) => {
  const frameBytes = pageSize + frameHeaderBytes
  const frames = Math.min(8192, Math.ceil(pressureBytes / pageSize))

  return {
    frames,
    idleBytes,
    maximum: walHeaderBytes + 2 * frames * frameBytes,
    pressureBytes,
  }
}
