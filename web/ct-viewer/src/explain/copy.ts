// Interface text for the "Explain to patient" screen. Same rules as ui/copy.ts: plain words, no diagnostic,
// treatment or surgical-planning claims.
/** The same case on the "Explain to patient" screen. */
export function explainUrl(caseHref: string): string {
  const u = new URL(caseHref, location.href)
  u.searchParams.set('mode', 'explain')
  return u.pathname + u.search
}

export const EXPLAIN = {
  open: 'Explain to patient',
  loading: 'Loading the 3D bones',
  patientView: 'Patient view',
  doctorView: 'Doctor controls',
  fullViewer: 'Full viewer',
  myCases: 'My cases',
  sampleCase: 'Sample case, public skeleton model',
  yourCase: 'Bones found automatically in the CT scan. They can contain errors.',
  parts: 'Body part',
  tools: 'Tools',
  toolNames: { turn: 'Rotate', mark: 'Mark', draw: 'Draw' },
  undo: 'Undo',
  side: 'Side',
  look: 'Look from',
  pickHint: 'Tap a bone to name it',
  pickLabel: 'Or choose a bone',
  pickNone: 'No bone chosen',
  alone: 'Show this bone alone',
  notAlone: 'Show the others again',
  points: 'Points to discuss',
  pointsHint: 'Choose Mark, then tap the bone. Each point gets a number and a note.',
  pointsNotSaved: 'Points and drawings are not saved. They are cleared when you leave this screen.',
  note: (n: number) => `Note ${n}`,
  removePoint: (n: number) => `Remove point ${n}`,
  stage: '3D bones. Drag to rotate, pinch or scroll to zoom. With the keyboard: arrow keys rotate, plus and minus zoom.',
  cutByScan: 'The scan ends inside this bone, so part of it is missing here.',
  partialBone: 'Only part of this bone is in the model.',
  sidesWarning: 'The left and right names may be wrong in this case. Check them against the CT slices.',
  noModelTitle: 'There are no 3D bones to show yet',
  noModel: 'This case has no finished 3D model. Open it in the full viewer to see the scan and its progress.',
  lightOnly: 'The full detail did not load. This is the light version of the model.',
  failed: 'The 3D bones did not load. Check the connection, then reload the page.',
}
