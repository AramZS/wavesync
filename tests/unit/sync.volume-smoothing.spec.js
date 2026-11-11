// The Sync_Engine's volume smoothing must last the same amount of TIME on every
// display. It used to be a frame count, so at 144Hz/240Hz the window was 2.4x/4x
// shorter and the animation was much jerkier than at 60Hz.

import Sync from '@/wavesync/sync'
import { buildAnalysisFromFeatures } from '@/wavesync/reccobeats'

const FEATURES = { tempo: 128, energy: 0.85, loudness: -6 }
const DURATION_MS = 120000

function toMs (analysis, durationMs = DURATION_MS) {
  ['tatums', 'segments', 'beats', 'bars', 'sections'].forEach((t) => {
    const type = analysis[t]
    type[0].duration = type[0].start + type[0].duration
    type[0].start = 0
    type[type.length - 1].duration = (durationMs / 1000) - type[type.length - 1].start
    type.forEach((interval) => {
      if (interval.loudness_max_time) interval.loudness_max_time *= 1000
      interval.start *= 1000
      interval.duration *= 1000
    })
  })
  return analysis
}

function makeSync (smoothing) {
  const sync = new Sync({ volumeSmoothing: smoothing }, false)
  sync.state.trackAnalysis = toMs(buildAnalysisFromFeatures(FEATURES, DURATION_MS))
  sync.state.trackFeatures = FEATURES
  sync.state.initialStart = 0
  sync.state.initialTrackProgress = 0
  sync.state.active = true
  return sync
}

/** Tick at `hz` over [fromMs, toMs); returns the volume after each tick. */
function drive (sync, hz, fromMs, toMs) {
  const volumes = []
  const dt = 1000 / hz
  for (let t = fromMs; t < toMs; t += dt) {
    sync.tick(t)
    volumes.push(sync.volume)
  }
  return volumes
}

function stats (values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
  return { mean, sd, min: Math.min(...values), max: Math.max(...values) }
}

describe('Sync volume smoothing is independent of display refresh rate', () => {
  beforeEach(() => {
    jest.useFakeTimers() // the constructor schedules a Spotify poll; keep it inert
    global.requestAnimationFrame = jest.fn()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it('produces the same volume behaviour at 60, 144 and 240Hz', () => {
    const smoothing = 100 - (70 * FEATURES.energy) // same mapping as index.js
    const results = {}
    for (const hz of [60, 144, 240]) {
      const sync = makeSync(smoothing)
      // Skip the first 10s so the 400-frame range history is fully populated.
      results[hz] = stats(drive(sync, hz, 0, 40000).slice(Math.floor(hz * 10)))
    }

    const base = results[60]
    for (const hz of [144, 240]) {
      // The frame-count implementation measured sd 0.065 / 0.154 / 0.322 here.
      expect(results[hz].sd / base.sd).toBeGreaterThan(0.85)
      expect(results[hz].sd / base.sd).toBeLessThan(1.15)
      expect(Math.abs(results[hz].mean - base.mean)).toBeLessThan(0.02)
      expect(Math.abs(results[hz].min - base.min)).toBeLessThan(0.05)
      expect(Math.abs(results[hz].max - base.max)).toBeLessThan(0.05)
    }
  })

  it('keeps the beat window a fixed length in real time (volumeSmoothing is in 60fps frames)', () => {
    const smoothing = 60 // 60 frames @ 60fps = 1000ms
    for (const hz of [60, 144, 240]) {
      const sync = makeSync(smoothing)
      drive(sync, hz, 0, 5000)
      const beat = sync.state.queues.beat
      const spanMs = beat[0].time - beat[beat.length - 1].time
      const oneFrameMs = 1000 / hz
      expect(spanMs).toBeLessThanOrEqual(1000)
      expect(spanMs).toBeGreaterThan(1000 - (2 * oneFrameMs))
    }
  })

  it('shrinks the window when volumeSmoothing is lowered (energy scale lowers it per track)', () => {
    const sync = makeSync(100)
    drive(sync, 60, 0, 5000)
    expect(sync.state.queues.beat.length).toBeGreaterThanOrEqual(99)

    sync.state.volumeSmoothing = 30
    drive(sync, 60, 5000, 6000)
    // The count-based version only ever popped one sample per frame, so the
    // queue stayed at its old length (~100) after the setting was lowered.
    expect(sync.state.queues.beat.length).toBeLessThanOrEqual(31)
  })
})

describe('Sync volume stays finite', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    global.requestAnimationFrame = jest.fn()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it('starts at 0 and is finite from the very first tick', () => {
    const sync = makeSync(75)
    expect(sync.volume).toBe(0)
    const volumes = drive(sync, 60, 0, 5000)
    volumes.forEach((v) => expect(Number.isFinite(v)).toBe(true))
  })

  it('stays finite after playback runs past the end of the track', () => {
    // The final segment has no successor, so getVolume() returns 0 from there on,
    // and the log scale maps 0 to NaN. The last good volume must be held instead.
    const shortMs = 10000
    const analysis = toMs(buildAnalysisFromFeatures(FEATURES, shortMs), shortMs)
    const sync = new Sync({ volumeSmoothing: 40 }, false)
    sync.state.trackAnalysis = analysis
    sync.state.trackFeatures = FEATURES
    sync.state.initialStart = 0
    sync.state.initialTrackProgress = 0
    sync.state.active = true

    const volumes = drive(sync, 60, 0, shortMs + 5000)
    volumes.forEach((v) => expect(Number.isFinite(v)).toBe(true))
  })

  it('tolerates a zero-length smoothing window by keeping the newest sample', () => {
    const sync = makeSync(0)
    const volumes = drive(sync, 60, 0, 3000)
    expect(sync.state.queues.beat.length).toBe(1)
    volumes.forEach((v) => expect(Number.isFinite(v)).toBe(true))
  })

  it('survives a long gap (hidden tab) that expires the whole window', () => {
    const sync = makeSync(75)
    drive(sync, 60, 0, 3000)
    // The tab is hidden for a minute: requestAnimationFrame stops, then resumes.
    // Every old sample expires, leaving a one-sample window (finite, not NaN).
    const afterGap = drive(sync, 60, 63000, 66000)
    afterGap.forEach((v) => expect(Number.isFinite(v)).toBe(true))
    expect(stats(afterGap.slice(120)).mean).toBeGreaterThan(0.5)
  })

  it('does not hold a stale window across the gap (old samples are dropped)', () => {
    const sync = makeSync(75)
    drive(sync, 60, 0, 3000)
    sync.tick(63000)
    expect(sync.state.queues.beat.length).toBe(1)
    expect(sync.state.queues.volume.length).toBe(1)
  })
})
