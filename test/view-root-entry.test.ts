import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMirror, defineStore } from '@faifoapp/ketjs-view'
import type { Mirror } from '@faifoapp/ketjs-view'
import { createMirror as subpathMirror } from '@faifoapp/ketjs-view/mirror'
import { defineStore as subpathStore } from '@faifoapp/ketjs-view/store'

test('the root entry point exports the store and mirror runtimes', () => {
  assert.equal(createMirror, subpathMirror)
  assert.equal(defineStore, subpathStore)
  const mirror: Mirror = createMirror()
  assert.equal(typeof mirror.read, 'function')
})
