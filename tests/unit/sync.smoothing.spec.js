// Tests for the Sync_Engine's beat-synced interval progress: it must be
// smoothed (no hard snap through the middle of a beat) and interval selection
// must be correct on exact interval boundaries.

import Sync from '@/wavesync/sync'

const BEAT_MS = 500
const COUNT = 8
const FRAME_MS = 1000 / 60

// A minimal all-types analysis in milliseconds: COUNT contiguous 500ms intervals.
function makeAnalysis () {
  const make = () => Array.from({ length: COUNT }, (_, i) => ({
    start: i * BEAT_MS,
    duration: BEAT_MS,
    loudness_start: -12,
    loudness_max: -8,
    loudness_max_time: BEAT_MS * 0.4
  }))
  return {
    tatums: make(),
    segments: make(),
    beats: make(),
    bars: make(),
    sections: make()
  }
}

function makeSync () {
  const sync = new Sync({}, false)
  sync.state.trackAnalysis = makeAnalysis()
  return sync
}

function beatProgressAt (sync, ms) {
  sync.state.trackProgress = ms
  sync.setActiveIntervals()
  return sync.getInterval('beat').progress
}

describe('Sync interval progress smoothing', () => {
  beforeEach(() => {
    // The constructor schedules a Spotify poll via setTimeout; keep it inert.
    jest.useFakeTimers()
    global.requestAnimationFrame = jest.fn()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it('moves smoothly through a beat: no single frame jumps more than 10% of the range', () => {
    const sync = makeSync()
    const start = BEAT_MS // beat index 1, deliberately starting exactly on the boundary
    const samples = []
    for (let t = start; t < start + BEAT_MS; t += FRAME_MS) {
      samples.push(beatProgressAt(sync, t))
    }

    let maxStep = 0
    for (let i = 1; i < samples.length; i++) {
      maxStep = Math.max(maxStep, Math.abs(samples[i] - samples[i - 1]))
    }
    // Raw easeInOutQuint peaks at ~0.17 per frame for a 500ms beat at 60fps;
    // the smoothed curve peaks at ~0.08.
    expect(maxStep).toBeLessThan(0.1)
  })

  it('is monotonic within a beat and spans 0 to 1', () => {
    const sync = makeSync()
    const samples = []
    for (let t = BEAT_MS; t < 2 * BEAT_MS; t += FRAME_MS) {
      samples.push(beatProgressAt(sync, t))
    }
    expect(samples[0]).toBeCloseTo(0, 5)
    expect(samples[samples.length - 1]).toBeGreaterThan(0.95)
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1])
    }
    samples.forEach((p) => {
      expect(p).toBeGreaterThanOrEqual(0)
      expect(p).toBeLessThanOrEqual(1)
    })
  })

  it('is continuous across a beat boundary (no jump when the next beat begins)', () => {
    const sync = makeSync()
    const end = beatProgressAt(sync, BEAT_MS - 0.001) // end of beat 0
    const next = beatProgressAt(sync, BEAT_MS) // start of beat 1
    expect(end).toBeGreaterThan(0.99)
    expect(next).toBeCloseTo(0, 5)
  })
})

describe('Sync interval selection on exact boundaries', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    global.requestAnimationFrame = jest.fn()
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  it('selects the interval that STARTS at the progress value, not the last interval', () => {
    const sync = makeSync()
    sync.state.trackProgress = 2 * BEAT_MS // exactly beats[2].start
    sync.setActiveIntervals()
    expect(sync.getInterval('beat').index).toBe(2)
  })

  it('selects the first interval at progress 0', () => {
    const sync = makeSync()
    sync.state.trackProgress = 0
    sync.setActiveIntervals()
    expect(sync.getInterval('beat').index).toBe(0)
    expect(sync.getInterval('segment').index).toBe(0)
  })

  it('still selects the last interval past the end of the track', () => {
    const sync = makeSync()
    sync.state.trackProgress = COUNT * BEAT_MS + 1000
    sync.setActiveIntervals()
    expect(sync.getInterval('beat').index).toBe(COUNT - 1)
  })
})
