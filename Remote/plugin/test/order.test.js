import assert from 'node:assert/strict'
import { test } from 'node:test'
import { interleave, moveBefore } from '../lib/order.js'

const lists = (/** @type {Record<string, string[]>} */ value) => new Map(Object.entries(value))
const id = (/** @type {string} */ value) => value

test('without a saved order, owners follow each other', () => {
  assert.deepEqual(interleave([], lists({ here: ['a', 'b'], there: ['x'] }), id), ['a', 'b', 'x'])
})

test('a saved order interleaves owners', () => {
  assert.deepEqual(interleave(['x', 'a', 'y', 'b'], lists({ here: ['a', 'b'], there: ['x', 'y'] }), id), ['x', 'a', 'y', 'b'])
})

test('an owner that reordered its own entries wins', () => {
  assert.deepEqual(interleave(['a', 'x', 'b'], lists({ here: ['b', 'a'], there: ['x'] }), id), ['b', 'x', 'a'])
})

test('new entries stay beside their owner and gone ones leave no hole', () => {
  assert.deepEqual(interleave(['a', 'x', 'gone', 'y'], lists({ here: ['a', 'new'], there: ['x', 'y'] }), id), ['a', 'new', 'x', 'y'])
})

test('every entry appears exactly once', () => {
  const merged = interleave(['x', 'x', 'a'], lists({ here: ['a'], there: ['x', 'y'] }), id)
  assert.deepEqual([...merged].sort(), ['a', 'x', 'y'])
})

test('moving before an anchor, to the end, and before something unknown', () => {
  assert.deepEqual(moveBefore(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'])
  assert.deepEqual(moveBefore(['a', 'b', 'c'], 'a', undefined), ['b', 'c', 'a'])
  assert.deepEqual(moveBefore(['a', 'b'], 'a', 'zzz'), ['b', 'a'])
})
