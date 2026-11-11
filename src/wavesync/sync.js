import Observe from '../util/observe'
import { get } from '../util/network'
import { getAccessToken, refresh } from '../auth/tokens'
import { getTrackData } from './reccobeats'
import interpolate from '../util/interpolate'
import { scaleLog } from 'd3-scale'
import { min } from 'd3-array'
import ease from '../util/easing'

/**
 * Blend factor passed to ease() for every interval's progress value. 0 uses the
 * raw easeInOutQuint curve, which sits nearly still at the start/end of an
 * interval and snaps through the middle (reads as jerky when it drives a beat
 * pulse). Higher values blend the curve toward linear: the result is
 * (eased + n * linear) / (n + 1). Tune this to taste.
 */
const PROGRESS_SMOOTHING = 2
/** Easing curve applied to every interval's progress (see util/easing). */
const PROGRESS_EASING = 'easeInOutQuint'

/**
 * `volumeSmoothing` (and the volume history below) are expressed in FRAMES AT
 * 60FPS, which is how callers and the energy scale in index.js tune them. They
 * are converted to a duration so the smoothing window is the same length of
 * time on every display. Counting raw frames made the window 2.4x shorter at
 * 144Hz (and 4x shorter at 240Hz), so high-refresh displays were far jerkier.
 */
const SMOOTHING_FRAME_MS = 1000 / 60
/** How much volume history (in 60fps frames) the min/average range is taken from. */
const VOLUME_HISTORY_FRAMES = 400

/**
 * Drop samples older than `cutoff` from the END of a newest-first sample list,
 * always keeping the newest sample.
 * @param {{ time: number, value: number }[]} samples - newest first
 * @param {number} cutoff - timestamp; samples at or before it are dropped
 */
function trimSamples (samples, cutoff) {
  while (samples.length > 1 && samples[samples.length - 1].time <= cutoff) {
    samples.pop()
  }
}

function averageOf (samples) {
  return samples.reduce((sum, sample) => sum + sample.value, 0) / samples.length
}

/**
 * @class Sync
 *
 * Creates an interface for analyzing a playing Spotify track in real time.
 * Exposes event hooks for reacting to changes in intervals.
 */
export default class Sync {
  constructor ({
    volumeSmoothing = 100,
    pingDelay = 2500,
    navigateHome
  } = {}, fixed = false) {
    const accessToken = getAccessToken()

    this.navigateHome = typeof navigateHome === 'function'
      ? navigateHome
      : (() => { if (typeof window !== 'undefined' && window.location) window.location.href = '/' })

    /** Smoothed, normalized volume read by visualizers; updated every tick(). */
    this.volume = 0

    this.state = Observe({
      api: {
        currentlyPlaying: 'https://api.spotify.com/v1/me/player',
        headers: {
          'Authorization': 'Bearer ' + accessToken,
          'Accept': 'application/json'
        },
        pingDelay
      },
      intervalTypes: ['tatums', 'segments', 'beats', 'bars', 'sections'],
      activeIntervals: Observe({
        tatums: {},
        segments: {},
        beats: {},
        bars: {},
        sections: {}
      }),
      currentlyPlaying: {},
      trackAnalysis: {},
      trackFeatures: {
        energy: .2
      },
      initialTrackProgress: 0,
      initialStart: 0,
      trackProgress: 0,
      active: false,
      noPlayback: null,
      initialized: false,
      volumeSmoothing,
      volume: 0,
      queues: {
        volume: [],
        beat: []
      }
    })

    this.initHooks()

    if (fixed === true) {
      setTimeout(() => {
        this.state.trackAnalysis = this.buildStaticIntervals()
        this.state.active = true
        requestAnimationFrame(this.tick.bind(this))
      }, 300)
    } else {
      this.ping()
    }
  }

  /**
   * @method initHooks - Initialize interval event hooks.
   */
  initHooks () {
    this.hooks = {
      tatum: () => {},
      segment: () => {},
      beat: () => {},
      bar: () => {},
      section: () => {}
    }

    this.state.activeIntervals.watch('tatums', t => this.hooks.tatum(t))
    this.state.activeIntervals.watch('segments', s => this.hooks.segment(s))
    this.state.activeIntervals.watch('beats', b => this.hooks.beat(b))
    this.state.activeIntervals.watch('bars', b => this.hooks.bar(b))
    this.state.activeIntervals.watch('sections', s => this.hooks.section(s))
  }

  /**
   * @method ping - Ask Spotify for currently playing track, after a specified delay.
   */
  ping () {
    setTimeout(() => this.getCurrentlyPlaying(), this.state.api.pingDelay)
  }

  /**
   * @method getNewToken - Delegate to Token_Manager.refresh() to obtain a fresh
   * access token. On success, rebuild the auth header and resume polling on the
   * next interval. On failure (no refresh token, non-2xx, or timeout), navigate
   * home and do not resume polling.
   */
  async getNewToken () {
    const result = await refresh()

    if (result.ok === true) {
      this.state.api.headers = {
        'Authorization': 'Bearer ' + getAccessToken(),
        'Accept': 'application/json'
      }
      this.ping()
      return
    }

    this.navigateHome()
  }

