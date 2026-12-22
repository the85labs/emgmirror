// "Explain to patient": parts, sides and names for both structure-id spellings (our pipeline and the reference skeleton).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { partsIn, partTitle, plainName, select, shownStructures, sideOf, sidesIn, WHOLE } from '../src/explain/parts.ts'

const demo = JSON.parse(fs.readFileSync(new URL('../public/demo/whole-skeleton/manifest.json', import.meta.url), 'utf8')) as { structures: { id: string }[] }
const REFERENCE = demo.structures.map((s) => s.id)
const KNEE = ['femur_left', 'femur_right', 'tibia_left', 'tibia_right', 'patella_left', 'patella_right', 'fibula_left', 'fibula_right']

test('the side is read from the middle or the end of an id', () => {
  assert.equal(sideOf('rib_left_4'), 'Left')
  assert.equal(sideOf('rib_4_right'), 'Right')
  assert.equal(sideOf('sacrum'), null)
})

test('a scan offers only the parts it contains', () => {
  assert.deepEqual(partsIn(KNEE), [WHOLE, 'Knee'])
  assert.deepEqual(partsIn(['vertebrae_L1', 'sacrum', 'hip_left', 'hip_right']), [WHOLE, 'Spine', 'Hip'])
  assert.deepEqual(partsIn(REFERENCE), [WHOLE, 'Head and neck', 'Spine', 'Chest', 'Shoulder', 'Hand', 'Hip', 'Knee', 'Foot'])
})

test('a chosen side never shows a bone of the other side', () => {
  for (const part of partsIn(REFERENCE))
    for (const side of ['Left', 'Right'] as const) {
      const other = side === 'Left' ? 'Right' : 'Left'
      const s = select(REFERENCE, part, side)
      assert.ok(s.show.length > 0, `${side} ${part}`)
      assert.ok(![...s.show, ...s.frame].some((id) => sideOf(id) === other), `${side} ${part}`)
    }
})

test('hand and foot bones stay apart', () => {
  const hand = select(REFERENCE, 'Hand', 'Both').show, foot = select(REFERENCE, 'Foot', 'Both').show
  assert.ok(hand.includes('metacarpal_1_left') && hand.includes('phalange_hand_1_left') && hand.includes('scaphoid_left'))
  assert.ok(foot.includes('metatarsal_1_left') && foot.includes('phalange_foot_1_left') && foot.includes('calcaneus_left'))
  assert.deepEqual(hand.filter((id) => foot.includes(id)), [])
  assert.deepEqual(partsIn(['carpal_left', 'metacarpal_left', 'phalanges_hand_left']), [WHOLE, 'Hand'])
  assert.deepEqual(partsIn(['tarsal_left', 'metatarsal_left', 'phalanges_feet_left']), [WHOLE, 'Foot'])
  assert.ok(select(['tarsal_left', 'phalanges_feet_left'], 'Foot', 'Both').show.includes('phalanges_feet_left'))
})

test('a side choice appears only when both sides are in the scan', () => {
  assert.deepEqual(sidesIn(KNEE, 'Knee'), ['Right', 'Both', 'Left'])
  assert.deepEqual(sidesIn(KNEE.filter((id) => id.endsWith('left')), 'Knee'), ['Both'])
  assert.deepEqual(sidesIn(REFERENCE, 'Spine'), ['Both'])
  assert.equal(partTitle('Knee', 'Left'), 'Left knee')
  assert.equal(partTitle(WHOLE, 'Left'), WHOLE)
})

test('plain names keep the side and the medical name', () => {
  const n = (id: string, name = id) => plainName({ id, name })
  assert.equal(n('femur_left'), 'Left thigh bone (femur)')
  assert.equal(n('clavicula_right'), 'Right collarbone (clavicula)')
  assert.equal(n('vertebrae_L4'), 'Spine bone L4')
  assert.equal(n('vertebra_c2'), 'Spine bone C2')
  assert.equal(n('rib_left_4'), 'Left rib 4')
  assert.equal(n('rib_4_left'), 'Left rib 4')
  assert.equal(n('scaphoid_right'), 'Right scaphoid')
  assert.equal(n('skull'), 'Skull')
  assert.equal(n('hip_left'), 'Left hip bone')
  for (const id of REFERENCE) {
    const side = sideOf(id)
    if (side) assert.ok(n(id).startsWith(side), id)
  }
})

test('bones come first; a scan without bones shows its organs but not the skin', () => {
  const b = { id: 'femur_left', name: '', material: 'bone' }, o = { id: 'liver', name: '', material: 'organ' }, skin = { id: 'skin', name: '', material: 'organ' }
  assert.deepEqual(shownStructures([o, b, skin]), [b])
  assert.deepEqual(shownStructures([o, skin]), [o])
})
