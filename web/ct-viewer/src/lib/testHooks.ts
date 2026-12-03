/**
 * Test-only hooks (ANN-67). Gated at BUILD time so they never ship in the production bundle:
 * Vite inlines `import.meta.env.VITE_TEST_HOOKS`, so without `VITE_TEST_HOOKS=1` the branch is dead code and is
 * removed by the minifier. CI builds the test bundle with the flag; the Dockerfile build does not, and a CI guard
 * step fails if a hook name appears in an unflagged build.
 *
 * ALWAYS wrap the call: `if (TEST_HOOKS) exposeTestHook('__xrayDebug', state)`. The `if` is what lets the
 * minifier drop the call AND its string literal; a bare `exposeTestHook(...)` call would leave the hook name in
 * the bundle and trip the CI guard. Never write `window.__x = ...` unconditionally.
 */
export const TEST_HOOKS = import.meta.env.VITE_TEST_HOOKS === '1'

export function exposeTestHook(name: string, value: unknown): void {
  if (TEST_HOOKS) (window as unknown as Record<string, unknown>)[name] = value
}