  /**
   * @method getCurrentlyPlaying - Ask Spotify for currently playing track.
   */
  async getCurrentlyPlaying () {
    try {
      const { data } = await get(this.state.api.currentlyPlaying, { headers: this.state.api.headers })
      if (!data || !data.is_playing) {
        if (this.state.active === true) {
          this.state.active = false
        }

        if (this.state.noPlayback !== true) {
          this.state.noPlayback = true
        }
        return this.ping()
      }

      this.processResponse(data)
    } catch ({ status }) {
      if (status === 401) {
        return this.getNewToken()
      }
    }
  }

  /**
   * @method processResponse - Process `currently playing` API response according to state.
   * @param {object} data - Response from Spotify API.
   */
  processResponse (data) {
    const songsInSync = (JSON.stringify(data.item) === JSON.stringify(this.state.currentlyPlaying))

    if (this.state.initialized === false || !songsInSync || this.state.active === false) {
      return this.getTrackInfo(data)
    }

    this.ping()
  }

  /**
   * @method getTrackInfo - Fetch track analysis and track features of currently playing track.
   * @param {object} data - Response from Spotify API.
   */
  async getTrackInfo (data) {
    const tick = window.performance.now()

    // Spotify's audio-analysis/audio-features endpoints were deprecated for
    // non-grandfathered apps (2024-11-27), so features come from ReccoBeats and
    // the interval timeline is synthesized from tempo + duration. The returned
    // analysis uses the same second-based shape as Spotify's, so the normalize
    // + ms-conversion below is unchanged. If the track cannot be resolved we
    // fall back to the static demo intervals (already in ms) so the visualizer
    // keeps animating instead of stalling.
    const isrc = (data.item.external_ids && data.item.external_ids.isrc) || undefined
    // Artist is NOT part of the ReccoBeats search query (title-only), but is
    // used to disambiguate among multiple title matches.
    const artist = (data.item.artists && data.item.artists[0] && data.item.artists[0].name) || undefined

    let analysis
    let features
    let usingFallback = false

    try {
      const trackData = await getTrackData({
        name: data.item.name,
        artist,
        isrc,
        durationMs: data.item.duration_ms
      })
      if (trackData) {
        analysis = trackData.analysis
        features = trackData.features
      }
    } catch (err) {
      // Network error / 429 / 404 — fall through to the static fallback.
      analysis = undefined
    }

    if (!analysis) {
      // Tempo-less fallback: keep the visualizer moving even without features.
      usingFallback = true
      analysis = this.buildStaticIntervals()
      features = features || { energy: .2 }
    }

    if (!usingFallback) {
      // Normalize + convert the (seconds-based) ReccoBeats analysis to ms, the
      // units the tick loop/getVolume expect. buildStaticIntervals() already
      // emits ms, so it bypasses this conversion.
      this.state.intervalTypes.forEach((t) => {
        const type = analysis[t]
        type[0].duration = type[0].start + type[0].duration
        type[0].start = 0
        type[type.length - 1].duration = (data.item.duration_ms / 1000) - type[type.length - 1].start
        type.forEach((interval) => {
          if (interval.loudness_max_time) {
            interval.loudness_max_time = interval.loudness_max_time * 1000
          }
          interval.start = interval.start * 1000
          interval.duration = interval.duration * 1000
        })
      })
    }

    const tock = window.performance.now() - tick

    this.state.currentlyPlaying = data.item
    this.state.trackAnalysis = analysis
    this.state.trackFeatures = features
    this.state.initialTrackProgress = data.progress_ms + tock
    this.state.trackProgress = data.progress_ms + tock
    this.state.initialStart = window.performance.now()

    if (this.state.initialized === false) {
      requestAnimationFrame(this.tick.bind(this))
      this.state.initialized = true
    }

    if (this.state.active === false) {
      this.state.active = true
    }

    if (this.state.noPlayback === true) {
      this.state.noPlayback = false
    }

    this.ping()
  }

  /**
   * @method setActiveIntervals - Use current track progress to determine active intervals of each type.
   */
  setActiveIntervals () {
    const determineInterval = (type) => {
      // NOTE: the lower bound is inclusive. With a strict `<`, a progress value
      // landing exactly on an interval's start matches no interval and falls
      // through to the LAST one, flashing the visualizer to the end of the track.
      const analysis = this.state.trackAnalysis[type]
      const progress = this.state.trackProgress
      for (let i = 0; i < analysis.length; i++) {
        if (i === (analysis.length - 1)) return i
        if (analysis[i].start <= progress && progress < analysis[i + 1].start) return i
      }
    }

    this.state.intervalTypes.forEach(type => {
      const index = determineInterval(type)
      if (!this.state.activeIntervals[type].start || index !== this.state.activeIntervals[type].index) {
        this.state.activeIntervals[type] = { ...this.state.trackAnalysis[type][index], index }
      }

      const { start, duration } = this.state.activeIntervals[type]
      const elapsed = this.state.trackProgress - start
      this.state.activeIntervals[type].elapsed = elapsed
      this.state.activeIntervals[type].progress = ease(elapsed / duration, PROGRESS_EASING, PROGRESS_SMOOTHING)
    })
  }

