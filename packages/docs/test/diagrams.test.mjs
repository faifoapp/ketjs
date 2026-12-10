import assert from 'node:assert/strict'
import test from 'node:test'
import { diagramTheme } from '../site/diagram-theme.ts'

test('diagrams pair the native Mermaid Live themes with Neo styling', () => {
  assert.equal(diagramTheme(false).theme, 'redux-color')
  assert.equal(diagramTheme(true).theme, 'redux-dark-color')
  for (const dark of [false, true]) {
    const config = diagramTheme(dark)
    assert.equal(config.look, 'neo')
    assert.equal(config.securityLevel, 'strict')
    assert.equal(config.htmlLabels, false)
    assert.equal(config.themeVariables, undefined)
    assert.equal(config.themeCSS, undefined)
    for (const key of ['theme', 'look', 'themeVariables', 'themeCSS', 'securityLevel'])
      assert.ok(config.secure.includes(key), key)
  }
})
