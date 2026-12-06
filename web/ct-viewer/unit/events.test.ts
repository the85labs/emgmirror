// ANN-77 N8: the analytics event schema. Run with `npm run test:unit` (node --test, types stripped).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EVENT_NAMES, emit, sanitize } from '../src/lib/events.ts'

const JOB = 'abcdef0123456789abcdef01'
const PATIENT = 'ZZDOE^QQJANE'

test('an event carries only name, timestamp, job id and region / view / side', () => {
  const ev = sanitize('region_selected', {
    job_id: JOB,
    region: 'knee',
    view: 'lateral',
    side: 'left',
    PatientName: PATIENT,
    fileName: `${PATIENT}_knee.png`,
    image: 'data:image/png;base64,AAAA',
    note: 'free text',
  }, new Date('2026-12-06T10:00:00Z'))
  assert.deepEqual(ev, { name: 'region_selected', ts: '2026-12-06T10:00:00.000Z', job_id: JOB, region: 'knee', view: 'lateral', side: 'left' })
})

test('a seeded PatientName never survives, even in an allowed key', () => {
  const ev = sanitize('upload_started', { job_id: PATIENT, region: PATIENT, view: 'ZZDOE QQJANE', side: PATIENT, PatientName: PATIENT })
  assert.ok(ev)
  assert.ok(!JSON.stringify(ev).includes('ZZDOE'))
  assert.deepEqual(Object.keys(ev).sort(), ['name', 'ts'])
})

test('unknown event names are ignored', () => {
  assert.equal(sanitize('patient_name_seen', { job_id: JOB }), null)
  assert.ok(EVENT_NAMES.includes('consent_given'))
})

test('emit returns the sanitized event (no window: nothing is logged)', () => {
  const ev = emit('consent_given', { job_id: JOB, PatientName: PATIENT } as never)
  assert.ok(ev && !('PatientName' in ev) && ev.job_id === JOB)
})