  /**
   * @method getVolume - Extract volume data from active segment.
   */
  getVolume () {
    const {
      loudness_max,
      loudness_start,
      loudness_max_time,
      duration,
      elapsed,
      start,
      index
    } = this.state.activeIntervals.segments

    if (!this.state.trackAnalysis.segments[index + 1]) return 0

    const next = this.state.trackAnalysis.segments[index + 1].loudness_start
    const current = start + elapsed

    if (elapsed < loudness_max_time) {
      const progress = Math.min(1, elapsed / loudness_max_time)
      return interpolate(loudness_start, loudness_max)(progress)
    } else {
      const _start = start + loudness_max_time
      const _elapsed = current - _start
      const _duration = duration - loudness_max_time
      const progress = Math.min(1, _elapsed / _duration)
      return interpolate(loudness_max, next)(progress)
    }
  }

  /**
   * @method watch - Convenience method for watching data store.
   * @param {string} key
   * @param {function} method
   */
  watch (key, method) {
    this.state.watch(key, method)
  }

  /**
   * @method on - Convenience method for applying interval hooks.
   * @param {string} - Interval type.
   * @param {function} - Event handler.
   */
  on (interval, method) {
    this.hooks[interval] = method
  }

  /**
   * @getter isActive - Returns if class is actively syncing with a playing track.
   */
  get isActive () {
    return this.state.active === true
  }

  /**
   * @method getInterval - Convenience method for retreiving active interval of type.
   * @param {string} type - Interval type, e.g. `beat` or `tatum`
   */
  getInterval (type) {
    return this.state.activeIntervals[type + 's']
  }

  /**
   * @method tick - A single update tick from the Sync loop.
   * @param {DOMHighResTimeStamp} now
   */
  tick (now) {
    requestAnimationFrame(this.tick.bind(this))
    if (!this.state.active) return

    /** Set track progress and active intervals. */
    this.state.trackProgress = (now - this.state.initialStart) + this.state.initialTrackProgress
    this.setActiveIntervals()

    /** Get current volume. */
    const volume = this.getVolume()
    const queues = this.state.queues

    /**
     * Record the sample (newest first) in both queues. Samples are timestamped
     * and trimmed by AGE rather than count, so the smoothing window lasts the
     * same amount of time regardless of the display's refresh rate.
     */
    const sample = { time: now, value: volume }
    queues.volume.unshift(sample)
    queues.beat.unshift(sample)
    trimSamples(queues.volume, now - (VOLUME_HISTORY_FRAMES * SMOOTHING_FRAME_MS))
    trimSamples(queues.beat, now - (this.state.volumeSmoothing * SMOOTHING_FRAME_MS))

    /** Scale volume (dB) to a linear range using the minimum and average values of the volume queue. */
    const sizeScale = scaleLog()
      .domain([min(queues.volume, d => d.value), averageOf(queues.volume)])
      .range([0, 1])

    /** Average the beat queue, then pass it to our size scale. */
    const scaled = sizeScale(averageOf(queues.beat))

    /**
     * getVolume() returns 0 once playback passes the final segment (it has no
     * successor to ramp toward), and the log scale maps 0 to NaN. Hold the last
     * good value rather than feeding NaN to the canvas. (A window reduced to a
     * single sample is NOT a problem: d3 maps a degenerate domain to the range
     * midpoint, so it stays finite.)
     */
    if (Number.isFinite(scaled)) {
      this.volume = scaled
    }
  }

  buildStaticIntervals () {
    const analysis = {}
    const base = 3000
    const duration = {
      beats: base,
      tatums: [base * .666, base * .333],
      segments: base / 2,
      sections: base * 16,
      bars: base * 4
    }

    const types = ['tatums', 'segments', 'beats', 'bars', 'sections']

    types.forEach(type => {
      analysis[type] = []

      for (var i = 0; i < 10000; i++) {
        const tatumStart = analysis.tatums[i - 1]
          ? analysis.tatums[i - 1].start + analysis.tatums[i - 1].duration
          : 0

        const tatumDuration = (i % 2 === 0)
          ? duration.tatums[0]
          : duration.tatums[1]

        analysis[type].push({
          start: (type === 'tatums')
            ? tatumStart
            : i * duration[type],
          duration: (type === 'tatums')
            ? tatumDuration
            : duration[type],
          loudness_start: i * i,
          loudness_max: i * i,
          loudness_max_time: base / 2 / 1000
        })
      }
    })

    return analysis
  }
}
