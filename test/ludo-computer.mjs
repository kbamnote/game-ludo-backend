import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseComputerMove, computerEffect, COMPUTER_PROFILES } from '../dist/ludoComputer.js'
import { createRoom, fillWithBots, readTableKind, snapshot } from '../dist/room.js'
import { HOME_STEP, SAFE_CELLS, trackIndexFor } from '../dist/rules.js'

test('public Ludo fills disclosed seats with distinct Indian names', () => {
  const room = createRoom('human', 'aarav', true, undefined, 0, readTableKind('classic'), 'ludo')
  fillWithBots(room)
  const computers = snapshot(room).members.filter(member => member.bot)
  assert.equal(computers.length, 3)
  assert.equal(new Set(computers.map(member => member.name)).size, 3)
  for (const computer of computers) {
    assert.ok(COMPUTER_PROFILES.some(profile => profile.name === computer.name))
    assert.notEqual(computer.name, 'Aarav')
  }
  const snakes = createRoom('human', 'Tester', true, undefined, 0, readTableKind('duel'), 'snakes')
  fillWithBots(snakes)
  assert.equal(snapshot(snakes).members.find(member => member.bot).name, 'Rover')
})

test('the bold computer takes a risky capture and the careful computer takes cover', () => {
  const landing = 33
  const landingSquare = trackIndexFor(0, landing)
  assert.ok(!SAFE_CELLS.has(landingSquare))
  const enemyProgress = Array.from({ length: 50 }, (_, step) => step)
    .find(step => trackIndexFor(2, step + 1) === landingSquare)
  assert.ok(enemyProgress !== undefined)
  const tokens = [{ id: 'enemy', seat: 2, progress: enemyProgress }]
  const moves = [
    { tokenId: 'capture', from: 30, to: landing, captures: ['victim'] },
    { tokenId: 'safe', from: 49, to: 52, captures: [] },
  ]
  assert.equal(chooseComputerMove(tokens, 0, moves, 'bold', false, () => 0), 'capture')
  assert.equal(chooseComputerMove(tokens, 0, moves, 'careful', false, () => 0), 'safe')
})

test('computer social events respond to game moments and use the right seats', () => {
  const move = { mover: 2, tokens: [], captures: [], from: 40, to: 46, name: 'Kavya', opponent: 0, teams: false }
  assert.deepEqual(computerEffect({ ...move, to: HOME_STEP }, () => 0), { from: 2, clip: 20 })
  const draws = [0, .83]
  const alternate = computerEffect({ ...move, to: HOME_STEP }, () => draws.shift())
  assert.deepEqual(alternate, { from: 2, clip: 21 })
  assert.deepEqual(computerEffect({ ...move, captures: ['pawn'] }, () => 0), { from: 2, to: 0, kind: 'duck' })
  assert.deepEqual(computerEffect({ ...move, name: undefined, captures: ['pawn'], computerVictim: 1 }, () => .3),
    { from: 1, to: 2, emoji: '😮' })
  assert.equal(computerEffect({ ...move, captures: ['pawn'] }, () => .99), null)
  assert.equal(computerEffect(move, () => 0), null)
})
