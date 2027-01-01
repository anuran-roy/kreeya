import type { BrowseBackendId } from '@kreeya/protocol'
import { CloakBrowserBackend, CloakBrowserBackendOptions } from './cloakbrowser-backend'
import { PlaywrightBackend, PlaywrightBackendOptions } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError } from './types'

export interface CreateBrowseBackendOptions {
  playwright?: PlaywrightBackendOptions
  cloakbrowser?: CloakBrowserBackendOptions
}

/**
 * Build the `browse()` driver selected by `tools.browse.backend`.
 *
 * `extension` is a reserved future option: the interface exists so a browser-extension
 * backend can be added later without touching the tool layer, but nothing is implemented
 * and selecting it fails loudly rather than pretending to work.
 */
export function createBrowseBackend(
  id: BrowseBackendId,
  opts: CreateBrowseBackendOptions = {},
): BrowseBackend {
  switch (id) {
    case 'playwright':
      return new PlaywrightBackend(opts.playwright)
    case 'cloakbrowser':
      return new CloakBrowserBackend(opts.cloakbrowser)
    case 'extension':
      throw new BrowseBackendUnavailableError(
        'extension',
        'The "extension" browse backend is a reserved future option (roadmap #40) and is not implemented. ' +
          'It would drive the user\'s own signed-in browser through a browser extension, which is a ' +
          'different trust model from the headless driver. Set tools.browse.backend to "playwright".',
      )
    default: {
      const exhaustive: never = id
      throw new BrowseBackendUnavailableError(
        'playwright',
        `Unknown browse backend: ${String(exhaustive)}`,
      )
    }
  }
}
