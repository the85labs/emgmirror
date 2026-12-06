// Notice and consent shown before any upload (ANN-77). The only place this text lives.
//
// DRAFT: this wording has NOT been signed off. Final wording (purpose, what is stored, who can see it, how to
// withdraw, grievance contact) is reviewed by a person and recorded on ANN-77 before anyone outside the team
// uploads a real X-ray. Do not add "not used to train any AI" until that decision is recorded.
//
// Rules, enforced by tests/test_notice_copy_lint.py and tests/test_ui_copy_lint.py (CI):
// - no timing promise: no fixed number of hours, no "deleted by <some time>" and no promise of deletion by
//   machine (the lints list the exact banned phrases);
// - no claim that the user can delete the upload themselves until the notice wording for it is signed off;
// - a retention period is never written here: it is rendered from the server's config (`GET /api/config`
//   `retention_days`, i.e. `CTAPP_RETENTION_DAYS`, the same value the retention sweeper uses), and when that is
//   null no period is shown at all.
//
// Changing any user-visible notice text below means bumping NOTICE_VERSION: every job records the version
// the user agreed to.

/** Version of the notice text the user agrees to. Sent as `notice_version` when a job is created. */
export const NOTICE_VERSION = '2026-12-06.draft-1'

/** Replaced by the server's configured contact (`grievance_contact` from `GET /api/config`). */
export const GRIEVANCE_PLACEHOLDER = '{{GRIEVANCE_CONTACT}}'

export const NOTICE = {
  title: 'Before you upload',
  intro: 'Please read this first. Nothing is sent until you agree.',
  sections: [
    {
      heading: 'What your upload is used for',
      body: 'Only to show your X-ray on a reference skeleton here, or a CT or MRI scan in 3D. It is a research tool, not a medical device, and not for diagnosis.',
    },
    {
      heading: 'What is stored',
      body: 'The file you upload and the images made from it are stored on the server that processes them. For an X-ray, the original file is removed once the display image is ready; the display image is kept. Medical image files can hold names, dates and hospital details, so crop or remove them first where you can.',
    },
    {
      heading: 'Who can see it',
      body: 'Anyone who has the link to your result page can open it. Keep the link private. The people who run this service can also reach stored files.',
    },
    {
      heading: 'How to withdraw',
      body: `To withdraw your upload and have it removed, contact ${GRIEVANCE_PLACEHOLDER} and include the link to your result page.`,
    },
    {
      heading: 'Questions or complaints',
      body: `Contact ${GRIEVANCE_PLACEHOLDER}.`,
    },
  ],
  /** Shown only when the server reports a retention period; `period` comes from config, never from this file. */
  retention: (period: string) => `The server may remove stored files once they are older than ${period}. Removal does not happen at a fixed time.`,
  consentTick: 'I have read this notice and agree to my upload being stored and processed as described.',
  ageTick: 'I am 18 or older, and this X-ray is of someone 18 or older.',
  continue: 'Continue to upload',
  continueHint: 'Tick both boxes to continue.',
  notAdult: 'No, or I don’t know',
  notAdultHint: 'Choose this if you are under 18, the person in the X-ray is under 18, or you are not sure.',
  blockedTitle: 'We can’t take this upload',
  blocked: 'Right now we can only accept X-rays of adults. Nothing has been uploaded.',
  blockedBack: 'Back to the notice',
  /** When the server has no contact configured: still readable, and clearly unfinished. */
  grievanceFallback: 'the team that runs this service (contact details to be added before release)',
}

/**
 * The retention period from config (`retention_days`), in words: whole days when it is a whole number of days,
 * hours otherwise (e.g. 0.5 → "12 hours"). null when the server reports no period (no automatic removal).
 */
export function retentionPeriod(days: number | null | undefined): string | null {
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return null
  if (Number.isInteger(days)) return `${days} ${days === 1 ? 'day' : 'days'}`
  const h = +(days * 24).toFixed(1)
  return `${h} ${h === 1 ? 'hour' : 'hours'}`
}

/** Fill the grievance placeholder from config. */
export function withContact(text: string, contact: string | null | undefined): string {
  return text.split(GRIEVANCE_PLACEHOLDER).join(contact?.trim() || NOTICE.grievanceFallback)
}
