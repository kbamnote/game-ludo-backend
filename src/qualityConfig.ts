import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * Per-device graphics tuning, served to the app at launch.
 *
 * The app ships with working defaults baked in, so this endpoint is purely for
 * *adjusting* them after release — turning the fireworks down on a phone model
 * that turns out to stutter, without a store submission or even an EAS Update.
 *
 * Set `QUALITY_OVERRIDES` on Railway to a JSON object:
 *
 *   {
 *     "tiers": { "low": { "fireworkShards": 0, "snakesBoardTextures": false } },
 *     "models": { "SM-A505F": "low", "Redmi 9A": "low" },
 *     "perfHudModels": ["SM-A505F"]
 *   }
 *
 * `models` keys are exact Android `Build.MODEL` strings, which the client
 * reports as `Platform.constants.Model`. An unparseable value is ignored and
 * logged once, so a typo degrades to "defaults" rather than breaking launch.
 *
 * `perfHudModels` lists test handsets that should draw the on-screen frame-rate
 * and latency overlay. It is a model list rather than a flag so switching it on
 * cannot put a debug read-out in front of real players.
 */

type Tier = 'low' | 'mid' | 'high'

interface Overrides {
  tiers?: Record<string, Record<string, unknown>>
  models?: Record<string, Tier>
  perfHudModels?: string[]
}

const TIERS: Tier[] = ['low', 'mid', 'high']
const NUMERIC = new Set(['fireworkShards'])
const BOOLEAN = new Set(['chessHighDetail', 'snakesBoardTextures', 'antialias'])

/** Keep only keys the client knows, so a stray field cannot confuse an old build. */
function clean(raw: unknown): Overrides {
  if (!raw || typeof raw !== 'object') return {}
  const input = raw as Overrides
  const out: Overrides = {}

  if (input.tiers && typeof input.tiers === 'object') {
    const tiers: Record<string, Record<string, unknown>> = {}
    for (const tier of TIERS) {
      const patch = input.tiers[tier]
      if (!patch || typeof patch !== 'object') continue
      const kept: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(patch)) {
        if (NUMERIC.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          kept[key] = Math.floor(value)
        } else if (BOOLEAN.has(key) && typeof value === 'boolean') {
          kept[key] = value
        }
      }
      if (Object.keys(kept).length > 0) tiers[tier] = kept
    }
    if (Object.keys(tiers).length > 0) out.tiers = tiers
  }

  if (input.models && typeof input.models === 'object') {
    const models: Record<string, Tier> = {}
    for (const [model, tier] of Object.entries(input.models)) {
      const name = String(model).trim()
      if (name && typeof tier === 'string' && TIERS.includes(tier as Tier)) {
        models[name] = tier as Tier
      }
    }
    if (Object.keys(models).length > 0) out.models = models
  }

  if (Array.isArray(input.perfHudModels)) {
    const hud = input.perfHudModels
      .filter((model): model is string => typeof model === 'string')
      .map(model => model.trim())
      .filter(model => model !== '')
    if (hud.length > 0) out.perfHudModels = hud
  }

  return out
}

let cached: Overrides | null = null
let warned = false

function overrides(): Overrides {
  if (cached) return cached
  const raw = process.env.QUALITY_OVERRIDES?.trim()
  if (!raw) { cached = {}; return cached }
  try {
    cached = clean(JSON.parse(raw))
  } catch (error) {
    if (!warned) {
      warned = true
      console.warn('QUALITY_OVERRIDES is not valid JSON; serving defaults.', error)
    }
    cached = {}
  }
  return cached
}

/** Handle `GET /config/quality`. Returns true when it took the request. */
export function serveQualityConfig(path: string, req: IncomingMessage, res: ServerResponse): boolean {
  if (path !== '/config/quality') return false
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return true
  }
  const body = JSON.stringify(overrides())
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    // Short enough to retune within minutes, long enough to absorb a launch spike.
    'cache-control': 'public, max-age=300',
    'access-control-allow-origin': '*',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
  return true
}
