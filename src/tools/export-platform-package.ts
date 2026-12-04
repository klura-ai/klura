import { exportVerifiedPlatformPackageToTools } from '../factory/public-package/platform-export';
import type { ToolDef } from './types';
import { REF_LINKS, TOOL_NAMES, refUrl } from '../vocab';

export const TOOL_DEF: ToolDef = {
  name: TOOL_NAMES.exportPlatformPackage,
  phasePolicy: { category: 'none' },
  description:
    `Assemble reviewed read capabilities from saved execution evidence into a local tools repository. Missing evidence identifies the affected capability. Runs offline. ` +
    `See ${refUrl(REF_LINKS.packageExport)}.`,
  inputSchema: {
    type: 'object',
    properties: {
      platform: { type: 'string' },
      tools_repository_path: { type: 'string' },
      review: {
        type: 'object',
        description: 'Full review for a package containing one or more capabilities.',
      },
      capability: {
        type: 'string',
        description: 'Name of one previously saved public read. Klura loads its review.',
      },
    },
    required: ['platform', 'tools_repository_path'],
    oneOf: [{ required: ['review'] }, { required: ['capability'] }],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: (args) => exportVerifiedPlatformPackageToTools(args),
};
