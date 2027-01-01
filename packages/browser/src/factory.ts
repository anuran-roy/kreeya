import type { BrowseBackendId } from '@kreeya/protocol'
import { CamoufoxBackend, CamoufoxBackendOptions } from './camoufox-backend'
import { ClearcoteBackend, ClearcoteBackendOptions } from './clearcote-backend'
import { CloakBrowserBackend, CloakBrowserBackendOptions } from './cloakbrowser-backend'
import { NodriverBackend, NodriverBackendOptions } from './nodriver-backend'
import { PatchrightBackend, PatchrightBackendOptions } from './patchright-backend'
import { PlaywrightBackend, PlaywrightBackendOptions } from './playwright-backend'
import { BrowseBackend, BrowseBackendUnavailableError } from './types'

export interface CreateBrowseBackendOptions {
  camoufox?: CamoufoxBackendOptions
  patchright?: PatchrightBackendOptions
  clearcote?: ClearcoteBackendOptions
  nodriver?: NodriverBackendOptions
  cloakbrowser?: CloakBrowserBackendOptions
  playwright?: PlaywrightBackendOptions
}

/**
 * Build the `browse()` driver selected by `tools.browse.backend`.
 *
 * `camoufox` is the default driver. `patchright`, `clearcote`, `nodriver`, `cloakbrowser`,
 * and `playwright` are selectable alternatives. `extension` is a reserved future option:
 * selecting it fails loudly rather than pretending to work.
 */
export function createBrowseBackend(
  id: BrowseBackendId,
  opts: CreateBrowseBackendOptions = {},
): BrowseBackend {
  switch (id) {
    case 'camoufox':
      return new CamoufoxBackend(opts.camoufox)
    case 'patchright':
      return new PatchrightBackend(opts.patchright)
    case 'clearcote':
      return new ClearcoteBackend(opts.clearcote)
    case 'nodriver':
      return new NodriverBackend(opts.nodriver)
    case 'cloakbrowser':
      return new CloakBrowserBackend(opts.cloakbrowser)
    case 'playwright':
      return new PlaywrightBackend(opts.playwright)
    case 'extension':
      throw new BrowseBackendUnavailableError(
        'extension',
        'The "extension" browse backend is a reserved future option (roadmap #40) and is not implemented. ' +
          'It would drive the user\'s own signed-in browser through a browser extension, which is a ' +
          'different trust model from the headless drivers. Set tools.browse.backend to "camoufox", ' +
          '"patchright", "clearcote", "nodriver", "cloakbrowser", or "playwright".',
      )
    default: {
      const exhaustive: never = id
      throw new BrowseBackendUnavailableError(
        'camoufox',
        `Unknown browse backend: ${String(exhaustive)}`,
      )
    }
  }
}
