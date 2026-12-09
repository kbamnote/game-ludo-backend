import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const lounge = readFileSync(new URL('../voice/lounge.js', import.meta.url), 'utf8')

function joinMatch({ mic = true, members = [], storage = new Map(), arcade = false } = {}) {
  const elements = new Map()
  const handlers = new Map()
  let microphoneRequests = 0
  let audio
  let played = 0
  let disconnected = 0
  let stopped = 0
  const listeners = new Map()
  const statusEvents = []
  const playback = Promise.withResolvers()
  const socket = {
    connected: true,
    id: 'self',
    on(event, callback) { handlers.set(event, callback) },
    removeAllListeners() { handlers.clear() },
    disconnect() { this.connected = false },
    connect() { handlers.get('connect')() },
    timeout() { return this },
    emit(event, payload, reply) {
      if (event === (arcade ? 'enterGameRoom' : 'enterMatch')) {
        if (arcade) assert.equal(payload.room, 'cricket:test-room')
        reply(null, { code: 'match:test', matchId: 'test:1', members })
      }
    },
  }
  const url = new URL('https://example.test/voice/#' + (arcade ? 'room=cricket:test-room' : 'match=ticket') + '&auto=1' + (mic ? '&mic=1' : ''))
  const page = { isSecureContext: true, addEventListener() {},
    ReactNativeWebView: { postMessage: value => statusEvents.push(JSON.parse(value)) } }
  page.parent = page
  const element = () => ({
    value: '', attributes: {}, children: [],
    replaceChildren(...children) { this.children = children },
    append(...children) { this.children.push(...children) },
    setAttribute(name, value) { this.attributes[name] = value },
  })
  runInNewContext(lounge, {
    ArrayBuffer,
    clearTimeout,
    URL,
    URLSearchParams,
    location: url,
    window: page,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    document: {
      hidden: false,
      documentElement: { classList: { add() {} } },
      addEventListener(event, listener) { listeners.set(event, listener) },
      createElement: element,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element())
        return elements.get(id)
      },
    },
    navigator: {
      mediaDevices: { getUserMedia() { microphoneRequests++; return new Promise(() => {}) } },
    },
    AudioContext: class {
      state = 'suspended'
      currentTime = 0
      constructor() { audio = this }
      resume() { return playback.promise }
      close() { return Promise.resolve() }
      createGain() { return { gain: {}, connect() {}, disconnect() { disconnected++ } } }
      createBuffer() { return { duration: 0.02, getChannelData: () => new Float32Array(480) } }
      createBufferSource() { return { connect() {}, disconnect() {}, start() { played++ }, stop() { stopped++ } } }
    },
    io: () => socket,
  })
  return {
    get microphoneRequests() { return microphoneRequests },
    get played() { return played },
    get disconnected() { return disconnected },
    get stopped() { return stopped },
    muteSpeaker: muted => listeners.get('voice-speaker')({ detail: muted }),
    sendAudio: id => handlers.get('audio')(id, new ArrayBuffer(960)),
    updateRoster: peers => handlers.get('roster')(peers),
    buttons: () => elements.get('playerAudioList').children.map(row => row.children[1]),
    status: () => elements.get('status').textContent,
    lastStatus: () => statusEvents.at(-1),
    dropConnection: () => handlers.get('disconnect')(),
    async allowPlayback() {
      audio.state = 'running'
      audio.onstatechange()
      playback.resolve()
      await playback.promise
    },
  }
}

test('Friends microphone starts once when audio becomes ready after the room joins', async () => {
  const match = joinMatch()
  assert.equal(match.microphoneRequests, 0)
  assert.match(match.status(), /Resume sound/)
  await match.allowPlayback()
  assert.equal(match.microphoneRequests, 1)
  assert.equal(match.status(), 'Starting microphone…')
})

test('Friends listen-only connection never requests the microphone', async () => {
  const match = joinMatch({ mic: false })
  await match.allowPlayback()
  assert.equal(match.microphoneRequests, 0)
  assert.equal(match.status(), 'Listening to match voice.')
})

test('arcade voice opens directly and speaker mute drops queued PCM', async () => {
  const match = joinMatch({ arcade: true, mic: false })
  await match.allowPlayback()
  assert.equal(match.status(), 'Listening to match voice.')
  match.sendAudio('a')
  match.sendAudio('b')
  assert.equal(match.played, 2)
  match.muteSpeaker(true)
  assert.equal(match.stopped, 2)
  match.sendAudio('a')
  assert.equal(match.played, 2)
  match.muteSpeaker(false)
  match.sendAudio('a')
  assert.equal(match.played, 3)
})

test('blocking a Friends player stops queued audio and survives reconnect without silencing others', async () => {
  const members = [
    { id: 'self', seat: 0, name: 'Me' },
    { id: 'a', seat: 1, name: 'Player A' },
    { id: 'b', seat: 2, name: 'Player B' },
  ]
  const storage = new Map()
  const match = joinMatch({ mic: false, members, storage })
  await match.allowPlayback()
  assert.equal(match.buttons().length, 2)
  match.sendAudio('a')
  match.buttons()[0].onclick()
  assert.equal(match.disconnected, 1)
  match.sendAudio('a')
  match.sendAudio('b')
  assert.equal(match.played, 2)

  const peers = members.map(member => member.id === 'a' ? { ...member, id: 'new-a' } : member)
  match.updateRoster(peers)
  match.sendAudio('new-a')
  assert.equal(match.played, 2)
  const reopened = joinMatch({ mic: false, members: peers, storage })
  await reopened.allowPlayback()
  assert.equal(reopened.buttons()[0].textContent, 'Unblock')
  reopened.sendAudio('new-a')
  assert.equal(reopened.played, 0)
  reopened.buttons()[0].onclick()
  reopened.sendAudio('new-a')
  assert.equal(reopened.played, 1)
})

test('an embedded voice drop asks the host for a fresh connection and preserves microphone intent', async () => {
  for (const mic of [true, false]) {
    const match = joinMatch({ mic })
    await match.allowPlayback()
    match.dropConnection()
    assert.equal(match.lastStatus().reconnect, true)
    assert.equal(match.lastStatus().micWanted, mic)
    assert.equal(match.lastStatus().joined, false)
  }
})
