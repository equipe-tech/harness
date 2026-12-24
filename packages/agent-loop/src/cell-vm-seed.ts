import type { QuickJS } from 'quickjs-wasi'

const outputMultiplier = 0x25_45_f4_91_4f_6c_dd_1dn
const numberBox = 0x7f_f8_00_0an << 32n
const probeAge = 1234.5

const probe =
  'JSON.stringify([Math.random(), Math.random(), performance.now(), performance.timeOrigin])'

const advance = (state: bigint) => {
  const right = state ^ (state >> 12n)
  const left = BigInt.asUintN(64, right ^ (right << 25n))

  return left ^ (left >> 27n)
}

const randomNumber = (state: bigint) =>
  Number(BigInt.asUintN(64, state * outputMultiplier) >> 12n) / 2 ** 52

const randomState = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(8))).readBigUInt64LE() | 1n

const floatBits = (value: number) => {
  const view = new DataView(new ArrayBuffer(8))

  view.setFloat64(0, value)

  return view.getBigUint64(0)
}

const boxNumber = (value: number) => BigInt.asUintN(64, floatBits(value) - numberBox)

const soleOffset = (bytes: Buffer, value: bigint) => {
  const pattern = Buffer.alloc(8)

  pattern.writeBigUInt64LE(value)

  const offset = bytes.indexOf(pattern)

  return offset >= 0 && bytes.indexOf(pattern, offset + 1) < 0 ? offset : undefined
}

const timestamp = (millis: number) => Number(BigInt(millis) * 1_000_000n) / 1e6

export type BootClock = { readonly micros: bigint; readonly millis: number }

export const locateCellSeed = (
  vm: QuickJS,
  memory: WebAssembly.Memory,
  { micros, millis }: BootClock,
) => {
  const bytes = Buffer.from(memory.buffer)
  const booted = timestamp(millis)
  const random = soleOffset(bytes, advance(micros))
  const origin = soleOffset(bytes, floatBits(booted))
  const property = soleOffset(bytes, boxNumber(booted))

  if (random === undefined || origin === undefined || property === undefined) {
    return undefined
  }

  const write = (state: bigint, timeOrigin: number) => {
    const view = new DataView(memory.buffer)

    view.setBigUint64(random, state, true)

    view.setFloat64(origin, timeOrigin, true)

    view.setBigUint64(property, boxNumber(timeOrigin), true)
  }

  const state = randomState()
  const next = advance(state)
  const last = advance(next)
  const timeOrigin = booted - probeAge

  write(state, timeOrigin)

  using observed = vm.evalCode(probe)

  const expected = [randomNumber(next), randomNumber(last), booted - timeOrigin, timeOrigin]

  const verified =
    observed.toString() === JSON.stringify(expected) &&
    new DataView(memory.buffer).getBigUint64(random, true) === last

  return verified ? (now: number) => write(randomState(), timestamp(now)) : undefined
}
